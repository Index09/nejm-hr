const { Schema, model } = require('mongoose');
const { CUSTODY_STATUS } = require('../config/constants');

/**
 * One hand-over. `from` or `to` being null means the company store — a laptop
 * goes store -> Ahmed -> Khalid -> store, and every leg is a row here.
 */
const moveSchema = new Schema(
  {
    from: { type: Schema.Types.ObjectId, ref: 'User' },
    fromName: { type: String, default: 'المستودع' },
    to: { type: Schema.Types.ObjectId, ref: 'User' },
    toName: { type: String, default: 'المستودع' },
    dayKey: { type: String, required: true },
    reason: String,
    by: { type: Schema.Types.ObjectId, ref: 'User' },
  },
  { _id: true }
);

/**
 * A piece of company property signed out to someone — a laptop, a SIM, a
 * vehicle, a tool kit. `holder` is who has it right now and is the only field
 * that answers "who do I chase?"; `log` is how it got there.
 *
 * Clearance reads this collection: a man cannot be cleared while something is
 * still in his name.
 */
const custodySchema = new Schema(
  {
    code: { type: String, unique: true, index: true },   // CU-0012
    item: { type: String, required: true, trim: true },
    serial: { type: String, trim: true },                // IMEI, plate, asset tag
    value: { type: Number, default: 0, min: 0 },

    /** null = in the store. */
    holder: { type: Schema.Types.ObjectId, ref: 'User', index: true },
    holderName: String,

    status: {
      type: String,
      enum: Object.values(CUSTODY_STATUS),
      default: CUSTODY_STATUS.WITH,
      index: true,
    },
    assignedKey: String,                                 // when the current holder got it
    returnedKey: String,

    log: { type: [moveSchema], default: [] },
    note: String,
  },
  { timestamps: true, versionKey: false }
);

/** What is still out in someone's name. */
custodySchema.statics.heldBy = function heldBy(userId) {
  return this.find({ holder: userId, status: CUSTODY_STATUS.WITH });
};

module.exports = model('Custody', custodySchema);
