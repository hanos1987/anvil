#!/usr/bin/env bash
# Installs the Anvil web gateway on this machine. Run as root from the repo: sudo ./scripts/install-web.sh
# Safe to run again: existing secrets are kept, and every step checks what is already there.
# It never uses `tailscale funnel`: the gateway is reachable from the tailnet only.
# Settings come from the environment, e.g. sudo env ANVIL_OWNER_LOGIN=... ANVIL_WEB_TAILSCALE_ORIGIN=... ./scripts/install-web.sh
# The first run writes /etc/anvil/web.json from these (later runs keep it as it is):
#   ANVIL_OWNER_LOGIN           the owner's Tailscale login (required)
#   ANVIL_WEB_TAILSCALE_ORIGIN  the tailnet address, e.g. https://<machine>.<tailnet>.ts.net:11460
#                               (required unless proxy settings below are given)
#   ANVIL_PORT                  the local Anvil backend port (default 11460)
# Optional reverse-proxy listener (only added when set; leave unset for Tailscale-only with no TCP port):
#   ANVIL_WEB_PROXY_HOST        the IP address the proxy listener binds to
#   ANVIL_WEB_PROXY_PORT        its port (default 11462)
#   ANVIL_WEB_ALLOW_FROM        the addresses the proxy accepts from, comma separated
#   ANVIL_PROXY_ORIGIN          the web address the page is served at, e.g. https://example.com
# The gateway runs as the desktop user and its group, from ANVIL_DESKTOP_USER and ANVIL_GROUP (matching install.sh).
# Node 22 or later must be on PATH, outside /home and /root (the unit hides home folders).
set -euo pipefail

if [ "$(id -u)" -ne 0 ]; then
  echo "run as root: sudo $0" >&2
  exit 1
fi

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
CONF=/etc/anvil/web.json
UNIT=/etc/systemd/system/anvil-web.service
BACKEND_UNIT=/etc/systemd/system/anvil.service
cd "$REPO"

# Refuses a setting that is unset or does not match its pattern. The values go into the JSON config as they are.
check_setting() {
  local name="$1" value="$2" pattern="$3"
  if [ -z "$value" ]; then
    echo "$name is not set (see docs/WEB.md)" >&2
    exit 1
  fi
  if ! [[ "$value" =~ $pattern ]]; then
    echo "$name has characters this script does not accept: $value" >&2
    exit 1
  fi
}

# The gateway's user and group: ANVIL_DESKTOP_USER, else anvil.service's user (when not root), else SUDO_USER, else uid 1000.
DESKTOP_USER="${ANVIL_DESKTOP_USER:-}"
if [ -z "$DESKTOP_USER" ] && [ -f "$BACKEND_UNIT" ]; then
  SVC_USER="$(sed -n 's/^User=[[:space:]]*\([^[:space:]]*\).*/\1/p' "$BACKEND_UNIT" | tail -n 1)"
  if [ -n "$SVC_USER" ] && [ "$SVC_USER" != root ]; then
    DESKTOP_USER="$SVC_USER"
  fi
fi
if [ -z "$DESKTOP_USER" ] && [ "${SUDO_USER:-root}" != root ]; then
  DESKTOP_USER="$SUDO_USER"
fi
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
# The gateway's unit hides home folders, so a node kept under one will not start.
NODE_REAL="$(realpath "$NODE_BIN")"
ROOT_HOME="$(getent passwd root | cut -d: -f6 || true)"
case "$NODE_REAL" in
  /home/*|"${ROOT_HOME:-/nonexistent}"/*) echo "node is in a home folder ($NODE_REAL), which the gateway's service cannot see: install Node 22 system-wide (INSTALL.md)" >&2; exit 1 ;;
esac

if ! command -v tailscale >/dev/null 2>&1; then
  echo "tailscale is not on PATH: install and sign in to Tailscale first (docs/WEB.md)" >&2
  exit 1
fi

# 2. The gateway reads the backend's client token (written by anvil.service on its first start).
if [ ! -f /etc/anvil/client-token ]; then
  echo "missing /etc/anvil/client-token: start anvil.service once, then run this again" >&2
  exit 1
fi

# 3. Config with the secrets. Made once, then left alone. Root owns it, the gateway's group can read it.
mkdir -p /etc/anvil
chmod 0755 /etc/anvil
if [ ! -f "$CONF" ]; then
  check_setting ANVIL_OWNER_LOGIN "${ANVIL_OWNER_LOGIN:-}" '^[A-Za-z0-9@._-]+$'
  BACKEND_PORT="${ANVIL_PORT:-11460}"
  check_setting ANVIL_PORT "$BACKEND_PORT" '^[0-9]+$'
  USE_PROXY=""
  if [ -n "${ANVIL_WEB_PROXY_HOST:-}${ANVIL_WEB_ALLOW_FROM:-}${ANVIL_PROXY_ORIGIN:-}${ANVIL_WEB_PROXY_PORT:-}" ]; then
    USE_PROXY=1
  fi
  PROXY_LINE=""
  if [ -n "$USE_PROXY" ]; then
    check_setting ANVIL_WEB_PROXY_HOST "${ANVIL_WEB_PROXY_HOST:-}" '^[0-9A-Fa-f.:]+$'
    check_setting ANVIL_WEB_ALLOW_FROM "${ANVIL_WEB_ALLOW_FROM:-}" '^[0-9A-Fa-f.:,]+$'
    check_setting ANVIL_PROXY_ORIGIN "${ANVIL_PROXY_ORIGIN:-}" '^https?://[A-Za-z0-9.:-]+$'
    PROXY_PORT="${ANVIL_WEB_PROXY_PORT:-11462}"
    check_setting ANVIL_WEB_PROXY_PORT "$PROXY_PORT" '^[0-9]+$'
    # The allowed addresses as a JSON list: "a,b" becomes "a", "b".
    ALLOW_JSON="\"$(printf '%s' "$ANVIL_WEB_ALLOW_FROM" | sed -e 's/,/", "/g')\""
    PROXY_LINE="  \"proxy\": { \"host\": \"$ANVIL_WEB_PROXY_HOST\", \"port\": $PROXY_PORT, \"allowFrom\": [$ALLOW_JSON], \"origin\": \"$ANVIL_PROXY_ORIGIN\" },"
  elif [ -z "${ANVIL_WEB_TAILSCALE_ORIGIN:-}" ]; then
    echo "ANVIL_WEB_TAILSCALE_ORIGIN is not set (e.g. https://<machine>.<tailnet>.ts.net:11460; see docs/WEB.md)" >&2
    exit 1
  fi
  TS_ORIGIN_JSON=""
  if [ -n "${ANVIL_WEB_TAILSCALE_ORIGIN:-}" ]; then
    check_setting ANVIL_WEB_TAILSCALE_ORIGIN "$ANVIL_WEB_TAILSCALE_ORIGIN" '^https://[A-Za-z0-9.:-]+$'
    TS_ORIGIN_JSON=", \"origin\": \"$ANVIL_WEB_TAILSCALE_ORIGIN\""
  fi
  WEB_TOKEN="$(openssl rand -hex 32)"
  PROXY_SECRET="$(openssl rand -hex 32)"
  (umask 077 && cat > "$CONF" <<JSON
{
  "webToken": "$WEB_TOKEN",
  "proxySecret": "$PROXY_SECRET",
  "ownerLogin": "$ANVIL_OWNER_LOGIN",
  "backendUrl": "http://127.0.0.1:$BACKEND_PORT",
  "masterTokenFile": "/etc/anvil/client-token",
${PROXY_LINE:+$PROXY_LINE
}  "tailscale": { "socket": "/run/anvil-web/ts.sock"$TS_ORIGIN_JSON }
}
JSON
  )
  echo "created $CONF"
fi
chown "root:$GROUP" "$CONF"
chmod 0640 "$CONF"

# 4. The systemd unit, with its placeholders filled on a copy. A config change later needs: systemctl restart anvil-web.
# Keep home folders hidden. When the repo sits under /home or /root, mount an empty tmpfs over home and bind only the repo read-only.
sed_escape() { printf '%s' "$1" | sed -e 's/[\/&|]/\\&/g'; }
REPO_REAL="$(realpath "$REPO")"
case "$REPO_REAL" in
  /home/*|"${ROOT_HOME:-/nonexistent}"/*)
    PROTECT_HOME_SED="s|^@PROTECT_HOME@\$|ProtectHome=tmpfs\\nBindReadOnlyPaths=$(sed_escape "$REPO_REAL")|"
    ;;
  *)
    PROTECT_HOME_SED='s|^@PROTECT_HOME@$|ProtectHome=yes|'
    ;;
esac
UNIT_TMP="$(mktemp)"
sed -e "s|@REPO@|$(sed_escape "$REPO_REAL")|g" \
  -e "s|@WEB_USER@|$(sed_escape "$DESKTOP_USER")|g" \
  -e "s|@WEB_GROUP@|$(sed_escape "$GROUP")|g" \
  -e "s|@NODE@|$(sed_escape "$NODE_BIN")|g" \
  -e "$PROTECT_HOME_SED" \
  "$REPO/deploy/anvil-web.service" > "$UNIT_TMP"
install -m 0644 "$UNIT_TMP" "$UNIT"
rm -f "$UNIT_TMP"
systemctl daemon-reload
systemctl enable --now anvil-web

# 5. Put the gateway on the tailnet over HTTPS port 11460. Serve only: funnel would make it public.
tailscale serve --bg --https=11460 unix:/run/anvil-web/ts.sock

echo "Anvil web gateway installed. Service: systemctl status anvil-web."
if grep -q '"proxy"[[:space:]]*:' "$CONF"; then
  echo "The proxy secret is in $CONF (field proxySecret). It is not printed here."
  echo "Put that secret into your web proxy's location (nginx) as the X-Anvil-Proxy-Secret header."
fi
if [ -n "${ANVIL_WEB_TAILSCALE_ORIGIN:-}" ]; then
  echo "Tailnet page: $ANVIL_WEB_TAILSCALE_ORIGIN/app/renderer/"
fi
if ! systemctl is-active --quiet anvil-web; then
  echo "Note: anvil-web is stopped. Turn on 'Guest page and outside access' in Anvil Settings, then run: sudo systemctl start anvil-web"
fi
