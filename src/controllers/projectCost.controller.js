const Project = require('../models/Project');
const User = require('../models/User');
const Attendance = require('../models/Attendance');
const Equipment = require('../models/Equipment');
const Extra = require('../models/Extra');
const RentalSheet = require('../models/RentalSheet');
const SafetyIssue = require('../models/SafetyIssue');
const SafetyItem = require('../models/SafetyItem');
const asyncHandler = require('../utils/asyncHandler');
const ApiError = require('../utils/ApiError');
const { ok } = require('../utils/response');
const time = require('../utils/time');
const {
  ATTENDANCE_STATUS,
  SHEET_STATUS,
} = require('../config/constants');

/* ------------------------------------------------------------------
 * GET /projects/costs?month=YYYY-MM
 *
 * What each site cost in a month, split five ways: company staff, rental
 * labour, equipment, safety gear and extras.
 *
 * Every figure is attributed to the site the work actually happened on,
 * not to the site somebody is assigned to on paper — a man sent to another
 * yard for a week costs that yard, because his attendance rows say so.
 * The five parts always add to the site's total, and the sites always add
 * to the headline: a screen that shows both must never be able to show
 * two different answers.
 * ------------------------------------------------------------------ */

/** A day's pay. Thirty to the month, the same divisor payroll uses. */
const dailyRate = (salary) => (salary > 0 ? salary / 30 : 0);

const CATEGORIES = ['staff', 'rental', 'equipment', 'safety', 'extras'];

/** `2026-12` → the first and last day in it. */
function monthWindow(month) {
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(String(month || ''))) {
    throw ApiError.badRequest('`month` must be YYYY-MM', 'BAD_MONTH');
  }
  const [y, m] = String(month).split('-').map(Number);
  const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return { fromKey: `${month}-01`, toKey: `${month}-${String(last).padStart(2, '0')}` };
}

/** How many days of [fromKey,toKey] fall inside the month. */
function overlapDays(fromKey, toKey, windowFrom, windowTo) {
  const start = fromKey > windowFrom ? fromKey : windowFrom;
  const end = (toKey && toKey < windowTo) ? toKey : windowTo;
  if (start > end) return 0;
  return time.daysBetween(start, end);
}

exports.costs = asyncHandler(async (req, res) => {
  const month = req.query.month || time.dayKey().slice(0, 7);
  const { fromKey, toKey } = monthWindow(month);
  const onlyProject = req.query.projectId || null;

  const projects = await Project.find(onlyProject ? { _id: onlyProject } : {})
    .select('name nameEn location address district city active')
    .sort({ name: 1 })
    .lean();
  if (onlyProject && !projects.length) {
    throw ApiError.notFound('Site not found', 'PROJECT_NOT_FOUND');
  }

  /* one bucket per site, plus a bucket for work nobody filed against one */
  const buckets = new Map();
  const bucketFor = (id) => {
    const key = String(id || 'unassigned');
    if (!buckets.has(key)) {
      buckets.set(key, Object.fromEntries(CATEGORIES.map((c) => [c, 0])));
    }
    return buckets.get(key);
  };
  projects.forEach((p) => bucketFor(p._id));
  const wanted = onlyProject ? new Set([String(onlyProject)]) : null;
  const keep = (id) => !wanted || wanted.has(String(id));

  const [staffRows, salaries, sheets, extras, equipment, issues, items] = await Promise.all([
    Attendance.find({
      dayKey: { $gte: fromKey, $lte: toKey },
      status: { $in: [ATTENDANCE_STATUS.PRESENT, ATTENDANCE_STATUS.LATE, ATTENDANCE_STATUS.EARLY_OUT] },
    }).select('user project dayKey').lean(),
    User.find({}).select('salary projects').lean(),
    RentalSheet.find({
      status: SHEET_STATUS.APPROVED,
      fromKey: { $lte: toKey },
      toKey: { $gte: fromKey },
    }).select('project rows').lean(),
    Extra.find({
      status: SHEET_STATUS.APPROVED,
      dayKey: { $gte: fromKey, $lte: toKey },
    }).select('project rows').lean(),
    Equipment.find({}).select('code assignments').lean(),
    SafetyIssue.find({ issuedKey: { $gte: fromKey, $lte: toKey } })
      .select('item project quantity').lean(),
    SafetyItem.find({}).select('price').lean(),
  ]);

  /* ---- 1. company staff ----
     A salaried man costs a day's pay for each day he worked, charged to the
     site he actually punched at. Days with no site on them are charged to
     the site he is assigned to, so a man's pay never silently disappears. */
  const salaryBy = Object.fromEntries(salaries.map((u) => [String(u._id), u]));
  let unpriced = 0;
  for (const row of staffRows) {
    const person = salaryBy[String(row.user)];
    if (!person) continue;
    if (!person.salary) { unpriced += 1; continue; }
    const site = row.project || person.projects?.[0] || null;
    if (!keep(site)) continue;
    bucketFor(site).staff += dailyRate(person.salary);
  }

  /* ---- 2. rental labour ----
     Off the approved sheets, which already hold the rate of the day they
     were raised rather than today's. Only the days inside the month count:
     a sheet that straddles the turn of the month belongs to both. */
  for (const sheet of sheets) {
    if (!keep(sheet.project)) continue;
    const b = bucketFor(sheet.project);
    for (const row of sheet.rows || []) {
      const days = (row.days || []).filter((d) => d >= fromKey && d <= toKey).length;
      b.rental += days * (row.dailyRate || 0);
    }
  }

  /* ---- 3. equipment ----
     Days on site × the rate frozen on that stay. A machine still there is
     charged to the end of the month, not to the end of time. */
  for (const item of equipment) {
    for (const a of item.assignments || []) {
      if (!keep(a.project)) continue;
      const days = overlapDays(a.fromKey, a.toKey, fromKey, toKey);
      if (days > 0) bucketFor(a.project).equipment += days * (a.dailyRate || 0);
    }
  }

  /* ---- 4. safety gear ----
     Quantity × the one standing price per item. An item nobody has priced
     counts as nothing and is reported, rather than quietly costing zero. */
  const priceBy = Object.fromEntries(items.map((i) => [String(i._id), i.price || 0]));
  let unpricedIssues = 0;
  for (const issue of issues) {
    if (!keep(issue.project)) continue;
    const price = priceBy[String(issue.item)] || 0;
    if (!price) unpricedIssues += 1;
    bucketFor(issue.project).safety += (issue.quantity || 1) * price;
  }

  /* ---- 5. extras ---- */
  for (const sheet of extras) {
    if (!keep(sheet.project)) continue;
    const b = bucketFor(sheet.project);
    for (const row of sheet.rows || []) b.extras += row.amount || 0;
  }

  /* ---- shape it ---- */
  const round = (n) => Math.round(n);
  const rows = projects.map((p) => {
    const b = bucketFor(p._id);
    const breakdown = Object.fromEntries(CATEGORIES.map((c) => [c, round(b[c])]));
    const total = CATEGORIES.reduce((n, c) => n + breakdown[c], 0);
    return {
      id: p._id,
      name: p.name,
      nameEn: p.nameEn || null,
      address: p.address || p.district || p.city || null,
      active: p.active !== false,
      total,
      breakdown,
      /* what the bar draws, so every client splits it the same way */
      share: Object.fromEntries(CATEGORIES.map((c) =>
        [c, total ? Math.round((breakdown[c] / total) * 100) : 0])),
    };
  }).sort((a, b) => b.total - a.total);

  /* work filed against no site at all — reported rather than dropped, or
     the per-site rows would quietly fail to add up to the headline */
  const loose = buckets.get('unassigned');
  const unassigned = loose && CATEGORIES.some((c) => round(loose[c]) > 0)
    ? {
      total: CATEGORIES.reduce((n, c) => n + round(loose[c]), 0),
      breakdown: Object.fromEntries(CATEGORIES.map((c) => [c, round(loose[c])])),
    }
    : null;

  const totals = Object.fromEntries(CATEGORIES.map((c) =>
    [c, rows.reduce((n, r) => n + r.breakdown[c], 0) + (unassigned?.breakdown[c] || 0)]));
  const grand = CATEGORIES.reduce((n, c) => n + totals[c], 0);

  return ok(res, {
    month,
    fromKey,
    toKey,
    total: grand,
    totals,
    share: Object.fromEntries(CATEGORIES.map((c) =>
      [c, grand ? Math.round((totals[c] / grand) * 100) : 0])),
    projects: rows,
    unassigned,
    /* the labels the cards draw, so a client never hard-codes Arabic */
    labels: {
      staff: 'موظفوا الشركة',
      rental: 'العمالة الإيجارية',
      equipment: 'المعدات',
      safety: 'السيفتي',
      extras: 'الإضافيات',
    },
    /* said out loud rather than left for somebody to notice in a total */
    notes: {
      daysWithNoSalary: unpriced,
      issuesWithNoPrice: unpricedIssues,
    },
  });
});
