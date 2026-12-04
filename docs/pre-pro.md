# Running PRE and PRO side by side

One image, two instances. Each instance has its own project name, data volume, secrets
folder, host ports and network, so starting PRE never touches PRO's data or configuration.

| | PRE | PRO |
|---|---|---|
| Environment file | `deploy/pre.env` | `deploy/pro.env` |
| Compose project (containers, network) | `isbe-stamp-pre` | `isbe-stamp-pro` |
| Data volume (SQLite record, PDFs, setup) | `isbe-stamp-pre_evidence-data` | `isbe-stamp-pro_evidence-data` |
| Secrets (key, password, operator token) | `./local-secrets-pre` | `./local-secrets-pro` |
| Operator / public ports (example) | `8180` / `8181` | `8080` / `8081` |
| `CHAIN_ID` | `11073` | `33073` |

## Start

```bash
cp deploy/pre.env.example deploy/pre.env   # CHAIN_ID is already set; RPC_URL is optional
cp deploy/pro.env.example deploy/pro.env
docker compose -p isbe-stamp-pre --env-file deploy/pre.env up -d
docker compose -p isbe-stamp-pro --env-file deploy/pro.env -f docker-compose.yml -f docker-compose.prod.yml up -d
```

Then run the setup assistant of each one: `http://localhost:8180/setup` (PRE) and
`http://localhost:8080/setup` (PRO). Every command for an instance (`logs`, `down`, `restart`)
takes the same `-p` and `--env-file`. `-p` is redundant with `COMPOSE_PROJECT_NAME` in the file;
it is there so a forgotten `--env-file` never falls back to the default project.

## What keeps them apart

- **Project name.** It prefixes containers, network and the named volume. Two instances
  with the same project name would share the volume: never reuse one.
- **`CHAIN_ID`.** With it set, an instance refuses an RPC URL of the other network (the
  setup shows «Red y chain id» in error). Set it in both files.
- **Secrets folder.** Each instance creates its own key and token on its first start. The
  same blockchain account may be used in both networks, but DIDs, Service DIDs,
  `HASH_TIMESTAMP_ROLE` (role mode) and the evidence records are per network and are never assumed
  equivalent: each instance goes through its own setup.
- **Remembered Service DID.** `service-did.json` (in the data volume) is keyed by chain id,
  registry and key, so it cannot leak from one network to the other even in a shared volume.
- **Ports.** The operator page listens on `127.0.0.1` only, in both instances.

## Existing single-instance installations

An installation started with plain `docker compose up -d` uses the project
`isbe-stamp` and the volume `isbe-stamp_evidence-data`. Switching it to
`isbe-stamp-pre` (or `-pro`) would start with an **empty** volume. Either keep
`COMPOSE_PROJECT_NAME=isbe-stamp` in its environment file, or copy the volume
first (stop the instance, then `docker run --rm -v isbe-stamp_evidence-data:/from
-v isbe-stamp-pre_evidence-data:/to alpine cp -a /from/. /to/`). The secrets folder must be
the one that instance already used (`./local-secrets`).
