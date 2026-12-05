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
    active: { type: Boolean, default: true, index: true },
  },
  { timestamps: true, versionKey: false, toJSON: { virtuals: true }, toObject: { virtuals: true } }
);

/** What the dashboard colours red. */
safetyItemSchema.virtual('low').get(function low() {
  return this.quantity <= this.minQuantity;
});

module.exports = model('SafetyItem', safetyItemSchema);
