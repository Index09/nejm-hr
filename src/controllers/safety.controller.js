const SafetyItem = require('../models/SafetyItem');
const SafetyShipment = require('../models/SafetyShipment');
const SafetyIssue = require('../models/SafetyIssue');
const Request = require('../models/Request');
const User = require('../models/User');
const RentalWorker = require('../models/RentalWorker');

const ApiError = require('../utils/ApiError');
const asyncHandler = require('../utils/asyncHandler');
const { textFilter } = require('../utils/search');
const { ok, created, paginated } = require('../utils/response');
const { getPage, paginateQuery } = require('../utils/paginate');
const { nextCode } = require('../utils/code');
const approval = require('../utils/approval');
const safety = require('../utils/safety');
const time = require('../utils/time');
const audit = require('../utils/audit');
const {
  CODE_PREFIX,
  SHIPMENT_STATUS,
  REQUEST_TYPE,
  REQUEST_STATUS,
} = require('../config/constants');

/* ==================================================================
 * STOCK
 * ================================================================== */

/** GET /safety/items */
exports.items = asyncHandler(async (req, res) => {
  const { page } = getPage(req);
  const filter = {};
  if (req.query.search) filter.name = new RegExp(String(req.query.search).trim(), 'i');
  if (req.query.low === 'true') filter.$expr = { $lte: ['$quantity', '$minQuantity'] };

  const result = await paginateQuery(SafetyItem, filter, { page, sort: { name: 1 } });
  result.items = result.items.map((i) => ({ ...i, low: i.quantity <= i.minQuantity }));

  const all = await SafetyItem.find().select('quantity minQuantity').lean();
  return paginated(res, result, 'OK', {
    items: all.length,
    lowItems: all.filter((i) => i.quantity <= i.minQuantity).length,
    unitsInStock: all.reduce((n, i) => n + i.quantity, 0),
  });
});

/**
 * POST /safety/items
 * Opening stock is allowed here; after that only shipments and orders move it.
 */
exports.createItem = asyncHandler(async (req, res) => {
  if (await SafetyItem.findOne({ name: req.body.name })) {
    throw ApiError.conflict('This item already exists', 'ITEM_EXISTS');
  }
  const item = await SafetyItem.create(req.body);
  return created(res, { item }, 'Item added');
});

/** PATCH /safety/items/:id — thresholds and labels, never the quantity. */
exports.updateItem = asyncHandler(async (req, res) => {
  const item = await SafetyItem.findById(req.params.id);
  if (!item) throw ApiError.notFound('Item not found', 'ITEM_NOT_FOUND');

  ['name', 'nameEn', 'unit', 'minQuantity', 'reissueDays', 'price', 'active'].forEach((f) => {
    if (req.body[f] !== undefined) item[f] = req.body[f];
  });
  await item.save();
  return ok(res, { item }, 'Item updated');
});

/**
 * POST /safety/items/:id/adjust
 * A stock count. Shipments and issues are the only things that move stock on
 * their own; this is the storekeeper saying the shelf disagrees with the book,
 * so it takes the counted figure and records the difference with a reason.
 */
exports.adjustItem = asyncHandler(async (req, res) => {
  const item = await SafetyItem.findById(req.params.id);
  if (!item) throw ApiError.notFound('Item not found', 'ITEM_NOT_FOUND');

  const counted = Number(req.body.quantity);
  if (!Number.isFinite(counted) || counted < 0) {
    throw ApiError.badRequest('A counted quantity is required', 'BAD_QUANTITY');
  }

  const before = item.quantity;
  const diff = counted - before;
  item.quantity = counted;
  if (req.body.minQuantity !== undefined) item.minQuantity = Number(req.body.minQuantity);
  await item.save();

  audit.log(req, {
    action: 'safety.adjust',
    entity: 'SafetyItem',
    entityId: item._id,
    entityCode: item.name,
    summary: `${item.name}: ${before} → ${counted} (${diff >= 0 ? '+' : ''}${diff})${req.body.reason ? ` — ${req.body.reason}` : ''}`,
    before: { quantity: before },
    after: { quantity: counted },
  });

  return ok(res, { item, difference: diff }, 'Stock adjusted');
});

/* ==================================================================
 * INCOMING SHIPMENTS
 * ================================================================== */

/** GET /safety/shipments */
exports.shipments = asyncHandler(async (req, res) => {
  const { page } = getPage(req);
  const filter = {};
  if (req.query.status) filter.status = req.query.status;

  const result = await paginateQuery(SafetyShipment, filter, {
    page,
    sort: { createdAt: -1 },
    populate: { path: 'receivedBy', select: 'code name' },
  });
  return paginated(res, result);
});

/**
 * POST /safety/shipments
 * body: { supplier, expectedKey, lines: [{ itemId, quantity }] }
 * Creating it changes no stock — it is a promise, not a delivery.
 */
exports.createShipment = asyncHandler(async (req, res) => {
  const items = await SafetyItem.find({
    _id: { $in: req.body.lines.map((l) => l.itemId) },
  }).select('name').lean();
  const nameOf = new Map(items.map((i) => [String(i._id), i.name]));

  const lines = req.body.lines.map((l) => ({
    item: l.itemId,
    itemName: nameOf.get(String(l.itemId)),
    quantity: Number(l.quantity),
  }));
  if (lines.some((l) => !l.itemName)) {
    throw ApiError.badRequest('Some items on the shipment do not exist', 'BAD_LINES');
  }

  const shipment = await SafetyShipment.create({
    code: await nextCode(CODE_PREFIX.SHIPMENT, 4),
    supplier: req.body.supplier,
    expectedKey: req.body.expectedKey,
    invoiceNo: req.body.invoiceNo,
    lines,
    createdBy: req.user.id,
    note: req.body.note,
  });

  return created(res, { shipment }, 'Shipment recorded as expected');
});

/**
 * POST /safety/shipments/:id/receive
 * The one place stock goes up. It can only happen once.
 */
exports.receiveShipment = asyncHandler(async (req, res) => {
  const shipment = await SafetyShipment.findById(req.params.id);
  if (!shipment) throw ApiError.notFound('Shipment not found', 'SHIPMENT_NOT_FOUND');
  if (shipment.status === SHIPMENT_STATUS.RECEIVED) {
    throw ApiError.conflict('This shipment was already received', 'ALREADY_RECEIVED');
  }

  const after = [];
  for (const line of shipment.lines) {
    // eslint-disable-next-line no-await-in-loop
    const item = await SafetyItem.findByIdAndUpdate(
      line.item,
      { $inc: { quantity: line.quantity } },
      { new: true }
    );
    if (item) after.push({ item: item.name, added: line.quantity, quantity: item.quantity });
  }

  shipment.status = SHIPMENT_STATUS.RECEIVED;
  shipment.receivedAt = new Date();
  shipment.receivedBy = req.user.id;
  await shipment.save();

  audit.log(req, {
    action: 'safety.receive',
    entity: 'SafetyShipment',
    entityId: shipment._id,
    entityCode: shipment.code,
    summary: `Shipment ${shipment.code} received from ${shipment.supplier}`,
    after,
  });

  return ok(res, { shipment, stock: after }, 'Shipment received — stock updated');
});

/* ==================================================================
 * ORDERS (issuing gear)
 * ================================================================== */

/**
 * POST /safety/orders
 * body: { projectId, rows: [{ userId|workerId, itemId, quantity }] }
 *
 * Raises the request. Nothing leaves the shelf until the last signature — but
 * the answer already carries the stock position and the re-issue warnings, so
 * the approver is told what he is about to cause.
 */
exports.createOrder = asyncHandler(async (req, res) => {
  const at = time.dayKey();
  const rows = [];
  const warnings = [];

  for (const row of req.body.rows) {
    // eslint-disable-next-line no-await-in-loop
    const item = await SafetyItem.findById(row.itemId);
    if (!item) throw ApiError.badRequest('An item on the order does not exist', 'ITEM_NOT_FOUND');

    // eslint-disable-next-line no-await-in-loop
    const who = row.userId
      ? await User.findById(row.userId).select('name').lean()
      : await RentalWorker.findById(row.workerId).select('name').lean();
    if (!who) throw ApiError.badRequest('A person on the order does not exist', 'PERSON_NOT_FOUND');

    // eslint-disable-next-line no-await-in-loop
    const warning = await safety.reissueWarning(
      item,
      row.userId ? { user: row.userId } : { worker: row.workerId },
      at
    );

    rows.push({
      userId: row.userId || null,
      workerId: row.workerId || null,
      name: who.name,
      itemId: String(item._id),
      itemName: item.name,
      quantity: Number(row.quantity) || 1,
    });

    if (warning.warn) {
      warnings.push({
        name: who.name,
        item: item.name,
        lastIssuedKey: warning.lastIssuedKey,
        daysSince: warning.daysSince,
        windowDays: warning.windowDays,
      });
    }
    if (item.quantity < (Number(row.quantity) || 1)) {
      warnings.push({ name: who.name, item: item.name, outOfStock: true, available: item.quantity });
    }
  }

  const request = await approval.createRequest({
    type: REQUEST_TYPE.SAFETY,
    requester: req.account,
    project: req.body.projectId,
    title: 'طلب مهمات سلامة',
    summary: rows.map((r) => `${r.name}: ${r.itemName}`).join('، '),
    payload: { rows, projectId: req.body.projectId || null },
    subjects: rows.map((r) => r.userId).filter(Boolean),
  });

  return created(
    res,
    { request, warnings },
    warnings.length ? 'Order sent — check the warnings' : 'Order sent for approval'
  );
});

/**
 * GET /safety/orders — the engineer orders tab.
 *
 * An order IS a Request of type `safety`: an engineer asks for kit for
 * named men, it goes up the approval chain, and approving it issues the
 * stock in the same movement (see `utils/requestHandlers.js`). There is
 * no "approved but not yet collected" state sitting in between.
 *
 * So this is the order book, not a queue. The storekeeper filters to
 * `approved` to print what has been issued and to whom; the engineer
 * filters to `pending` to see what he is still waiting on.
 *
 * The rows are read off the request payload rather than the issue log,
 * because an order that was REFUSED still has rows worth reading, and
 * the issue log by definition has nothing to say about one.
 */
exports.orders = asyncHandler(async (req, res) => {
  const { page } = getPage(req);
  const filter = { type: REQUEST_TYPE.SAFETY };
  if (req.query.status) filter.status = req.query.status;
  if (req.query.projectId) filter.project = req.query.projectId;
  if (req.query.requesterId) filter.requester = req.query.requesterId;

  const result = await paginateQuery(Request, filter, {
    page,
    sort: { createdAt: -1 },
    populate: [
      { path: 'requester', select: 'code name job' },
      { path: 'project', select: 'code name' },
    ],
  });

  const items = result.items.map((r) => {
    const rows = r.payload?.rows || [];
    return {
      id: r._id,
      code: r.code,
      status: r.status,
      title: r.title,
      at: r.createdAt,
      decidedAt: r.decidedAt || null,
      requester: r.requester
        ? { id: r.requester._id, code: r.requester.code, name: r.requester.name, job: r.requester.job }
        : null,
      project: r.project ? { id: r.project._id, code: r.project.code, name: r.project.name } : null,
      rows: rows.map((row) => ({
        name: row.name,
        userId: row.userId || null,
        workerId: row.workerId || null,
        itemId: row.itemId,
        itemName: row.itemName,
        quantity: row.quantity,
      })),
      lines: rows.length,
      pieces: rows.reduce((a, row) => a + (Number(row.quantity) || 0), 0),
      /* What actually left the store when it was approved, if it was. */
      issued: r.appliedResult?.issued ?? null,
      lowStock: r.appliedResult?.lowStock || [],
    };
  });

  const [ready, waiting] = await Promise.all([
    Request.countDocuments({ type: REQUEST_TYPE.SAFETY, status: REQUEST_STATUS.APPROVED }),
    Request.countDocuments({ type: REQUEST_TYPE.SAFETY, status: REQUEST_STATUS.PENDING }),
  ]);

  return paginated(res, { ...result, items }, 'OK', { ready, waiting });
});

/** GET /safety/issues — the issue log; `?userId=` is one man's record. */
exports.issues = asyncHandler(async (req, res) => {
  const { page } = getPage(req);
  const filter = {};
  if (req.query.userId) filter.user = req.query.userId;
  if (req.query.workerId) filter.worker = req.query.workerId;
  if (req.query.itemId) filter.item = req.query.itemId;
  if (req.query.projectId) filter.project = req.query.projectId;
  if (req.query.earlyOnly === 'true') filter.earlyReissue = true;
  if (req.query.variant) filter.variant = req.query.variant;

  /* Who it went to. The rows hold a `user` OR a `worker` and never both,
     so this is the only way to ask "staff only" / "rental only" without
     the caller knowing which field is which. */
  if (req.query.holder === 'staff' && !filter.user) filter.user = { $ne: null };
  if (req.query.holder === 'rental' && !filter.worker) filter.worker = { $ne: null };

  /* The day it was handed over. `from`/`to` are inclusive and either may
     stand on its own, so "everything since the first" is one parameter. */
  const from = /^\d{4}-\d{2}-\d{2}$/.test(req.query.from || '') ? req.query.from : null;
  const to = /^\d{4}-\d{2}-\d{2}$/.test(req.query.to || '') ? req.query.to : null;
  if (from || to) {
    /* a backwards range is a slip, not an empty shelf — swap it */
    const [lo, hi] = from && to && from > to ? [to, from] : [from, to];
    filter.issuedKey = { ...(lo ? { $gte: lo } : {}), ...(hi ? { $lte: hi } : {}) };
  }

  /*
   * `name` and `itemName` are frozen onto the row when the kit is handed
   * over, so searching them finds a man by the name he had THAT DAY and
   * an item by what it was called then. That is the right behaviour for
   * a log: it should still read correctly after somebody is renamed.
   */
  const search = textFilter(req.query, ['name', 'itemName', 'variant']);
  if (search) Object.assign(filter, search);

  const result = await paginateQuery(SafetyIssue, filter, {
    page,
    sort: { issuedKey: -1 },
    populate: [
      { path: 'user', select: 'code name' },
      { path: 'worker', select: 'code name' },
      { path: 'item', select: 'name unit' },
      { path: 'project', select: 'code name' },
    ],
  });

  return paginated(res, result, 'OK', {
    from: from || null,
    to: to || null,
    pieces: result.items.reduce((a, r) => a + (r.quantity || 0), 0),
    earlyOnPage: result.items.filter((r) => r.earlyReissue).length,
  });
});

/**
 * GET /safety/check?itemId=&userId=|workerId=
 * The warning on its own, so the order screen can show it as the row is typed.
 */
exports.check = asyncHandler(async (req, res) => {
  const item = await SafetyItem.findById(req.query.itemId);
  if (!item) throw ApiError.notFound('Item not found', 'ITEM_NOT_FOUND');

  const warning = await safety.reissueWarning(
    item,
    req.query.userId ? { user: req.query.userId } : { worker: req.query.workerId }
  );

  return ok(res, {
    ...warning,
    item: { id: item._id, name: item.name, quantity: item.quantity, low: item.low },
  });
});
