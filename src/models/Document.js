const { Schema, model } = require('mongoose');
const { DOCUMENT_TYPE } = require('../config/constants');

/**
 * A paper that expires: iqama, passport, licence, health card, contract.
 * The whole point of the collection is `expiryKey` — an iqama that lapses
 * stops a man working, so HR has to be told before it happens, not after.
 *
 * Rental workers have papers too, so a document hangs off `user` OR `worker`.
 */
const documentSchema = new Schema(
  {
    code: { type: String, unique: true, index: true },   // DOC-0184
    user: { type: Schema.Types.ObjectId, ref: 'User', index: true },
    worker: { type: Schema.Types.ObjectId, ref: 'RentalWorker', index: true },
    holderName: String,                                  // frozen, for the expiry list

    type: { type: String, enum: Object.values(DOCUMENT_TYPE), required: true, index: true },
    number: { type: String, trim: true },
    issueKey: String,                                    // YYYY-MM-DD
    expiryKey: { type: String, required: true, index: true },

    file: { key: String, url: String, name: String },
    note: String,

    /** Cleared when a renewal replaces this one, so the list stays honest. */
    active: { type: Boolean, default: true, index: true },
    replacedBy: { type: Schema.Types.ObjectId, ref: 'Document' },
  },
  { timestamps: true, versionKey: false }
);

/** One live document of each type per person. */
documentSchema.index({ user: 1, type: 1, active: 1 });

/**
 * Everything live that expires on or before `untilKey` — expired papers
 * included, because those are the urgent ones.
 */
documentSchema.statics.expiringBy = function expiringBy(untilKey) {
  return this.find({ active: true, expiryKey: { $lte: untilKey } }).sort({ expiryKey: 1 });
};

module.exports = model('Document', documentSchema);
