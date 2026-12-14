# Deploying Najm HR — 6 vCPU / 12 GB

## Start it

```bash
cp .env.docker.example .env
# change every CHANGE_ME in .env, then:
docker compose up -d --build
docker compose logs -f api
```

`docker compose up` brings up Mongo, waits until it answers, runs the
seeder once, and only then starts the API. The API is on
`http://localhost:7000`, Mongo on `127.0.0.1:27018`.

## How the box is divided

|        | cores | memory | why                                        |
|--------|-------|--------|--------------------------------------------|
| api    | 4.0   | 5.0 GB | four pm2 workers, 768 MB heap each          |
| mongo  | 1.5   | 4.5 GB | 3 GB of that the WiredTiger cache           |
| spare  | 0.5   | 2.5 GB | kernel and page cache                       |

**The spare is deliberate.** Mongo reads through the operating system's
page cache; a host with every byte handed to containers has none, and the
database gets slower under load that used to be fine.

**Four workers, not six.** `instances: 'max'` would start six Node
processes that fight MongoDB for the same six cores. A database losing a
scheduling race looks exactly like a slow API, which tempts you to add
more workers and make it worse.

At a thousand users almost nothing here is CPU-bound — it is waiting on
Mongo, which a single Node process already does thousands of at a time.
Four is for rolling restarts and for surviving a crash, not for throughput.

## Connections

Each worker keeps its own pool, so the pool size is multiplied by four.
At Mongoose's default of 100 that would be 400 sockets; it is set to 20
(`MONGO_MAX_POOL`), so 80. A thousand *users* is not a thousand at once —
the busy minute is the morning punch-in.

## Mongo

- On host port **27018**, bound to `127.0.0.1`. An open 27017 is what
  scanners look for. Reach it from your machine over ssh:
  `ssh -L 27018:127.0.0.1:27018 user@server`
- Two accounts: a root one you keep for maintenance, and `najm_app` with
  `readWrite` on `najm_hr` only — that is what the API connects as, so
  leaked API credentials do not mean a leaked server.
- The app user is created by `docker/mongo-init.js`, which runs **only**
  when the data volume is first made. Changing the password later:
  ```bash
  docker compose exec mongo mongosh -u "$MONGO_ROOT_USERNAME" -p --authenticationDatabase admin \
    --eval 'db.getSiblingDB("najm_hr").changeUserPassword("najm_app","NEW")'
  ```

## The seeder

`scripts/docker-seed.js` runs on every `up` and **looks before it writes**:
a database that already has users is left alone. That check matters — the
seed includes demo staff with known passwords, and silently restoring
those over a live system would hand out working logins.

| variable | effect |
|---|---|
| `SEED_ON_BOOT=false` | skip it |
| `SEED_FORCE=true` | seed over what is there |
| `SEED_FRESH=true` | **drop everything first** |

Seed by hand: `docker compose run --rm seed`

## Deploying a new version

```bash
docker compose up -d --build api
```

Workers are replaced one at a time. A worker signals `ready` only once
its port is open *and* Mongo is connected, so a reload never routes a
request into a worker that cannot serve it; the one being replaced stops
accepting, finishes what it is holding, and exits. Requests in flight are
not dropped.

```bash
docker compose exec api pm2 reload najm-hr-api   # restart without a rebuild
docker compose exec api pm2 status
docker compose exec api pm2 monit
```

## Behind nginx

Set `TRUST_PROXY=1` so `req.ip` is the caller and not the proxy —
otherwise every audit line records nginx's address. Leave it **unset**
when nothing is in front: trusting `X-Forwarded-For` with no proxy lets a
caller choose their own address. Keep nginx's idle timeout under 65s
(Node's `keepAliveTimeout`), or you get 502s nobody can reproduce.

## Backups

Not configured — you asked to skip it. When you want it:

```bash
docker compose exec mongo mongodump --username "$MONGO_ROOT_USERNAME" \
  --password "$MONGO_ROOT_PASSWORD" --authenticationDatabase admin \
  --db najm_hr --archive=/data/db/backup-$(date +%F).gz --gzip
```

## Worth watching

- **Uploads** live on the `uploads` volume, not in the image, so a
  rebuild keeps them. They are not backed up by the command above. This
  stops growing once BunnyCDN is switched on.
- **The audit log** expires after two years, and MongoDB does the
  deleting itself — there is no job to schedule. Change it with
  `AUDIT_RETENTION_DAYS`; `0` keeps everything for ever. On a database
  that already exists the index must be modified rather than rebuilt,
  so run it once:
  ```bash
  docker compose exec api node scripts/set-audit-retention.js --dry   # what it would delete
  docker compose exec api node scripts/set-audit-retention.js
  ```
  A fresh database needs neither — the schema carries the expiry and it
  is built on first connect. **Once a row expires it is gone**, with no
  copy anywhere, so set the retention before the trail is two years old.
- **`JWT_SECRET`** signs every token. Changing it signs everyone out,
  which is also how you revoke every token at once.
