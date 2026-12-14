const { Schema, model } = require('mongoose');
const { RENTAL_STATUS, LEDGER_KIND, LEDGER_SOURCE } = require('../config/constants');

/**
 * A line on the worker's statement (كشف حساب). Positive `amount` is money owed
 * TO him (a day worked, an allowance), negative is money owed BY him (an
 * advance, damage). The running balance is the sum — see `balance` below.
 */
const ledgerSchema = new Schema(
  {
    date: { type: String, required: true },          // YYYY-MM-DD
    description: { type: String, required: true },   // "سلفة", "بدل سكن", "خصم تلفيات"
    amount: { type: Number, required: true },
    kind: { type: String, enum: Object.values(LEDGER_KIND), required: true },
    /**
     * Why this line exists — see LEDGER_SOURCE.
     *
     * Defaults to `manual` so the lines written before this field
     * existed read as what they almost all were: hand-entered items.
     * The ones that were not are recoverable, since a line off an
     * attendance sheet also carries `sheet`.
     */
    source: {
      type: String,
      enum: Object.values(LEDGER_SOURCE),
      default: LEDGER_SOURCE.MANUAL,
    },
    by: { type: Schema.Types.ObjectId, ref: 'User' },
    sheet: { type: Schema.Types.ObjectId, ref: 'RentalSheet' },
    createdAt: { type: Date, default: Date.now },
  },
  { _id: true }
);

/**
 * A worker hired through a manpower supplier, paid by the day. He is NOT a
 * system user — he never signs in — so he lives in his own collection and is
 * referenced by rental attendance sheets, extras and his own statement.
 *
 * Appointing and stopping both run through the approval engine, which is why
 * a worker can sit at `pending` with no start date yet.
 */
const rentalWorkerSchema = new Schema(
  {
    code: { type: String, unique: true, index: true },   // W-0007
    name: { type: String, required: true, trim: true },
    nameEn: { type: String, trim: true },
    job: { type: String, required: true, trim: true },   // نجار / حداد / عامل
    nationality: String,
    iqama: { type: String, trim: true, index: true },
    phone: String,
    supplier: String,

    project: { type: Schema.Types.ObjectId, ref: 'Project', index: true },
    dailyRate: { type: Number, required: true, min: 0 },

    status: {
      type: String,
      enum: Object.values(RENTAL_STATUS),
      default: RENTAL_STATUS.PENDING,
      index: true,
    },
    startKey: String,                                    // YYYY-MM-DD, set on appointment
    stopKey: String,
    stopReason: String,

    addedBy: { type: Schema.Types.ObjectId, ref: 'User' },
    appointRequest: { type: Schema.Types.ObjectId, ref: 'Request' },
    stopRequest: { type: Schema.Types.ObjectId, ref: 'Request' },

    /** The statement. Short by nature — a rental worker runs for months, not years. */
    ledger: { type: [ledgerSchema], default: [] },

    /** Last month settled, e.g. "2026-10". Payroll (phase 8) moves this. */
    paidTo: String,
    active: { type: Boolean, default: true },
  },
  { timestamps: true, versionKey: false, toJSON: { virtuals: true }, toObject: { virtuals: true } }
);

/** What the company still owes him (or he owes the company, when negative). */
rentalWorkerSchema.virtual('balance').get(function balance() {
  return (this.ledger || []).reduce((sum, line) => sum + line.amount, 0);
});

rentalWorkerSchema.index({ name: 'text', nameEn: 'text', job: 'text' });

module.exports = model('RentalWorker', rentalWorkerSchema);
