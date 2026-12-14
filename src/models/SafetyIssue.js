const { Schema, model } = require('mongoose');

/**
 * One item handed to one person. Written only by the safety-order handler, on
 * the last signature — this collection IS the proof that the man received his
 * gear, and the thing the re-issue warning reads.
 */
const safetyIssueSchema = new Schema(
  {
    user: { type: Schema.Types.ObjectId, ref: 'User', index: true },
    worker: { type: Schema.Types.ObjectId, ref: 'RentalWorker', index: true },
    name: String,                                    // frozen receiver name

    item: { type: Schema.Types.ObjectId, ref: 'SafetyItem', required: true, index: true },
    itemName: String,
    /** The size or kind actually handed over — '42', 'مهندس'. */
    variant: String,
    quantity: { type: Number, default: 1, min: 1 },

    issuedKey: { type: String, required: true },     // YYYY-MM-DD
    project: { type: Schema.Types.ObjectId, ref: 'Project' },
    request: { type: Schema.Types.ObjectId, ref: 'Request' },
    issuedBy: { type: Schema.Types.ObjectId, ref: 'User' },

    /** True when this went out inside the item's re-issue window. */
    earlyReissue: { type: Boolean, default: false },
    previousIssuedKey: String,
  },
  { timestamps: true, versionKey: false }
);

/** The lookup the warning runs: "when did this person last get this item?" */
safetyIssueSchema.index({ item: 1, user: 1, issuedKey: -1 });

/** The most recent issue of `item` to a person, whichever kind they are. */
safetyIssueSchema.statics.lastIssue = function lastIssue(item, { user, worker }) {
  const who = user ? { user } : { worker };
  return this.findOne({ item, ...who }).sort({ issuedKey: -1 }).lean();
};

module.exports = model('SafetyIssue', safetyIssueSchema);
