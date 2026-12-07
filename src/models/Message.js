const { Schema, model } = require('mongoose');
const { MESSAGE_TYPE, MESSAGE_TARGET } = require('../config/constants');

/** One line in a conversation — written by either side. */
const threadLineSchema = new Schema(
  {
    by: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    byName: String,
    text: { type: String, required: true, trim: true },
    at: { type: Date, default: Date.now },
    /**
     * One line written into several conversations at once — the sender
     * answering everybody he wrote to — carries the same id in each, so the
     * sender's own flat view shows it once instead of once per recipient.
     */
    lineId: String,
  },
  { _id: false }
);

/**
 * One recipient's receipt. The row exists from the moment the message is sent.
 *
 * `thread` is the conversation between the sender and this one person, and it
 * lives here rather than on the message for a reason: a warning goes out to
 * five men at once, and what each of them answers is between him and HR. A
 * shared thread would show every man the others' excuses.
 *
 * `reply` and `repliedAt` are still the first answer, because that — not the
 * chatter after it — is what "he answered the warning" means.
 */
const receiptSchema = new Schema(
  {
    user: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    readAt: Date,
    reply: String,
    repliedAt: Date,
    thread: { type: [threadLineSchema], default: [] },
  },
  { _id: true }
);

/**
 * A circular, a warning, a task or a letter. The audience is resolved to a
 * fixed list of `receipts` when the message is sent — a circular to "every
 * employee on Rayan tower" means the people who were there that day, so
 * someone transferred next week does not silently acquire a warning, and
 * nobody drops off the list either.
 *
 * `needReply` is the difference between "I saw it" and "I answered it", which
 * is what a warning actually needs.
 */
const messageSchema = new Schema(
  {
    code: { type: String, unique: true, index: true },   // MS-0041
    type: { type: String, enum: Object.values(MESSAGE_TYPE), required: true, index: true },
    subject: { type: String, required: true, trim: true },
    body: { type: String, required: true },

    /** How the audience was chosen — kept for the dashboard's "sent to" label. */
    target: { type: String, enum: Object.values(MESSAGE_TARGET), required: true },
    project: { type: Schema.Types.ObjectId, ref: 'Project' },
    role: String,
    targetLabel: String,

    /** The resolved audience. */
    receipts: { type: [receiptSchema], default: [] },

    from: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    fromName: String,

    needReply: { type: Boolean, default: false },
    dueKey: String,                                      // tasks
    expiryKey: String,                                   // circulars drop off the board
    attachments: [{ key: String, url: String, name: String }],
  },
  { timestamps: true, versionKey: false, toJSON: { virtuals: true }, toObject: { virtuals: true } }
);

/** What the sender watches: how many have seen it, how many answered. */
messageSchema.virtual('stats').get(function stats() {
  return {
    sent: this.receipts.length,
    read: this.receipts.filter((r) => r.readAt).length,
    replied: this.receipts.filter((r) => r.repliedAt).length,
  };
});

/** The mobile inbox query — only messages addressed to this person. */
messageSchema.index({ 'receipts.user': 1, createdAt: -1 });

module.exports = model('Message', messageSchema);
