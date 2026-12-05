const { Schema, model } = require('mongoose');
const { LEAVE_TYPE } = require('../config/constants');

/**
 * A Leave row only exists once the leave request has walked its whole approval
 * chain. While a row is `active` the attendance gate refuses every punch inside
 * its date range — that is how "after approval the app stops recording
 * attendance during the leave days" is enforced.
 */
const leaveSchema = new Schema(
  {
    code: { type: String, unique: true, index: true },   // LV-2026-0219
    user: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    type: { type: String, enum: Object.values(LEAVE_TYPE), required: true },

    /** 'YYYY-MM-DD', inclusive on both ends. */
    fromKey: { type: String, required: true, index: true },
    toKey: { type: String, required: true, index: true },
    days: { type: Number, required: true },
    returnKey: String,

    reason: String,
    substitute: { type: Schema.Types.ObjectId, ref: 'User' },
    attachment: { key: String, url: String },

    status: {
      type: String,
      enum: ['active', 'cancelled', 'finished'],
      default: 'active',
      index: true,
    },

    request: { type: Schema.Types.ObjectId, ref: 'Request' },
    approvedBy: [{ type: Schema.Types.ObjectId, ref: 'User' }],
    approvedAt: Date,

    cancelledAt: Date,
    cancelledBy: { type: Schema.Types.ObjectId, ref: 'User' },
    cancelReason: String,
  },
  { timestamps: true, versionKey: false }
);

/** The lookup the punch gate runs on every attempt. */
leaveSchema.index({ user: 1, status: 1, fromKey: 1, toKey: 1 });

module.exports = model('Leave', leaveSchema);
