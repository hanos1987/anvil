#!/usr/bin/env bash
# Installs Anvil on this machine. Run it from the repo with sudo: sudo scripts/install.sh. The service then runs as you, not as root.
# Safe to run again: every step checks what is already there.
# Settings come from the environment, e.g. sudo env ANVIL_DESKTOP_USER=alice scripts/install.sh
#   ANVIL_DESKTOP_USER  the desktop user who opens the Anvil window (default: the service user, else the user who ran sudo, both only
#                       when that is not root, else the user with uid 1000, if any)
#   ANVIL_GROUP         the group that may read the client token (default: that user's primary group)
#   ANVIL_USER          the user the backend service runs as (default: the user an installed service already has, else the user who
#                       ran sudo, else root). ANVIL_USER=root runs it as root, see INSTALL.md
# Node 22.12 or later must be on PATH when you run this (with sudo, see INSTALL.md section 1.3).
set -euo pipefail

if [ "$(id -u)" -ne 0 ]; then
  echo "run as root: sudo $0" >&2
  exit 1
fi

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$REPO"
UNIT=/etc/systemd/system/anvil.service

# The user the backend runs as: ANVIL_USER, else the user an installed service already has (an update must not move it to another
# user), else the user who ran sudo, else root.
UNIT_USER=""
if [ -f "$UNIT" ]; then
  UNIT_USER="$(sed -n 's/^User=[[:space:]]*\([^[:space:]]*\).*/\1/p' "$UNIT" | tail -n 1)"
  UNIT_USER="${UNIT_USER:-root}" # a service with no User= line runs as root
fi
if [ -n "${ANVIL_USER:-}" ]; then
  SVC_USER="$ANVIL_USER"
elif [ -n "$UNIT_USER" ]; then
  SVC_USER="$UNIT_USER"
elif [ "${SUDO_USER:-root}" != root ]; then
  SVC_USER="$SUDO_USER"
else
  SVC_USER=root
  echo "warning: the service will run as root, because no other user ran sudo. To run it as a normal user, set ANVIL_USER=<user>" >&2
fi
# Its home folder, for the service's PATH.
SVC_HOME="$(getent passwd "$SVC_USER" | cut -d: -f6 || true)"
if [ -z "$SVC_HOME" ]; then
  echo "no user '$SVC_USER' here (set ANVIL_USER)" >&2
  exit 1
fi

# The desktop user and its group. Empty when this machine has no such user.
DESKTOP_USER="${ANVIL_DESKTOP_USER:-}"
if [ -z "$DESKTOP_USER" ] && [ "$SVC_USER" != root ]; then
  DESKTOP_USER="$SVC_USER"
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

# The Node that runs the backend: the one on PATH, at version 22.12 or later (Electron's installer needs it). The unit runs it by this path.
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
if ! [[ "$NODE_VERSION" =~ ^([0-9]+)\.([0-9]+) ]] || (( BASH_REMATCH[1] < 22 || (BASH_REMATCH[1] == 22 && BASH_REMATCH[2] < 12) )); then
  echo "Anvil needs Node 22.12 or later, but $NODE_BIN is ${NODE_VERSION:-not working}. Put Node 22 first on PATH and run this again." >&2
  exit 1
fi

# 1. Dependencies (skipped when they are already installed and package-lock.json has not changed since). npm writes
# node_modules/.package-lock.json on each install, so a newer package-lock.json means an update changed the packages.
if [ ! -d node_modules/ws ] || [ ! -d node_modules/electron ] || [ package-lock.json -nt node_modules/.package-lock.json ]; then
  npm ci
fi
# npm ci downloads Electron's program too (the postinstall in package.json). Fetch it here when node_modules is there without it,
# and give it to the owner of node_modules/electron, so a later npm ci as that user can remove it.
if [ ! -f node_modules/electron/dist/electron ]; then
  "$NODE_BIN" node_modules/electron/install.js
  chown -R --reference=node_modules/electron node_modules/electron/dist node_modules/electron/path.txt
fi

# 2. Electron's sandbox helper must be root-owned and setuid.
SANDBOX="$REPO/node_modules/electron/dist/chrome-sandbox"
if [ -f "$SANDBOX" ]; then
  chown root:root "$SANDBOX"
  chmod 4755 "$SANDBOX"
fi

# 3. Data folder (settings, agents, transcripts): only the service user. For root its owner is left alone.
mkdir -p /var/lib/anvil
if [ "$SVC_USER" != root ]; then
  chown -R "$SVC_USER" /var/lib/anvil
fi
chmod 0700 /var/lib/anvil

# 4. Token files. The server also creates them on first start; this makes sure they exist before the app runs.
mkdir -p /etc/anvil
chmod 0755 /etc/anvil
if [ ! -f /etc/anvil/token ]; then
  TOKEN="$(openssl rand -hex 32)"
  (umask 077 && printf '%s\n' "$TOKEN" > /etc/anvil/token)
  printf '%s\n' "$TOKEN" > /etc/anvil/client-token
fi
if [ "$SVC_USER" != root ]; then
  chown "$SVC_USER" /etc/anvil/token
fi
chmod 0600 /etc/anvil/token
chmod 0640 /etc/anvil/client-token
if [ -n "$GROUP" ] && getent group "$GROUP" >/dev/null; then
  chgrp "$GROUP" /etc/anvil/client-token
else
  echo "note: no group for the desktop user here (set ANVIL_GROUP), the app token stays root-only" >&2
fi

# 5. Launcher and the systemd service. The unit's placeholders are filled on a copy, never in the repo.
# Escape a value for sed: a path or name may hold a slash or an ampersand.
sed_escape() { printf '%s' "$1" | sed -e 's/[\/&|]/\\&/g'; }
UNIT_TMP="$(mktemp)"
# The runtime folder of the tmux socket (/run/anvil). Root keeps the folder the server makes itself, so for root the line is dropped.
# Another user gets it from systemd: owned by that user, kept when the service stops, so the agent sessions in it survive a restart.
if [ "$SVC_USER" = root ]; then
  RUNTIME_SED='/^@RUNTIME_DIR@$/d'
else
  RUNTIME_SED='s|^@RUNTIME_DIR@$|RuntimeDirectory=anvil\nRuntimeDirectoryMode=0755\nRuntimeDirectoryPreserve=yes|'
fi
# The desktop user the server lets into the agent sessions: the one picked above. With none, the line is dropped.
if [ -n "$DESKTOP_USER" ]; then
  DESKTOP_SED="s|^@DESKTOP_USER_ENV@\$|Environment=ANVIL_DESKTOP_USER=$(sed_escape "$DESKTOP_USER")|"
else
  DESKTOP_SED='/^@DESKTOP_USER_ENV@$/d'
fi
sed -e "s|@REPO@|$(sed_escape "$REPO")|g" \
  -e "s|@ANVIL_USER@|$(sed_escape "$SVC_USER")|g" \
  -e "s|@HOME@|$(sed_escape "$SVC_HOME")|g" \
  -e "s|@NODE@|$(sed_escape "$NODE_BIN")|g" \
  -e "$RUNTIME_SED" \
  -e "$DESKTOP_SED" \
  "$REPO/deploy/anvil.service" > "$UNIT_TMP"
chmod 0755 "$REPO/bin/anvil-app" "$REPO/bin/anvil-hook"
install -m 0644 "$UNIT_TMP" "$UNIT"
rm -f "$UNIT_TMP"
systemctl daemon-reload
# enable --now does not restart a running service, so a service that already runs (as root, say) keeps its user until a restart.
RESTART_NEEDED=""
if { [ "$SVC_USER" != root ] || [ "$UNIT_USER" != root ]; } && systemctl is-active --quiet anvil; then
  RESTART_NEEDED=1
fi
systemctl enable --now anvil

# 6. Application menu entry.
cat > /usr/share/applications/anvil.desktop <<DESKTOP
[Desktop Entry]
Name=Anvil
Comment=Project Manager and Claude Code agents across your projects
Exec=$REPO/bin/anvil-app
Icon=$REPO/app/icon.png
Terminal=false
Type=Application
Categories=Development;
StartupWMClass=Anvil
DESKTOP

if [ -n "$RESTART_NEEDED" ]; then
  echo "anvil was already running. Restart it so it runs as $SVC_USER: sudo systemctl restart anvil" >&2
fi
echo "Anvil installed. Service: systemctl status anvil. App: open Anvil from the app menu."
