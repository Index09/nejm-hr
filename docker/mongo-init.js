/*
 * Runs ONCE, when the data directory is first created.
 *
 * The root account the image makes from MONGO_INITDB_ROOT_* can do
 * anything to any database. The API has no business holding it, so this
 * makes a second account that can read and write one database and
 * nothing else — if the API's credentials ever leak, they leak access to
 * najm_hr, not to the server.
 *
 * Re-running compose does NOT re-run this: the volume already exists.
 * Changing the app password later is a `db.changeUserPassword` by hand.
 */
const db = db.getSiblingDB(process.env.MONGO_INITDB_DATABASE || 'najm_hr');

const user = process.env.MONGO_APP_USERNAME;
const pwd = process.env.MONGO_APP_PASSWORD;

if (!user || !pwd) {
  print('[mongo-init] MONGO_APP_USERNAME / MONGO_APP_PASSWORD not set — no app user made');
} else if (db.getUser(user)) {
  print(`[mongo-init] ${user} already exists`);
} else {
  db.createUser({
    user,
    pwd,
    roles: [{ role: 'readWrite', db: db.getName() }],
  });
  print(`[mongo-init] created ${user} with readWrite on ${db.getName()}`);
}
