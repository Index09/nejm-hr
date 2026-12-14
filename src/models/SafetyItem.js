const { Schema, model } = require('mongoose');

/**
 * A line of safety stock — helmets, boots, vests. `quantity` is what is on the
 * shelf right now: a received shipment adds to it, an approved safety order
 * takes from it. Nothing else may write it, so the number always has a reason
 * behind it.
 *
 * `reissueDays` is the warning window: issuing the same item to the same person
 * again inside it is flagged, not refused — a man can genuinely lose a helmet.
 */
const safetyItemSchema = new Schema(
  {
    name: { type: String, required: true, unique: true, trim: true },
    nameEn: { type: String, trim: true },
    unit: { type: String, default: 'قطعة' },        // قطعة / زوج
    quantity: { type: Number, default: 0, min: 0 },
    minQuantity: { type: Number, default: 10, min: 0 },
    reissueDays: { type: Number, default: 180, min: 0 },

    /**
     * What one costs, in riyals.
     *
     * The only price anywhere in the system, and it is here rather than on
     * the shipment because a man is issued a helmet from the shelf, not from
     * a delivery — by the time it leaves the store nobody knows which box it
     * came out of. One standing price per item is what the cost report can
     * actually use, and what the storekeeper can actually maintain.
     *
     * Zero means nobody has priced it yet. A report says so rather than
     * quietly costing it at nothing.
     */
    price: { type: Number, default: 0, min: 0 },

    /**
     * Boots are picked by size, helmets and vests by kind. The app was
     * carrying those lists hard-coded, which meant a new size could not be
     * stocked without shipping a new build — so the shelf declares them.
     * `variantLabel` is what the picker is called; an empty `variantOptions`
     * means the item has no variant at all.
     */
    variantLabel: { type: String, trim: true },      // المقاس / النوع
    variantOptions: { type: [String], default: [] }, // ['40','41',...] | ['عامل','مهندس']
    active: { type: Boolean, default: true, index: true },
  },
  { timestamps: true, versionKey: false, toJSON: { virtuals: true }, toObject: { virtuals: true } }
);

/** What the dashboard colours red. */
safetyItemSchema.virtual('low').get(function low() {
  return this.quantity <= this.minQuantity;
});

module.exports = model('SafetyItem', safetyItemSchema);
