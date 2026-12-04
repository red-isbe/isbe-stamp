# Contributing

Technical notes for developers of Stamp. To install and use it, see the [installation guide](docs/installation.md).

## Development

Requires Node 24 or later (`.nvmrc`). `poppler-utils` is optional: when installed, the stamp tests also validate every result with it, as an independent PDF parser.

```bash
npm install
```

```bash
npm run typecheck
```

```bash
npm test
```

The chain adapter's e2e tests run only when a network is configured. They need a keystore whose key is the current key of an active Service DID of an entity (no role needed); the discovery tests also need the registry's address index (`serviceDidOf`):

```bash
E2E_V2_RPC_URL=http://127.0.0.1:8545 E2E_V2_CONTRACT=0x... E2E_V2_SERVICE_DID=did:isbe:svc:... E2E_V2_KEYSTORE=local-secrets/stamp.keystore.json E2E_V2_KEYSTORE_PASSWORD_FILE=local-secrets/keystore.password npx vitest run test/e2e
```

**Secret scanning.** `gitleaks` checks every commit (enable the hook once with `npm run hooks:install`) and CI scans the whole history on every push. By hand: `npm run secrets:scan`.

**Terminology.** Code, texts and stamp say "evidence registration" or *proof of existence*, never "timestamp" on its own, so it is not confused with a qualified eIDAS timestamp. A test checks the UI texts.

## Architecture

Hexagonal. The domain and the use cases know nothing about ethers, the PDF format or the database; everything chain-specific lives in the `EvidenceLedger` adapter.

```
src/
  domain/                 Pure rules: hash, registration and stamp lifecycle, DocMDP policy
  application/            Use cases (register, retry pending, retry failed) and their ports
  infrastructure/
    ledger/               EvidenceRegistry adapter, Service DID discovery, signer, gated ledger
    pdf/                  DocMDP and signature-lock inspector, incremental stamp, page occupancy analysis
    persistence/          SQLite (node:sqlite), PDF store, Service DID selection and setup state under /data
    setup/                setup assistant: Stamp secrets, checks, transactions signed by the organisation
    identity/             did:isbe and did:isbe:svc forms, key binding proof (pending registry change)
    config/, crypto/, concurrency/
  interfaces/http/        Fastify: public server and operator server with /setup (separate ports)
  main.ts                 Composition root
  sign-key-proof.ts       Offline CLI: Stamp key's consent to its Service DID (pending registry change)
public/                   Operator page and setup assistant (plain HTML + JS, strict CSP; Spanish source texts, English in i18n-en*.js)
scripts/setup.mjs         Optional CLI: Stamp key and access token (Stamp creates them by itself)
test/                     unit/, integration/, contract/ (SQLite and in-memory), e2e/
```

## Chain

The evidence registry is an `EvidenceRegistry` use-case proxy (its own proxy, resolved by configuration id through the ISBE resolver). It has two independent authorisations, and keeps their records apart (an account is never reported as a DID):

- **Service DID** (default, `REGISTRATION_MODE=service-did`): `registerEvidence(serviceDid, hash, parentHash)` → `(did, record, alreadyRegistered)`. The Service DID must be active in the Service DID Registry (`0x…15BE`) and its current key must be the signer; the evidence is attributed to its controller, the entity DID. No role is needed. A duplicate (hash, DID) returns the existing record. Reads: `getEvidenceRecord(hash, did)`, `existsEvidence`, `getEvidenceRecordsCount`, `getEvidenceRecords`. `event EvidenceRegistered(hash, did, signer, serviceDid, parentHash, blockNumber, timestamp)`, once per (hash, DID).
- **Role** (`REGISTRATION_MODE=role`): `registerEvidenceWithRole(hash, parentHash)` → `(record, alreadyRegistered)`. The sender must hold `HASH_TIMESTAMP_ROLE` granted to its address (`grantRole`) in that same proxy; a role in the HashTimestamp v1 proxy or on a DID does not count. The evidence is attributed to the account, with no DID. Reads: `getEvidenceRecordByAccount(hash, account)`, `existsEvidenceByAccount`, `getAccountEvidenceRecordsCount`, `getAccountEvidenceRecords`. `event EvidenceRegisteredByAccount(hash, account, parentHash, blockNumber, timestamp)`, once per (hash, account).
- A `parentHash` must have been registered by the same identity (same DID, or same account).
- Errors: `ServiceDidNotActive(serviceDid)`, `SignerNotServiceKey(serviceDid, signer)`, `ParentNotRegistered(parentHash, did)`, `ParentNotRegisteredByAccount(parentHash, account)`, `AccountHasNoRole(account, role)`, `IsPaused()`; `EntityNotRegistered(did)` only on registries deployed before the dual authorisation.
- The reader lists the DID records first and then the account records, as one paged list; on a registry without the account functions it shows only DID records.

**Setup.** Stamp always starts: with no chain settings it serves `/setup`, the setup assistant (`SetupWizard`), and refuses uploads and retries (`503 setup-incomplete`) through a `GatedLedger`. It creates the keystore and the operator token when they are missing (`stamp-secrets.ts`, `wx`: never overwritten). The assistant keeps its state in `DATA_DIR/setup.json`; `.env` values override it and cannot be changed from the UI. It registers the Service DID with the registry's current `registerServiceDid(controllerDid, publicKey, ellipticType, labelHash, expiresAt)`, built as an unsigned legacy transaction from the controller's account and simulated with `eth_estimateGas`; the controller signs it outside Stamp (`did-gen sign-tx`), the assistant checks it field by field against the prepared one (`verifySignedTransaction`), stores its hash and raw bytes before broadcasting it through the RPC, and follows it to its receipt (resending the same bytes if a node drops it). Stamp funding works the same way. Readiness is a balance of at least one document (two registrations): the active Service DID authorises Stamp, so no role is checked. Only then does `connectLedger` (below) run and the gate open; while closed, the retry job re-runs the checks instead. In role mode there is no Service DID step: readiness is `hasRole(HASH_TIMESTAMP_ROLE, stampAccount)` on the evidence registry plus the balance, then `connectAccountLedger` dry-runs `registerEvidenceWithRole`. Documents keep who they are attributed to in `issuer_did` or `issuer_account`, never both.

**Startup.** Stamp reads the chain ID from the node (and compares it with `CHAIN_ID` when set), checks there is code at the registry address, chooses the Service DID, checks in the Service DID Registry that it is active and that its key is the keystore's, and dry-runs `registerEvidence`: the contract returns the entity DID (or the reason it refuses), and Stamp reads the full `did:isbe:…` from the `id` of that DID's document in the registry (`0x…15BE`). Before every submission the dry run confirms the Service DID still resolves to the same entity; the DID and Service DID in the emitted event are checked again. Requests go one at a time (no JSON-RPC batches). The RPC URL may carry an access key, so it is masked in every log line and errors keep only ethers' `shortMessage`.

**Choosing the Service DID** (`chooseServiceDid`), never switching identity silently: `SERVICE_DID` if set; else the selection remembered in `DATA_DIR/service-did.json` for this chain ID, registry and key; else discovery through the registry's address index (contracts PR #73): the key's only active Service DID in `serviceDidsOf`, which `serviceDidOf` must also resolve to. Several active ones, none, or a registry without the index stop Stamp; `/setup` lists them to choose one, which is passed as the override. The choice is remembered only after the full validation above.

**Service DID key proof (pending registry change).** A future registry will also require the Stamp key's consent to be bound, an EIP-712 `ServiceKeyBinding` signature; it is not deployed on the ISBE networks and the setup assistant does not use it yet. `dist/sign-key-proof.js` (service `sign-key-proof` in `docker-compose.dev.yml`, offline) signs the proof context of the Service DID API after recomputing its digest with fixed types, and only for Stamp's own key and the `0x…15BE` registry.

## Registration flow

1. A file already processed returns the stored record (`already-processed`).
2. Signature inspection decides the stamp policy from the strictest permission among the DocMDP certification and the locks of signed fields (`/Lock` `/P`, or a FieldMDP reference with `/P`, ISO 32000-2 §12.7.5.5): P=1 and P=2 register the hash only (ISO 32000 only allows annotations at P=3, although the spec stamps P=2), P=3 stamps as an annotation and never appends a page. A lock without `/P` only covers form fields and does not stop the stamp.
3. The original hash is registered. Before sending, the chain is asked whether this entity already registered it; if so, block, date and transaction are reused. If the node does not answer, the registration stays `draft` for the retry job: nothing was sent, so no duplicate.
4. Every state change is persisted, including the transaction hash before its outcome is known.
5. States: `pending` if not included within the timeout, `failed` if it reverts or cannot be sent, `registered` with block and block time.
6. With a confirmed original, the PDF is stamped as an incremental update and the stamped hash is registered with `parentHash` = original hash. The stamped PDF is handed out only once its own registration is confirmed.
7. Each document stores the DID it is attributed to and each registration the signer address. If Stamp's Service DID changes to one of another entity, documents already sent for the previous one are marked `failed` without sending anything.
8. Retries: a job checks `draft` and `pending` registrations every `RETRY_INTERVAL_MS`; resubmissions back off exponentially up to `RETRY_BACKOFF_MAX_MS`, and after `MAX_SUBMISSION_ATTEMPTS` the registration is `failed`. A failed registration is never retried automatically.

**Explicit nonce per key.** Each transaction is sent with a fixed nonce stored in the record. A resubmission reuses it with fees at least 12.5 % higher, so it replaces the stuck transaction: a registration never has two transactions that could both be mined. Uploads and retries go through a serial queue because they share one key.

## Stamp

- A `/Stamp` annotation with its own appearance (fixed text, vector QR to `<VERIFICATION_BASE_URL>/<original hash>`, optional logo), added in an incremental update: the original bytes stay as a prefix, so signatures keep verifying.
- Only the last page's `/Annots` is rewritten; the library's page helpers are not used, because they rewrite `/Contents` and `/Resources`, which DocMDP forbids. A regression test covers it.
- `page-occupancy.ts` interprets the last page's content stream to find painted areas (text, paths, images, XObjects, annotation rects); `stamp-placement.ts` picks the free area closest to `STAMP_POSITION`. What cannot be measured counts as occupied. A test rasterises the page with poppler and checks that no original pixel changes.
- No room: a final page is appended, except on certified PDFs (only the hash is registered). The page's `/Rotate` is not taken into account.

## Configuration reference

`.env.example` lists what operators set. Everything Stamp reads, validated at startup (it does not start and lists every error if something is wrong):

| Variable | Default | Description |
|---|---|---|
| `EVIDENCE_CONTRACT_ADDRESS` | ISBE network's | Evidence registry. Development only: on PRE and PRO it comes from `isbe-networks.ts`; required on any other network ([development.md](docs/development.md)) |
| `RPC_URL` | — | JSON-RPC URL. Optional: otherwise entered in `/setup` |
| `KEYSTORE_PATH`, `KEYSTORE_PASSWORD_FILE` | `/secrets/stamp.keystore.json`, `/secrets/keystore.password` | Encrypted keystore and its password file, created on the first start (compose mounts `local-secrets` at `/secrets`) |
| `SERVICE_DID` | — | Override of the Service DID: `did:isbe:svc:<network>:z…:<nonce>` or bytes32. Without it, remembered or discovered |
| `CHAIN_ID` | — | Expected chain ID; Stamp refuses to start on another |
| `DID_NETWORK` | ISBE network's | `uc`, `uc-pre` or `uc-dev`, for DID documents without `id`. Development only |
| `OPERATOR_TOKEN_FILE` | — | File with the operator token, created on the first start when missing. `OPERATOR_TOKEN` directly, for development only |
| `STAMP_POSITION` | `bottom-left` | Preferred stamp position |
| `STAMP_LOGO_FILE` | — | Logo for the stamp (PNG or JPEG, max. 512 KB), validated at startup |
| `EXPLORER_TX_URL` | — | Explorer URL with `{tx}` |
| `VERIFICATION_BASE_URL` | ISBE network's, else `https://verifier.portal.redisbe.com` | Base URL in the stamp's QR. Development only |
| `LOG_LEVEL` | `info` | `fatal`, `error`, `warn`, `info`, `debug`, `trace`, `silent` |
| `INCLUSION_TIMEOUT_MS` | `60000` | Wait for inclusion before `pending` |
| `MAX_SUBMISSION_ATTEMPTS` | `5` | Submissions before `failed` |
| `RETRY_INTERVAL_MS`, `RETRY_BACKOFF_MAX_MS` | `60000`, `1800000` | Retry job period and backoff cap |
| `MAX_UPLOAD_BYTES` | `52428800` | Maximum PDF size |
| `HOST`, `OPERATOR_PORT`, `PUBLIC_PORT` | `0.0.0.0`, `8080`, `8081` | Listen address and ports |
| `DATA_DIR` | `/data` | Local record (`evidence.db`), PDFs, the remembered Service DID (`service-did.json`) and the setup state (`setup.json`) |

Until the setup is complete, uploads and retries answer `503 setup-incomplete` and the ledger refuses every call: nothing is ever recorded without a chain behind it. The local record is migrated at startup; a record with a newer schema than Stamp is refused.

## Dependency overrides

`package.json` `overrides` holds temporary fixes for vulnerable dependencies that their parent package pins to an exact version, so neither `npm update` nor Dependabot can move them. Each override is limited to the parent that pins it, and is removed as soon as that parent ships the fix.

| Override | Why | Remove when |
|---|---|---|
| `ethers` › `ws` `^8.23.1` | `ethers` 6.17.0 (latest, and `next` 6.16.0) pins `ws` 8.21.0, affected by a high-severity memory-exhaustion DoS (fixed in `ws` 8.23.0; Dependabot alert #9). Stamp uses `ethers` over HTTP only and never opens a WebSocket, but `ws` ships in the image and its SBOM. | An `ethers` release depends on `ws` >= 8.23.0: delete the override, run `npm install`, and check `npm ls ws` and `npm audit`. |

## Releasing

Entities install from a release, never from the repository (docs/installation.md). To publish one:

1. In a pull request, set the version: `npm version <x.y.z> --no-git-tag-version`, and merge it into `main`.
2. Tag that commit of `main` and push the tag: `git tag v<x.y.z> && git push origin v<x.y.z>`.

The `Release` workflow (`.github/workflows/release.yml`):

- checks that the tag matches `package.json` and runs the typecheck and the tests;
- builds `isbe-stamp-<x.y.z>.zip` (`scripts/package-release.sh` decides what goes in it: what Docker Compose needs to build and run Stamp, and the client documentation; tests, CI and developer files stay out);
- scans the committed tree, the zip and the image with `scripts/check-release-artifacts.sh`: secrets (gitleaks), private or developer files, and traces of development networks;
- scans the image of each platform with Trivy (`scripts/scan-vulnerabilities.sh`) and stops on any HIGH or CRITICAL vulnerability that has a fix available, in the OS packages or in `node_modules`. It runs again in the publishing job on the very images it pushes;
- builds the image for `linux/amd64` and `linux/arm64` with an SBOM and provenance into an archive, and checks it before pushing anything (`scripts/check-provenance.sh`): both platforms have an SBOM and a provenance, the provenance names the repository and the commit, and it has no email address or other personal data. Buildx runs with `provenance-add-gha=false`, which keeps the GitHub event of the tag push (with the email of whoever pushed it) out of the provenance;
- pushes `ghcr.io/<owner>/isbe-stamp:<x.y.z>`, with OCI labels, the SBOM and the provenance, and checks the pushed image again;
- publishes the release with the zip, the image digest and the pull commands in its notes.

Each job gets only the `GITHUB_TOKEN` permissions it needs (`packages: write` to push the image, `contents: write` to publish the release). On a pull request that touches the release files, the same checks and the two-platform build run without publishing anything. Run the scan locally with:

```bash
scripts/package-release.sh "$(node -p "require('./package.json').version")" dist-release
```

```bash
docker build -t isbe-stamp:scan . && scripts/check-release-artifacts.sh dist-release/isbe-stamp-*.zip isbe-stamp:scan
```

```bash
scripts/scan-vulnerabilities.sh isbe-stamp:scan
```

### Reproducibility of the image

The runtime stage runs `apk upgrade --no-cache`, and does not ship npm, npx, corepack or yarn. The official `node:24-alpine` images are rebuilt only from time to time, and between rebuilds Alpine publishes security fixes for the packages they contain (busybox, OpenSSL, zlib…). Without the upgrade, the release would ship vulnerabilities that already have a fix, and the vulnerability gate would stop it.

The cost is reproducibility:

- **The same commit can give different images.** The base image (pinned by digest) and the npm dependencies (`package-lock.json`) are fixed, but `apk upgrade` installs the Alpine packages that are current when the image is built. Two builds of one commit, on different days, can contain different package versions and get different digests.
- **A release is identified by its digest, not by its commit.** Rebuilding a tag later does not give back the published image. To run exactly what was released, pull it by the digest in the release notes, never rebuild it. The SBOM published with the image lists the exact versions it contains, and the provenance records the base image and the build.
- **What is published is what was scanned.** The publishing job scans each platform's image and then pushes on the same builder, which reuses those cached layers, the upgraded one included.
- **An entity that builds from the zip** (`docker compose up -d`, without `docker-compose.image.yml`) gets the Alpine fixes current on its own build day. Its image is not identical to the published one, but it is at least as up to date.

Dependabot (`docker` ecosystem) proposes a new base digest whenever the official image is rebuilt. With a current base image, `apk upgrade` usually changes nothing, and the build is close to reproducible again. Keep the upgrade anyway: the vulnerability gate relies on it between base image rebuilds.

The first publication of the repository and of the image has manual steps for the organisation's administrators: [docs/publication.md](docs/publication.md).
