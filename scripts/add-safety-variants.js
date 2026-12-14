/* ------------------------------------------------------------------
 * Gives the safety items their sizes and kinds, on a database that already
 * has stock on the shelf.
 *
 *   npm run migrate:safety-variants
 *
 * `npm run seed` would also write these fields, but it rewrites the whole
 * row — including `quantity` — so on a live shelf it would undo every count
 * and every received shipment. This only ever sets `variantLabel` and
 * `variantOptions`, only on items that have none, and says what it did.
 * Running it twice changes nothing the second time.
 * ------------------------------------------------------------------ */
require('dotenv').config();
const mongoose = require('mongoose');
const env = require('../src/config/env');
const SafetyItem = require('../src/models/SafetyItem');

/** Matched on the item's own name — nothing is created here. */
const VARIANTS = [
  { name: 'حذاء سلامة', variantLabel: 'المقاس', variantOptions: ['40', '41', '42', '43', '44', '45'] },
  { name: 'خوذة', variantLabel: 'النوع', variantOptions: ['عامل', 'مهندس'] },
  { name: 'سترة عاكسة', variantLabel: 'النوع', variantOptions: ['عامل', 'مهندس'] },
];

(async () => {
  await mongoose.connect(env.mongoUri);
  console.log(`[migrate] ${mongoose.connection.name}`);

  let set = 0;
  let already = 0;
  let missing = 0;

  for (const { name, variantLabel, variantOptions } of VARIANTS) {
    const item = await SafetyItem.findOne({ name });
    if (!item) {
      missing += 1;
      console.log(`  —  no item called "${name}" on this shelf, skipped`);
      continue;
    }
    if (item.variantOptions?.length) {
      already += 1;
      console.log(`  =  ${name} already has ${item.variantOptions.length} options, left alone`);
      continue;
    }
    item.variantLabel = variantLabel;
    item.variantOptions = variantOptions;
    await item.save();
    set += 1;
    console.log(`  +  ${name} -> ${variantLabel}: ${variantOptions.join(', ')}`);
  }

  console.log(`[migrate] ${set} set, ${already} already done, ${missing} not on this shelf`);
  console.log('[migrate] no quantity was touched');
  await mongoose.disconnect();
})().catch((err) => {
  console.error('[migrate] failed:', err.message);
  process.exit(1);
});
