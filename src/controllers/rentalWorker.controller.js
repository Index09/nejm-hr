const RentalWorker = require('../models/RentalWorker');
const RentalSheet = require('../models/RentalSheet');
const Extra = require('../models/Extra');
const Project = require('../models/Project');
const Request = require('../models/Request');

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
  LEDGER_KIND,
  REQUEST_TYPE,
  REQUEST_STATUS,
  SHEET_STATUS,
} = require('../config/constants');

/** GET /rental-workers */
exports.list = asyncHandler(async (req, res) => {
  const { page } = getPage(req);
  const filter = {};
  if (req.query.status) filter.status = req.query.status;
  if (req.query.project) filter.project = req.query.project;
  if (req.query.search) {
    const rx = new RegExp(String(req.query.search).trim(), 'i');
    filter.$or = [{ name: rx }, { nameEn: rx }, { code: rx }, { iqama: rx }, { job: rx }];
  }

  const result = await paginateQuery(RentalWorker, filter, {
    page,
    sort: { createdAt: -1 },
    select: '-ledger',
    populate: { path: 'project', select: 'code name' },
  });

  const counts = await RentalWorker.aggregate([{ $group: { _id: '$status', n: { $sum: 1 } } }]);
  return paginated(res, result, 'OK', {
    byStatus: Object.fromEntries(counts.map((c) => [c._id, c.n])),
  });
});

/** GET /rental-workers/:id — the worker plus what he costs and is owed. */
exports.get = asyncHandler(async (req, res) => {
  const worker = await RentalWorker.findById(req.params.id)
    .populate('project', 'code name')
    .populate('addedBy', 'code name');
  if (!worker) throw ApiError.notFound('Worker not found', 'WORKER_NOT_FOUND');

  const [sheets, extras] = await Promise.all([
    RentalSheet.countDocuments({ 'rows.worker': worker._id, status: SHEET_STATUS.APPROVED }),
    Extra.countDocuments({ 'rows.worker': worker._id, status: SHEET_STATUS.APPROVED }),
  ]);

  const daysWorked = worker.ledger.filter((l) => l.sheet).length;
  return ok(res, {
    worker,
    stats: { sheets, extras, ledgerLines: worker.ledger.length, daysWorked },
    balance: worker.balance,
  });
});

/**
 * POST /rental-workers
 * Creates the worker at `pending` AND raises the appointment request in the
 * same call — a worker who was never approved can never appear on a sheet.
 */
exports.create = asyncHandler(async (req, res) => {
  const { name, job, dailyRate, projectId, startKey } = req.body;

  const project = await Project.findById(projectId);
  if (!project) throw ApiError.badRequest('A valid site is required', 'PROJECT_NOT_FOUND');

  if (req.body.iqama && (await RentalWorker.findOne({ iqama: req.body.iqama }))) {
    throw ApiError.conflict('A worker with this iqama already exists', 'WORKER_EXISTS');
  }

  const worker = await RentalWorker.create({
    ...req.body,
    code: await nextCode(CODE_PREFIX.RENTAL, 4),
    project: project._id,
    status: RENTAL_STATUS.PENDING,
    addedBy: req.user.id,
  });

  const request = await approval.createRequest({
    type: REQUEST_TYPE.APPOINT_WORKER,
    requester: req.account,
    project: project._id,
    title: 'تعيين عامل إيجاري',
    summary: `${name} — ${job} — ${dailyRate} ريال/يوم — ${project.name}`,
    payload: { workerId: String(worker._id), startKey: startKey || time.dayKey() },
  });

  audit.log(req, {
    action: 'rental.create',
    entity: 'RentalWorker',
    entityId: worker._id,
    entityCode: worker.code,
    summary: `Rental worker ${worker.name} raised for appointment (${request.code})`,
  });

  return created(res, { worker, request }, 'Worker created — appointment sent for approval');
});

/** PATCH /rental-workers/:id — details only; status moves through requests. */
exports.update = asyncHandler(async (req, res) => {
  const worker = await RentalWorker.findById(req.params.id);
  if (!worker) throw ApiError.notFound('Worker not found', 'WORKER_NOT_FOUND');

  const before = { dailyRate: worker.dailyRate, project: worker.project, job: worker.job };
  ['name', 'nameEn', 'job', 'nationality', 'iqama', 'phone', 'supplier', 'project', 'dailyRate']
    .forEach((f) => {
      if (req.body[f] !== undefined) worker[f] = req.body[f];
    });
  await worker.save();

  audit.log(req, {
    action: 'rental.update',
    entity: 'RentalWorker',
    entityId: worker._id,
    entityCode: worker.code,
    summary: `Rental worker ${worker.name} updated`,
    before,
    after: { dailyRate: worker.dailyRate, project: worker.project, job: worker.job },
  });

  return ok(res, { worker }, 'Worker updated');
});

/**
 * POST /rental-workers/:id/stop
 * Raises the stop request. He keeps working until the last signature.
 */
exports.stop = asyncHandler(async (req, res) => {
  const worker = await RentalWorker.findById(req.params.id).populate('project', 'name');
  if (!worker) throw ApiError.notFound('Worker not found', 'WORKER_NOT_FOUND');
  if (worker.status === RENTAL_STATUS.STOPPED) {
    throw ApiError.conflict('This worker is already stopped', 'ALREADY_STOPPED');
  }

  const open = await Request.findOne({
    type: REQUEST_TYPE.STOP_WORKER,
    status: REQUEST_STATUS.PENDING,
    'payload.workerId': String(worker._id),
  });
  if (open) throw ApiError.conflict('A stop request is already waiting', 'STOP_PENDING');

  const request = await approval.createRequest({
    type: REQUEST_TYPE.STOP_WORKER,
    requester: req.account,
    project: worker.project?._id,
    title: 'إيقاف عامل إيجاري',
    summary: `${worker.name} — ${req.body.reason}`,
    payload: {
      workerId: String(worker._id),
      stopKey: req.body.stopKey || time.dayKey(),
      reason: req.body.reason,
    },
  });

  return created(
    res,
    { request, balanceStillOwed: worker.balance },
    'Stop request sent for approval'
  );
});

/** GET /rental-workers/:id/ledger — the statement, newest first. */
exports.ledger = asyncHandler(async (req, res) => {
  const worker = await RentalWorker.findById(req.params.id).select('code name ledger').lean();
  if (!worker) throw ApiError.notFound('Worker not found', 'WORKER_NOT_FOUND');

  const lines = [...worker.ledger].sort((a, b) => (a.date < b.date ? 1 : -1));
  const credit = lines.filter((l) => l.amount > 0).reduce((s, l) => s + l.amount, 0);
  const debit = lines.filter((l) => l.amount < 0).reduce((s, l) => s + l.amount, 0);

  return ok(res, {
    worker: { id: worker._id, code: worker.code, name: worker.name },
    lines,
    totals: { credit, debit: Math.abs(debit), balance: credit + debit },
  });
});

/**
 * POST /rental-workers/:id/ledger
 * body: { kind, description, amount, date? }
 * `kind` decides the sign, so a caller can never post a negative credit.
 */
exports.addLedgerLine = asyncHandler(async (req, res) => {
  const worker = await RentalWorker.findById(req.params.id);
  if (!worker) throw ApiError.notFound('Worker not found', 'WORKER_NOT_FOUND');

  const amount = Math.abs(Number(req.body.amount));
  const signed = req.body.kind === LEDGER_KIND.DEBIT ? -amount : amount;

  worker.ledger.push({
    date: req.body.date || time.dayKey(),
    description: req.body.description,
    amount: signed,
    kind: req.body.kind,
    by: req.user.id,
  });
  await worker.save();

  audit.log(req, {
    action: 'rental.ledger',
    entity: 'RentalWorker',
    entityId: worker._id,
    entityCode: worker.code,
    summary: `${req.body.kind} ${amount} — ${req.body.description} (${worker.name})`,
  });

  return created(res, { balance: worker.balance, line: worker.ledger.at(-1) }, 'Line added');
});

/** DELETE /rental-workers/:id — only while nothing has been recorded for him. */
exports.remove = asyncHandler(async (req, res) => {
  const worker = await RentalWorker.findById(req.params.id);
  if (!worker) throw ApiError.notFound('Worker not found', 'WORKER_NOT_FOUND');

  const onSheet = await RentalSheet.countDocuments({ 'rows.worker': worker._id });
  if (onSheet || worker.ledger.length) {
    throw ApiError.conflict(
      'This worker already has attendance or statement lines — stop him instead',
      'WORKER_IN_USE'
    );
  }

  await worker.deleteOne();
  audit.log(req, {
    action: 'rental.delete',
    entity: 'RentalWorker',
    entityCode: worker.code,
    summary: `Rental worker ${worker.name} deleted`,
  });

  return ok(res, null, 'Worker deleted');
});
