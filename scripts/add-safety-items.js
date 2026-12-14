/* ------------------------------------------------------------------
 * Puts the rest of the PPE on the shelf, on a database that is already live.
 *
 *   npm run seed:safety-items
 *
 * `npm run seed` rewrites every row it touches — `quantity` included — so on
 * a shelf that has been counted and received against it would undo the lot.
 * This only ever ADDS items that are not there yet, with the opening count
 * listed below, and never writes a single field of an item that already
 * exists. Running it twice changes nothing the second time.
 *
 * The same list lives in `src/seed/data.js`, so a fresh demo database comes
 * up with these too — keep the two in step when adding a line.
 *
 * Opening counts are a starting point for a new shelf. If the storekeeper is
 * going to count the boxes himself, run with --empty and every new item
 * starts at zero:
 *
 *   npm run seed:safety-items -- --empty
 * ------------------------------------------------------------------ */
require('dotenv').config();
const mongoose = require('mongoose');
const env = require('../src/config/env');
const SafetyItem = require('../src/models/SafetyItem');
const { NEW_SAFETY_ITEMS } = require('../src/seed/safetyItems');

const EMPTY = process.argv.includes('--empty');

(async () => {
  await mongoose.connect(env.mongoUri);
  console.log(`[shelf] ${mongoose.connection.name}${EMPTY ? ' — opening counts forced to 0' : ''}`);

  let added = 0;
  let already = 0;

  for (const item of NEW_SAFETY_ITEMS) {
    const existing = await SafetyItem.findOne({ name: item.name });
    if (existing) {
      already += 1;
      console.log(`  =  ${item.name} is already on the shelf (${existing.quantity} ${existing.unit}), left alone`);
      continue;
    }

    const row = await SafetyItem.create({ ...item, quantity: EMPTY ? 0 : item.quantity });
    added += 1;
    const sizes = row.variantOptions.length
      ? ` — ${row.variantLabel}: ${row.variantOptions.join(', ')}`
      : '';
    console.log(`  +  ${row.name} (${row.nameEn}) — ${row.quantity} ${row.unit}${sizes}`);
  }

  const total = await SafetyItem.countDocuments({ active: true });
  console.log(`[shelf] ${added} added, ${already} already there — ${total} items on the shelf now`);
  console.log('[shelf] no existing item was written to');
  await mongoose.disconnect();
})().catch(async (err) => {
  console.error('[shelf] failed:', err.message);
  await mongoose.disconnect().catch(() => {});
  process.exit(1);
});
