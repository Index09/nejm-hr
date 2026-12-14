/* ------------------------------------------------------------------
 * The conversation on one message.
 *
 * A message has one conversation per recipient, kept on that recipient's
 * receipt. Both sides write into the same list, and both sides read it
 * through here, so the two screens cannot drift apart.
 * ------------------------------------------------------------------ */

/**
 * The shape the app renders: `[{ reply, mine, name, at }]`, oldest first.
 * `mine` is worked out against whoever is asking, so the same stored line
 * reads as "mine" to its author and as theirs to the other side.
 */
function render(receipt, readerId) {
  return (receipt?.thread || []).map((line) => ({
    reply: line.text,
    mine: String(line.by) === String(readerId),
    name: line.byName || null,
    at: line.at,
    lineId: line.lineId || null,
  }));
}

/**
 * Every conversation on a message, as one list in the order things were said.
 *
 * What the sender wrote to everybody at once is stored in each person's
 * conversation, so it is folded back to a single line here — otherwise his
 * own screen would show him saying it twice for a letter that went to two
 * people. Only safe for the sender's view; a recipient reads his own
 * conversation and nobody else's.
 */
function flatten(receipts = [], readerId) {
  const seen = new Set();
  const out = [];
  for (const receipt of receipts) {
    for (const line of render(receipt, readerId)) {
      if (line.lineId) {
        if (seen.has(line.lineId)) continue;
        seen.add(line.lineId);
      }
      out.push(line);
    }
  }
  return out.sort((a, b) => new Date(a.at) - new Date(b.at));
}

/**
 * Adds a line to one receipt's conversation and keeps the first-answer
 * markers in step. Returns the line that was written.
 *
 * `lineId` marks one line written into several conversations at once.
 */
function append(receipt, author, text, lineId = null) {
  /*
   * `author` may be a loaded user document (`_id`) or the signed-in
   * payload off the token (`id`). Both are the same man, and a caller
   * should not have to know which one his route happens to hold — the
   * mobile routes load the document, the dashboard's do not, and a line
   * written with `by: undefined` is refused by the schema at save time
   * with «Path `by` is required», far from the mistake.
   */
  const by = author._id || author.id;
  if (!by) throw new Error('thread.append needs the author');

  const line = {
    by,
    byName: author.name,
    text: String(text).trim(),
    at: new Date(),
    lineId,
  };
  receipt.thread.push(line);

  // the first answer from the recipient is what closes a warning
  const fromRecipient = String(by) === String(receipt.user);
  if (fromRecipient) {
    receipt.readAt = receipt.readAt || line.at;
    if (!receipt.repliedAt) {
      receipt.reply = line.text;
      receipt.repliedAt = line.at;
    }
  }
  return line;
}

/** A one-line preview for a list, without shipping the whole conversation. */
function preview(receipt) {
  const thread = receipt?.thread || [];
  const last = thread[thread.length - 1];
  return {
    count: thread.length,
    lastReply: last?.text || null,
    lastAt: last?.at || null,
    lastBy: last?.byName || null,
  };
}

module.exports = { render, flatten, append, preview };
