#!/usr/bin/env bash
# Prints the MongoDB connection strings for this deployment, with the
# real passwords filled in from .env.
#
#   bash scripts/connection-string.sh
#
# The passwords exist nowhere but .env — not in the database, not in the
# image. Keep what this prints somewhere safe.
set -euo pipefail
cd "$(dirname "$0")/.."

[ -f .env ] || { echo "no .env here — run this from the deployment folder"; exit 1; }
set -a; . ./.env; set +a

DB="${MONGO_DB:-najm_hr}"
PORT="${MONGO_HOST_PORT:-27018}"
# The machine's own address, read locally. An "what is my ip" service
# would work too, but it means telling a third party where this server
# is every time somebody wants a connection string.
# `|| true` matters: under `set -euo pipefail` a hostname that does not
# take -I would fail the pipeline and kill the script here, printing
# nothing at all and looking like the script itself is broken.
IP="$(hostname -I 2>/dev/null | awk '{print $1}' || true)"
[ -n "$IP" ] || IP="YOUR.SERVER.IP"

cat <<TXT

  database   $DB
  app user   $MONGO_APP_USERNAME
  root user  $MONGO_ROOT_USERNAME
  host port  $PORT  (bound to 127.0.0.1 — not reachable from outside)

─── the API uses this one; compose sets it for you ───────────────────

  mongodb://$MONGO_APP_USERNAME:$MONGO_APP_PASSWORD@mongo:27017/$DB?authSource=$DB

─── on THIS server (mongosh, scripts) ────────────────────────────────

  mongodb://$MONGO_APP_USERNAME:$MONGO_APP_PASSWORD@127.0.0.1:$PORT/$DB?authSource=$DB

─── from YOUR LAPTOP — open the tunnel FIRST, in its own window ──────

  ssh -L $PORT:127.0.0.1:$PORT root@$IP

  then connect Compass to 127.0.0.1, which ssh carries across:

  mongodb://$MONGO_APP_USERNAME:$MONGO_APP_PASSWORD@127.0.0.1:$PORT/$DB?authSource=$DB

  Connecting to $IP directly will ALWAYS time out. Mongo listens on
  loopback only; there is no string that reaches it without the tunnel.

─── root, for maintenance (note authSource=admin) ────────────────────

  mongodb://$MONGO_ROOT_USERNAME:$MONGO_ROOT_PASSWORD@127.0.0.1:$PORT/admin?authSource=admin

TXT

printf '  checking it actually works from here ... '
if docker compose exec -T mongo mongosh \
     -u "$MONGO_APP_USERNAME" -p "$MONGO_APP_PASSWORD" --authenticationDatabase "$DB" \
     --quiet --eval 'db.adminCommand("ping").ok' "$DB" 2>/dev/null | grep -q 1; then
  echo "OK — the app user can sign in"
  docker compose exec -T mongo mongosh \
    -u "$MONGO_APP_USERNAME" -p "$MONGO_APP_PASSWORD" --authenticationDatabase "$DB" \
    --quiet --eval 'print("  users in the database: " + db.users.countDocuments())' "$DB" 2>/dev/null || true
else
  echo "FAILED"
  echo
  echo "  The app user cannot sign in with what is in .env. That happens when"
  echo "  mongo started once before these passwords were set: the user is made"
  echo "  only when the data volume is first created, so the volume still has"
  echo "  the old one. With nothing in the database worth keeping:"
  echo
  echo "      docker compose down -v && docker compose up -d --build"
fi
echo
