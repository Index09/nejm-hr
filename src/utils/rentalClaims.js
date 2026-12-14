const RentalSheet = require('../models/RentalSheet');
const { SHEET_STATUS } = require('../config/constants');

/**
 * Which days a set of rental workers is ALREADY marked present for, and
 * where.
 *
 * A rental worker is billed by the day. The same day claimed on two
 * sheets is the same day paid for twice — once to each site — and the
 * man cannot have worked both. Nothing in the database stopped that
 * before this: the phone was asked to police it, which only works until
 * two people mark the same morning from two different phones.
 *
 * A REJECTED sheet claims nobody; its days went back. Everything else
 * does, draft and pending included — a day waiting on a signature is
 * still spoken for, and letting a second site take it would mean one of
 * the two sheets has to be unpicked after the fact.
 *
 * @param workerIds  the workers to check
 * @param fromKey    first day of the period, inclusive
 * @param toKey      last day, inclusive
 * @param opts.exceptSheet  a sheet to ignore — itself, when re-saving one
 * @returns Map worker-id -> [{ dayKey, projectId, projectName, sheetId, sheetCode, status }]
 */
async function claimedDays(workerIds, fromKey, toKey, opts = {}) {
  const ids = (workerIds || []).filter(Boolean);
  const out = new Map();
  if (!ids.length || !fromKey || !toKey) return out;

  const sheets = await RentalSheet.find({
    status: { $ne: SHEET_STATUS.REJECTED },
    'rows.worker': { $in: ids },
    /* a sheet can only hold days inside its own period, so one whose
       period misses ours entirely cannot claim any of our days */
    fromKey: { $lte: toKey },
    toKey: { $gte: fromKey },
    ...(opts.exceptSheet ? { _id: { $ne: opts.exceptSheet } } : {}),
  })
    .populate('project', 'name')
    .select('code status project rows fromKey toKey')
    .lean();

  const wanted = new Set(ids.map(String));
  for (const sheet of sheets) {
    for (const row of sheet.rows || []) {
      if (!wanted.has(String(row.worker))) continue;
      for (const dayKey of row.days || []) {
        if (dayKey < fromKey || dayKey > toKey) continue;
        const key = String(row.worker);
        if (!out.has(key)) out.set(key, []);
        out.get(key).push({
          dayKey,
          projectId: sheet.project?._id || null,
          projectName: sheet.project?.name || null,
          sheetId: sheet._id,
          sheetCode: sheet.code,
          status: sheet.status,
        });
      }
    }
  }

  for (const list of out.values()) list.sort((a, b) => (a.dayKey < b.dayKey ? -1 : 1));
  return out;
}

/**
 * The same thing, narrowed to days claimed by a site OTHER than this one.
 *
 * `projectId` may be null — then nothing is "elsewhere", because there
 * is no "here" to compare against, and every claim is returned.
 */
function elsewhere(claims, projectId) {
  if (!projectId) return claims;
  const here = String(projectId);
  const out = new Map();
  for (const [worker, list] of claims) {
    const away = list.filter((c) => String(c.projectId) !== here);
    if (away.length) out.set(worker, away);
  }
  return out;
}

module.exports = { claimedDays, elsewhere };
