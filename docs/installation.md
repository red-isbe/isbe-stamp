# Installation guide

From nothing to your first registered document in about 15 minutes, plus the time the person who manages your entity's DID needs to sign one operation.

Stamp runs on your own server. Your documents never leave it: only their fingerprints (hashes) are registered on the ISBE network.

## Before you start

- [ ] **A server with Docker.** Any machine that is always on; for a first trial, your own computer is fine. Install [Docker Desktop](https://docs.docker.com/get-docker/) (Windows or Mac) or Docker Engine (Linux).
- [ ] **Your network access URL**, created in the ISBE portal.
- [ ] **Your entity's DID** (`did:isbe:…`) and **the person who manages it**, with the ISBE identity tool [did-gen](https://github.com/alastria/isbe-identity-did-gen) and your entity's keystore. They sign one operation to authorise Stamp ([what they do](authorise-stamp.md)).

## 1. Start Stamp

Download `isbe-stamp-<version>.zip` from the latest release on the [releases page](https://github.com/red-isbe/isbe-stamp/releases) and unzip it. Open a terminal (on Windows, PowerShell) in that folder and run:

```bash
docker compose up -d
```

The first time, this takes a couple of minutes: Docker builds Stamp on your server. Stamp creates its own key and your access token in the `local-secrets` folder.

Each release also publishes a ready-made image, for servers that should not build it: see *Using the published image* in the [advanced guide](advanced-installation.md#using-the-published-image).

## 2. Open the setup assistant

Open **http://localhost:8080/setup** in a browser on the server.

It asks for your **access token**: open the file `local-secrets/operator.token` with any text editor and paste its content. Keep it, for example in a password manager: it is also your password for the operator page.

## 3. Follow the assistant

The assistant shows what is done and what is missing, and remembers your progress: you can close it and come back at any time, even after restarting the server.

1. **ISBE access.** Paste your network access URL. Stamp detects whether it is ISBE PRE or ISBE PRO and checks it against the network before saving it.
2. **Stamp wallet.** Already created. Nothing to do: it is never replaced.
3. **Authorisation of your organisation.** Enter your entity's DID and the account (address) of the person who manages it, and click **Prepare the authorisation**. Send them the file the assistant gives you, with [this page](authorise-stamp.md). They sign it with their own key, on their own computer, and send you back a line that starts with `0x`. Paste it and click **Send to the network**. Your organisation's key never goes into Stamp.
4. **Permission and funds.**
   - **Permission to register:** none is needed. The active Service DID from step 3 is what authorises Stamp ([why](authorise-stamp.md#permission-to-register-evidence)).
   - **Funds:** Stamp needs a little balance for network fees. Request it for Stamp's address in the ISBE portal's faucet, if your network allows it, or let the assistant prepare a transfer from your organisation's account, which is signed the same way as the authorisation.
5. **Activation.** When everything is correct, Stamp turns itself on. Until then, it does not register any document.

## 4. Register your first document

1. Open **http://localhost:8080** and sign in with your access token.
2. Drag a PDF onto the page.
3. In a few seconds the document appears as **registered**. When the stamped copy is registered too, you can download it: it carries a stamp with a QR code that anyone can scan to verify the document.

That's it: Stamp is working.

## Keep it safe

- **Back up the `local-secrets` folder.** It holds the Stamp key and your access token. Keep it private.
- **The operator page (port 8080) is private.** It only listens on the server itself. Never publish it on the internet; use it from the server, your internal network, a VPN or an SSH tunnel.

## Everyday use

| To… | Do this |
|---|---|
| Stop Stamp | `docker compose stop` |
| Start it again | `docker compose up -d` |
| See what is missing or check its state | **http://localhost:8080/setup** |
| Retry a failed registration | In the operator page, **Retry registration** in the document's menu |
| Add balance when documents fail with "insufficient funds" | **http://localhost:8080/setup**, step 4, then **Retry registration** |
| Choose where the stamp goes, add your logo and preview it | **http://localhost:8080/settings**, *Stamp and publication* |
| Let third parties download a document | In the operator page, **Publish original** or **Publish stamped** in the document's menu (every document is private until you do) |
| Declare Stamp's public HTTPS address | **http://localhost:8080/settings**, *Stamp and publication* › *Public address* |

## Going live, settings and troubleshooting

Production mode, publishing the verification endpoint over HTTPS, optional settings, backups of the data, replacing the key and troubleshooting are in the **[advanced guide](advanced-installation.md)**.

For anything else, contact ISBE support with the output of `docker compose logs stamp`. It never contains your keys, your token or your access URL.
