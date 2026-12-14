const RentalSheet = require('../models/RentalSheet');
const { claimedDays } = require('../utils/rentalClaims');
const RentalWorker = require('../models/RentalWorker');
const Project = require('../models/Project');

const ApiError = require('../utils/ApiError');
const asyncHandler = require('../utils/asyncHandler');
const { ok, created, paginated } = require('../utils/response');
const { getPage, paginateQuery } = require('../utils/paginate');
const { nextCode } = require('../utils/code');
const approval = require('../utils/approval');
const time = require('../utils/time');
const audit = require('../utils/audit');
const {
  CODE_PREFIX,
  RENTAL_STATUS,
  SHEET_STATUS,
  REQUEST_TYPE,
} = require('../config/constants');

/** Refuses any edit once the chain has had the sheet. */
function assertDraft(sheet) {
  if (sheet.locked || sheet.status !== SHEET_STATUS.DRAFT) {
    throw ApiError.conflict(
      `This sheet is ${sheet.status} and can no longer be edited`,
      'SHEET_LOCKED'
    );
  }
}

/** Keeps every row inside the sheet's own range — a typo cannot pay for March. */
function cleanDays(days, fromKey, toKey) {
  return [...new Set(days)].filter((d) => d >= fromKey && d <= toKey).sort();
}

/** GET /rental-attendance */
exports.list = asyncHandler(async (req, res) => {
  const { page } = getPage(req);
  const filter = {};
  if (req.query.project) filter.project = req.query.project;
  if (req.query.status) filter.status = req.query.status;
  if (req.query.from) filter.fromKey = { $gte: req.query.from };
  if (req.query.to) filter.toKey = { $lte: req.query.to };

  const result = await paginateQuery(RentalSheet, filter, {
    page,
    sort: { fromKey: -1 },
    populate: [
      { path: 'project', select: 'code name' },
      { path: 'createdBy', select: 'code name' },
    ],
    // not lean: `totals` and each row's `amount` are virtuals, and they are
    // the workers / days / money the sheet list is there to show
    lean: false,
  });
  return paginated(res, result);
});

/** GET /rental-attendance/:id */
exports.get = asyncHandler(async (req, res) => {
  const sheet = await RentalSheet.findById(req.params.id)
    .populate('project', 'code name')
    .populate('createdBy', 'code name')
    .populate('rows.worker', 'code name job status');
  if (!sheet) throw ApiError.notFound('Sheet not found', 'SHEET_NOT_FOUND');

  return ok(res, { sheet, totals: sheet.totals, days: time.dayRange(sheet.fromKey, sheet.toKey) });
});

/**
 * POST /rental-attendance
 * body: { projectId, fromKey, toKey, rows: [{ workerId, days: [] }] }
 *
 * Opens a draft. The rate is copied off each worker now, so a rate change next
 * month does not rewrite a sheet that is already signed.
 */
exports.create = asyncHandler(async (req, res) => {
  const { projectId, fromKey, toKey } = req.body;
  if (toKey < fromKey) throw ApiError.badRequest('toKey is before fromKey', 'BAD_RANGE');

  const project = await Project.findById(projectId);
  if (!project) throw ApiError.badRequest('A valid site is required', 'PROJECT_NOT_FOUND');

  const workers = await RentalWorker.find({
    project: project._id,
    status: RENTAL_STATUS.ACTIVE,
  }).select('code name dailyRate');

  // an empty body means "give me every active worker on this site, zero days"
  const asked = req.body.rows?.length
    ? req.body.rows
    : workers.map((w) => ({ workerId: String(w._id), days: [] }));

  const byId = new Map(workers.map((w) => [String(w._id), w]));
  const rows = [];
  const skipped = [];
  for (const row of asked) {
    const worker = byId.get(String(row.workerId));
    if (!worker) {
      skipped.push(row.workerId);
      continue;
    }
    rows.push({
      worker: worker._id,
      workerName: worker.name,
      dailyRate: worker.dailyRate,
      days: cleanDays(row.days || [], fromKey, toKey),
      note: row.note,
    });
  }
  if (!rows.length) {
    throw ApiError.badRequest('No active rental worker on this site', 'NO_WORKERS');
  }

  const sheet = await RentalSheet.create({
    code: await nextCode(CODE_PREFIX.SHEET, 4),
    project: project._id,
    fromKey,
    toKey,
    rows,
    createdBy: req.user.id,
    note: req.body.note,
  });

  return created(
    res,
    { sheet, totals: sheet.totals, skipped },
    skipped.length
      ? 'Sheet opened — some workers are not active on this site and were skipped'
      : 'Sheet opened as a draft'
  );
});

/**
 * PATCH /rental-attendance/:id
 * body: { rows: [{ workerId, days }] } — replaces the days of the rows named.
 */
exports.update = asyncHandler(async (req, res) => {
  const sheet = await RentalSheet.findById(req.params.id);
  if (!sheet) throw ApiError.notFound('Sheet not found', 'SHEET_NOT_FOUND');
  assertDraft(sheet);

  for (const incoming of req.body.rows || []) {
    const row = sheet.rows.find((r) => String(r.worker) === String(incoming.workerId));
    if (!row) continue;
    if (incoming.days) row.days = cleanDays(incoming.days, sheet.fromKey, sheet.toKey);
    if (incoming.note !== undefined) row.note = incoming.note;
  }
  if (req.body.note !== undefined) sheet.note = req.body.note;
  await sheet.save();

  return ok(res, { sheet, totals: sheet.totals }, 'Sheet updated');
});

/**
 * POST /rental-attendance/:id/submit
 * Sends the draft down the chain. Approval locks it and pays the workers.
 */
exports.submit = asyncHandler(async (req, res) => {
  const sheet = await RentalSheet.findById(req.params.id).populate('project', 'name');
  if (!sheet) throw ApiError.notFound('Sheet not found', 'SHEET_NOT_FOUND');
  assertDraft(sheet);

  const worked = sheet.rows.filter((r) => r.days.length);
  if (!worked.length) throw ApiError.badRequest('No day is marked on this sheet', 'SHEET_EMPTY');

  /*
   * The same day cannot be claimed by two sheets — see utils/rentalClaims.
   *
   * Checked on SUBMIT rather than on create: a draft is somebody still
   * working out who was where, and two half-filled drafts overlapping
   * is not yet a mistake. Sending one up is the moment the days are
   * claimed, and that is the moment they must be free.
   *
   * The sheet excludes ITSELF — it is already in the collection, and
   * without that every submit would clash with its own days.
   */
  const claims = await claimedDays(
    worked.map((r) => r.worker), sheet.fromKey, sheet.toKey, { exceptSheet: sheet._id }
  );
  if (claims.size) {
    const clashes = [];
    for (const r of worked) {
      for (const c of claims.get(String(r.worker)) || []) {
        if (!(r.days || []).includes(c.dayKey)) continue;
        clashes.push({
          workerId: r.worker,
          name: r.workerName,
          dayKey: c.dayKey,
          projectId: c.projectId,
          site: c.projectName,
          sheet: c.sheetCode,
          sheetStatus: c.status,
          sameSite: String(c.projectId) === String(sheet.project._id),
        });
      }
    }
    if (clashes.length) {
      const first = clashes.find((c) => !c.sameSite) || clashes[0];
      throw ApiError.conflict(
        `${first.name} is already marked for ${first.dayKey} on ${first.site} (${first.sheet})`,
        first.sameSite ? 'ALREADY_MARKED' : 'MARKED_ELSEWHERE',
        clashes
      );
    }
  }


  const request = await approval.createRequest({
    type: REQUEST_TYPE.RENTAL_ATTENDANCE,
    requester: req.account,
    project: sheet.project._id,
    title: 'حضور العمالة المستأجرة',
    summary: `${sheet.project.name} — ${sheet.fromKey} إلى ${sheet.toKey} — ${worked.length} عامل — ${sheet.totals.amount} ريال`,
    payload: { sheetId: String(sheet._id) },
  });

  sheet.status = SHEET_STATUS.PENDING;
  sheet.request = request._id;
  await sheet.save();

  audit.log(req, {
    action: 'rental_attendance.submit',
    entity: 'RentalSheet',
    entityId: sheet._id,
    entityCode: sheet.code,
    summary: `Sheet ${sheet.code} sent for approval (${request.code})`,
  });

  return created(res, { sheet, request }, 'Sheet sent for approval');
});

/** DELETE /rental-attendance/:id — drafts only. */
exports.remove = asyncHandler(async (req, res) => {
  const sheet = await RentalSheet.findById(req.params.id);
  if (!sheet) throw ApiError.notFound('Sheet not found', 'SHEET_NOT_FOUND');
  assertDraft(sheet);

  await sheet.deleteOne();
  return ok(res, null, 'Draft deleted');
});
