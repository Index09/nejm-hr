/* ------------------------------------------------------------------
 * Puts a unit price on the safety items of a shelf that is already live.
 *
 *   npm run migrate:safety-prices
 *   npm run migrate:safety-prices -- --force   overwrite prices already set
 *
 * `price` arrived after these items did, so every row on a running database
 * sits at 0 — and a cost report that multiplies by 0 is worse than one that
 * says it cannot tell. `npm run seed` would write the prices, but it
 * rewrites the whole row including `quantity`, which on a live shelf undoes
 * every count and every received shipment.
 *
 * So this only ever sets `price`, only on items that have none, matched on
 * the item's own name against the seed list — one source for both, so they
 * cannot drift. Running it twice changes nothing the second time.
 * ------------------------------------------------------------------ */
require('dotenv').config();
const mongoose = require('mongoose');
const env = require('../src/config/env');
const SafetyItem = require('../src/models/SafetyItem');
const { safetyItems } = require('../src/seed/data');

const FORCE = process.argv.includes('--force');

/** name -> price, from the seed shelf, so there is no second list to keep. */
const PRICES = Object.fromEntries(
  safetyItems.filter((i) => i.price > 0).map((i) => [i.name, i.price])
);

(async () => {
  await mongoose.connect(env.mongoUri);
  console.log(`[migrate] ${mongoose.connection.name}`);
  console.log(`${Object.keys(PRICES).length} priced item(s) in the seed list\n`);

  let set = 0;
  let already = 0;
  let unknown = 0;

  const items = await SafetyItem.find().select('name price');
  for (const item of items) {
    const price = PRICES[item.name];
    if (price === undefined) {
      unknown++;
      console.log(`  ?  ${item.name} — not in the seed list, left at ${item.price || 0}`);
      continue;
    }
    if (item.price > 0 && !FORCE) {
      already++;
      continue;
    }
    const before = item.price || 0;
    item.price = price;
    await item.save();
    set++;
    console.log(`  ✓  ${item.name}: ${before} -> ${price}`);
  }

  console.log(`\n${set} priced, ${already} already had one, ${unknown} not in the list`);
  if (unknown) {
    console.log('An item with no price is reported as "بدون سعر" and costed at nothing.');
  }
  if (already && !FORCE) console.log('Pass --force to overwrite the ones already set.');

  await mongoose.disconnect();
})();
