/* eslint-disable no-console */
/**
 * The first-boot seeder.
 *
 * This runs on EVERY `docker compose up`, so the one thing it must never
 * do is overwrite a database that is already in use. It looks first, and
 * seeds only a database with no people in it.
 *
 * That check is the whole point. `src/seed/index.js` is idempotent in
 * the sense that it rewrites its own rows rather than duplicating them —
 * but its rows include the demo staff and their passwords, and quietly
 * restoring those over a live system months later would hand out working
 * logins nobody meant to issue.
 *
 *   SEED_FORCE=true    seed anyway, over the top of what is there
 *   SEED_FRESH=true    drop the collections first — destroys everything
 *   SEED_ON_BOOT=false skip entirely
 */
const mongoose = require('mongoose');
const { connectDB } = require('../src/config/db');
const User = require('../src/models/User');
const { seed } = require('../src/seed');

const flag = (name, dflt = false) => {
  const v = process.env[name];
  if (v === undefined || v === '') return dflt;
  return ['1', 'true', 'yes'].includes(String(v).toLowerCase());
};

async function main() {
  if (!flag('SEED_ON_BOOT', true)) {
    console.log('[seed] SEED_ON_BOOT is off — nothing to do');
    return;
  }

  await connectDB();

  const people = await User.estimatedDocumentCount();
  const force = flag('SEED_FORCE');
  const fresh = flag('SEED_FRESH');

  if (people > 0 && !force) {
    console.log(`[seed] ${people} users already here — leaving the database alone`);
    console.log('[seed] (SEED_FORCE=true would seed over it; SEED_FRESH=true would wipe it)');
    return;
  }

  if (people > 0 && fresh) {
    /* Loud, and on purpose. Someone has asked to delete a live database
       from an environment variable, which is far too easy to do by
       accident in a compose file copied from somewhere else. */
    console.warn(`[seed] *** SEED_FRESH over ${people} existing users — everything goes ***`);
  }

  console.log(`[seed] seeding${fresh ? ' (fresh)' : ''}…`);
  const t0 = Date.now();
  const out = await seed({ fresh });
  console.log(`[seed] done in ${((Date.now() - t0) / 1000).toFixed(1)}s —`,
    JSON.stringify({
      users: out.users, projects: out.projects, workers: out.workers,
    }));
  console.log('[seed] sign in with any code above and the default password');
}

main()
  .then(async () => {
    await mongoose.disconnect().catch(() => {});
    process.exit(0);
  })
  .catch(async (err) => {
    console.error('[seed] failed:', err.message);
    await mongoose.disconnect().catch(() => {});
    process.exit(1);
  });
