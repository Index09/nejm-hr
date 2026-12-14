const { Schema, model } = require('mongoose');
const {
  PAYROLL_KIND,
  PAYROLL_STATUS,
  PAYROLL_DECISION,
  LATE_MODE,
  ABSENCE_MODE,
  DECISION_MODE,
} = require('../config/constants');

/**
 * One person on one run. Exactly one of `user` (staff) or `worker` (rental) is
 * set. Everything that went into `net` is kept on the row — nobody should have
 * to re-run the calculation to understand a payslip from four months ago.
 */
const rowSchema = new Schema(
  {
    user: { type: Schema.Types.ObjectId, ref: 'User' },
    worker: { type: Schema.Types.ObjectId, ref: 'RentalWorker' },
    code: String,
    name: String,
    jobTitle: String,
    payType: String,

    /** Monthly salary (staff) or days × rate (rental). */
    base: { type: Number, default: 0 },

    /** The working shown to whoever signs the run. */
    detail: {
      daysInPeriod: Number,
      present: Number,
      absent: Number,
      leave: Number,
      off: Number,
      lateMinutes: Number,
      lateDeduction: Number,
      absenceDeduction: Number,
      daysWorked: Number,       // rental
      dailyRate: Number,        // rental
      statementBalance: Number, // rental
    },

    additions: { type: Number, default: 0 },   // approved extras picked up
    extraRows: [{ _id: false, extra: { type: Schema.Types.ObjectId, ref: 'Extra' }, rowId: Schema.Types.ObjectId, amount: Number }],
    deductions: { type: Number, default: 0 },
    net: { type: Number, default: 0 },

    /**
     * `pending` means the system found something to deduct but the rules say a
     * human decides. A run cannot be approved while any row is pending.
     */
    decision: {
      type: String,
      enum: Object.values(PAYROLL_DECISION),
      default: PAYROLL_DECISION.NONE,
    },
    decidedBy: { type: Schema.Types.ObjectId, ref: 'User' },
    note: String,
  },
  { _id: true }
);

/**
 * A monthly run. It is generated as a draft from the attendance that is already
 * there, reviewed row by row, then approved — and approval is what locks the
 * days, settles the extras and posts the rental payments.
 *
 * The deduction rules are COPIED onto the run when it is generated, so changing
 * them next month cannot quietly rewrite a payslip that was already signed.
 */
const payrollSchema = new Schema(
  {
    code: { type: String, unique: true, index: true },   // PY-2026-12 / PY-R-2026-12
    kind: {
      type: String,
      enum: Object.values(PAYROLL_KIND),
      default: PAYROLL_KIND.STAFF,
      index: true,
    },
    month: { type: String, required: true, index: true },  // YYYY-MM

    /** The window the run covers: the 1st up to the cut-off day. */
    fromKey: { type: String, required: true },
    toKey: { type: String, required: true },

    rules: {
      cutoffDay: Number,
      lateMode: { type: String, enum: Object.values(LATE_MODE) },
      absenceMode: { type: String, enum: Object.values(ABSENCE_MODE) },
      monthlyGraceMinutes: Number,
      workdayMinutes: Number,
      latePerMinute: Number,
      quarterThresholdMinutes: Number,
      decisionMode: { type: String, enum: Object.values(DECISION_MODE) },
    },

    rows: { type: [rowSchema], default: [] },

    status: {
      type: String,
      enum: Object.values(PAYROLL_STATUS),
      default: PAYROLL_STATUS.DRAFT,
      index: true,
    },
    locked: { type: Boolean, default: false },

    generatedBy: { type: Schema.Types.ObjectId, ref: 'User' },
    approvedBy: { type: Schema.Types.ObjectId, ref: 'User' },
    approvedAt: Date,

    /**
     * The approval chain's signature, when the run went round one.
     *
     * Deliberately NOT `approvedBy`/`approvedAt`: those mean the run was
     * settled and locked on the payroll screen, which is what actually
     * pays people. This only means the signatures are in. Keeping them
     * apart is what stops a signed-off run being read as a paid one.
     */
    signedOff: {
      at: Date,
      request: { type: Schema.Types.ObjectId, ref: 'Request' },
    },

    note: String,
  },
  { timestamps: true, versionKey: false, toJSON: { virtuals: true }, toObject: { virtuals: true } }
);

/** What the run costs, and what is still waiting on a decision. */
payrollSchema.virtual('totals').get(function totals() {
  return this.rows.reduce(
    (t, r) => ({
      rows: t.rows + 1,
      base: t.base + r.base,
      additions: t.additions + r.additions,
      deductions: t.deductions + r.deductions,
      net: t.net + r.net,
      pending: t.pending + (r.decision === PAYROLL_DECISION.PENDING ? 1 : 0),
    }),
    { rows: 0, base: 0, additions: 0, deductions: 0, net: 0, pending: 0 }
  );
});

/** One run of each kind per month. */
payrollSchema.index({ kind: 1, month: 1 }, { unique: true });

module.exports = model('Payroll', payrollSchema);
