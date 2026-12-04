# Development settings

For Stamp's developers, not for entities installing it: the client documentation never mentions these settings. A client on ISBE PRE or PRO only gives the RPC URL; Stamp recognises the network by its chain id and takes everything else from the release (`src/infrastructure/config/isbe-networks.ts`).

To run Stamp against any other network (a local node, the ISBE development network), set these in `.env` and start it with the development override, which is the only one that passes them to the container:

```bash
docker compose -f docker-compose.yml -f docker-compose.dev.yml up -d --build
```


| Setting | What it does |
|---|---|
| `EVIDENCE_CONTRACT_ADDRESS` | Evidence registry (EvidenceRegistry proxy). Required on a network that is not ISBE PRE or PRO: without it the setup assistant refuses the RPC URL. It also wins over the network's registry on PRE and PRO |
| `VERIFICATION_BASE_URL` | Verification portal the stamp's QR points to (`<portal>/<hash>`). Without it: the network's on PRE and PRO, production's (`https://verifier.portal.redisbe.com`) on any other |
| `DID_NETWORK` | Network of the entity's DID: `uc`, `uc-pre` or `uc-dev`. Without it: the network's on PRE and PRO. On the ISBE development network, where entity DID documents can lack `id`, set `DID_NETWORK=uc-dev` |
| `CHAIN_ID` | Expected chain id, as for clients |

An RPC on the same machine as Docker is `http://host.docker.internal:<port>` from the container (the override maps it on Linux too). The override also has the `sign-key-proof` service (pending key binding proof, see CONTRIBUTING).

A local node may serve PRE's chain id, 11073: without these variables Stamp takes it for PRE. Notes on a specific local network (addresses, test accounts) belong in `local-notes/`, which git ignores, never in the repository.

## Changing a network's values

The registry address, the verification portal and the DID network of PRE and PRO live in `src/infrastructure/config/isbe-networks.ts`. A change there (for example a new registry proxy) needs a new release: installations keep their saved access, and the network's registry wins over it on their next check.
