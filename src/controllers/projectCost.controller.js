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
const RentalWorker = require('../models/RentalWorker');
const { toId } = require('../utils/search');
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
/* a month of salary is thirty days here — the same divisor the daily rate
   uses, so the detail rows and the totals cannot disagree */
const SALARY_DIVISOR = 30;
const dailyRate = (salary) => (salary > 0 ? salary / SALARY_DIVISOR : 0);

const CATEGORIES = ['staff', 'rental', 'equipment', 'safety', 'extras'];

/* one copy, read by both the list and the detail shape */
const LABELS = {
  staff: 'موظفوا الشركة',
  rental: 'العمالة الإيجارية',
  equipment: 'المعدات',
  safety: 'السيفتي',
  extras: 'الإضافيات',
};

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


/* ------------------------------------------------------------------
 * ONE SITE, SEVERAL MONTHS — `?site=<id>&month=YYYY-MM&mode=detail`
 *
 * The list view answers "what did every site cost this month". This
 * answers the question you ask next: one site, how its spend moved over
 * the months, and — for the month you are looking at — the actual lines
 * behind each category, with names on them.
 *
 * The whole range is read ONCE and bucketed by month in memory. A month
 * at a time would be five round trips to answer one screen, and the five
 * would not even agree with each other if a sheet were approved midway.
 * ------------------------------------------------------------------ */

/** '2026-08' .. '2026-12' inclusive. */
function monthsBetween(from, to) {
  const out = [];
  let [y, m] = from.split('-').map(Number);
  const [ty, tm] = to.split('-').map(Number);
  /* guarded, so a reversed or absurd range cannot spin here */
  for (let i = 0; i < 120 && (y < ty || (y === ty && m <= tm)); i += 1) {
    out.push(`${y}-${String(m).padStart(2, '0')}`);
    m += 1;
    if (m > 12) { m = 1; y += 1; }
  }
  return out;
}

const addMonths = (month, n) => {
  let [y, m] = month.split('-').map(Number);
  m += n;
  while (m <= 0) { m += 12; y -= 1; }
  while (m > 12) { m -= 12; y += 1; }
  return `${y}-${String(m).padStart(2, '0')}`;
};

const monthOf = (dayKey) => String(dayKey || '').slice(0, 7);
const round = (n) => Math.round(n * 100) / 100;

/** A fresh { staff: 0, rental: 0, ... } */
const zero = () => Object.fromEntries(CATEGORIES.map((c) => [c, 0]));

async function siteDetail(req, res) {
  const siteId = req.query.site || req.query.projectId || req.query.project;
  if (!siteId) throw ApiError.badRequest('A site is required', 'SITE_REQUIRED');

  const project = await Project.findById(toId(siteId))
    .select('name nameEn address district city active')
    .lean()
    .catch(() => null);
  if (!project) throw ApiError.notFound('Site not found', 'PROJECT_NOT_FOUND');

  /* the window. `to` defaults to this month, `from` to five months back,
     which is what fits a trend strip without being a year of scrolling */
  const toMonth = monthOf(req.query.to || time.dayKey());
  const fromMonth = req.query.from ? monthOf(req.query.from) : addMonths(toMonth, -4);
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(fromMonth) || !/^\d{4}-(0[1-9]|1[0-2])$/.test(toMonth)) {
    throw ApiError.badRequest('from and to must be YYYY-MM', 'BAD_MONTH');
  }
  if (fromMonth > toMonth) {
    throw ApiError.badRequest('The range runs backwards', 'BAD_RANGE');
  }
  const months = monthsBetween(fromMonth, toMonth);

  /* the month whose lines are spelled out; defaults to the last in range */
  const focus = req.query.month ? monthOf(req.query.month) : months[months.length - 1];
  if (!months.includes(focus)) {
    throw ApiError.badRequest('month must be inside from..to', 'MONTH_OUT_OF_RANGE');
  }

  const windowFrom = `${fromMonth}-01`;
  const windowTo = `${toMonth}-31`;
  const here = String(project._id);
  const mine = (id) => String(id || '') === here;

  const [staffRows, people, sheets, extras, equipment, issues, items, workers] =
    await Promise.all([
      Attendance.find({
        dayKey: { $gte: windowFrom, $lte: windowTo },
        status: {
          $in: [ATTENDANCE_STATUS.PRESENT, ATTENDANCE_STATUS.LATE, ATTENDANCE_STATUS.EARLY_OUT],
        },
      }).select('user project dayKey').lean(),
      User.find({}).select('name nameEn salary projects').lean(),
      RentalSheet.find({
        status: SHEET_STATUS.APPROVED,
        fromKey: { $lte: windowTo },
        toKey: { $gte: windowFrom },
        project: project._id,
      }).select('project rows').lean(),
      Extra.find({
        status: SHEET_STATUS.APPROVED,
        dayKey: { $gte: windowFrom, $lte: windowTo },
        project: project._id,
      }).select('project rows dayKey').lean(),
      Equipment.find({}).select('code name nameEn assignments').lean(),
      SafetyIssue.find({ issuedKey: { $gte: windowFrom, $lte: windowTo }, project: project._id })
        .select('item itemName name variant quantity issuedKey project').lean(),
      SafetyItem.find({}).select('price name').lean(),
      RentalWorker.find({}).select('name nameEn job').lean(),
    ]);

  const byMonth = new Map(months.map((m) => [m, zero()]));
  const add = (month, cat, amount) => {
    const b = byMonth.get(month);
    if (b) b[cat] += amount;
  };

  /* lines for the focused month only */
  const details = Object.fromEntries(CATEGORIES.map((c) => [c, new Map()]));
  const line = (cat, key, seed) => {
    const m = details[cat];
    if (!m.has(key)) m.set(key, { ...seed, amount: 0 });
    return m.get(key);
  };

  /* ---- staff ---- */
  const personBy = new Map(people.map((u) => [String(u._id), u]));
  let daysWithNoSalary = 0;
  for (const row of staffRows) {
    const person = personBy.get(String(row.user));
    if (!person) continue;
    const site = row.project || person.projects?.[0] || null;
    if (!mine(site)) continue;
    if (!person.salary) { daysWithNoSalary += 1; continue; }

    const month = monthOf(row.dayKey);
    const amount = dailyRate(person.salary);
    add(month, 'staff', amount);
    if (month === focus) {
      const l = line('staff', String(person._id), {
        id: person._id, name: person.name, nameEn: person.nameEn || null,
        days: 0, monthDays: SALARY_DIVISOR, salary: person.salary,
      });
      l.days += 1;
      l.amount += amount;
    }
  }

  /* ---- rental ---- */
  const workerBy = new Map(workers.map((w) => [String(w._id), w]));
  for (const sheet of sheets) {
    for (const row of sheet.rows || []) {
      const w = workerBy.get(String(row.worker));
      for (const day of row.days || []) {
        if (day < windowFrom || day > windowTo) continue;
        const month = monthOf(day);
        const amount = row.dailyRate || 0;
        add(month, 'rental', amount);
        if (month === focus) {
          const l = line('rental', String(row.worker), {
            id: row.worker, name: w?.name || 'عامل', nameEn: w?.nameEn || null,
            job: w?.job || null, days: 0, dailyRate: row.dailyRate || 0,
          });
          l.days += 1;
          l.amount += amount;
        }
      }
    }
  }

  /* ---- equipment ----
     Charged per month it actually stood on the site, so a machine that
     arrived in August and is still here does not land as one lump. */
  for (const item of equipment) {
    for (const a of item.assignments || []) {
      if (!mine(a.project)) continue;
      for (const month of months) {
        const mFrom = `${month}-01`;
        const mTo = `${month}-31`;
        const days = overlapDays(a.fromKey, a.toKey, mFrom, mTo);
        if (days <= 0) continue;
        const amount = days * (a.dailyRate || 0);
        add(month, 'equipment', amount);
        if (month === focus) {
          const l = line('equipment', `${item._id}:${a.fromKey}`, {
            id: item._id, name: item.name, nameEn: item.nameEn || null,
            code: item.code || null, days: 0, price: a.dailyRate || 0,
            description: `${a.fromKey} → ${a.toKey || 'حتى الآن'}`,
          });
          l.days += days;
          l.amount += amount;
        }
      }
    }
  }

  /* ---- safety ---- */
  const priceBy = new Map(items.map((i) => [String(i._id), i.price || 0]));
  let issuesWithNoPrice = 0;
  for (const issue of issues) {
    const price = priceBy.get(String(issue.item)) || 0;
    if (!price) { issuesWithNoPrice += 1; continue; }
    const month = monthOf(issue.issuedKey);
    const amount = price * (issue.quantity || 1);
    add(month, 'safety', amount);
    if (month === focus) {
      const l = line('safety', String(issue.user || issue.worker || issue.name || 'misc'), {
        name: issue.name || 'غير محدد', items: new Map(),
      });
      /*
       * Counted, not repeated. Two issues of the same boot read
       * "حذاء سلامة، حذاء سلامة", which looks like a duplicated row
       * rather than a man who was given two pairs.
       */
      const what = issue.variant ? `${issue.itemName} (${issue.variant})` : issue.itemName;
      l.items.set(what, (l.items.get(what) || 0) + (issue.quantity || 1));
      l.amount += amount;
    }
  }

  /* ---- extras ---- */
  for (const sheet of extras) {
    const month = monthOf(sheet.dayKey);
    for (const row of sheet.rows || []) {
      const amount = row.amount || 0;
      add(month, 'extras', amount);
      if (month === focus) {
        const who = personBy.get(String(row.user)) || workerBy.get(String(row.worker));
        const l = line('extras', String(row.user || row.worker || row._id), {
          name: who?.name || 'غير محدد',
          description: row.note || row.reason || sheet.dayKey,
        });
        l.amount += amount;
      }
    }
  }

  /* ---- shape it ---- */
  const totals = zero();
  const monthsOut = months.map((m) => {
    const b = byMonth.get(m);
    CATEGORIES.forEach((c) => { totals[c] += b[c]; });
    return {
      month: m,
      total: round(CATEGORIES.reduce((s, c) => s + b[c], 0)),
      totals: Object.fromEntries(CATEGORIES.map((c) => [c, round(b[c])])),
    };
  });
  CATEGORIES.forEach((c) => { totals[c] = round(totals[c]); });

  const focusBucket = byMonth.get(focus);
  const monthTotals = Object.fromEntries(CATEGORIES.map((c) => [c, round(focusBucket[c])]));

  return ok(res, {
    project: {
      id: project._id,
      name: project.name,
      nameEn: project.nameEn || null,
      address: project.address || project.district || project.city || null,
      active: project.active !== false,
    },
    fromKey: fromMonth,
    toKey: toMonth,
    total: round(CATEGORIES.reduce((s, c) => s + totals[c], 0)),
    totals,
    months: monthsOut,

    month: focus,
    monthTotal: round(CATEGORIES.reduce((s, c) => s + focusBucket[c], 0)),
    monthTotals,
    details: Object.fromEntries(CATEGORIES.map((c) => [
      c,
    [...details[c].values()]
      .map((l) => {
        if (!l.items) return l;
        const { items, ...rest } = l;
        return {
          ...rest,
          description: [...items.entries()]
            .map(([what, n]) => (n > 1 ? `${what} ×${n}` : what))
            .join('، '),
        };
      })
        .map((l) => ({ ...l, amount: round(l.amount) }))
        .sort((a, b) => b.amount - a.amount),
    ])),

    labels: LABELS,
    notes: {
      daysWithNoSalary,
      issuesWithNoPrice,
      /* equipment is charged off dated assignments; this system keeps no
         separate maintenance ledger, so no maintenance lines appear */
      equipmentMaintenanceTracked: false,
    },
  });
}


exports.costs = asyncHandler(async (req, res) => {
  /* one site in depth, when asked for — the list shape is unchanged for
     everything already reading it */
  if (req.query.mode === 'detail' || req.query.site) return siteDetail(req, res);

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
    labels: LABELS,
    /* said out loud rather than left for somebody to notice in a total */
    notes: {
      daysWithNoSalary: unpriced,
      issuesWithNoPrice: unpricedIssues,
    },
  });
});
