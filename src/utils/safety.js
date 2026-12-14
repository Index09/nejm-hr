const SafetyItem = require('../models/SafetyItem');
const SafetyIssue = require('../models/SafetyIssue');
const { dayKey, daysUntil } = require('./time');

/**
 * "Has this person had this item recently?"
 *
 * Shared by the order screen (which shows the warning while the request is
 * being written) and by the handler (which freezes it onto the issue row).
 * A warning never blocks: gear genuinely gets lost and broken.
 */
async function reissueWarning(item, who, at = dayKey()) {
  const last = await SafetyIssue.lastIssue(item._id || item, who);
  if (!last) return { warn: false, lastIssuedKey: null, daysSince: null, windowDays: item.reissueDays };

  const daysSince = daysUntil(at, last.issuedKey);
  return {
    warn: daysSince < item.reissueDays,
    lastIssuedKey: last.issuedKey,
    daysSince,
    windowDays: item.reissueDays,
  };
}

/**
 * Hands out one line of an approved order: writes the issue row and takes the
 * quantity off the shelf. Stock is decremented with a guarded `$inc` so two
 * orders approved at the same moment cannot push it below zero.
 */
async function issue({ item, who, variant = null, quantity = 1, at = dayKey(), project, request, by }) {
  const warning = await reissueWarning(item, who, at);

  const updated = await SafetyItem.findOneAndUpdate(
    { _id: item._id, quantity: { $gte: quantity } },
    { $inc: { quantity: -quantity } },
    { new: true }
  );
  if (!updated) {
    return { issued: false, reason: 'out of stock', item: item.name, available: item.quantity };
  }

  const row = await SafetyIssue.create({
    ...who,
    name: who.name,
    item: item._id,
    itemName: item.name,
    variant: variant || null,
    quantity,
    issuedKey: at,
    project,
    request,
    issuedBy: by,
    earlyReissue: warning.warn,
    previousIssuedKey: warning.lastIssuedKey,
  });

  return {
    issued: true,
    item: item.name,
    variant: variant || null,
    remaining: updated.quantity,
    low: updated.quantity <= updated.minQuantity,
    earlyReissue: warning.warn,
    issueId: row._id,
  };
}

module.exports = { reissueWarning, issue };
