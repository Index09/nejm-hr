const { Schema, model } = require('mongoose');
const { SHEET_STATUS } = require('../config/constants');

/** One worker's days inside the sheet's range. */
const rowSchema = new Schema(
  {
    worker: { type: Schema.Types.ObjectId, ref: 'RentalWorker', required: true },
    workerName: String,                      // frozen, so a renamed worker does not rewrite history
    /** The days he actually worked — a subset of the sheet's range. */
    days: { type: [String], default: [] },   // ['2026-11-01', ...]
    /** The rate on the day the sheet was raised, not today's rate. */
    dailyRate: { type: Number, required: true, min: 0 },
    note: String,
  },
  { _id: false }
);

rowSchema.virtual('amount').get(function amount() {
  return this.days.length * this.dailyRate;
});
rowSchema.set('toJSON', { virtuals: true });
rowSchema.set('toObject', { virtuals: true });

/**
 * Rental workers have no phone and no geofence, so their attendance is written
 * by the site engineer as a sheet covering a date range. The sheet is a draft
 * until it is sent, walks the approval chain, and is LOCKED on approval — at
 * which point every row is posted to that worker's statement as a credit.
 */
const rentalSheetSchema = new Schema(
  {
    code: { type: String, unique: true, index: true },   // RA-0042
    project: { type: Schema.Types.ObjectId, ref: 'Project', required: true, index: true },
    fromKey: { type: String, required: true, index: true },
    toKey: { type: String, required: true },

    rows: { type: [rowSchema], default: [] },

    status: {
      type: String,
      enum: Object.values(SHEET_STATUS),
      default: SHEET_STATUS.DRAFT,
      index: true,
    },
    /** Set on approval. A locked sheet refuses every edit. */
    locked: { type: Boolean, default: false },

    createdBy: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    request: { type: Schema.Types.ObjectId, ref: 'Request' },
    note: String,
  },
  { timestamps: true, versionKey: false, toJSON: { virtuals: true }, toObject: { virtuals: true } }
);

/** Days and money across the whole sheet — what the approver signs off. */
rentalSheetSchema.virtual('totals').get(function totals() {
  return this.rows.reduce(
    (t, r) => ({
      workers: t.workers + 1,
      days: t.days + r.days.length,
      amount: t.amount + r.days.length * r.dailyRate,
    }),
    { workers: 0, days: 0, amount: 0 }
  );
});

/** One open sheet per site per range — stops the same days being paid twice. */
rentalSheetSchema.index({ project: 1, fromKey: 1, toKey: 1 });

module.exports = model('RentalSheet', rentalSheetSchema);
