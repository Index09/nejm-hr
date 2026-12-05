const { Schema, model } = require('mongoose');
const { SHIFT_TYPE, SHIFT_KIND } = require('../config/constants');

/**
 * A seven-slot week, index 0 = Saturday. An empty slot `{}` is a
 * rest day. An `end` that is not after `start` means the shift crosses midnight
 * — that is how the night guard shift 20:00 -> 08:00 is stored.
 */
const daySchema = new Schema(
  {
    start: { type: String, match: /^\d{1,2}:\d{2}$/ },
    end: { type: String, match: /^\d{1,2}:\d{2}$/ },
  },
  { _id: false }
);

const shiftSchema = new Schema(
  {
    name: { type: String, required: true, trim: true },
    nameEn: { type: String, trim: true },
    type: { type: String, enum: Object.values(SHIFT_TYPE), default: SHIFT_TYPE.DAY },
    kind: { type: String, enum: Object.values(SHIFT_KIND), default: SHIFT_KIND.FIXED },

    /** Exactly 7 entries, Saturday first. */
    days: {
      type: [daySchema],
      validate: {
        validator: (d) => Array.isArray(d) && d.length === 7,
        message: 'days must hold exactly 7 entries (Saturday first)',
      },
      default: () => Array.from({ length: 7 }, () => ({})),
    },

    /** Minutes of lateness forgiven before a punch counts as late. */
    graceMinutes: { type: Number, default: 10, min: 0, max: 120 },

    /** How many hours before the start / after the end a punch is accepted. */
    punchWindowHours: { type: Number, default: 3, min: 0, max: 12 },

    active: { type: Boolean, default: true, index: true },
  },
  { timestamps: true, versionKey: false }
);

module.exports = model('Shift', shiftSchema);
