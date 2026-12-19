#!/usr/bin/env bash
# Makes the system user that runs the streamed-tab browser (server/stream.js). Run as root from the Anvil folder: sudo ./scripts/setup-stream-user.sh
# Safe to run again: every step checks what is already there, and nothing is changed twice.
#
# What it makes:
#   user anvil-stream   a system user with no login shell, no password (locked), no sudo and no extra groups.
#   stream-home/        the browser's home folder (HOME), owned by anvil-stream, mode 700.
#   stream-profile/     the browser's own profile folder, owned by anvil-stream, mode 700. Never the owner's profile.
#   stream-profile-real/ the real Chrome engine's own profile folder (same owner and mode). Never the owner's profile.
# Both folders sit in the Anvil data folder (ANVIL_HOME, default /var/lib/anvil). That folder is left as it is: its
# permissions are not changed, so anvil-stream cannot read the rest of it. The browser gets its two folders through
# its own mount namespace, which systemd sets up as root (see server/stream.js).
set -euo pipefail
# The admin tools live in the sbin folders, which a plain shell may not have on its PATH.
export PATH="/usr/local/sbin:/usr/sbin:/sbin:$PATH"

if [ "$(id -u)" -ne 0 ]; then
  echo "run as root: sudo $0" >&2
  exit 1
fi

USER_NAME=anvil-stream
DATA_DIR="${ANVIL_HOME:-/var/lib/anvil}"
STREAM_HOME="$DATA_DIR/stream-home"
PROFILE_DIR="$DATA_DIR/stream-profile"
REAL_PROFILE_DIR="$DATA_DIR/stream-profile-real"
NOLOGIN=/usr/sbin/nologin

# 1. The user. A system account: no home created by useradd, no login shell, password locked.
if ! id -u "$USER_NAME" >/dev/null 2>&1; then
  useradd --system --no-create-home --home-dir "$STREAM_HOME" --shell "$NOLOGIN" --user-group "$USER_NAME"
  echo "made user $USER_NAME"
else
  # Already there: make sure its home and shell are the ones above.
  usermod -d "$STREAM_HOME" -s "$NOLOGIN" "$USER_NAME"
  echo "user $USER_NAME exists"
fi

# 2. No password: lock it, so no password login can ever work for this account.
usermod -L "$USER_NAME"

# 3. No sudo, and no admin or group that could give root: refuse to run if the account got one.
for g in sudo admin wheel adm docker; do
  if id -nG "$USER_NAME" | tr ' ' '\n' | grep -qx "$g"; then
    echo "$USER_NAME is in group $g, which can give root. Remove it first: gpasswd -d $USER_NAME $g" >&2
    exit 1
  fi
done

# 4. The folders, owned by the browser's user and private to it.
mkdir -p "$STREAM_HOME" "$PROFILE_DIR" "$REAL_PROFILE_DIR"
chown "$USER_NAME:$USER_NAME" "$STREAM_HOME" "$PROFILE_DIR" "$REAL_PROFILE_DIR"
chmod 0700 "$STREAM_HOME" "$PROFILE_DIR" "$REAL_PROFILE_DIR"

echo "ready: user $USER_NAME, $STREAM_HOME, $PROFILE_DIR and $REAL_PROFILE_DIR (mode 700)"
