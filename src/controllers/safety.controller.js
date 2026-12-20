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
const notify = require('../utils/notify');
const {
  CODE_PREFIX,
  SHIPMENT_STATUS,
  REQUEST_TYPE,
  REQUEST_STATUS,
  NOTIFICATION_TYPE,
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

/**
 * POST /safety/issues — «صرف مباشر»
 *
 * Hands kit over NOW, with no approval chain behind it. The ordinary route
 * is POST /safety/orders, which raises a request and issues the stock on the
 * last signature; this is the storekeeper standing at the window with the man
 * in front of him, and it is deliberately a different permission.
 *
 * body: {
 *   direct: true,
 *   issuedKey: '2026-12-19',
 *   rows: [{ userId | workerId, projectId, items: [{ itemId, quantity, variant }] }]
 * }
 *
 * Shaped per MAN, with his items nested, because that is the screen: pick
 * people, then give each of them things. The order route is a flat list of
 * one-item lines, and flattening this one to match would make the client
 * repeat the man on every row and lose which items went together.
 *
 * Nothing is handed out until every row has been checked. A run that issued
 * three items and then failed on a bad id would leave stock already gone with
 * no record of why, and no way to tell from the error what did happen.
 */
exports.createIssue = asyncHandler(async (req, res) => {
  const at = String(req.body.issuedKey || time.dayKey()).slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(at)) {
    throw ApiError.badRequest('issuedKey must be YYYY-MM-DD', 'BAD_DATE');
  }
  if (at > time.dayKey()) {
    throw ApiError.badRequest('Kit cannot be issued on a day that has not happened', 'FUTURE_DATE');
  }

  /* ---- check everything first ---- */
  const planned = [];
  for (const row of req.body.rows) {
    if (!row.userId && !row.workerId) {
      throw ApiError.badRequest('Every row needs a userId or a workerId', 'PERSON_REQUIRED');
    }
    if (!Array.isArray(row.items) || !row.items.length) {
      throw ApiError.badRequest('Every row needs at least one item', 'ITEMS_REQUIRED');
    }

    /* eslint-disable no-await-in-loop */
    const who = row.userId
      ? await User.findById(row.userId).select('name projects').lean()
      : await RentalWorker.findById(row.workerId).select('name project').lean();
    if (!who) throw ApiError.badRequest('A person on this issue does not exist', 'PERSON_NOT_FOUND');

    /* the site he is on, unless one was named */
    const project = row.projectId || who.projects?.[0] || who.project || null;

    for (const line of row.items) {
      const item = await SafetyItem.findById(line.itemId);
      if (!item) throw ApiError.badRequest('An item on this issue does not exist', 'ITEM_NOT_FOUND');

      const quantity = Number(line.quantity ?? 1);
      if (!Number.isInteger(quantity) || quantity < 1) {
        throw ApiError.badRequest(
          `${item.name}: quantity must be a whole number of at least 1`,
          'BAD_QUANTITY'
        );
      }

      /*
       * A variant is checked against the item's OWN list rather than taken
       * on trust. A boot issued as size '45' when the item only knows 40-42
       * is a row nobody can act on later — the store has no such pair, and
       * the log says it went out.
       */
      const variant = line.variant === undefined || line.variant === null || line.variant === ''
        ? null
        : String(line.variant);
      const options = item.variantOptions || [];
      if (options.length && !variant) {
        throw ApiError.badRequest(
          `${item.name}: ${item.variantLabel || 'variant'} is required (${options.join(', ')})`,
          'VARIANT_REQUIRED'
        );
      }
      if (variant && options.length && !options.includes(variant)) {
        throw ApiError.badRequest(
          `${item.name}: ${variant} is not one of ${options.join(', ')}`,
          'BAD_VARIANT'
        );
      }
      if (variant && !options.length) {
        throw ApiError.badRequest(
          `${item.name} has no variants, so none can be sent`,
          'NO_VARIANTS'
        );
      }

      planned.push({ who, row, item, quantity, variant, project });
    }
    /* eslint-enable no-await-in-loop */
  }

  /*
   * Stock is checked across the whole issue, not line by line. Two rows each
   * asking for 3 of an item with 4 left both pass a per-line check and the
   * second one fails at the counter — after the first has already gone out.
   */
  const needed = new Map();
  for (const p of planned) {
    const key = String(p.item._id);
    needed.set(key, (needed.get(key) || 0) + p.quantity);
  }
  const short = [];
  for (const p of planned) {
    const key = String(p.item._id);
    if (!needed.has(key)) continue;
    const want = needed.get(key);
    needed.delete(key);
    if (p.item.quantity < want) {
      short.push({ item: p.item.name, wanted: want, available: p.item.quantity });
    }
  }
  if (short.length) {
    throw ApiError.conflict(
      short.map((s) => `${s.item}: ${s.wanted} asked for, ${s.available} in stock`).join('؛ '),
      'OUT_OF_STOCK',
      short.map((s) => ({ field: s.item, message: `${s.available} left` }))
    );
  }

  /* ---- hand it over ---- */
  const results = [];
  const warnings = [];
  for (const p of planned) {
    /* eslint-disable-next-line no-await-in-loop */
    const out = await safety.issue({
      item: p.item,
      who: p.row.userId
        ? { user: p.row.userId, name: p.who.name }
        : { worker: p.row.workerId, name: p.who.name },
      variant: p.variant,
      quantity: p.quantity,
      at,
      project: p.project,
      by: req.user.id,
    });
    results.push({ ...out, to: p.who.name });

    if (out.earlyReissue) {
      warnings.push({
        name: p.who.name,
        item: p.item.name,
        earlyReissue: true,
      });
    }
    if (out.low) warnings.push({ item: p.item.name, lowStock: true, remaining: out.remaining });

    if (out.issued && p.row.userId) {
      /* The kit is in his hands by the time this runs. A push that fails
         must not turn a completed issue into a 500 with no receipt — the
         stock has already moved and the log is already written. */
      try {
        notify.push(p.row.userId, {
          type: NOTIFICATION_TYPE.SAFETY,
          title: 'تم صرف مهمات سلامة لك',
          body: `${p.variant ? `${p.item.name} (${p.variant})` : p.item.name} — ${at}`,
          entity: 'SafetyIssue',
          entityId: out.issueId,
        });
      } catch (e) {
        console.error('[safety] notify failed:', e.message);
      }
    }
  }

  const issued = results.filter((r) => r.issued).length;

  audit.log(req, {
    action: 'safety.issue.direct',
    entity: 'SafetyIssue',
    summary: `صرف مباشر — ${issued} صنف إلى ${new Set(planned.map((p) => p.who.name)).size} شخص`,
  });

  return created(res, {
    issuedKey: at,
    issued,
    people: new Set(planned.map((p) => String(p.row.userId || p.row.workerId))).size,
    rows: results,
    warnings,
  }, issued ? 'تم الصرف' : 'لم يُصرف شيء');
});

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
