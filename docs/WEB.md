# Opening Anvil in a browser (web gateway)

Anvil's web gateway lets you open your running Anvil from your phone or another computer over your own private Tailscale network.

**Read this first: anyone who gets into your Anvil web page can run commands and change files on that computer as your user.** Never open Anvil to the public internet. Keep it on a private network that requires your account sign-in, and leave the switch off when you do not need it.

## Linux only

The web gateway installer (`scripts/install-web.sh`) and service (`deploy/anvil-web.service`) run on **Linux with systemd only**. Windows and Mac do not have a web gateway installer. Once your Linux computer runs the gateway, you can open the page in a browser on any phone, tablet, or laptop signed in to your Tailscale account.

## What you need

1. **Anvil installed and running on Linux** (`sudo ./scripts/install.sh`, see [INSTALL.md](../INSTALL.md)). Confirm `systemctl is-active anvil` says `active` and `/etc/anvil/client-token` exists.
2. **Node 22 or later installed system-wide** (such as `/usr/bin/node`, not inside `/home` or `/root`). The gateway's systemd unit hides home folders, so a Node binary under `/home` or `/root` cannot start it.
3. **Tailscale** installed and signed in on both this Linux computer and your phone or second device, using the **same Tailscale account**.
4. **MagicDNS and HTTPS certificates** turned on in your Tailscale admin console (under **DNS**). `tailscale serve` needs HTTPS enabled to give your computer a `.ts.net` address.

## Setup (Tailscale only, the safe path)

In this setup, Anvil opens no TCP port on your network. `server/web.js` listens only on a private Unix socket (`/run/anvil-web/ts.sock`, mode `0600`), and `tailscale serve` exposes it only to devices signed in to your own Tailscale network.

### 1. Turn on the outside-access switch in Anvil

By default, **Guest page and outside access** is **Off**, and `anvil-web` refuses to start while it is off.

1. Open the Anvil desktop window on your Linux computer.
2. Open the menu (three lines at top left) -> **Settings** -> **First run** -> **Choose what Anvil may do**.
3. Turn **Guest page and outside access** to **On**, then click **Save and continue**.

(If you run `install-web.sh` before turning this switch on, `anvil-web` will exit cleanly and stay stopped until you turn the switch on and run `sudo systemctl start anvil-web`.)

### 2. Find your Tailscale login and machine address

Run this on your Linux computer to see the exact login name and `.ts.net` host Tailscale uses for this machine:

```bash
tailscale status --json | node -e '
const s = JSON.parse(require("fs").readFileSync(0, "utf8"));
const me = s.User[String(s.Self.UserID)];
const dns = s.Self.DNSName.replace(/\.$/, "");
console.log("ANVIL_OWNER_LOGIN=" + me.LoginName);
console.log("ANVIL_WEB_TAILSCALE_ORIGIN=https://" + dns + ":11460");
'
```

Keep the `:11460` at the end of `ANVIL_WEB_TAILSCALE_ORIGIN`. `server/web.js` checks the browser's `Origin` header against that exact string, port included.

### 3. Install and start the web gateway

From the folder where you cloned Anvil, run `scripts/install-web.sh` with the two values from step 2:

```bash
cd /path/to/anvil
sudo env \
  ANVIL_OWNER_LOGIN="<your Tailscale login>" \
  ANVIL_WEB_TAILSCALE_ORIGIN="https://<your-machine>.<your-tailnet>.ts.net:11460" \
  ./scripts/install-web.sh
```

If Anvil runs on a custom local port (`ANVIL_PORT`), pass `ANVIL_PORT=<port>` in the same `sudo env` line.

What `scripts/install-web.sh` does:

1. Checks that Node 22+ is outside `/home` and `/root`, `tailscale` is on `PATH`, and `/etc/anvil/client-token` exists.
2. Creates `/etc/anvil/web.json` (owned by `root:<your group>`, mode `0640`) with a random 64-character `webToken`, your `ownerLogin`, and the Tailscale Unix socket `/run/anvil-web/ts.sock`. It does not add a TCP proxy listener. Running the script again keeps existing secrets.
3. Installs `/etc/systemd/system/anvil-web.service` running as your normal user (not root), with `ProtectSystem=strict`, `NoNewPrivileges=yes`, `PrivateTmp=yes`, and home folders hidden (`ProtectHome=yes` when Anvil is outside `/home`, or `ProtectHome=tmpfs` with only the Anvil folder bind-mounted read-only when Anvil is inside `/home`).
4. Enables and starts `anvil-web.service`.
5. Runs `tailscale serve --bg --https=11460 unix:/run/anvil-web/ts.sock` (Serve only, never Funnel).

### 4. Check the service is running

```bash
systemctl status anvil-web
```

It should say `active (running)`. If it says `inactive (dead)`, check the log with `journalctl -u anvil-web -n 20`: if it says `the outside switch is off in Anvil's permissions`, finish step 1 and run `sudo systemctl start anvil-web`.

## Signing in from your phone

1. Install the Tailscale app on your phone and sign in to the **same Tailscale account** as your Linux computer.
2. Turn Tailscale on.
3. Open `https://<your-machine>.<your-tailnet>.ts.net:11460/` in your phone browser.

You will go straight to Anvil without typing a second password. Here is why it still requires your login: Tailscale verifies that the phone belongs to your account and passes your login and tailnet IP to `anvil-web`. On every request, `server/web.js` checks three things before serving the page or relaying any API call:

- The request did not come through Tailscale Funnel (`Tailscale-Funnel-Request` is always refused).
- Both the `Tailscale-User-Login` header and `tailscale whois` for the connecting tailnet IP match `ownerLogin` in `/etc/anvil/web.json`.
- The request's `Origin` and `Sec-Fetch-Site` match `ANVIL_WEB_TAILSCALE_ORIGIN`.

After that check passes, the page carries a separate `webToken` for API and WebSocket calls, and `server/web.js` swaps it for `/etc/anvil/client-token` only when talking to `127.0.0.1:11460`. The desktop backend token never reaches the browser.

## Check that outsiders cannot reach it

Run these four checks on your Linux computer and phone right after setup:

1. **Tailscale Serve is tailnet-only, and Funnel is off:**
   ```bash
   tailscale serve status
   tailscale funnel status
   ```
   `tailscale serve status` should show `https://<your-machine>.<your-tailnet>.ts.net:11460 (tailnet only)` pointing to `unix:/run/anvil-web/ts.sock`. `tailscale funnel status` should report nothing serving publicly.
2. **No network port is opened by `anvil-web`:**
   ```bash
   ss -tlnp | grep 1146
   ```
   You should see only `127.0.0.1:11460` (the local backend) and `127.0.0.1:11461` (the local guest listener while outside access is on). Nothing should listen on `0.0.0.0`, `::`, or port `11462`.
3. **The Unix socket is locked to your user:**
   ```bash
   ls -ld /run/anvil-web /run/anvil-web/ts.sock
   ```
   `/run/anvil-web` should be mode `drwx------` (`0700`) and `ts.sock` should be `srw-------` (`0600`), both owned by your user.
4. **Disconnected phone check:** turn Tailscale off on your phone (on cellular data) and open the URL. The connection should fail completely.

## Updating

Update Anvil the usual way, then restart both services:

```bash
cd /path/to/anvil
git pull
sudo ./scripts/install.sh
sudo systemctl restart anvil anvil-web
```

You do not need to rerun `scripts/install-web.sh` for normal code updates. If you do rerun it, it refreshes the systemd unit and keeps `/etc/anvil/web.json` unchanged.

## Turning it off temporarily

To stop remote access without removing your setup:

1. Turn **Guest page and outside access** to **Off** in Anvil (**Settings -> First run -> Choose what Anvil may do** -> **Save and continue**).
2. Stop the service and take down the Tailscale route:
   ```bash
   sudo systemctl stop anvil-web
   sudo tailscale serve --https=11460 off
   ```

Because the switch is off, `anvil-web` will stay stopped even after a reboot. To turn it back on later, flip the switch back to **On** and run:

```bash
sudo tailscale serve --bg --https=11460 unix:/run/anvil-web/ts.sock
sudo systemctl start anvil-web
```

## Removing it completely

```bash
sudo tailscale serve --https=11460 off
sudo systemctl disable --now anvil-web
sudo rm -f /etc/systemd/system/anvil-web.service /etc/anvil/web.json
sudo systemctl daemon-reload
```

Turn **Guest page and outside access** back to **Off** in Anvil Settings as well, so the local guest server on `127.0.0.1:11461` stops too. Your desktop Anvil app, chats, documents, and projects stay intact.

## Optional: reverse proxy listener

`server/web.js` also has a second listener (`proxy` in `/etc/anvil/web.json`) for putting your own nginx reverse proxy in front of Anvil over a private network. `scripts/install-web.sh` only enables it if you pass `ANVIL_WEB_PROXY_HOST` (one concrete IP, never `0.0.0.0` or `::`), `ANVIL_WEB_ALLOW_FROM`, and `ANVIL_PROXY_ORIGIN`. Even with that listener on, `server/web.js` still refuses every request unless the source IP is on `allowFrom`, `tailscale whois` confirms `ownerLogin`, the proxy sends `X-Anvil-Proxy-Secret` from `/etc/anvil/web.json`, and an `Authorization: Basic` header is present. Most users do not need this listener and should stick to the Tailscale-only setup above.
