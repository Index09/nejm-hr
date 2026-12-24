const { Schema, model } = require('mongoose');
const { LATE_MODE, ABSENCE_MODE, DECISION_MODE } = require('../config/constants');

/**
 * One document holding the company-wide switches the built features read.
 * Fetch it with `Setting.current()` — it self-creates on first use.
 * Nothing lives here that no feature reads.
 */
const settingSchema = new Schema(
  {
    singleton: { type: String, default: 'main', unique: true, immutable: true },

    company: {
      name: { type: String, default: 'نجم الغدراء' },
      nameEn: { type: String, default: 'Najm Al-Ghadraa' },
    },

    attendance: {
      /** Require a selfie on manual entries. */
      requirePhotoOnManual: { type: Boolean, default: true },
      /** Lock each account to one phone; a new phone needs an approved request. */
      bindAccountToDevice: { type: Boolean, default: true },
      /**
       * How long a man must be on site before he may check out.
       *
       * A phone in a pocket checks in and out again in the same breath —
       * a mis-tap, or a man who walks to the gate to see if the app works.
       * That writes a day worked of two minutes, and the row looks
       * deliberate afterwards.
       *
       * 0 turns it off entirely.
       */
      minMinutesBeforeCheckOut: { type: Number, default: 60, min: 0, max: 720 },
    },

    alerts: {
      /** How far ahead the document expiry list looks. */
      documentExpiryDays: { type: Number, default: 30, min: 1, max: 365 },
    },

    /**
     * The leave policy. One number today, and a section rather than a loose
     * field because the next thing asked for is always a second one.
     *
     * This is the allowance for everybody who has no figure of their own on
     * `user.leaveEntitlement`, so changing it here moves the whole company
     * and leaves the individually-agreed contracts alone.
     */
    leave: {
      annualDays: { type: Number, default: 30, min: 0, max: 365 },
    },

    /**
     * The deduction rules. A payroll run copies these onto itself, so changing
     * them next month never rewrites a run that is already approved.
     */
    payroll: {
      /** The run covers the 1st of the month up to this day. */
      cutoffDay: { type: Number, default: 26, min: 20, max: 31 },
      lateMode: { type: String, enum: Object.values(LATE_MODE), default: LATE_MODE.MINUTE },
      absenceMode: { type: String, enum: Object.values(ABSENCE_MODE), default: ABSENCE_MODE.DAY },
      /** Late minutes forgiven across the WHOLE month (the shift has its own daily grace). */
      monthlyGraceMinutes: { type: Number, default: 10, min: 0 },
      /** Minutes in a working day — the divisor that turns late minutes into money. */
      workdayMinutes: { type: Number, default: 480, min: 60 },
      /**
       * What one late minute costs under `flat` mode — the same sum for
       * everyone, rather than `minute` mode's slice of their own salary.
       *
       * Zero by default, so switching the mode on without setting a rate
       * deducts nothing instead of guessing a number.
       */
      latePerMinute: { type: Number, default: 0, min: 0 },
      /** How many late minutes in the month before 'quarter' mode bites. */
      quarterThresholdMinutes: { type: Number, default: 30, min: 0 },
      decisionMode: { type: String, enum: Object.values(DECISION_MODE), default: DECISION_MODE.MANUAL },
    },
  },
  { timestamps: true, versionKey: false }
);

settingSchema.statics.current = async function current() {
  return (await this.findOne({ singleton: 'main' })) || this.create({ singleton: 'main' });
};

module.exports = model('Setting', settingSchema);
