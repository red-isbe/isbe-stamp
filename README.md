# ISBE Stamp

Register proof that your documents existed, on the ISBE network, without your documents ever leaving your organisation.

Stamp runs on your own server. For each PDF you give it, it:

1. calculates the document's fingerprint (a SHA-256 hash);
2. registers that fingerprint on the ISBE network, in the name of your entity;
3. returns a copy of the PDF with a stamp and a QR code, so anyone can check when it was registered and that it has not changed since.

> **Only fingerprints reach the network. Your documents stay with you.**

This is a technical **evidence registration** (proof of existence): the date is the one of the network block. It is not a qualified electronic timestamp under eIDAS.

## Get started

```bash
docker compose up -d
```

Then open **http://localhost:8080/setup**: a setup assistant takes you through the rest. Step by step in the **[installation guide](docs/installation.md)**, about 15 minutes. To run PRE and PRO on the same host, see **[PRE and PRO side by side](docs/pre-pro.md)**.

You need a server with Docker, a network access URL from the ISBE portal, and the person who manages your entity's DID, to authorise Stamp by signing one operation with their own key.

## Using it

### Operator page

Open **http://localhost:8080** on the server and sign in with your access token. The first time it opens the setup assistant; once configured it opens on **Register document**. The interface is in Spanish and English (selector at the bottom of the sidebar). From the sidebar you can:

- **Register document**: drop a PDF; Stamp checks it first (exact SHA-256, whether your entity already registered it, other entities, signatures, a previous ISBE stamp) and only then registers it;
- **Registered documents**: every document with its state, entity, date and transaction; download the original or the stamped copy, publish or unpublish each file, retry a failed registration;
- **Verify evidence**: by file or by hash, every entity that registered it (several entities may register the same document), and the original a stamped copy derives from;
- **Settings**: the ISBE connection as a connector with each check on its own, the identity it signs with, the registration permission, the stamp and publication.

### The stamp

The stamped copy is your original PDF plus a stamp on the last page with the registration date, the transaction and a QR code to the public verification page. It is added without touching the original content, so existing signatures remain valid. The stamp never covers text: it goes in the nearest free space, or on a new last page if there is none.

| Your PDF | What Stamp does |
|---|---|
| Not signed | Registers it and stamps it |
| Signed, not certified or locked | Registers it and stamps it. Signatures stay valid, although some readers note that something was added after signing |
| Certified so that it cannot be changed at all (DocMDP 1) | Registers it only; it is not stamped |
| Certified allowing form filling and signing only (DocMDP 2) | Registers it only: an annotation would break the certification |
| Certified allowing annotations (DocMDP 3) | Registers it and stamps it as an annotation |
| Signed and locked against changes («lock document after signing» in Acrobat) | Registers it only; it is not stamped |
| Signed and locked allowing form filling and signing only | Registers it only: an annotation would break the lock |
| Signed and locked allowing annotations | Registers it and stamps it as an annotation |
| Already carrying an ISBE stamp | Asks first: register it as it is, or add another stamp |
| Your entity's own stamped copy, already registered | Reuses its record; it is not stamped again |

You choose where the stamp goes and can add your logo: see [Configuration in .env](docs/advanced-installation.md#configuration-in-env).

### Verification

Anyone can verify a document by scanning its QR code, which leads to ISBE's verification portal: [verifier.portal.redisbe.com](https://verifier.portal.redisbe.com) on PRO, [verifier.pre.portal.redisbe.com](https://verifier.pre.portal.redisbe.com) on PRE. Your instance answers on its public endpoint (`GET /evidence/{hash}`), which only gives the registration facts: transaction, block, date, your entity's DID and the key that signed. Never the file name or any other detail.

### API

Your own systems can register documents through the same API the operator page uses, with your access token:

```bash
curl -X POST "http://localhost:8080/operator/evidence?fileName=contract.pdf" \
  -H "Authorization: Bearer <access token>" -H "Content-Type: application/pdf" \
  --data-binary @contract.pdf
```

| Method and path | Description |
|---|---|
| `POST /operator/evidence?fileName=…&stampMode=…` | Registers a PDF. `201` if new, `200` if it was already registered, `409 prior-stamp-detected` if it already carries an ISBE stamp: send it again with `stampMode=keep-existing` or `add-another` |
| `POST /operator/evidence/inspect` | Checks a PDF without registering it: hash, your entity's record, other entities, signatures, previous stamps |
| `GET /operator/verify/{hash}?page=&pageLength=` · `POST /operator/verify` | Every entity's record of a hash (or of the exact bytes posted), paged, with the original of a stamped copy |
| `GET /operator/evidence?limit=&offset=` | Lists your documents, newest first |
| `GET /operator/evidence/{hash}` | A document's full record (by original or stamped hash) |
| `GET /operator/evidence/{hash}/pdf` | Downloads the original or the stamped PDF (the stamped one once it is registered) |
| `POST /operator/evidence/{hash}/retry` | Retries a failed registration |
| `PUT /operator/evidence/{hash}/publication` | `{ "published": true \| false }`: publishes or unpublishes that file (original or stamped, each on its own) on the public endpoint. The on-chain evidence is never affected |
| `GET /operator/publications` | The files you published, with their public links |
| `/operator/settings/…` | The settings page's API: stamp position and logo, preview, public address ([settings](docs/advanced-installation.md#the-settings-page)) |
| `GET /setup/api/status` | Setup state: what is done and what is missing ([setup API](docs/advanced-installation.md#the-setup-api)) |
| `GET /evidence/{hash}` | Public, on port `8081`: the registration facts of a document, and `documentUrl` only if you published that file |
| `GET /evidence/{hash}/pdf` | Public, on port `8081`: a file you published; `404` for any other |
| `GET /health` | Stamp status |

## Security

- **Your documents never leave your server.** Only fingerprints are registered. A document can be downloaded from outside only if you publish it, one file at a time, and you can withdraw it at any moment. Its URL is never written on-chain.
- **Stamp acts for your entity, with limited permission.** It signs as a Service DID of your entity, which can only register evidence. It cannot change your DID or act as your entity in anything else, and your DID administrator can deactivate it at any time. Your entity's own key never goes into Stamp.
- **Everything is traceable.** Each registration on the network records your entity's DID, Stamp's Service DID, the key that signed it and the block.
- **Nothing is registered before the setup is complete.** Stamp checks the network, its Service DID, your entity's permission and its balance first; until then, uploads are refused.
- **It never changes identity on its own.** Stamp finds its Service DID by its key the first time and remembers it; another one is only used if you set it.
- **Secrets stay out of sight.** The Stamp key, its password and your access token are files in `local-secrets`, never in `.env`, created by Stamp and never replaced. The access URL and the token never appear in the logs.
- **The operator page is private.** It only listens on the server itself; never publish it on the internet. The public endpoint is published over HTTPS ([going live](docs/advanced-installation.md#go-live)).
- **Production mode** runs the container read-only, without privileges and with log rotation.

## Support

Contact ISBE support. Include the output of `docker compose logs stamp`: it never contains your keys, your token or your access URL.

## For developers

See [CONTRIBUTING.md](CONTRIBUTING.md).

## License

[Apache License 2.0](LICENSE).
