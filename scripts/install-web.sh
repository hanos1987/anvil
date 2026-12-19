#!/usr/bin/env bash
# Installs the Anvil web gateway on this machine. Run as root from the repo: sudo scripts/install-web.sh
# Safe to run again: existing secrets are kept, and every step checks what is already there.
# It never uses `tailscale funnel`: the gateway is reachable from the tailnet only.
# Settings come from the environment, e.g. sudo env ANVIL_OWNER_LOGIN=... scripts/install-web.sh
# The first run writes the config from these (the later runs keep it as it is):
#   ANVIL_OWNER_LOGIN           the owner's login, as the tailnet knows it (required)
#   ANVIL_WEB_PROXY_HOST        the address the proxy listener binds to, an IP (required)
#   ANVIL_WEB_PROXY_PORT        its port (default 11462)
#   ANVIL_WEB_ALLOW_FROM        the addresses the proxy accepts from, comma separated (required)
#   ANVIL_PROXY_ORIGIN          the web address the page is served at, e.g. https://example.com (required)
#   ANVIL_WEB_TAILSCALE_ORIGIN  the tailnet address of the page (optional)
# The gateway runs as the desktop user and its group, from ANVIL_DESKTOP_USER and ANVIL_GROUP (see install.sh).
# Node 22 or later must be on PATH, outside the home folders (the unit cannot see them).
set -euo pipefail

if [ "$(id -u)" -ne 0 ]; then
  echo "run as root: sudo $0" >&2
  exit 1
fi

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
CONF=/etc/anvil/web.json
UNIT=/etc/systemd/system/anvil-web.service
cd "$REPO"

# Refuses a setting that is unset or does not match its pattern. The values go into the JSON config as they are.
check_setting() {
  local name="$1" value="$2" pattern="$3"
  if [ -z "$value" ]; then
    echo "$name is not set (see the top of this script)" >&2
    exit 1
  fi
  if ! [[ "$value" =~ $pattern ]]; then
    echo "$name has characters this script does not accept: $value" >&2
    exit 1
  fi
}

# The gateway's user and group: the desktop user and its group (as in install.sh).
DESKTOP_USER="${ANVIL_DESKTOP_USER:-}"
if [ -z "$DESKTOP_USER" ]; then
  DESKTOP_USER="$(getent passwd 1000 | cut -d: -f1 || true)"
fi
GROUP="${ANVIL_GROUP:-}"
if [ -z "$GROUP" ] && [ -n "$DESKTOP_USER" ]; then
  GROUP="$(id -gn "$DESKTOP_USER" 2>/dev/null || true)"
fi

# 1. The gateway runs as the desktop user, so its group must exist.
if [ -z "$DESKTOP_USER" ] || [ -z "$GROUP" ] || ! getent group "$GROUP" >/dev/null; then
  echo "no desktop user or group for the web gateway here (set ANVIL_DESKTOP_USER and ANVIL_GROUP)" >&2
  exit 1
fi

# The Node that runs the gateway: the one on PATH, at version 22 or later (as in install.sh).
NODE_BIN="$(command -v node || true)"
case "$NODE_BIN" in
  /*) ;;
  *) echo "node is not on PATH: install Node 22, then run this again (INSTALL.md, section 1.1)" >&2; exit 1 ;;
esac
if ! [[ "$NODE_BIN" =~ ^/[A-Za-z0-9._/+-]+$ ]]; then
  echo "the path of node has characters a systemd unit cannot take: $NODE_BIN" >&2
  exit 1
fi
NODE_VERSION="$("$NODE_BIN" -p 'process.versions.node' 2>/dev/null || true)"
NODE_MAJOR="${NODE_VERSION%%.*}"
if ! [[ "$NODE_MAJOR" =~ ^[0-9]+$ ]] || [ "$NODE_MAJOR" -lt 22 ]; then
  echo "Anvil needs Node 22 or later, but $NODE_BIN is ${NODE_VERSION:-not working}. Put Node 22 first on PATH and run this again." >&2
  exit 1
fi
# The gateway's unit cannot see the home folders (ProtectHome=yes), so a node kept under one will not start.
NODE_REAL="$(realpath "$NODE_BIN")"
ROOT_HOME="$(getent passwd root | cut -d: -f6 || true)"
case "$NODE_REAL" in
  /home/*|"${ROOT_HOME:-/nonexistent}"/*) echo "node is in a home folder ($NODE_REAL), which the gateway's service cannot see: install Node 22 system-wide (INSTALL.md)" >&2; exit 1 ;;
esac

# 2. The gateway reads the backend's client token (written by anvil.service on its first start).
if [ ! -f /etc/anvil/client-token ]; then
  echo "missing /etc/anvil/client-token: start anvil.service once, then run this again" >&2
  exit 1
fi

# 3. Config with the two secrets. Made once, then left alone. Root owns it, the gateway's group can read it.
mkdir -p /etc/anvil
chmod 0755 /etc/anvil
if [ ! -f "$CONF" ]; then
  check_setting ANVIL_OWNER_LOGIN "${ANVIL_OWNER_LOGIN:-}" '^[A-Za-z0-9@._-]+$'
  check_setting ANVIL_WEB_PROXY_HOST "${ANVIL_WEB_PROXY_HOST:-}" '^[0-9A-Fa-f.:]+$'
  check_setting ANVIL_WEB_ALLOW_FROM "${ANVIL_WEB_ALLOW_FROM:-}" '^[0-9A-Fa-f.:,]+$'
  check_setting ANVIL_PROXY_ORIGIN "${ANVIL_PROXY_ORIGIN:-}" '^https?://[A-Za-z0-9.:-]+$'
  PROXY_PORT="${ANVIL_WEB_PROXY_PORT:-11462}"
  check_setting ANVIL_WEB_PROXY_PORT "$PROXY_PORT" '^[0-9]+$'
  # The allowed addresses as a JSON list: "a,b" becomes "a", "b".
  ALLOW_JSON="\"$(printf '%s' "$ANVIL_WEB_ALLOW_FROM" | sed -e 's/,/", "/g')\""
  TS_ORIGIN_JSON=""
  if [ -n "${ANVIL_WEB_TAILSCALE_ORIGIN:-}" ]; then
    check_setting ANVIL_WEB_TAILSCALE_ORIGIN "$ANVIL_WEB_TAILSCALE_ORIGIN" '^https?://[A-Za-z0-9.:-]+$'
    TS_ORIGIN_JSON=", \"origin\": \"$ANVIL_WEB_TAILSCALE_ORIGIN\""
  fi
  WEB_TOKEN="$(openssl rand -hex 32)"
  PROXY_SECRET="$(openssl rand -hex 32)"
  (umask 077 && cat > "$CONF" <<JSON
{
  "webToken": "$WEB_TOKEN",
  "proxySecret": "$PROXY_SECRET",
  "ownerLogin": "$ANVIL_OWNER_LOGIN",
  "backendUrl": "http://127.0.0.1:11460",
  "masterTokenFile": "/etc/anvil/client-token",
  "proxy": { "host": "$ANVIL_WEB_PROXY_HOST", "port": $PROXY_PORT, "allowFrom": [$ALLOW_JSON], "origin": "$ANVIL_PROXY_ORIGIN" },
  "tailscale": { "socket": "/run/anvil-web/ts.sock"$TS_ORIGIN_JSON }
}
JSON
  )
  echo "created $CONF"
fi
chown "root:$GROUP" "$CONF"
chmod 0640 "$CONF"

# 4. The systemd unit, with its placeholders filled on a copy. A config change later needs: systemctl restart anvil-web.
sed_escape() { printf '%s' "$1" | sed -e 's/[\/&|]/\\&/g'; }
UNIT_TMP="$(mktemp)"
sed -e "s|@REPO@|$(sed_escape "$REPO")|g" \
  -e "s|@WEB_USER@|$(sed_escape "$DESKTOP_USER")|g" \
  -e "s|@WEB_GROUP@|$(sed_escape "$GROUP")|g" \
  -e "s|@NODE@|$(sed_escape "$NODE_BIN")|g" \
  "$REPO/deploy/anvil-web.service" > "$UNIT_TMP"
install -m 0644 "$UNIT_TMP" "$UNIT"
rm -f "$UNIT_TMP"
systemctl daemon-reload
systemctl enable --now anvil-web

# 5. Put the gateway on the tailnet over HTTPS port 11460. Serve only: funnel would make it public.
tailscale serve --bg --https=11460 unix:/run/anvil-web/ts.sock

echo "Anvil web gateway installed. Service: systemctl status anvil-web."
echo "The proxy secret is in $CONF (field proxySecret). It is not printed here."
echo "Put that secret into your web proxy's location (nginx) as the X-Anvil-Proxy-Secret header."
if [ -n "${ANVIL_WEB_TAILSCALE_ORIGIN:-}" ]; then
  echo "Tailnet page: $ANVIL_WEB_TAILSCALE_ORIGIN/app/renderer/"
fi
