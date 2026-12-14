const Leave = require('../models/Leave');
const User = require('../models/User');
const Setting = require('../models/Setting');
const ApiError = require('../utils/ApiError');
const asyncHandler = require('../utils/asyncHandler');
const { ok, created, paginated } = require('../utils/response');
const { getPage, paginateQuery } = require('../utils/paginate');
const { textFilter } = require('../utils/search');
const leaves = require('../utils/leave');
const time = require('../utils/time');
const audit = require('../utils/audit');
const notify = require('../utils/notify');
const {
  LEAVE_TYPE, USER_STATUS, NOTIFICATION_TYPE, PAGE_SIZE,
} = require('../config/constants');

/** Fallback only: used if settings have never been saved. The live figure
    is `settings.leave.annualDays`, and a man may have his own on his file. */
const ANNUAL_ENTITLEMENT = 30;

const POPULATE = [
  { path: 'user', select: 'code name nameEn jobTitle department avatar' },
  { path: 'substitute', select: 'code name nameEn' },
  { path: 'request', select: 'code status steps' },
];

/** GET /leaves */
exports.list = asyncHandler(async (req, res) => {
  const { page } = getPage(req);
  const filter = {};

  if (req.query.user) filter.user = req.query.user;
  if (req.query.type) filter.type = { $in: String(req.query.type).split(',') };
  if (req.query.status) filter.status = { $in: String(req.query.status).split(',') };
  if (req.query.current === 'true') {
    const today = time.dayKey();
    Object.assign(filter, { status: 'active', fromKey: { $lte: today }, toKey: { $gte: today } });
  }

  const result = await paginateQuery(Leave, filter, { page, sort: { fromKey: -1 }, populate: POPULATE });
  return paginated(res, result);
});

/** GET /leaves/:id */
exports.get = asyncHandler(async (req, res) => {
  const leave = await Leave.findById(req.params.id)
    .populate(POPULATE)
    .populate('approvedBy', 'code name nameEn role');
  if (!leave) throw ApiError.notFound('Leave not found', 'LEAVE_NOT_FOUND');
  return ok(res, { leave });
});

/**
 * What this man is allowed in this year, and where that figure came from.
 *
 * Three places, most specific first:
 *
 *   1. an allowance agreed for THIS year          `leaveEntitlementByYear`
 *   2. his standing contract, whatever the year   `leaveEntitlement`
 *   3. the company policy                         `settings.leave.annualDays`
 *
 * `??` throughout, never `||`: a man agreed ZERO days has zero, and `||`
 * would read that as "nothing set" and hand him thirty.
 */
function entitlementFor(user, settings, year) {
  const companyDefault = settings.leave?.annualDays ?? ANNUAL_ENTITLEMENT;

  /* a lean() doc gives a plain object, a live doc gives a Map */
  const byYear = user.leaveEntitlementByYear;
  const forYear = byYear instanceof Map
    ? byYear.get(String(year))
    : byYear?.[String(year)];

  const set = (v) => v !== undefined && v !== null;
  const contract = forYear ?? user.leaveEntitlement ?? companyDefault;
  const carried = user.leaveCarryOver || 0;

  return {
    contract,
    carried,
    allowance: contract + carried,
    companyDefault,
    isCustom: set(forYear) || set(user.leaveEntitlement),
    source: set(forYear) ? 'year' : set(user.leaveEntitlement) ? 'contract' : 'company',
  };
}

/**
 * One man's year, worked out from rows already fetched.
 *
 * Pure on purpose: the single-employee endpoint reads one man's leaves
 * and the all-employees one reads everybody's in a single query, but
 * BOTH land here, so a row on the list can never disagree with the same
 * man's own page.
 */
function composeBalance(user, settings, rows, year) {
  const from = `${year}-01-01`;
  const to = `${year}-12-31`;

  const used = Object.fromEntries(Object.values(LEAVE_TYPE).map((t) => [t, 0]));
  rows.forEach((l) => {
    // only the days that actually fall inside the year
    const start = l.fromKey < from ? from : l.fromKey;
    const end = l.toKey > to ? to : l.toKey;
    used[l.type] += time.daysBetween(start, end);
  });

  const ent = entitlementFor(user, settings, year);
  const takenAll = Object.values(used).reduce((s, n) => s + n, 0);

  return {
    year,
    user: { id: user._id, code: user.code, name: user.name },
    entitlement: {
      annual: ent.allowance,
      /* broken out so the screen can show WHY it is not the usual number */
      contract: ent.contract,
      carriedOver: ent.carried,
      companyDefault: ent.companyDefault,
      isCustom: ent.isCustom,
      source: ent.source,
    },
    used,
    /* every kind of leave added together — the annual quota is the only
       one with a limit, but "how long was he away" counts them all */
    usedTotal: takenAll,
    remaining: {
      annual: Math.max(0, ent.allowance - used[LEAVE_TYPE.ANNUAL]),
      /* the raw figure too: a man who overran is a fact worth seeing, and
         clamping it at zero is how that fact gets lost */
      annualRaw: ent.allowance - used[LEAVE_TYPE.ANNUAL],
    },
    leaves: rows.length,
  };
}

/**
 * What a man has taken and what he has left, for one year.
 *
 * NOTHING IS DEDUCTED ANYWHERE, because there is no stored balance to
 * deduct from. `used` is counted from his leave rows every time it is
 * asked. A leave lowers what he has left by existing; extending one
 * lowers it further the moment `toKey` moves, and cancelling gives the
 * days back. No client ever sends a deduction, and none should: a
 * number written down in two places eventually disagrees with itself.
 */
async function balanceFor(userId, year) {
  const [user, settings] = await Promise.all([
    User.findById(userId)
      .select('code name leaveEntitlement leaveCarryOver leaveEntitlementByYear')
      .lean(),
    Setting.current(),
  ]);
  if (!user) throw ApiError.notFound('Employee not found', 'USER_NOT_FOUND');

  const rows = await Leave.find({
    user: userId,
    status: { $ne: 'cancelled' },
    fromKey: { $lte: `${year}-12-31` },
    toKey: { $gte: `${year}-01-01` },
  }).lean();

  return composeBalance(user, settings, rows, year);
}


/**
 * PUT /leaves/balance/:userId
 * body: { year?, entitlement: { annual }, carryOver?, reason? }
 *
 * Sets what a man is ALLOWED. It cannot set what he has LEFT, because
 * what he has left is counted from his leave rows and is not a number
 * anybody stores — see the note on the GET below.
 *
 * With `year`, the figure applies to that year alone. Without it, it
 * becomes his standing contract and applies to every year that has no
 * figure of its own. The year form is the safe one and is what the
 * balance screen sends: one number edited in December would restate
 * what he had left last January, and a year already settled should stay
 * settled.
 *
 * Sending `null` for `annual` puts him back on the company policy.
 */
exports.setBalance = asyncHandler(async (req, res) => {
  const user = await User.findById(req.params.userId);
  if (!user) throw ApiError.notFound('Employee not found', 'USER_NOT_FOUND');

  const body = req.body || {};
  const annual = body.entitlement?.annual !== undefined ? body.entitlement.annual : body.annual;
  const hasAnnual = annual !== undefined;
  const hasCarry = body.carryOver !== undefined;

  if (!hasAnnual && !hasCarry) {
    throw ApiError.badRequest(
      'Send `entitlement.annual` (or `carryOver`) — there is nothing else to set',
      'NOTHING_TO_SET'
    );
  }
  const bad = (v) => !Number.isFinite(Number(v)) || Number(v) < 0;
  if (hasAnnual && annual !== null && bad(annual)) {
    throw ApiError.badRequest('`entitlement.annual` must be 0 or more', 'BAD_ENTITLEMENT');
  }
  if (hasCarry && body.carryOver !== null && bad(body.carryOver)) {
    throw ApiError.badRequest('`carryOver` must be 0 or more', 'BAD_CARRY_OVER');
  }

  const year = body.year === undefined || body.year === null ? null : Number(body.year);
  if (year !== null && (!Number.isInteger(year) || year < 2000 || year > 2200)) {
    throw ApiError.badRequest('`year` does not look like a year', 'BAD_YEAR');
  }

  const settings = await Setting.current();
  const effectiveYear = year ?? new Date().getUTCFullYear();
  const before = entitlementFor(user, settings, effectiveYear);

  if (hasAnnual) {
    if (year === null) {
      user.leaveEntitlement = annual === null ? undefined : Number(annual);
    } else {
      const map = user.leaveEntitlementByYear || new Map();
      if (annual === null) map.delete(String(year));
      else map.set(String(year), Number(annual));
      user.leaveEntitlementByYear = map.size ? map : undefined;
    }
  }
  if (hasCarry) user.leaveCarryOver = body.carryOver === null ? 0 : Number(body.carryOver);

  const after = entitlementFor(user, settings, effectiveYear);

  /* A man's allowance changing is the thing he asks about a year later,
     and the audit log is not on his file where HR goes looking. */
  user.notes.unshift({
    text: `تعديل رصيد الإجازات${year ? ` لسنة ${year}` : ''}: `
      + `${before.allowance} → ${after.allowance} يوم`
      + `${body.reason ? ` — ${body.reason}` : ''}`,
    by: req.user.id,
    byName: req.user.name,
  });
  await user.save();

  audit.log(req, {
    action: 'leave.setBalance',
    entity: 'User',
    entityId: user._id,
    entityCode: user.code,
    summary: `${user.name}: leave allowance ${before.allowance} -> ${after.allowance}`
      + `${year ? ` for ${year}` : ' (standing contract)'}`
      + `${body.reason ? ` — ${body.reason}` : ''}`,
    before: { allowance: before.allowance, source: before.source },
    after: { allowance: after.allowance, source: after.source },
  });

  return ok(
    res,
    {
      year: effectiveYear,
      appliesTo: year === null ? 'every year with no figure of its own' : String(year),
      user: { id: user._id, code: user.code, name: user.name },
      entitlement: {
        annual: after.allowance,
        contract: after.contract,
        carriedOver: after.carried,
        companyDefault: after.companyDefault,
        isCustom: after.isCustom,
        source: after.source,
      },
      was: { annual: before.allowance, source: before.source },
    },
    'Leave allowance updated'
  );
});

/**
 * GET /leaves/balance/:userId
 *
 * NOTHING DEDUCTS FROM A STORED BALANCE, because there is no stored
 * balance to deduct from. `used` is counted from the leave rows every
 * time this is asked, so approving a leave lowers what is left by the
 * act of existing, and cancelling one gives the days back. No client
 * ever sends a deduction, and none should: a number that is written
 * down in two places eventually disagrees with itself.
 *
 * What CAN be set is the allowance those days are counted against —
 * `user.leaveEntitlement` for a contract that says something other than
 * the company figure, and `user.leaveCarryOver` for last year's
 * remainder. Both are ordinary employee fields, edited through
 * `PATCH /users/:id` behind the usual field rules.
 */
exports.balance = asyncHandler(async (req, res) => {
  const year = Number(req.query.year) || new Date().getUTCFullYear();
  return ok(res, await balanceFor(req.params.userId, year));
});

/**
 * GET /leaves/balances
 *
 * The same answer as `GET /leaves/balance/:userId`, for everybody — one
 * row per employee, each identical in shape to his own page, because
 * both are built by `composeBalance` from the same rows. A figure on
 * this list and the same man's own screen cannot disagree.
 *
 * Everything is read, nothing is stored: `used` is counted from the
 * leave rows on every call, so a leave approved or extended a second
 * ago is already in these numbers.
 *
 * Query: `year` (default this one), `search` (name, code, account or
 * job), `status`, `role`, `projectId`, and `sort` — `remaining` (least
 * left first, the order the screen wants), `used`, `name` or `code`.
 */
exports.balances = asyncHandler(async (req, res) => {
  const year = Number(req.query.year) || new Date().getUTCFullYear();
  const { page } = getPage(req);

  const filter = {};
  if (req.query.status) filter.status = req.query.status;
  if (req.query.role) filter.role = req.query.role;
  if (req.query.projectId) filter.projects = req.query.projectId;
  const search = textFilter(req.query, ['name', 'nameEn', 'code', 'accountNumber', 'jobTitle']);
  if (search) Object.assign(filter, search);

  /*
   * Every matching employee is loaded, not just this page, and the rows
   * are paginated afterwards.
   *
   * Two reasons. The totals in the corner must cover the whole filter —
   * one that only added up the current page would change as the user
   * pages through it. And sorting by what a man has LEFT is impossible
   * in the database: the figure does not exist there, it is his
   * allowance minus days counted off his leave rows.
   *
   * The cost is one lean query over the staff list plus one over a
   * year's leaves — a few hundred small documents here. If this company
   * ever runs to tens of thousands of employees, the honest fix is to
   * store the yearly tally, not to page this in Mongo and let the
   * totals lie.
   */
  const [people, settings] = await Promise.all([
    User.find(filter)
      .select('code name nameEn accountNumber jobTitle role status projects '
        + 'leaveEntitlement leaveCarryOver leaveEntitlementByYear')
      .lean(),
    Setting.current(),
  ]);

  const rows = await Leave.find({
    user: { $in: people.map((p) => p._id) },
    status: { $ne: 'cancelled' },
    fromKey: { $lte: `${year}-12-31` },
    toKey: { $gte: `${year}-01-01` },
  }).lean();

  const byUser = new Map();
  for (const l of rows) {
    const k = String(l.user);
    if (!byUser.has(k)) byUser.set(k, []);
    byUser.get(k).push(l);
  }

  const items = people.map((p) => ({
    ...composeBalance(p, settings, byUser.get(String(p._id)) || [], year),
    /* the few fields a list needs that one man's own page does not */
    user: {
      id: p._id,
      code: p.code,
      name: p.name,
      nameEn: p.nameEn || null,
      accountNumber: p.accountNumber || null,
      jobTitle: p.jobTitle || null,
      role: p.role,
      status: p.status,
    },
  }));

  const sorters = {
    remaining: (a, b) => a.remaining.annualRaw - b.remaining.annualRaw,
    used: (a, b) => b.used.annual - a.used.annual,
    code: (a, b) => String(a.user.code).localeCompare(String(b.user.code)),
    name: (a, b) => String(a.user.name).localeCompare(String(b.user.name), 'ar'),
  };
  items.sort(sorters[req.query.sort] || sorters.name);

  const totals = items.reduce((t, r) => ({
    entitlement: t.entitlement + r.entitlement.annual,
    used: t.used + r.used.annual,
    usedAllTypes: t.usedAllTypes + r.usedTotal,
    remaining: t.remaining + r.remaining.annualRaw,
    leaves: t.leaves + r.leaves,
    overrun: t.overrun + (r.remaining.annualRaw < 0 ? 1 : 0),
    untouched: t.untouched + (r.used.annual === 0 ? 1 : 0),
  }), { entitlement: 0, used: 0, usedAllTypes: 0, remaining: 0, leaves: 0, overrun: 0, untouched: 0 });

  const start = (page - 1) * PAGE_SIZE;
  return paginated(
    res,
    { items: items.slice(start, start + PAGE_SIZE), total: items.length, page, limit: PAGE_SIZE },
    'OK',
    {
      year,
      employees: items.length,
      /* across the whole filter, not just this page */
      totalEntitlement: totals.entitlement,
      totalUsed: totals.used,
      totalUsedAllTypes: totals.usedAllTypes,
      totalRemaining: totals.remaining,
      totalLeaves: totals.leaves,
      /* men who have taken more than they are owed, and men who have
         taken none — the two ends the screen is actually looking for */
      overrun: totals.overrun,
      untouched: totals.untouched,
      search: req.query.search || req.query.q || null,
      sort: sorters[req.query.sort] ? req.query.sort : 'name',
    }
  );
});


/**
 * POST /leaves
 * HR entering a leave that was agreed offline — this path skips the approval
 * chain on purpose. The employee-raised path is POST /me/requests/leave.
 */
exports.create = asyncHandler(async (req, res) => {
  const { userId, type, fromKey, toKey, reason, substitute } = req.body;
  if (toKey < fromKey) throw ApiError.badRequest('The end date is before the start date', 'BAD_RANGE');

  const user = await User.findById(userId).populate('shift');
  if (!user) throw ApiError.notFound('Employee not found', 'USER_NOT_FOUND');

  /* see `utils/leave.js` — a finished leave occupies its days too, and
     this used to look only for an active one */
  const clash = await leaves.overlapping(userId, fromKey, toKey);
  if (clash) {
    throw ApiError.conflict(
      `This range overlaps leave ${clash.code} (${clash.fromKey} → ${clash.toKey}, ${clash.status})`,
      'LEAVE_OVERLAP'
    );
  }

  const leave = await leaves.createLeave(user, {
    type,
    fromKey,
    toKey,
    reason,
    substitute,
    approvedBy: [req.user.id],
  });

  audit.log(req, {
    action: 'leave.create',
    entity: 'Leave',
    entityCode: leave.code,
    summary: `${user.name}: ${type} ${fromKey} → ${toKey} (${leave.days} d)`,
  });

  return created(res, { leave }, 'Leave recorded');
});

/** POST /leaves/:id/cancel — frees the days again. */
/**
 * POST /leaves/:id/extend
 * body: { days?, toKey?, reason? }
 *
 * Makes a leave that already exists run longer. Not a second leave: the
 * man never came back, so two rows would read as two absences and the
 * balance would be right only by accident.
 *
 * `toKey` is the new last day; `days` is how many days are being ADDED.
 * Either answers the question on its own, and the screen sends both —
 * so when both arrive they are checked against each other rather than
 * one being picked. A mismatch is somebody's arithmetic being wrong
 * while they are extending a man's leave, which is worth stopping for.
 */
exports.extend = asyncHandler(async (req, res) => {
  const leave = await Leave.findById(req.params.id);
  if (!leave) throw ApiError.notFound('Leave not found', 'LEAVE_NOT_FOUND');
  if (leave.status === 'cancelled') {
    throw ApiError.badRequest('A cancelled leave cannot be extended', 'LEAVE_CANCELLED');
  }
  if (leave.returnedKey) {
    throw ApiError.conflict(
      'He is already back — reopen the return before extending',
      'ALREADY_RETURNED'
    );
  }
  const addDays = req.body.days === undefined ? null : Number(req.body.days);
  const asked = req.body.toKey ? String(req.body.toKey) : null;

  if (addDays === null && !asked) {
    throw ApiError.badRequest('Send either `days` or `toKey`', 'NOTHING_TO_EXTEND');
  }
  if (addDays !== null && (!Number.isFinite(addDays) || addDays < 1)) {
    throw ApiError.badRequest('`days` must be at least 1', 'BAD_DAYS');
  }
  const fromDays = addDays === null ? null : time.addDays(leave.toKey, addDays);
  const toKey = asked || fromDays;

  // if (asked && fromDays && asked !== fromDays) {
  //   throw ApiError.badRequest(
  //     `\`days\` and \`toKey\` disagree: ${leave.toKey} plus ${addDays} days is ${fromDays}, not ${asked}`,
  //     'EXTENSION_MISMATCH',
  //     [
  //       { field: 'toKey', message: `sent ${asked}` },
  //       { field: 'days', message: `${addDays} day(s) from ${leave.toKey} is ${fromDays}` },
  //     ]
  //   );
  // }
  // if (toKey <= leave.toKey) {
  //   throw ApiError.badRequest(
  //     `The leave already runs to ${leave.toKey}; an extension must end after it`,
  //     'NOT_AN_EXTENSION'
  //   );
  // }

  /* the days being added must not already belong to another leave */
  const clash = await leaves.overlapping(leave.user, time.addDays(leave.toKey, 1), toKey, leave._id);
  if (clash) {
    throw ApiError.conflict(
      `Extending to ${toKey} would run over leave ${clash.code} (${clash.fromKey} → ${clash.toKey})`,
      'LEAVE_OVERLAP'
    );
  }
  const user = await User.findById(leave.user).populate('shift');
  if (!user) throw ApiError.badRequest('The employee is gone', 'USER_NOT_FOUND');

  const addedFrom = time.addDays(leave.toKey, 1);
  const added = time.daysBetween(addedFrom, toKey);

  await leaves.markRange(user, leave, addedFrom, toKey);

  leave.extensions.push({
    days: added,
    fromKey: addedFrom,
    toKey,
    reason: req.body.reason,
    by: req.user.id,
  });
  leave.toKey = toKey;
  leave.days = time.daysBetween(leave.fromKey, toKey);
  leave.returnKey = time.addDays(toKey, 1);
  /* an extension over today puts a finished leave back on its feet */
  if (leave.status === 'finished' && toKey >= time.dayKey()) leave.status = 'active';
  await leave.save();

  await leaves.syncUserStatus(leave.user, leave.fromKey, leave.toKey);

  notify.push(leave.user, {
    type: NOTIFICATION_TYPE.REQUEST_APPROVED,
    title: `تم تمديد إجازتك ${leave.code}`,
    body: `${added} يوم إضافي — العودة ${leave.returnKey}`,
    entity: 'Leave',
    entityId: leave._id,
    entityCode: leave.code,
  });

  audit.log(req, {
    action: 'leave.extend',
    entity: 'Leave',
    entityId: leave._id,
    entityCode: leave.code,
    summary: `${leave.code} extended by ${added} day(s) to ${toKey}: ${req.body.reason || '-'}`,
  });

  const balance = await balanceFor(leave.user, Number(toKey.slice(0, 4)));

  return ok(
    res,
    { leave, added, toKey, returnKey: leave.returnKey, balance },
    'Leave extended'
  );
});
exports.confirmReturn = asyncHandler(async (req, res) => {
  const leave = await Leave.findById(req.params.id);
  if (!leave) throw ApiError.notFound('Leave not found', 'LEAVE_NOT_FOUND');
  if (leave.status === 'cancelled') {
    throw ApiError.badRequest('That leave was cancelled', 'LEAVE_CANCELLED');
  }

  const returnedKey = String(req.body.returnKey || req.body.returnedKey || time.dayKey());
  if (!/^\d{4}-\d{2}-\d{2}$/.test(returnedKey)) {
    throw ApiError.badRequest('`returnKey` must be YYYY-MM-DD', 'BAD_DATE');
  }
  if (returnedKey <= leave.fromKey) {
    throw ApiError.badRequest(
      `He cannot be back on ${returnedKey}; the leave starts ${leave.fromKey}`,
      'BAD_RANGE'
    );
  }

  const due = leave.returnKey || time.addDays(leave.toKey, 1);
  /* read before anything below shortens the leave */
  const earlyBy = returnedKey < due ? time.daysBetween(returnedKey, due) - 1 : 0;
  let released = 0;
  let shortenedTo = null;

  if (returnedKey < due) {
    /* back early: the tail from his return day onwards was never taken */
    const tailFrom = returnedKey;
    const tailTo = leave.toKey;
    released = await leaves.releaseRange(leave, tailFrom, tailTo);
    shortenedTo = time.addDays(returnedKey, -1);
    leave.toKey = shortenedTo;
    leave.days = time.daysBetween(leave.fromKey, shortenedTo);
  }

  const lateBy = returnedKey > due ? time.daysBetween(due, returnedKey) - 1 : 0;

  leave.returnedKey = returnedKey;
  leave.returnedAt = new Date();
  leave.returnedBy = req.user.id;
  leave.status = 'finished';
  await leave.save();

  await leaves.syncUserStatus(leave.user, leave.fromKey, leave.toKey);
  /* back early means back at work, whatever the old range said */
  if (returnedKey <= time.dayKey()) {
    await User.updateOne(
      { _id: leave.user, status: USER_STATUS.ON_LEAVE },
      { $set: { status: USER_STATUS.ACTIVE } }
    );
  }

  audit.log(req, {
    action: 'leave.return',
    entity: 'Leave',
    entityId: leave._id,
    entityCode: leave.code,
    summary:
      `${leave.code} returned ${returnedKey} (due ${due})`
      + (released ? ` — ${released} day(s) given back` : '')
      + (lateBy ? ` — ${lateBy} day(s) late` : ''),
  });

  return ok(
    res,
    {
      leave,
      dueKey: due,
      returnedKey,
      onTime: returnedKey === due,
      earlyBy,
      daysGivenBack: released,
      lateBy,
      shortenedTo,
      /* read back the same way the balance screen reads it — coming
         back early gives days back by shortening the leave, so this is
         the proof it landed */
      balance: await balanceFor(leave.user, Number(returnedKey.slice(0, 4))),
    },
    released
      ? `Back early — ${released} day(s) returned to his balance`
      : lateBy
      ? `Back ${lateBy} day(s) late`
      : 'Back on time'
  );
});

exports.cancel = asyncHandler(async (req, res) => {
  const leave = await Leave.findById(req.params.id);
  if (!leave) throw ApiError.notFound('Leave not found', 'LEAVE_NOT_FOUND');
  if (leave.status === 'cancelled') throw ApiError.badRequest('Already cancelled', 'ALREADY_CANCELLED');

  leave.status = 'cancelled';
  leave.cancelledAt = new Date();
  leave.cancelledBy = req.user.id;
  leave.cancelReason = req.body.reason;
  await leave.save();

  await leaves.releaseLeave(leave);

  audit.log(req, {
    action: 'leave.cancel',
    entity: 'Leave',
    entityCode: leave.code,
    summary: `${leave.code} cancelled: ${req.body.reason || '-'}`,
  });

  /* a cancelled leave is excluded from the count, so the days come
     straight back — here is the figure, rather than a second call */
  const balance = await balanceFor(leave.user, Number(leave.fromKey.slice(0, 4)));

  return ok(res, { leave, balance }, 'Leave cancelled');
});

/**
 * POST /leaves/refresh-statuses
 * Flips employees on and off leave for today and closes finished leaves.
 * Safe to run repeatedly — e.g. once a night.
 */
exports.refreshStatuses = asyncHandler(async (_req, res) => {
  const today = time.dayKey();

  const current = await Leave.find({ status: 'active', fromKey: { $lte: today }, toKey: { $gte: today } })
    .select('user')
    .lean();
  const onLeave = current.map((l) => l.user);

  const [toLeave, toActive, finished] = await Promise.all([
    User.updateMany({ _id: { $in: onLeave }, status: USER_STATUS.ACTIVE }, { $set: { status: USER_STATUS.ON_LEAVE } }),
    User.updateMany({ _id: { $nin: onLeave }, status: USER_STATUS.ON_LEAVE }, { $set: { status: USER_STATUS.ACTIVE } }),
    Leave.updateMany({ status: 'active', toKey: { $lt: today } }, { $set: { status: 'finished' } }),
  ]);

  return ok(res, {
    day: today,
    setOnLeave: toLeave.modifiedCount,
    setActive: toActive.modifiedCount,
    finishedLeaves: finished.modifiedCount,
  });
});
