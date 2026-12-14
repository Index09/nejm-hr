/* eslint-disable no-console */
/**
 * Puts the expiry on the audit trail's createdAt index.
 *
 * A fresh database does not need this — the schema carries the option
 * and mongoose builds the index on first connect. An EXISTING database
 * does, because `createdAt_-1` is already there without an expiry, and
 * MongoDB refuses to build a second index on the same field with
 * different options. So the one that exists is modified in place, with
 * `collMod`, which also avoids dropping an index the screens are using.
 *
 *   node scripts/set-audit-retention.js --dry     say what would happen
 *   node scripts/set-audit-retention.js           do it
 *   AUDIT_RETENTION_DAYS=1095 node scripts/…      three years instead
 *   AUDIT_RETENTION_DAYS=0 node scripts/…         keep for ever
 */
const mongoose = require('mongoose');
const { connectDB } = require('../src/config/db');
const AuditLog = require('../src/models/AuditLog');
const env = require('../src/config/env');

const dry = process.argv.includes('--dry');
const days = Number(env.auditRetentionDays);
const seconds = Math.round(days * 86400);

async function main() {
  await connectDB();
  const col = AuditLog.collection;

  const indexes = await col.indexes();
  const existing = indexes.find((i) => 'createdAt' in i.key);
  const now = existing?.expireAfterSeconds;

  console.log(`collection      ${col.collectionName}`);
  console.log(`rows            ${await AuditLog.estimatedDocumentCount()}`);
  console.log(`index           ${existing ? existing.name : '(none)'}`);
  console.log(`keeps now       ${now === undefined ? 'for ever' : `${now / 86400} days`}`);
  console.log(`keeps after     ${days > 0 ? `${days} days` : 'for ever'}`);

  if (days > 0) {
    /* What this costs, BEFORE it is done. MongoDB starts deleting within
       about a minute of the index gaining an expiry, and there is no
       undo — so anyone running this should see the number first. */
    const cut = new Date(Date.now() - seconds * 1000);
    const doomed = await AuditLog.countDocuments({ createdAt: { $lt: cut } });
    console.log(`cutoff          ${cut.toISOString()}`);
    console.log(`deletes         ${doomed} row(s)${doomed ? '  <-- gone for good' : ''}`);
  }

  if (now === seconds || (days <= 0 && now === undefined)) {
    console.log('\nalready set — nothing to do');
    return;
  }
  if (dry) {
    console.log('\n--dry — nothing changed');
    return;
  }

  if (days <= 0) {
    /* An expiry cannot be taken off with collMod; the index has to be
       rebuilt without it. */
    console.log('\nremoving the expiry (drop + rebuild)…');
    await col.dropIndex(existing.name);
    await col.createIndex({ createdAt: -1 });
  } else if (!existing) {
    console.log('\nbuilding the index with its expiry…');
    await col.createIndex({ createdAt: -1 }, { expireAfterSeconds: seconds });
  } else {
    console.log('\nsetting the expiry on the index that is already there…');
    await col.conn.db.command({
      collMod: col.collectionName,
      index: { keyPattern: existing.key, expireAfterSeconds: seconds },
    });
  }

  const after = (await col.indexes()).find((i) => 'createdAt' in i.key);
  console.log(`done — ${after.name} now keeps `
    + `${after.expireAfterSeconds === undefined ? 'for ever' : `${after.expireAfterSeconds / 86400} days`}`);
}

main()
  .then(async () => { await mongoose.disconnect().catch(() => {}); process.exit(0); })
  .catch(async (err) => {
    console.error('failed:', err.message);
    await mongoose.disconnect().catch(() => {});
    process.exit(1);
  });
