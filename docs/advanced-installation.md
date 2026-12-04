# Advanced guide

Technical details for whoever runs Stamp: configuration without the assistant, going live, backups, key replacement, the Service DID's lifecycle and troubleshooting. For a normal installation, the [installation guide](installation.md) is enough.

## What the setup assistant does

`docker compose up -d` starts two containers: `prepare-secrets`, which only gives the Stamp user (uid 1000) the `local-secrets` folder and exits, and Stamp. On its first start, Stamp creates in `local-secrets`, only if they do not exist, and never replacing them:

| File | Content |
|---|---|
| `stamp.keystore.json` | Stamp key, an encrypted JSON keystore (scrypt) |
| `keystore.password` | Its random password |
| `operator.token` | The access token for the operator page, the setup assistant and the API |

If only one of `stamp.keystore.json` and `keystore.password` exists, Stamp does not start: restore the other one, or remove both to get a new key.

The assistant (`/setup`, same token) keeps its progress in the data volume, in `setup.json`: the access settings, the transactions prepared for the organisation and what happened to them. Each step is idempotent:

1. **ISBE access.** It checks that the RPC answers and serves ISBE PRE or ISBE PRO (by its chain id, and the expected one if `CHAIN_ID` is set), that the ISBE governance contract is at `0x…15BE` with the Service DID lookup by key (`serviceDidsOf`), and that the evidence registry is an EvidenceRegistry. The RPC URL may carry an access key: it is masked in the logs and the page only shows its origin.
2. **Service DID.** It prepares the call `registerServiceDid(controllerDid, publicKey, secp256k1, labelHash, expiresAt)` to the Service DID Registry, from the controller's account, and simulates it (`eth_estimateGas`): an account that is not a controller of the DID, or a key already in use, is reported before anything is signed. The controller signs it with `did-gen sign-tx`, outside Stamp. The assistant checks that the signed transaction is exactly the prepared one (destination, data, value, nonce, chain, gas) and that it is signed by that account, stores its hash and the signed transaction **before** broadcasting it through the RPC, and follows it until it is confirmed, reverted or replaced. A node that drops it gets the same transaction again, never a new one. It never prepares a registration while the key already has an active Service DID, or while one is on its way.
3. **Discovery.** The Service DID is found by the Stamp key's address (`serviceDidsOf`). With several active ones, the assistant asks which one to sign as.
4. **Readiness.** Stamp's balance against the cost of one document (two registrations, estimated with the network's gas price). No role is needed: the active Service DID authorises Stamp.
5. **Activation.** The same validation as every start: the Service DID is active, its current key is Stamp's, and a dry run of `registerEvidence` resolves it to the entity. The chosen Service DID is then remembered in `service-did.json` for this network, registry and key, and Stamp starts registering. Until then, uploads and retries answer `503 setup-incomplete` and the retry job does not run.

On later starts Stamp repeats the checks by itself and starts registering if they pass. A node that is down for a while does not undo a completed setup.

### The setup API

Everything the page does is available to scripts, with the access token (`Authorization: Bearer …`). Every call answers the full status.

| Method and path | Body |
|---|---|
| `GET /setup/api/status` | — |
| `PUT /setup/api/access` | `{ rpcUrl }` |
| `POST /setup/api/registration` | `{ entityDid, controllerAddress, label?, validityDays? }` (0 days: never expires) |
| `POST /setup/api/registration/signed` | `{ signedTransaction }` |
| `DELETE /setup/api/registration` | Discards a registration not sent, or failed |
| `PUT /setup/api/service-did` | `{ serviceDid }`, when the key has several active ones |
| `POST /setup/api/funding` | `{ from, amount }` (tokens) |
| `POST /setup/api/funding/signed` | `{ signedTransaction }` |
| `DELETE /setup/api/funding` | — |

## The settings page

**http://localhost:8080/settings** (same access token) changes, without touching `.env` or restarting:

- **Stamp and publication**, in three parts:
  - **Visual stamp.** The stamp's position on the last page and your logo (PNG or JPEG, up to 512 KB), with a preview of a sample document stamped exactly as a real one. Changes apply to the next document. The text that explains what the evidence certifies is fixed and cannot be changed.
  - **Published documents.** The files you published and their public links, to withdraw them. Every document is private by default; publish the original or the stamped copy, each on its own, from the operator page. Only a file whose registration is confirmed can be published. The public endpoint answers a file that is not published exactly as one it does not have.
  - **Public address.** The public HTTPS address of Stamp, a check that it answers as this instance, and its declaration in the Service DID (below).

They are kept in the data volume (`settings.json`, and the logo as `stamp-logo.png` or `.jpg`). A value set in `.env` (`STAMP_POSITION`, `STAMP_LOGO_FILE`, `PUBLIC_BASE_URL`) still wins and is shown as fixed, so an installation configured that way keeps working as before.

### Declaring the public address in the Service DID

A verifier who finds one of your evidences on the network reads, in its `EvidenceRegistered` event, the Service DID that registered it. To reach your instance it reads that Service DID's document (`getServiceDocument`) and looks for the service of type `ISBEEvidenceRegistry`; then it asks `<serviceEndpoint>/evidence/<hash>`.

In *Public address*, once the address is saved, **Prepare the update** reads the current document and prepares `updateServiceDocument` with it, changing only that service's `serviceEndpoint` (or adding `{"id": "#isbe-stamp", "type": "ISBEEvidenceRegistry", "serviceEndpoint": "<address>"}`). Every other member stays as it is. It refuses a document it cannot change without losing something (not a JSON object, two `ISBEEvidenceRegistry` services…). As with the authorisation, the person who manages your DID signs it with `did-gen sign-tx` on their own computer, you paste the signed transaction, and the page sends it. Before sending, it checks that the signature is your controller's, that nothing changed, and that nobody changed the document on-chain in between.

Only the base address is declared, never the URL of a document. The document is public and stays in the chain history for good.

The same operations, for scripts:

| Method and path | Body |
|---|---|
| `GET /setup/api/service-document` | — : the Service DID, its document on-chain, the declared and the configured address |
| `POST /setup/api/service-document` | `{ controllerAddress? }` (default: the one entered in `/setup`) |
| `POST /setup/api/service-document/signed` | `{ signedTransaction }` |
| `DELETE /setup/api/service-document` | Discards an update not sent, or failed |
| `PUT /operator/settings/public-endpoint` | `{ url }` (empty: forget it) |
| `POST /operator/settings/public-endpoint/check` | — |
| `PUT /operator/settings/stamp` | `{ position }` |
| `PUT` / `DELETE /operator/settings/stamp/logo` | The image, as `image/png` or `image/jpeg` |
| `GET /operator/settings/stamp/preview?position=` | — : a sample PDF |

## Configuration in `.env`

Every setting is optional. A value set in `.env` is fixed: the assistant shows it and cannot change it. Copy `.env.example` to `.env`, set what you need, and restart with `docker compose up -d`.

| Setting | What it does |
|---|---|
| `RPC_URL` | Network access URL. Instead of entering it in the assistant |
| `CHAIN_ID` | The ISBE network's chain id (`11073` PRE, `33073` PRO). With it, Stamp refuses any other network, for example if `RPC_URL` is changed by mistake |
| `SERVICE_DID` | Stamp's Service DID. Usually not needed: Stamp finds it by its key and remembers it. Set it only when Stamp asks for it; it then replaces the remembered one |
| `REGISTRATION_MODE` | Usually chosen in the setup assistant (step 3, Authorisation) or the settings page; Service DID by default. Set it only to fix the method for this deployment, so the page cannot change it. `service-did`: Stamp signs as a Service DID of your entity and the evidence is attributed to the entity DID. `role`: no Service DID nor DID at all; HASH_TIMESTAMP_ROLE must be granted to Stamp's own account in the evidence registry, and the evidence is attributed to that account. Setting `SERVICE_DID` also fixes it to `service-did`; do not set `SERVICE_DID` with `role` |
| `STAMP_POSITION` | Usually chosen in the settings page. Where the stamp goes on the last page: `bottom-left` (default), `bottom-center`, `bottom-right`, `top-left`, `top-center` or `top-right`. If there is content there, the stamp moves to the nearest free space; it never covers your text |
| `STAMP_LOGO_FILE` | Usually uploaded in the settings page. Your logo in the stamp: copy the image (PNG or JPEG, up to 512 KB) to the `branding` folder and set `STAMP_LOGO_FILE=/branding/<file name>` |
| `PUBLIC_BASE_URL` | Usually entered in the settings page. The public HTTPS address of Stamp (your proxy in front of port `8081`) |
| `EXPLORER_TX_URL` | Links each transaction in the operator page to a block explorer, for example `https://explorer.example/tx/{tx}` |
| `OPERATOR_HTTP_PORT`, `PUBLIC_HTTP_PORT` | Ports on the server for the operator page (`8080`) and the public endpoint (`8081`) |
| `SECRETS_DIR` | Folder of the key and the token. Default: `./local-secrets` |
| `LOG_LEVEL` | How much Stamp logs: `info` (default), `debug`, `warn`, `error`… |

### ISBE networks

Stamp recognises ISBE PRE and PRO by the chain id its RPC serves, and takes from the release what belongs to each network: nothing of it is configured. A change of any of these values comes with a new release.

| | PRE | PRO |
|---|---|---|
| Chain id | `11073` | `33073` |
| Evidence registry | `0xD44c2BcE325c2165b675E2969c8a1046444b63E4` | `0xCf6eb311780F49BcD8A49c9d9AF17A1f79d9842B` |
| Verification portal (QR) | `https://verifier.pre.portal.redisbe.com` | `https://verifier.portal.redisbe.com` |
| DID network | `uc-pre` | `uc` |

To create the key and the token without starting Stamp, and see them in the terminal:

```bash
docker compose run --rm setup
```

## Go live

1. **Start it in production mode**, which locks the container down (read-only, no privileges, log rotation):

   ```bash
   docker compose -f docker-compose.yml -f docker-compose.prod.yml up -d --build
   ```

2. **Publish the verification endpoint over HTTPS.** Anyone verifying your documents reaches your instance on port `8081`. Put it behind your web server or load balancer with an HTTPS certificate, forwarding to `127.0.0.1:8081`. For example, with [Caddy](https://caddyserver.com), which obtains the certificate by itself:

   ```
   evidence.your-entity.example {
       reverse_proxy 127.0.0.1:8081
   }
   ```

3. **Declare that public address in Stamp's Service DID**, from the settings page ([how](#declaring-the-public-address-in-the-service-did)). **Check** checks that it answers as this instance, from Stamp itself; check it also from outside your network.

The operator page (port `8080`) must **never** be published on the internet.

The default `docker-compose.yml` publishes port `8081` on every interface of the server, in plain HTTP, so it can be tried on a network without a proxy. In production, the `docker-compose.prod.yml` overlay binds it to `127.0.0.1` only, so the only way in is your HTTPS proxy.

## Updates

Unzip the new release's `isbe-stamp-<version>.zip`, copy into its folder `local-secrets` and, if you have them, `.env`, `deploy/*.env` and your logo in `branding`, all from the old folder. Then, in the new folder:

```bash
docker compose up -d --build
```

Your record, documents, setup and key are kept.

With the published image (below), set `STAMP_IMAGE` in `.env` to the new release's image and run the same command you use to start Stamp: Docker pulls the new image and keeps the data volume.

## Using the published image

Each release also publishes a ready-made image for `linux/amd64` and `linux/arm64`, so the server does not build it. The release notes give its name with the version and with its digest:

```bash
docker pull ghcr.io/red-isbe/isbe-stamp:<version>
```

To run it instead of building one, add to `.env` (create it from `.env.example` if you do not have one) the image of your release, by version or, to be sure of exactly what runs, by digest:

```
STAMP_IMAGE=ghcr.io/red-isbe/isbe-stamp:<version>
# or: STAMP_IMAGE=ghcr.io/red-isbe/isbe-stamp@sha256:<digest from the release notes>
```

and start Stamp with `docker-compose.image.yml` after the other Compose files:

```bash
docker compose -f docker-compose.yml -f docker-compose.image.yml up -d
```

```bash
docker compose -f docker-compose.yml -f docker-compose.prod.yml -f docker-compose.image.yml up -d
```

Use the same files in every `docker compose` command (`stop`, `logs`, `run --rm setup`). The image carries an SBOM and build provenance; to see them:

```bash
docker buildx imagetools inspect ghcr.io/red-isbe/isbe-stamp:<version> --format '{{ json .SBOM }}'
```

```bash
docker buildx imagetools inspect ghcr.io/red-isbe/isbe-stamp:<version> --format '{{ json .Provenance }}'
```

## Backups

Back up these regularly:

- the `local-secrets` folder: the Stamp key and your access token;
- your `.env`, if you have one;
- Stamp's data volume: its record, the documents, the setup progress (`setup.json`), the Service DID it remembers (`service-did.json`) and the settings page's choices (`settings.json`, `stamp-logo.*`). Stop Stamp, copy it, and start it again:

```bash
docker compose stop
```

```bash
docker run --rm -v isbe-stamp_evidence-data:/data -v "$PWD":/backup alpine tar czf /backup/evidence-backup.tar.gz -C /data .
```

```bash
docker compose up -d
```

The volume is named after `COMPOSE_PROJECT_NAME` if you set it: `docker volume ls` shows it. Your evidence itself is on the ISBE network and is never lost, but this backup keeps your list of documents and their stamped copies.

## Lost access token

Delete the file `local-secrets/operator.token` and restart Stamp (`docker compose up -d --force-recreate`): it creates a new one.

## Replacing the Stamp key

For example, straight away if you think it was exposed:

1. Stop Stamp and move `local-secrets/stamp.keystore.json` and `local-secrets/keystore.password` to a safe place.
2. Start it again: it creates a new key, and `/setup` asks for a new authorisation, signed as the first one.
3. When the new Service DID is active, [deactivate the old one](#deactivate-stamp).

Everything registered with the old key stays valid.

## Manage Stamp's Service DID

These operations belong to your entity: the person who manages its DID asks the ISBE Service DID API for the unsigned transaction, signs it with `did-gen sign-tx` and sends it through the same API. They need `curl` and `jq`, the address of the Service DID API (given by ISBE) and:

```bash
export SVC_API="<Service DID API address>/api/v1"
export FROM="0x..."                         # your entity's controller address
export SERVICE_DID="did:isbe:svc:..."       # shown in /setup
```

After each request, sign and send:

```bash
did-gen sign-tx -k ./identity.keystore.json -f tx.json > tx.signed
curl -s -X POST "$SVC_API/transactions/send" -H 'content-type: application/json' -d "{\"signedRawTransaction\":\"$(cat tx.signed)\"}" -w '\n%{http_code}\n'
```

`200` means it is in a block; `206` that it is on its way: do not send it again.

### Extend the authorisation

Before it expires, for one more year:

```bash
jq -n --arg svc "$SERVICE_DID" --arg from "$FROM" --argjson expires "$(( $(date +%s) + 31536000 ))" \
  '{serviceDid: $svc, newExpiresAt: $expires, from: $from}' |
curl -s -X POST "$SVC_API/contract/updateExpiry" -H 'content-type: application/json' -d @- -o tx.json -w '%{http_code}\n'
```

If it expires, Stamp stops registering and `/setup` shows the Service DID as not active until you extend it.

### Publish the verification address

Normally done from the settings page ([how](#declaring-the-public-address-in-the-service-did)), which keeps the rest of the document. By hand, through the Service DID API:

```bash
jq -n --arg svc "$SERVICE_DID" --arg from "$FROM" --arg url "https://evidence.your-entity.example" \
  '{serviceDid: $svc, from: $from, service: [{id: "#isbe-stamp", type: "ISBEEvidenceRegistry", serviceEndpoint: $url}]}' |
curl -s -X POST "$SVC_API/contract/updateServiceDocument" -H 'content-type: application/json' -d @- -o tx.json -w '%{http_code}\n'
```

This document is public and stays in the chain history for good: put nothing personal or secret in it. Each update **replaces** the previous one entirely: by hand, start from the current one (`getServiceDocument`).

### Deactivate Stamp

When you stop using Stamp, or straight away if its key was exposed. **It cannot be undone.**

```bash
jq -n --arg svc "$SERVICE_DID" --arg from "$FROM" '{serviceDid: $svc, from: $from}' |
curl -s -X POST "$SVC_API/contract/deactivateServiceDid" -H 'content-type: application/json' -d @- -o tx.json -w '%{http_code}\n'
```

From that moment Stamp can no longer register. Everything it registered before stays valid. Stamp never moves to another Service DID by itself.

## Troubleshooting

`/setup` shows the state of every check and what is missing. If Stamp does not start at all, `docker compose logs stamp` says why.

| Message | What to do |
|---|---|
| `Only one of … stamp.keystore.json and … keystore.password exists` | Restore the missing file from your backup, or remove both to create a new key ([replacing the key](#replacing-the-stamp-key)) |
| `Unreadable setup state …` | The file `setup.json` in the data volume is damaged: restore it from a backup, or remove it to start the assistant again. Nothing on the network is lost |
| `Unreadable settings …` / `Unreadable stamp logo …` | `settings.json` or the logo in the data volume is damaged: restore it, or remove it to go back to the default stamp |
| `Unreadable Service DID selection` | The file `service-did.json` in the data volume is damaged: remove it, or set `SERVICE_DID` in `.env` |
| `RPC node unreachable` | Check the access URL: it must be the one from the ISBE portal, complete |
| `Esta URL no es de ISBE PRE ni de ISBE PRO` | The URL is not an ISBE access URL: use the one you created in the ISBE portal, complete |
| `El RPC sirve la red …, no la esperada …` | The URL points to another network: fix it, or `CHAIN_ID` |
| `… no es una cuenta controladora de …` | The account entered in step 3 is not a controller of your entity's DID |
| `… la clave de Stamp ya es la de un Service DID de otra entidad` | The key is taken: [replace it](#replacing-the-stamp-key) |
| `… usó el nonce … en otra transacción` | Your organisation's account sent another operation in between: prepare it again in `/setup` |
| `La clave de Stamp tiene N Service DIDs activos` | Choose the one it signs as in `/setup` |
| `… no está activo: caducó o se desactivó` | [Extend](#extend-the-authorisation) the Service DID, or register a new one |
| `Pide al equipo de ISBE que conceda HASH_TIMESTAMP_ROLE a la cuenta …` / `AccountHasNoRole` | Role mode only: Stamp's account has no permission in this evidence registry (or it was revoked): contact ISBE support |
| `EntityNotRegistered` | The evidence registry is an older version that still requires a role for the entity: contact ISBE support |

If documents stay **failed** with "insufficient funds", add balance in `/setup`, step 4, then choose **Retry registration** in each document's menu.
