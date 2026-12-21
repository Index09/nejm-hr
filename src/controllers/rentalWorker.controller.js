const RentalWorker = require('../models/RentalWorker');
const RentalSheet = require('../models/RentalSheet');
const Extra = require('../models/Extra');
const Project = require('../models/Project');
const Request = require('../models/Request');

const ApiError = require('../utils/ApiError');
const asyncHandler = require('../utils/asyncHandler');
const { Types } = require('mongoose');
const { textFilter, toId } = require('../utils/search');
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
  LEDGER_SOURCE,
  EXTRA_PAY,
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
  const search = textFilter(req.query, ['name', 'nameEn', 'code', 'iqama', 'job']);
  if (search) Object.assign(filter, search);

  const result = await paginateQuery(RentalWorker, filter, {
    page,
    sort: { createdAt: -1 },
    select: '-ledger',
    populate: { path: 'project', select: 'code name' },
  });

  /*
   * `paidUntil` is the SAME value as `paidTo`, under the name the
   * dashboard asks for. The stored field is `paidTo` and stays the one
   * truth; this is an alias on the way out so one screen's wording does
   * not force a migration. If the name is ever settled, drop whichever
   * of the two loses — they can never disagree, because there is only
   * one of them underneath.
   */
  result.items = result.items.map((w) => ({ ...w, paidUntil: w.paidTo ?? null }));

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
    /* `paidUntil` mirrors `paidTo`, as in the list above. */
    worker: { ...worker.toJSON(), paidUntil: worker.paidTo ?? null },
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
  const worker = await RentalWorker.findById(req.params.id).populate('project', 'name');
  if (!worker) throw ApiError.notFound('Worker not found', 'WORKER_NOT_FOUND');

  const wasOn = worker.project ? { id: worker.project._id, name: worker.project.name } : null;

  /*
   * Moving a man to another site.
   *
   * `projectId` AND `project`: create takes `projectId`, this took only
   * `project`, so a client that sent the same field name to both got
   * "Worker updated" with a 200 and nothing moved. A wrong answer nobody
   * can see is wrong — and the client has no reason to suspect the two
   * routes disagree about what the field is called.
   */
  const wanted = req.body.projectId !== undefined ? req.body.projectId : req.body.project;
  let moved = null;

  if (wanted !== undefined) {
    /*
     * A rental worker is always somewhere: `create` requires a site, so
     * letting an edit clear it would leave a man his own record cannot
     * place, and every per-site total quietly short by one.
     */
    if (wanted === null || wanted === '') {
      throw ApiError.badRequest('A rental worker must be on a site', 'PROJECT_REQUIRED');
    }

    /*
     * The site has to EXIST. Without this, a mistyped id was stored as
     * written and answered 200: the man then belonged to a site nobody
     * could open, vanished from every site's list, and still drew a
     * daily rate. `create` has always checked; this did not.
     */
    /* toId first: findById on an unparseable id throws a cast error, which
       is a 500 for what is only a bad request */
    const id = toId(wanted);
    const project = id instanceof Types.ObjectId ? await Project.findById(id) : null;
    if (!project) throw ApiError.badRequest('A valid site is required', 'PROJECT_NOT_FOUND');

    if (!wasOn || String(project._id) !== String(wasOn.id)) {
      moved = { from: wasOn, to: { id: project._id, name: project.name } };
    }
    worker.project = project._id;
  }

  const before = { dailyRate: worker.dailyRate, project: wasOn?.id || null, job: worker.job };
  ['name', 'nameEn', 'job', 'nationality', 'iqama', 'phone', 'supplier', 'dailyRate']
    .forEach((f) => {
      if (req.body[f] !== undefined) worker[f] = req.body[f];
    });
  await worker.save();

  /*
   * The move is spelled out by NAME, not by id. "Rental worker updated"
   * against two ObjectIds is unreadable months later, and moving a man
   * between sites is exactly the entry somebody comes back to read —
   * usually while arguing about whose budget he was on.
   *
   * Past work does NOT follow him. Every rental sheet carries its own
   * `project`, so days already claimed stay charged to the site that
   * claimed them; this only decides where he counts from now on.
   */
  audit.log(req, {
    action: moved ? 'rental.move' : 'rental.update',
    entity: 'RentalWorker',
    entityId: worker._id,
    entityCode: worker.code,
    summary: moved
      ? `${worker.name}: ${moved.from?.name || 'بدون موقع'} ← ${moved.to.name}`
      : `Rental worker ${worker.name} updated`,
    before,
    after: { dailyRate: worker.dailyRate, project: worker.project, job: worker.job },
  });

  await worker.populate('project', 'code name');
  return ok(res, { worker, moved }, moved ? 'تم نقل العامل' : 'Worker updated');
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


function byNewest(a, b) {
  if (a.date !== b.date) return a.date < b.date ? 1 : -1;
  const at = a.createdAt ? new Date(a.createdAt).getTime() : 0;
  const bt = b.createdAt ? new Date(b.createdAt).getTime() : 0;
  if (at !== bt) return bt - at;
  return String(b._id).localeCompare(String(a._id));
}

/**
 * GET /rental-workers/:id/ledger
 * `?order=asc` reads the statement forwards, the way a ledger is
 * normally printed; the default is newest first, for a screen.
 */
exports.ledger = asyncHandler(async (req, res) => {
  const worker = await RentalWorker.findById(req.params.id).select('code name ledger').lean();
  if (!worker) throw ApiError.notFound('Worker not found', 'WORKER_NOT_FOUND');

  const asc = req.query.order === 'asc';
  const lines = [...worker.ledger].sort(asc ? (a, b) => byNewest(b, a) : byNewest);

  const credit = lines.filter((l) => l.amount > 0).reduce((s, l) => s + l.amount, 0);
  const debit = lines.filter((l) => l.amount < 0).reduce((s, l) => s + l.amount, 0);

  /* the balance as it stood after each line, read in the order the
     statement is printed — what a man actually asks when he looks at it */
  let running = asc ? 0 : credit + debit;
  const withRunning = lines.map((l) => {
    if (asc) { running += l.amount; return { ...l, balanceAfter: running }; }
    const after = running;
    running -= l.amount;
    return { ...l, balanceAfter: after };
  });

  return ok(res, {
    worker: { id: worker._id, code: worker.code, name: worker.name },
    lines: withRunning,
    order: asc ? 'asc' : 'desc',
    totals: { credit, debit: Math.abs(debit), balance: credit + debit },
  });
});

/**
 * GET /rental-workers/statements
 *
 * The كشوف الحساب tab: every worker's statement on one page, instead of
 * opening them one at a time. The same figures as `GET /:id/ledger`,
 * totalled per worker rather than listed line by line.
 *
 * The balance is NOT a stored number. It is the sum of a worker's own
 * statement lines, and every column here is a slice of that same sum, so
 * they cannot drift apart:
 *
 *   dues    credits off a rental attendance sheet   — days he worked
 *   extras  extras carried onto his statement       — إضافات مرحلة
 *   manual  credits typed in by hand                — سلفة, بدل سكن
 *   spent   everything debited                      — paid out or deducted
 *   -----------------------------------------------------------------
 *   balance dues + extras + manual − spent
 *
 * Each is given on its own because the screen shows them as separate
 * columns, and a client should never have to work one out by subtraction.
 *
 * `?pending=1` adds `stagedExtras`: approved extras NOT yet carried onto
 * the statement. They are deliberately outside the balance — nobody is
 * owed them until somebody moves them — but they are what the office
 * looks at before running a payroll. It costs a second query, so it is
 * asked for rather than always paid for.
 */
exports.statements = asyncHandler(async (req, res) => {
  const { page } = getPage(req);

  const filter = {};
  if (req.query.status) filter.status = req.query.status;
  /* cast: this filter feeds the ledger totals aggregate, which does not
     cast ids for you — see toId in utils/search */
  if (req.query.project) filter.project = toId(req.query.project);
  /* the search box says «اسم العامل أو الكود أو الإقامة» — and job and
     supplier too, since they cost nothing and are what people also type */
  const search = textFilter(req.query, ['name', 'nameEn', 'code', 'iqama', 'job', 'supplier']);
  if (search) Object.assign(filter, search);

  /* a statement can be asked for over a period; with no dates it is his
     whole statement, which is what the screen shows */
  const asked = [req.query.from || req.query.fromKey || null,
    req.query.to || req.query.toKey || null];
  const [fromKey, toKey] = asked[0] && asked[1] && asked[0] > asked[1]
    ? [asked[1], asked[0]] : asked;
  const inRange = (l) => (!fromKey || l.date >= fromKey) && (!toKey || l.date <= toKey);

  const result = await paginateQuery(RentalWorker, filter, {
    page,
    sort: { code: 1 },
    populate: { path: 'project', select: 'code name' },
  });

  /*
   * A line written before `source` existed has none. Those are read the
   * way they were created: one carrying a `sheet` is a day he worked,
   * and anything else was typed in by hand — which is what the model
   * now defaults to anyway.
   */
  const sourceOf = (l) => l.source || (l.sheet ? LEDGER_SOURCE.SHEET : LEDGER_SOURCE.MANUAL);

  const rows = result.items.map((w) => {
    const lines = (w.ledger || []).filter(inRange);

    let dues = 0; let extras = 0; let manual = 0; let spent = 0;
    for (const l of lines) {
      if (l.amount < 0) { spent += -l.amount; continue; }
      const src = sourceOf(l);
      if (src === LEDGER_SOURCE.SHEET) dues += l.amount;
      else if (src === LEDGER_SOURCE.EXTRA) extras += l.amount;
      else manual += l.amount;
    }

    const last = lines.reduce((a, l) => (!a || l.date > a ? l.date : a), null);

    return {
      id: w._id,
      code: w.code,
      name: w.name,
      nameEn: w.nameEn || null,
      job: w.job,
      iqama: w.iqama || null,
      supplier: w.supplier || null,
      status: w.status,
      project: w.project
        ? { id: w.project._id, code: w.project.code, name: w.project.name }
        : null,
      dailyRate: w.dailyRate,

      dues,
      extras,
      manual,
      spent,
      /* what he is owed. Negative means HE owes the company, which is a
         real state — a man advanced more than he has worked — and it is
         never clamped away here */
      balance: dues + extras + manual - spent,

      movements: lines.length,
      daysWorked: lines.filter((l) => sourceOf(l) === LEDGER_SOURCE.SHEET).length,
      lastMovement: last,
      paidTo: w.paidTo || null,
      paidUntil: w.paidTo || null,
    };
  });

  /* approved extras still waiting to be carried onto a statement */
  if (req.query.pending === '1' || req.query.pending === 'true') {
    const ids = rows.map((r) => r.id);
    const dayRange = fromKey || toKey
      ? { dayKey: { ...(fromKey ? { $gte: fromKey } : {}), ...(toKey ? { $lte: toKey } : {}) } }
      : {};
    const staged = await Extra.aggregate([
      { $match: { status: SHEET_STATUS.APPROVED, ...dayRange } },
      { $unwind: '$rows' },
      { $match: { 'rows.worker': { $in: ids }, 'rows.pay': EXTRA_PAY.NONE } },
      { $group: { _id: '$rows.worker', amount: { $sum: '$rows.amount' }, n: { $sum: 1 } } },
    ]);
    const byWorker = Object.fromEntries(staged.map((e) => [String(e._id), e]));
    rows.forEach((r) => {
      const e = byWorker[String(r.id)];
      r.stagedExtras = e ? e.amount : 0;
      r.stagedExtraRows = e ? e.n : 0;
    });
  }

  /*
   * «إجمالي المستحق للعمال» — across EVERY worker the filter matches,
   * not just the twenty on this page. A total that added up only the
   * current page would change as the user pages through it, which is
   * worse than showing no total at all.
   */
  const sourceExpr = {
    $ifNull: ['$ledger.source',
      { $cond: [{ $ifNull: ['$ledger.sheet', false] }, LEDGER_SOURCE.SHEET, LEDGER_SOURCE.MANUAL] }],
  };
  const amount = { $ifNull: ['$ledger.amount', 0] };
  const [totals] = await RentalWorker.aggregate([
    { $match: filter },
    { $unwind: { path: '$ledger', preserveNullAndEmptyArrays: true } },
    ...(fromKey || toKey
      ? [{
        $match: {
          $or: [
            { ledger: null },
            {
              'ledger.date': {
                ...(fromKey ? { $gte: fromKey } : {}),
                ...(toKey ? { $lte: toKey } : {}),
              },
            },
          ],
        },
      }]
      : []),
    {
      $group: {
        _id: null,
        balance: { $sum: amount },
        dues: {
          $sum: {
            $cond: [{ $and: [{ $gt: [amount, 0] },
              { $eq: [sourceExpr, LEDGER_SOURCE.SHEET] }] }, amount, 0],
          },
        },
        extras: {
          $sum: {
            $cond: [{ $and: [{ $gt: [amount, 0] },
              { $eq: [sourceExpr, LEDGER_SOURCE.EXTRA] }] }, amount, 0],
          },
        },
        spent: { $sum: { $cond: [{ $lt: [amount, 0] }, { $abs: amount }, 0] } },
        movements: { $sum: { $cond: [{ $ifNull: ['$ledger._id', false] }, 1, 0] } },
      },
    },
  ]);
  const t = totals || {};

  const byStatus = await RentalWorker.aggregate([
    { $match: filter },
    { $group: { _id: '$status', n: { $sum: 1 } } },
  ]);

  return paginated(res, { ...result, items: rows }, 'OK', {
    /* the figure in the corner of the screen */
    totalDue: t.balance || 0,
    totalDues: t.dues || 0,
    totalExtras: t.extras || 0,
    totalSpent: t.spent || 0,
    totalManual: (t.balance || 0) + (t.spent || 0) - (t.dues || 0) - (t.extras || 0),
    totalMovements: t.movements || 0,
    workers: result.total,
    search: req.query.search || req.query.q || null,
    from: fromKey,
    to: toKey,
    byStatus: Object.fromEntries(byStatus.map((c) => [c._id, c.n])),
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

  /*
   * The day only, never a timestamp.
   *
   * A client sending `2026-12-13T20:13:29.537Z` would otherwise have it
   * stored verbatim, and that string sorts AFTER every plain
   * `2026-12-13` and groups with nothing — one odd line and the
   * statement stops making sense. The moment it was written is kept
   * separately, on `createdAt`.
   */
  const day = String(req.body.date || time.dayKey()).slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) {
    throw ApiError.badRequest('التاريخ يجب أن يكون بصيغة YYYY-MM-DD', 'BAD_DATE');
  }

  worker.ledger.push({
    date: day,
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

/**
 * DELETE /rental-workers/:id/ledger/:lineId
 *
 * Removes one line from a worker's statement and gives back whatever it
 * was worth. A line is money, so two things are true here that are not
 * true of deleting most rows.
 *
 * ONLY A HAND-ENTERED LINE CAN GO. A line that came off an attendance
 * sheet, an extra or a payroll run belongs to a document that still
 * exists and still says it happened. Deleting it would leave the two
 * disagreeing, with no sign of which is right — the sheet saying he
 * worked, the statement saying he never did. Those are undone by
 * reversing the document that made them, not by quietly dropping the
 * line it wrote.
 *
 * The whole line is written into the audit log before it goes, so a
 * deletion made in error can be read back and re-entered.
 */
exports.removeLedgerLine = asyncHandler(async (req, res) => {
  const worker = await RentalWorker.findById(req.params.id);
  if (!worker) throw ApiError.notFound('Worker not found', 'WORKER_NOT_FOUND');

  const line = worker.ledger.id(req.params.lineId);
  if (!line) throw ApiError.notFound('Statement line not found', 'LINE_NOT_FOUND');

  /* a line written before `source` existed has none; one carrying a
     `sheet` came off an attendance sheet, anything else was typed */
  const source = line.source || (line.sheet ? LEDGER_SOURCE.SHEET : LEDGER_SOURCE.MANUAL);
  if (source !== LEDGER_SOURCE.MANUAL) {
    const whence = {
      [LEDGER_SOURCE.SHEET]: 'تحضير معتمد',
      [LEDGER_SOURCE.EXTRA]: 'إضافي مرحّل',
      [LEDGER_SOURCE.PAYROLL]: 'مسير رواتب',
    }[source] || source;
    throw ApiError.conflict(
      `هذا البند من ${whence} ولا يُحذف من الكشف — ارجع للمستند نفسه`,
      'LINE_NOT_MANUAL',
      [{ field: 'source', message: source, sheet: line.sheet || null }]
    );
  }

  const before = {
    id: line._id,
    date: line.date,
    description: line.description,
    amount: line.amount,
    kind: line.kind,
    source,
    by: line.by,
  };
  const was = worker.balance;

  worker.ledger.pull({ _id: line._id });
  await worker.save();

  audit.log(req, {
    action: 'rental.ledger_delete',
    entity: 'RentalWorker',
    entityId: worker._id,
    entityCode: worker.code,
    summary: `${worker.name}: removed ${before.kind} ${Math.abs(before.amount)}`
      + ` — ${before.description} (${before.date})`
      + `${req.body?.reason ? ` — ${req.body.reason}` : ''}`,
    /* the whole line, so an accidental deletion can be re-entered */
    before,
    after: { balance: worker.balance },
  });

  return ok(
    res,
    {
      removed: before,
      balance: worker.balance,
      was,
      /* what the deletion moved — a credit removed lowers what he is
         owed, a debit removed raises it */
      change: worker.balance - was,
      movements: worker.ledger.length,
    },
    'تم حذف البند من الكشف'
  );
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
