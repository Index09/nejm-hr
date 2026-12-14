const { Schema, model } = require('mongoose');
const { EQUIPMENT_TYPE, EQUIPMENT_STATUS } = require('../config/constants');

/**
 * One stay at one site. The open assignment is the one with no `toKey`;
 * releasing the machine closes it. The closed rows are the usage log, which is
 * what the daily cost of a site is eventually built from.
 */
const assignmentSchema = new Schema(
  {
    project: { type: Schema.Types.ObjectId, ref: 'Project', required: true },
    projectName: String,
    fromKey: { type: String, required: true },   // YYYY-MM-DD
    toKey: String,                               // null while it is still there

    /**
     * The hour it actually arrived and left, when anybody recorded one.
     *
     * The KEYS above stay the billing: a machine on site for part of a day
     * is charged that day, which is how the yard has always counted and
     * what `daysBetween` and the cost report use. These two are the log
     * being honest about a lorry that turned up at four in the afternoon —
     * precision for the dispute, not a change to the invoice.
     *
     * Null means nobody recorded a time, which is not the same as midnight.
     */
    fromAt: Date,
    toAt: Date,
    dailyRate: { type: Number, required: true, min: 0 },
    by: { type: Schema.Types.ObjectId, ref: 'User' },
    note: String,
  },
  { _id: true }
);

/**
 * A machine or a vehicle. `status` is derived from the log, never typed in:
 * busy while an assignment is open, free when none is, and maintenance while
 * it is explicitly parked.
 */
const equipmentSchema = new Schema(
  {
    code: { type: String, unique: true, index: true },   // EQ-05
    name: { type: String, required: true, trim: true },
    nameEn: { type: String, trim: true },
    type: {
      type: String,
      enum: Object.values(EQUIPMENT_TYPE),
      default: EQUIPMENT_TYPE.MACHINE,
      index: true,
    },
    plate: String,                                       // vehicles
    serial: String,                                      // machines
    dailyRate: { type: Number, required: true, min: 0 },

    status: {
      type: String,
      enum: Object.values(EQUIPMENT_STATUS),
      default: EQUIPMENT_STATUS.FREE,
      index: true,
    },
    /** The site it is on right now — mirrors the open assignment. */
    project: { type: Schema.Types.ObjectId, ref: 'Project', index: true },

    assignments: { type: [assignmentSchema], default: [] },

    active: { type: Boolean, default: true },
    note: String,
  },
  { timestamps: true, versionKey: false, toJSON: { virtuals: true }, toObject: { virtuals: true } }
);

/** The stay it is on now, if any. */
equipmentSchema.virtual('current').get(function current() {
  return this.assignments.find((a) => !a.toKey) || null;
});

equipmentSchema.index({ name: 'text', nameEn: 'text', plate: 'text' });

module.exports = model('Equipment', equipmentSchema);
