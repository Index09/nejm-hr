const ApiError = require('../utils/ApiError');
const asyncHandler = require('../utils/asyncHandler');
const { ok } = require('../utils/response');
const time = require('../utils/time');
const fieldRules = require('../utils/fieldRules');
const { roleCanReport } = require('../utils/permissions');
const { REPORTS, GROUPS, byKey } = require('../config/reports');

/* Every model a report can reach, handed in rather than required inside the
   catalogue — the catalogue stays a description of reports, not a web of
   imports, and a test can run one against anything. */
const models = {
  Attendance: require('../models/Attendance'),
  User: require('../models/User'),
  Document: require('../models/Document'),
  Custody: require('../models/Custody'),
  RentalWorker: require('../models/RentalWorker'),
  RentalSheet: require('../models/RentalSheet'),
  Extra: require('../models/Extra'),
  SafetyItem: require('../models/SafetyItem'),
  SafetyIssue: require('../models/SafetyIssue'),
  Equipment: require('../models/Equipment'),
  Project: require('../models/Project'),
};

/**
 * GET /reports
 * The التقارير screen: six groups of cards, each card a report this account
 * may actually pull. A report it may not is left out rather than shown and
 * refused — the menu and the gate agree, and the gate is the one that counts.
 */
exports.catalog = asyncHandler(async (req, res) => {
  const allowed = await Promise.all(
    REPORTS.map(async (r) => ((await roleCanReport(req.user.role, r.key)) ? r : null))
  );
  const mine = allowed.filter(Boolean);

  return ok(res, {
    groups: GROUPS
      .map((g) => ({
        ...g,
        reports: mine.filter((r) => r.group === g.key).map((r) => ({
          key: r.key,
          title: r.title,
          titleEn: r.titleEn,
          columns: r.columns,
          permission: `reports:${r.key}:view`,
        })),
      }))
      .filter((g) => g.reports.length),
    /* what the whole catalogue looks like, so the rules screen can offer
       every report as a checkbox even to an account that holds none */
    all: REPORTS.map((r) => ({
      key: r.key, group: r.group, title: r.title, titleEn: r.titleEn,
      permission: `reports:${r.key}:view`,
    })),
  });
});

/**
 * GET /reports/:key?from=&to=&projectId=
 *
 * Runs one report and answers with its columns and plain rows. Formatting is
 * the screen's business; this returns strings and numbers so the same answer
 * can be drawn in a table, printed, or written into a spreadsheet.
 *
 * The gate is here and not only on the menu: a report is data, and a url
 * anyone can type is not a permission.
 */
exports.run = asyncHandler(async (req, res) => {
  const report = byKey[req.params.key];
  if (!report) {
    throw ApiError.notFound(`There is no report called ${req.params.key}`, 'REPORT_NOT_FOUND');
  }

  if (!(await roleCanReport(req.user.role, report.key))) {
    throw ApiError.forbidden(
      `This account is not allowed to pull ${report.title}`,
      'REPORT_DENIED'
    );
  }

  const { from, to } = range(req.query);
  const projectId = req.query.projectId || req.query.project || null;

  /* A report over employee records is cut the same way the staff screen is:
     an HR officer who may not see salaries does not get them in a report
     either, which is the obvious way around a field rule otherwise. */
  const levels = report.fields ? await fieldRules.levelsFor(req.user) : null;

  const rows = await report.run({ from, to, projectId, models, time, levels });

  return ok(res, {
    key: report.key,
    title: report.title,
    titleEn: report.titleEn,
    columns: report.columns,
    rows,
    filters: { from, to, projectId },
    count: rows.length,
    totals: totalsFor(report, rows),
  });
});

/* ------------------------------------------------------------------ */

/**
 * The filter bar sends two dates. Neither is required: with no range a
 * report answers for everything it knows, which is what "المخزون" and
 * "الأجهزة المرتبطة" mean anyway.
 */
function range(query) {
  const clean = (v) => {
    if (!v) return null;
    const s = String(v).slice(0, 10);
    return /^\d{4}-\d{2}-\d{2}$/.test(s) ? s : null;
  };
  let from = clean(query.from);
  let to = clean(query.to);
  /* a backwards range is a slip in the date pickers, not an empty report */
  if (from && to && from > to) [from, to] = [to, from];
  return { from, to };
}

/** Sums the columns a report nominated, by their position. */
function totalsFor(report, rows) {
  if (!report.totals?.length) return null;
  const out = {};
  for (const key of report.totals) {
    const at = report.columns.findIndex((c) => c.key === key);
    if (at < 0) continue;
    out[key] = rows.reduce((a, r) => a + (Number(r[at]) || 0), 0);
  }
  return out;
}
