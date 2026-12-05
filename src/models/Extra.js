const { Schema, model } = require('mongoose');
const { EXTRA_TYPE, EXTRA_PAY, SHEET_STATUS } = require('../config/constants');

/**
 * One person on the sheet. Exactly one of `user` (an employee) or `worker`
 * (a rental worker) is set — both kinds get paid for the same Friday.
 */
const rowSchema = new Schema(
  {
    user: { type: Schema.Types.ObjectId, ref: 'User' },
    worker: { type: Schema.Types.ObjectId, ref: 'RentalWorker' },
    name: String,                     // frozen at creation
    amount: { type: Number, required: true, min: 0 },
    hours: Number,                    // only for the 'hours' type
    note: String,

    /** Set once the sheet is approved; until then nobody is owed anything. */
    pay: { type: String, enum: Object.values(EXTRA_PAY), default: EXTRA_PAY.NONE },
    paidKey: String,                  // YYYY-MM-DD
    paidBy: { type: Schema.Types.ObjectId, ref: 'User' },
  },
  { _id: true }
);

/**
 * Work outside the normal schedule — a Friday, a public occasion, or extra
 * hours — recorded as one sheet per site per day. The sheet goes through the
 * approval chain; only after the last signature does anyone become payable.
 *
 * A person may appear on only ONE approved sheet per day: `duplicates()`
 * is what the controller checks before saving.
 */
const extraSchema = new Schema(
  {
    code: { type: String, unique: true, index: true },   // EX-0310
    type: { type: String, enum: Object.values(EXTRA_TYPE), required: true, index: true },
    dayKey: { type: String, required: true, index: true },
    project: { type: Schema.Types.ObjectId, ref: 'Project', required: true, index: true },

    rows: { type: [rowSchema], default: [] },

    status: {
      type: String,
      enum: Object.values(SHEET_STATUS),
      default: SHEET_STATUS.DRAFT,
      index: true,
    },
    locked: { type: Boolean, default: false },

    createdBy: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    request: { type: Schema.Types.ObjectId, ref: 'Request' },
    note: String,
  },
  { timestamps: true, versionKey: false, toJSON: { virtuals: true }, toObject: { virtuals: true } }
);

extraSchema.virtual('total').get(function total() {
  return this.rows.reduce((sum, r) => sum + r.amount, 0);
});

/**
 * Everyone on `rows` who is already on another live sheet for `dayKey`.
 * "Live" means not rejected — a pending sheet still reserves the person, so
 * two engineers cannot both claim the same man for the same Friday.
 */
extraSchema.statics.duplicates = async function duplicates({ dayKey, rows, exclude = null }) {
  const users = rows.map((r) => r.user).filter(Boolean);
  const workers = rows.map((r) => r.worker).filter(Boolean);
  if (!users.length && !workers.length) return [];

  const filter = {
    dayKey,
    status: { $ne: SHEET_STATUS.REJECTED },
    $or: [{ 'rows.user': { $in: users } }, { 'rows.worker': { $in: workers } }],
  };
  if (exclude) filter._id = { $ne: exclude };

  const clashing = await this.find(filter).select('code rows').lean();
  const taken = new Set();
  for (const sheet of clashing) {
    for (const r of sheet.rows) {
      if (r.user && users.some((u) => String(u) === String(r.user))) taken.add(String(r.user));
      if (r.worker && workers.some((w) => String(w) === String(r.worker))) taken.add(String(r.worker));
    }
  }
  return [...taken];
};

module.exports = model('Extra', extraSchema);
