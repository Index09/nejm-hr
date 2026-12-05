const Counter = require('../models/Counter');

/**
 * Atomic, gap-free sequence numbers for human-readable codes
 * (EMP-1107, LV-0219, MA-1184 ...).
 */
async function nextSequence(key) {
  const doc = await Counter.findOneAndUpdate(
    { key },
    { $inc: { value: 1 } },
    { new: true, upsert: true }
  );
  return doc.value;
}

/** `EMP-0204` style. */
async function nextCode(prefix, pad = 4) {
  const n = await nextSequence(prefix);
  return `${prefix}-${String(n).padStart(pad, '0')}`;
}

/** `LV-2026-0219` style, one counter per prefix+year. */
async function nextYearlyCode(prefix, pad = 4, year = new Date().getUTCFullYear()) {
  const n = await nextSequence(`${prefix}:${year}`);
  return `${prefix}-${year}-${String(n).padStart(pad, '0')}`;
}

/** Starts a counter at `value` so seeded data and new data never collide. */
async function ensureSequenceAtLeast(key, value) {
  const doc = await Counter.findOne({ key });
  if (!doc) return Counter.create({ key, value });
  if (doc.value < value) {
    doc.value = value;
    await doc.save();
  }
  return doc;
}

module.exports = { nextSequence, nextCode, nextYearlyCode, ensureSequenceAtLeast };
