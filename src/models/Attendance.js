const { Schema, model } = require('mongoose');
const {
  ATTENDANCE_STATUS,
  ATTENDANCE_SOURCE,
} = require('../config/constants');

/** One punch, in or out. */
const punchSchema = new Schema(
  {
    at: Date,
    location: {
      lat: Number,
      lng: Number,
      accuracy: Number,
    },
    /** Metres from the site centre at the moment of the punch. */
    distance: Number,
    /**
     * Where the man said he was, in words — "الطريق الدائري", "سكن العمال".
     * Only a free-punch man has one: everybody else punches at a site the
     * company already named, so the site IS the place.
     */
    place: String,
    /**
     * True when the site or clock check was waived for this punch. Written
     * at the moment it happens, because the exception can be taken away
     * later and the row must still explain itself a year from now.
     */
    free: { type: Boolean, default: undefined },
    source: { type: String, enum: Object.values(ATTENDANCE_SOURCE), default: ATTENDANCE_SOURCE.APP },
    photo: { key: String, url: String },
    deviceId: String,
    /** Who recorded it, when it was not the employee themself. */
    by: { type: Schema.Types.ObjectId, ref: 'User' },
    note: String,
  },
  { _id: false }
);

/** Immutable before/after trail of every correction on this day. */
const correctionSchema = new Schema(
  {
    at: { type: Date, default: Date.now },
    by: { type: Schema.Types.ObjectId, ref: 'User' },
    byName: String,
    reason: String,
    note: String,
    before: Schema.Types.Mixed,
    after: Schema.Types.Mixed,
    request: { type: Schema.Types.ObjectId, ref: 'Request' },
  },
  { _id: false }
);

/**
 * One document per employee per work day.
 *
 * A night shift that runs past midnight keeps both punches on the day it
 * started, so `dayKey` is the *work* day, not the calendar day of the punch.
 */
const attendanceSchema = new Schema(
  {
    user: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    project: { type: Schema.Types.ObjectId, ref: 'Project', index: true },
    shift: { type: Schema.Types.ObjectId, ref: 'Shift' },

    /** 'YYYY-MM-DD' in company-local time — the key everything is filtered by. */
    dayKey: { type: String, required: true, index: true },
    date: { type: Date, required: true, index: true },

    /** Frozen copy of the shift definition, so later edits do not rewrite history. */
    shiftSnapshot: {
      name: String,
      start: String,
      end: String,
      graceMinutes: Number,
      crossesMidnight: Boolean,
      durationMinutes: Number,
    },

    checkIn: punchSchema,
    checkOut: punchSchema,

    status: {
      type: String,
      enum: Object.values(ATTENDANCE_STATUS),
      default: ATTENDANCE_STATUS.WAITING,
      index: true,
    },
    source: {
      type: String,
      enum: Object.values(ATTENDANCE_SOURCE),
      default: ATTENDANCE_SOURCE.APP,
      index: true,
    },

    lateMinutes: { type: Number, default: 0 },
    earlyMinutes: { type: Number, default: 0 },
    workedMinutes: { type: Number, default: 0 },

    /** Manual entries carry the reason; some reasons never count as late. */
    reason: String,
    note: String,

    /** The approval request that produced or changed this record. */
    request: { type: Schema.Types.ObjectId, ref: 'Request' },
    leave: { type: Schema.Types.ObjectId, ref: 'Leave' },

    corrections: [correctionSchema],

    /** Set once a payroll period covering this day is approved. */
    locked: { type: Boolean, default: false },
  },
  { timestamps: true, versionKey: false, toJSON: { virtuals: true }, toObject: { virtuals: true } }
);

/** One record per employee per work day. */
attendanceSchema.index({ user: 1, dayKey: 1 }, { unique: true });
attendanceSchema.index({ project: 1, dayKey: 1 });
attendanceSchema.index({ dayKey: 1, status: 1 });

module.exports = model('Attendance', attendanceSchema);
