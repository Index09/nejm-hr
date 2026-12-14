/* ------------------------------------------------------------------
 * The PPE the storekeeper hands out, beyond the first six.
 *
 * This list is shared on purpose: `src/seed/data.js` spreads it into the
 * demo shelf, and `scripts/add-safety-items.js` adds the same rows to a
 * database that is already live without touching anything that is there.
 * One list, so the two can never drift apart.
 *
 * `variantOptions` is what the phone draws its picker from — the app used to
 * carry sizes hard-coded, which meant a new size needed a new build. An item
 * with no variant leaves both fields out and the app draws no picker.
 * `quantity` here is an OPENING count for a new shelf, nothing more.
 * ------------------------------------------------------------------ */
const NEW_SAFETY_ITEMS = [
  {
    name: 'بدلة عمل',
    nameEn: 'Coverall',
    unit: 'قطعة',
    quantity: 40,
    minQuantity: 12,
    reissueDays: 180,
    price: 70,
    variantLabel: 'المقاس',
    variantOptions: ['S', 'M', 'L', 'XL', 'XXL'],
  },
  {
    name: 'حزام أمان',
    nameEn: 'Safety harness',
    unit: 'قطعة',
    quantity: 12,
    minQuantity: 4,
    /* Two years: a harness is inspected, not swapped. */
    reissueDays: 730,
    price: 180,
    variantLabel: 'المقاس',
    variantOptions: ['M', 'L', 'XL'],
  },
  {
    name: 'حذاء مطاطي',
    nameEn: 'Rubber boots',
    unit: 'زوج',
    quantity: 18,
    minQuantity: 6,
    reissueDays: 180,
    price: 60,
    variantLabel: 'المقاس',
    variantOptions: ['40', '41', '42', '43', '44', '45'],
  },
  {
    name: 'سترة مطر',
    nameEn: 'Rain jacket',
    unit: 'قطعة',
    quantity: 10,
    minQuantity: 4,
    reissueDays: 365,
    price: 55,
    variantLabel: 'المقاس',
    variantOptions: ['M', 'L', 'XL'],
  },
  {
    name: 'واقي أذن',
    nameEn: 'Ear muffs',
    unit: 'قطعة',
    quantity: 20,
    minQuantity: 6,
    reissueDays: 365,
    price: 25,
  },
  {
    name: 'سدادات أذن',
    nameEn: 'Ear plugs',
    unit: 'زوج',
    quantity: 200,
    minQuantity: 50,
    /* Disposable — a man may draw a pair a week without anyone asking why. */
    reissueDays: 7,
    price: 4,
  },
  {
    name: 'واقي وجه',
    nameEn: 'Face shield',
    unit: 'قطعة',
    quantity: 15,
    minQuantity: 5,
    reissueDays: 180,
    price: 45,
  },
  {
    name: 'قناع لحام',
    nameEn: 'Welding mask',
    unit: 'قطعة',
    quantity: 8,
    minQuantity: 3,
    reissueDays: 730,
    price: 150,
  },
  {
    name: 'قفازات لحام',
    nameEn: 'Welding gloves',
    unit: 'زوج',
    quantity: 24,
    minQuantity: 8,
    reissueDays: 90,
    price: 40,
  },
  {
    name: 'واقي ركبة',
    nameEn: 'Knee pads',
    unit: 'زوج',
    quantity: 16,
    minQuantity: 5,
    reissueDays: 365,
    price: 30,
  },
];

module.exports = { NEW_SAFETY_ITEMS };
