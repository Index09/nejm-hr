const Custody = require('../models/Custody');
const User = require('../models/User');

const ApiError = require('../utils/ApiError');
const asyncHandler = require('../utils/asyncHandler');
const { ok, created, paginated } = require('../utils/response');
const { getPage, paginateQuery } = require('../utils/paginate');
const { nextCode } = require('../utils/code');
const time = require('../utils/time');
const notify = require('../utils/notify');
const audit = require('../utils/audit');
const { CODE_PREFIX, CUSTODY_STATUS, NOTIFICATION_TYPE } = require('../config/constants');

const STORE = 'المستودع';

/** GET /custody */
exports.list = asyncHandler(async (req, res) => {
  const { page } = getPage(req);
  const filter = {};
  if (req.query.holder) filter.holder = req.query.holder;
  if (req.query.status) filter.status = req.query.status;
  if (req.query.search) {
    const rx = new RegExp(String(req.query.search).trim(), 'i');
    filter.$or = [{ item: rx }, { serial: rx }, { code: rx }, { holderName: rx }];
  }

  const result = await paginateQuery(Custody, filter, {
    page,
    sort: { createdAt: -1 },
    select: '-log',
    populate: { path: 'holder', select: 'code name accountNumber' },
  });

  const out = await Custody.find({ status: CUSTODY_STATUS.WITH }).select('value').lean();
  return paginated(res, result, 'OK', {
    itemsOut: out.length,
    valueOut: out.reduce((n, c) => n + (c.value || 0), 0),
  });
});

/** GET /custody/:id — the item and every hand-over it has been through. */
exports.get = asyncHandler(async (req, res) => {
  const item = await Custody.findById(req.params.id)
    .populate('holder', 'code name accountNumber')
    .populate('log.from log.to', 'code name');
  if (!item) throw ApiError.notFound('Custody item not found', 'CUSTODY_NOT_FOUND');

  return ok(res, { custody: item, log: [...item.log].reverse() });
});

/** GET /custody/by-user/:userId — what one person is holding. */
exports.byUser = asyncHandler(async (req, res) => {
  const items = await Custody.heldBy(req.params.userId).lean();
  return ok(res, {
    items,
    count: items.length,
    value: items.reduce((n, c) => n + (c.value || 0), 0),
  });
});

/**
 * POST /custody
 * Created either in the store (no `holderId`) or straight into someone's
 * hands, which is itself the first leg of the log.
 */
exports.create = asyncHandler(async (req, res) => {
  const dayKey = req.body.dayKey || time.dayKey();
  const holder = req.body.holderId
    ? await User.findById(req.body.holderId).select('name').lean()
    : null;
  if (req.body.holderId && !holder) {
    throw ApiError.badRequest('That employee does not exist', 'USER_NOT_FOUND');
  }

  const custody = await Custody.create({
    code: await nextCode(CODE_PREFIX.CUSTODY, 4),
    item: req.body.item,
    serial: req.body.serial,
    value: req.body.value || 0,
    holder: holder?._id,
    holderName: holder?.name || STORE,
    status: holder ? CUSTODY_STATUS.WITH : CUSTODY_STATUS.RETURNED,
    assignedKey: holder ? dayKey : undefined,
    returnedKey: holder ? undefined : dayKey,
    note: req.body.note,
    log: holder
      ? [{ fromName: STORE, to: holder._id, toName: holder.name, dayKey, by: req.user.id }]
      : [],
  });

  return created(res, { custody }, holder ? 'Item handed over' : 'Item added to the store');
});

/**
 * POST /custody/:id/transfer
 * body: { toId, dayKey?, reason? }
 * Moving an item straight from one person to another, without a trip through
 * the store — which is what actually happens on site.
 */
exports.transfer = asyncHandler(async (req, res) => {
  const custody = await Custody.findById(req.params.id);
  if (!custody) throw ApiError.notFound('Custody item not found', 'CUSTODY_NOT_FOUND');

  const to = await User.findById(req.body.toId).select('name').lean();
  if (!to) throw ApiError.badRequest('That employee does not exist', 'USER_NOT_FOUND');
  if (String(custody.holder) === String(to._id)) {
    throw ApiError.conflict('He already holds this item', 'ALREADY_HOLDER');
  }

  const dayKey = req.body.dayKey || time.dayKey();
  custody.log.push({
    from: custody.holder,
    fromName: custody.holderName || STORE,
    to: to._id,
    toName: to.name,
    dayKey,
    reason: req.body.reason,
    by: req.user.id,
  });
  custody.holder = to._id;
  custody.holderName = to.name;
  custody.status = CUSTODY_STATUS.WITH;
  custody.assignedKey = dayKey;
  custody.returnedKey = undefined;
  await custody.save();

  notify.push(to._id, {
    type: NOTIFICATION_TYPE.MESSAGE,
    title: 'عهدة جديدة باسمك',
    body: `${custody.item}${custody.serial ? ` (${custody.serial})` : ''}`,
    entity: 'Custody',
    entityId: custody._id,
    entityCode: custody.code,
  });

  audit.log(req, {
    action: 'custody.transfer',
    entity: 'Custody',
    entityId: custody._id,
    entityCode: custody.code,
    summary: `${custody.item}: ${custody.log.at(-1).fromName} -> ${to.name}`,
  });

  return ok(res, { custody }, 'Item transferred');
});

/** POST /custody/:id/return — back to the store. */
exports.returnItem = asyncHandler(async (req, res) => {
  const custody = await Custody.findById(req.params.id);
  if (!custody) throw ApiError.notFound('Custody item not found', 'CUSTODY_NOT_FOUND');
  if (custody.status === CUSTODY_STATUS.RETURNED) {
    throw ApiError.conflict('This item is already in the store', 'ALREADY_RETURNED');
  }

  const dayKey = req.body.dayKey || time.dayKey();
  custody.log.push({
    from: custody.holder,
    fromName: custody.holderName,
    toName: STORE,
    dayKey,
    reason: req.body.reason,
    by: req.user.id,
  });
  custody.holder = undefined;
  custody.holderName = STORE;
  custody.status = CUSTODY_STATUS.RETURNED;
  custody.returnedKey = dayKey;
  custody.assignedKey = undefined;
  await custody.save();

  audit.log(req, {
    action: 'custody.return',
    entity: 'Custody',
    entityId: custody._id,
    entityCode: custody.code,
    summary: `${custody.item} returned to the store`,
  });

  return ok(res, { custody }, 'Item returned');
});

/** DELETE /custody/:id — only something that is not out in someone's name. */
exports.remove = asyncHandler(async (req, res) => {
  const custody = await Custody.findById(req.params.id);
  if (!custody) throw ApiError.notFound('Custody item not found', 'CUSTODY_NOT_FOUND');
  if (custody.status === CUSTODY_STATUS.WITH) {
    throw ApiError.conflict('It is still in someone\'s name — take it back first', 'STILL_OUT');
  }

  await custody.deleteOne();
  return ok(res, null, 'Custody item deleted');
});
