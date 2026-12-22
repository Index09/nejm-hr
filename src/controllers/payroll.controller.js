const Payroll = require('../models/Payroll');
const User = require('../models/User');
const RentalWorker = require('../models/RentalWorker');
const RentalSheet = require('../models/RentalSheet');
const Attendance = require('../models/Attendance');
const Extra = require('../models/Extra');
const Setting = require('../models/Setting');

const ApiError = require('../utils/ApiError');
const asyncHandler = require('../utils/asyncHandler');
const { ok, created, paginated } = require('../utils/response');
const { getPage, paginateQuery } = require('../utils/paginate');
const calc = require('../utils/payroll');
const time = require('../utils/time');
const notify = require('../utils/notify');
const audit = require('../utils/audit');
const {
  CODE_PREFIX,
  PAYROLL_KIND,
  PAYROLL_STATUS,
  PAYROLL_DECISION,
  EXTRA_PAY,
  LEDGER_KIND,
  LEDGER_SOURCE,
  SHEET_STATUS,
  RENTAL_STATUS,
  USER_STATUS,
  NOTIFICATION_TYPE,
} = require('../config/constants');

/**
 * The window a run covers: the 1st of the month up to the cut-off day,
 * clamped to a short month (a cut-off of 31 in February means the 28th).
 */
function windowFor(month, cutoffDay) {
  const [year, m] = month.split('-').map(Number);
  const lastOfMonth = new Date(Date.UTC(year, m, 0)).getUTCDate();
  const day = Math.min(cutoffDay, lastOfMonth);
  return { fromKey: `${month}-01`, toKey: `${month}-${String(day).padStart(2, '0')}` };
}

function assertDraft(payroll) {
  if (payroll.locked || payroll.status !== PAYROLL_STATUS.DRAFT) {
    throw ApiError.conflict('This payroll is approved and locked', 'PAYROLL_LOCKED');
  }
}

/** GET /payroll */
exports.list = asyncHandler(async (req, res) => {
  const { page } = getPage(req);
  const filter = {};
  if (req.query.kind) filter.kind = req.query.kind;
  if (req.query.status) filter.status = req.query.status;

  const result = await paginateQuery(Payroll, filter, {
    page,
    sort: { month: -1 },
    select: '-rows',
    populate: { path: 'approvedBy', select: 'code name' },
  });
  return paginated(res, result);
});

/**
 * Which sites a rental worker was actually claimed by, over one period.
 *
 * A rental payslip says what he is owed and never said where he earned it,
 * which is the first thing anybody asks when the invoice reaches the site
 * manager. The ledger lines that come off an attendance sheet carry that
 * sheet, and every sheet names its own site — so it is recoverable.
 *
 * Resolved on READ rather than frozen when the run is generated, so the
 * payslips already sitting in the database gain it too. A man can be on
 * more than one site in a month, so this is a LIST with the days against
 * each, not a single name: picking one would be guessing which site to
 * bill.
 */
async function rentalSites(payroll) {
  const workerIds = (payroll.rows || [])
    .filter((r) => r.worker)
    .map((r) => r.worker?._id || r.worker);
  if (!workerIds.length) return new Map();

  const workers = await RentalWorker.find({ _id: { $in: workerIds } })
    .select('ledger')
    .lean();

  /* every sheet that paid a day inside this run */
  const sheetIds = new Set();
  const linesByWorker = new Map();
  for (const w of workers) {
    const lines = (w.ledger || []).filter(
      (l) => l.sheet && l.date >= payroll.fromKey && l.date <= payroll.toKey
    );
    linesByWorker.set(String(w._id), lines);
    lines.forEach((l) => sheetIds.add(String(l.sheet)));
  }
  if (!sheetIds.size) return new Map();

  const sheets = await RentalSheet.find({ _id: { $in: [...sheetIds] } })
    .select('project')
    .populate('project', 'code name nameEn')
    .lean();
  const siteOf = new Map(sheets.map((s) => [String(s._id), s.project]));

  const out = new Map();
  for (const [workerId, lines] of linesByWorker) {
    const days = new Map();
    for (const line of lines) {
      const site = siteOf.get(String(line.sheet));
      if (!site) continue;
      const key = String(site._id);
      if (!days.has(key)) {
        days.set(key, {
          id: site._id, code: site.code, name: site.name, nameEn: site.nameEn || null, days: 0,
        });
      }
      days.get(key).days += 1;
    }
    out.set(workerId, [...days.values()].sort((a, b) => b.days - a.days));
  }
  return out;
}


/** GET /payroll/:id */
exports.get = asyncHandler(async (req, res) => {
  const payroll = await Payroll.findById(req.params.id)
    .populate('rows.user', 'code name accountNumber jobTitle payType')
    .populate('rows.worker', 'code name job')
    .populate('generatedBy approvedBy', 'code name');
  if (!payroll) throw ApiError.notFound('Payroll not found', 'PAYROLL_NOT_FOUND');

  /* the sites each rental man was claimed by — see rentalSites */
  const sites = await rentalSites(payroll);
  const body = payroll.toObject();
  body.rows = (body.rows || []).map((row) => {
    if (!row.worker) return row;
    const list = sites.get(String(row.worker?._id || row.worker)) || [];
    return {
      ...row,
      projects: list,
      /* the one he gave the most days to, for a column that has room for
         a single name. `projects` is the honest answer. */
      project: list[0] || null,
    };
  });

  return ok(res, { payroll: body, totals: payroll.totals });
});

/**
 * POST /payroll
 * body: { month: 'YYYY-MM', kind? }
 *
 * Generates the draft from the attendance that is already there. The rules are
 * copied onto the run, so changing the settings next month cannot rewrite it.
 */
exports.generate = asyncHandler(async (req, res) => {
  const { month } = req.body;
  const kind = req.body.kind || PAYROLL_KIND.STAFF;

  if (await Payroll.findOne({ kind, month })) {
    throw ApiError.conflict(`A ${kind} payroll for ${month} already exists`, 'PAYROLL_EXISTS');
  }

  const settings = await Setting.current();
  const rules = settings.payroll.toObject
    ? settings.payroll.toObject()
    : { ...settings.payroll };
  const { fromKey, toKey } = windowFor(month, rules.cutoffDay);
  const daysInPeriod = time.daysBetween(fromKey, toKey);

  const rows = kind === PAYROLL_KIND.RENTAL
    ? await rentalRows({ fromKey, toKey })
    : await staffRows({ fromKey, toKey, daysInPeriod, rules });

  if (!rows.length) throw ApiError.badRequest('Nobody to pay in this period', 'PAYROLL_EMPTY');

  const payroll = await Payroll.create({
    code: `${CODE_PREFIX.PAYROLL}${kind === PAYROLL_KIND.RENTAL ? '-R' : ''}-${month}`,
    kind,
    month,
    fromKey,
    toKey,
    rules,
    rows,
    generatedBy: req.user.id,
    note: req.body.note,
  });

  audit.log(req, {
    action: 'payroll.generate',
    entity: 'Payroll',
    entityId: payroll._id,
    entityCode: payroll.code,
    summary: `${kind} payroll ${month} generated — ${rows.length} rows, net ${payroll.totals.net}`,
  });

  return created(res, { payroll, totals: payroll.totals }, 'Payroll drafted');
});

/** Everyone on the books, with their month of attendance and unsettled extras. */
async function staffRows({ fromKey, toKey, daysInPeriod, rules }) {
  const staff = await User.find({ status: { $ne: USER_STATUS.SUSPENDED } })
    .select('code name jobTitle payType salary')
    .sort({ code: 1 })
    .lean();

  const [records, extras] = await Promise.all([
    Attendance.find({ dayKey: { $gte: fromKey, $lte: toKey } })
      .select('user status lateMinutes')
      .lean(),
    Extra.find({
      status: SHEET_STATUS.APPROVED,
      dayKey: { $gte: fromKey, $lte: toKey },
      'rows.pay': EXTRA_PAY.NONE,
    }).select('rows dayKey').lean(),
  ]);

  const byUser = new Map();
  for (const r of records) {
    const key = String(r.user);
    if (!byUser.has(key)) byUser.set(key, []);
    byUser.get(key).push(r);
  }

  // approved extras nobody has settled yet get paid through the run
  const extraByUser = new Map();
  for (const sheet of extras) {
    for (const row of sheet.rows) {
      if (!row.user || row.pay !== EXTRA_PAY.NONE) continue;
      const key = String(row.user);
      if (!extraByUser.has(key)) extraByUser.set(key, []);
      extraByUser.get(key).push({ extra: sheet._id, rowId: row._id, amount: row.amount });
    }
  }

  return staff.map((person) => {
    const mine = extraByUser.get(String(person._id)) || [];
    const row = calc.staffRow({
      salary: person.salary || 0,
      records: byUser.get(String(person._id)) || [],
      extras: mine.reduce((n, e) => n + e.amount, 0),
      daysInPeriod,
      rules,
    });
    return {
      ...row,
      user: person._id,
      code: person.code,
      name: person.name,
      jobTitle: person.jobTitle,
      payType: person.payType,
      extraRows: mine,
    };
  });
}

/** Every rental worker who is owed something, read off his own statement. */
async function rentalRows({ fromKey, toKey }) {
  const workers = await RentalWorker.find({
    status: { $in: [RENTAL_STATUS.ACTIVE, RENTAL_STATUS.STOPPED] },
  }).sort({ code: 1 });

  return workers
    .map((worker) => {
      const daysWorked = worker.ledger
        .filter((l) => l.sheet && l.date >= fromKey && l.date <= toKey)
        .length;
      return {
        ...calc.rentalRow({ worker, daysWorked }),
        worker: worker._id,
        code: worker.code,
        name: worker.name,
        jobTitle: worker.job,
      };
    })
    .filter((row) => row.net !== 0);
}

/**
 * PATCH /payroll/:id/rows/:rowId
 * body: { decision?, base?, note? }
 * This is where "I decide per employee" actually happens.
 */
exports.decideRow = asyncHandler(async (req, res) => {
  const payroll = await Payroll.findById(req.params.id);
  if (!payroll) throw ApiError.notFound('Payroll not found', 'PAYROLL_NOT_FOUND');
  assertDraft(payroll);

  const row = payroll.rows.id(req.params.rowId);
  if (!row) throw ApiError.notFound('Row not found', 'ROW_NOT_FOUND');

  if (req.body.decision) row.decision = req.body.decision;
  if (req.body.base !== undefined) row.base = Number(req.body.base);
  if (req.body.note !== undefined) row.note = req.body.note;
  row.decidedBy = req.user.id;

  calc.retotal(row);
  await payroll.save();

  return ok(res, { row, totals: payroll.totals }, 'Row updated');
});

/**
 * POST /payroll/:id/approve
 *
 * The last step, and the one that changes things: the days in the window are
 * locked so no correction can move them underneath an approved payslip, the
 * extras the run paid are marked settled, and a rental run posts each payment
 * to the worker's statement.
 */
exports.approve = asyncHandler(async (req, res) => {
  const payroll = await Payroll.findById(req.params.id);
  if (!payroll) throw ApiError.notFound('Payroll not found', 'PAYROLL_NOT_FOUND');
  assertDraft(payroll);

  const pending = payroll.rows.filter((r) => r.decision === PAYROLL_DECISION.PENDING);
  if (pending.length) {
    throw ApiError.conflict(
      `${pending.length} row(s) still need a decision: ${pending.slice(0, 5).map((r) => r.name).join('، ')}`,
      'DECISIONS_PENDING'
    );
  }

  const applied = payroll.kind === PAYROLL_KIND.RENTAL
    ? await settleRental(payroll, req.user.id)
    : await settleStaff(payroll, req.user.id);

  payroll.status = PAYROLL_STATUS.APPROVED;
  payroll.locked = true;
  payroll.approvedBy = req.user.id;
  payroll.approvedAt = new Date();
  await payroll.save();

  audit.log(req, {
    action: 'payroll.approve',
    entity: 'Payroll',
    entityId: payroll._id,
    entityCode: payroll.code,
    summary: `${payroll.code} approved — net ${payroll.totals.net} across ${payroll.rows.length} rows`,
    after: applied,
  });

  return ok(res, { payroll, totals: payroll.totals, applied }, 'Payroll approved and locked');
});

/** Locks the days, settles the extras, tells everyone they were paid. */
async function settleStaff(payroll, actorId) {
  // never lock a day that has not happened: running the month early must not
  // freeze the rest of it, since nobody has been paid for it
  const lockTo = [payroll.toKey, time.dayKey()].sort()[0];
  const locked = await Attendance.updateMany(
    { dayKey: { $gte: payroll.fromKey, $lte: lockTo } },
    { $set: { locked: true } }
  );

  let settled = 0;
  for (const row of payroll.rows) {
    for (const e of row.extraRows) {
      // eslint-disable-next-line no-await-in-loop
      const res = await Extra.updateOne(
        { _id: e.extra, 'rows._id': e.rowId, 'rows.pay': EXTRA_PAY.NONE },
        {
          $set: {
            'rows.$.pay': EXTRA_PAY.SETTLED,
            'rows.$.paidKey': payroll.toKey,
            'rows.$.paidBy': actorId,
            'rows.$.note': `صُرف مع مسير ${payroll.code}`,
          },
        }
      );
      settled += res.modifiedCount;
    }
  }

  await notify.pushMany(
    payroll.rows.filter((r) => r.user).map((r) => r.user),
    {
      type: NOTIFICATION_TYPE.MESSAGE,
      title: `تم اعتماد مسير ${payroll.month}`,
      body: 'يمكنك مراجعة تفاصيل راتبك من التطبيق.',
      entity: 'Payroll',
      entityCode: payroll.code,
    }
  );

  return { attendanceLocked: locked.modifiedCount, lockedUpTo: lockTo, extrasSettled: settled };
}

/** Posts each payment onto the worker's statement, which zeroes his balance. */
async function settleRental(payroll, actorId) {
  let posted = 0;
  for (const row of payroll.rows) {
    if (!row.net) continue;
    // eslint-disable-next-line no-await-in-loop
    await RentalWorker.updateOne(
      { _id: row.worker },
      {
        $push: {
          ledger: {
            date: payroll.toKey,
            description: `صرف مسير ${payroll.code}`,
            amount: -row.net,
            kind: LEDGER_KIND.DEBIT,
            source: LEDGER_SOURCE.PAYROLL,
            by: actorId,
          },
        },
        $set: { paidTo: payroll.month },
      }
    );
    posted += 1;
  }
  return { workersPaid: posted };
}

/** GET /payroll/:id/payslip/:userId — one person's working, for the app. */
exports.payslip = asyncHandler(async (req, res) => {
  const payroll = await Payroll.findById(req.params.id).lean();
  if (!payroll) throw ApiError.notFound('Payroll not found', 'PAYROLL_NOT_FOUND');

  const row = payroll.rows.find((r) => String(r.user) === String(req.params.userId));
  if (!row) throw ApiError.notFound('Nothing on this run for that person', 'ROW_NOT_FOUND');

  return ok(res, {
    payslip: row,
    period: { month: payroll.month, fromKey: payroll.fromKey, toKey: payroll.toKey },
    rules: payroll.rules,
    status: payroll.status,
  });
});

/** DELETE /payroll/:id — drafts only. An approved run is the record. */
exports.remove = asyncHandler(async (req, res) => {
  const payroll = await Payroll.findById(req.params.id);
  if (!payroll) throw ApiError.notFound('Payroll not found', 'PAYROLL_NOT_FOUND');
  assertDraft(payroll);

  await payroll.deleteOne();
  return ok(res, null, 'Draft deleted');
});
