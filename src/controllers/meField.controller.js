const User = require('../models/User');
const Project = require('../models/Project');
const Extra = require('../models/Extra');
const RentalWorker = require('../models/RentalWorker');
const RentalSheet = require('../models/RentalSheet');
const { claimedDays, elsewhere } = require('../utils/rentalClaims');
const SafetyItem = require('../models/SafetyItem');
const Equipment = require('../models/Equipment');

const ApiError = require('../utils/ApiError');
const asyncHandler = require('../utils/asyncHandler');
const { ok, created } = require('../utils/response');
const approval = require('../utils/approval');
const safety = require('../utils/safety');
const time = require('../utils/time');
const audit = require('../utils/audit');
const { nextCode } = require('../utils/code');
const strings = require('../config/strings');
const {
  CODE_PREFIX,
  REQUEST_TYPE,
  SHEET_STATUS,
  RENTAL_STATUS,
  EQUIPMENT_STATUS,
  EXTRA_TYPE,
  USER_STATUS,
  STOP_REASON,
} = require('../config/constants');

/* ------------------------------------------------------------------
 * What an engineer or supervisor does from the site, on his phone.
 *
 * These are the same flows the dashboard has, cut down to what fits on a
 * phone: the app sends who and when, the server works out the money and the
 * frozen detail. Everything that commits anything goes through the approval
 * engine, exactly as the dashboard does — the phone is a different screen,
 * not a different set of rules.
 *
 * The site is always checked against the signed-in person's own sites: a man
 * may only record what he is responsible for.
 * ------------------------------------------------------------------ */

/** The site must be one of his, or he has no business recording there. */
async function mySite(account, projectId) {
  if (!projectId) throw ApiError.badRequest('اختر الموقع', 'BAD_PROJECT');
  const mine = (account.projects || []).map((p) => String(p._id || p));
  if (!mine.includes(String(projectId))) {
    throw ApiError.forbidden('هذا الموقع ليس ضمن مواقعك', 'PROJECT_NOT_YOURS');
  }
  const project = await Project.findById(projectId).select('name code');
  if (!project) throw ApiError.badRequest('اختر الموقع', 'BAD_PROJECT');
  return project;
}

/** How each stop reason reads on a request. */
const STOP_REASON_LABEL = {
  no_need: 'عدم الحاجة',
  worker_request: 'بطلب من العامل',
  discipline: 'مخالفة انضباطية',
};

const myProjectIds = (account) => (account.projects || []).map((p) => p._id || p);

/* ==================================================================
 * EXTRAS
 * ================================================================== */

/**
 * POST /me/requests/extras
 * body: { type: friday|occasion|hours, dayKey, projectId, items: [{userId, hours?, amount?}] }
 *
 * The phone sends who worked, not what they are owed — the rate is the
 * server's business. A whole extra day is a day's pay; `hours` is charged
 * pro rata against the normal working day. An explicit `amount` still wins,
 * so an agreed figure is never overwritten by the formula.
 */
exports.requestExtras = asyncHandler(async (req, res) => {
  const account = req.account;
  const { type, dayKey, projectId } = req.body;
  const items = req.body.items || req.body.rows || [];

  if (!items.length) throw ApiError.badRequest('اختر شخصًا واحدًا على الأقل', 'NO_ROWS');
  if (dayKey > time.dayKey()) throw ApiError.badRequest('لا يمكن رفع إضافي ليوم في المستقبل', 'FUTURE_DAY');

  const project = await mySite(account, projectId);

  const userIds = items.map((r) => r.userId).filter(Boolean);
  const workerIds = items.map((r) => r.workerId).filter(Boolean);
  const [users, workers] = await Promise.all([
    User.find({ _id: { $in: userIds }, status: { $ne: USER_STATUS.SUSPENDED } })
      .select('name salary').lean(),
    RentalWorker.find({ _id: { $in: workerIds }, status: RENTAL_STATUS.ACTIVE })
      .select('name dailyRate').lean(),
  ]);
  const userById = new Map(users.map((u) => [String(u._id), u]));
  const workerById = new Map(workers.map((w) => [String(w._id), w]));

  const WORKDAY_HOURS = 8;
  const rows = items.map((r) => {
    const person = r.userId ? userById.get(String(r.userId)) : workerById.get(String(r.workerId));
    if (!person) throw ApiError.badRequest('أحد الأشخاص غير موجود أو غير نشط', 'BAD_ROWS');

    // a rental worker is paid by the day; an employee's day is his monthly / 30
    const daily = r.userId ? (person.salary || 0) / 30 : person.dailyRate || 0;
    const hours = Number(r.hours) || 0;
    const amount = r.amount !== undefined
      ? Number(r.amount)
      : type === EXTRA_TYPE.HOURS
        ? Math.round((daily / WORKDAY_HOURS) * hours)
        : Math.round(daily);

    return {
      user: r.userId || undefined,
      worker: r.workerId || undefined,
      name: person.name,
      amount,
      hours: hours || undefined,
      note: r.note,
    };
  });

  if (type === EXTRA_TYPE.HOURS && rows.some((r) => !r.hours)) {
    throw ApiError.badRequest('عدد الساعات مطلوب', 'MISSING_HOURS');
  }

  const clashing = await Extra.duplicates({ dayKey, rows });
  if (clashing.length) {
    const names = rows.filter((r) => clashing.includes(String(r.user || r.worker))).map((r) => r.name);
    throw ApiError.conflict(`مسجّل على كشف آخر بنفس اليوم: ${names.join('، ')}`, 'EXTRA_DUPLICATE');
  }

  const extra = await Extra.create({
    code: await nextCode(CODE_PREFIX.EXTRA, 4),
    type,
    dayKey,
    project: project._id,
    rows,
    createdBy: account._id,
    note: req.body.note || req.body.notes,
    status: SHEET_STATUS.PENDING,
  });

  const request = await approval.createRequest({
    type: REQUEST_TYPE.EXTRA,
    requester: account,
    project: project._id,
    title: strings.t(req.lang, 'requestTitle', 'extra'),
    summary: `${type} • ${dayKey} • ${project.name} • ${rows.length} شخص • ${extra.total} ريال`,
    payload: { extraId: String(extra._id) },
    subjects: rows.map((r) => r.user).filter(Boolean),
  });

  extra.request = request._id;
  await extra.save();

  return created(
    res,
    { code: request.code, request, extra: { id: extra._id, code: extra.code, total: extra.total } },
    'أُرسل الإضافي للاعتماد'
  );
});

/* ==================================================================
 * SAFETY
 * ================================================================== */

/** GET /me/safety/catalog — what the storekeeper actually has on the shelf. */
exports.safetyCatalog = asyncHandler(async (req, res) => {
  const items = await SafetyItem.find({ active: true })
    .select('name nameEn unit quantity minQuantity reissueDays variantLabel variantOptions')
    .sort({ name: 1 })
    .lean();

  return ok(res, {
    items: items.map((i) => ({
      id: i._id,
      name: i.name,
      nameEn: i.nameEn || null,
      unit: i.unit,
      inStock: i.quantity,
      low: i.quantity <= i.minQuantity,
      reissueDays: i.reissueDays,
      // null when the item has no size or kind to pick
      variantLabel: i.variantOptions?.length ? i.variantLabel || 'الخيار' : null,
      variantOptions: i.variantOptions || [],
    })),
  });
});

/**
 * Strips a trailing size or kind off an item name: «حذاء سلامة 42» is still
 * «حذاء سلامة», with 42 as the variant. The app builds its labels that way,
 * and the shelf does not stock one line per size.
 */
function splitVariant(raw, byName) {
  const name = String(raw).trim();
  if (byName.has(name.toLowerCase())) return { item: byName.get(name.toLowerCase()), variant: null };

  const words = name.split(/\s+/);
  for (let keep = words.length - 1; keep > 0; keep -= 1) {
    const head = words.slice(0, keep).join(' ').toLowerCase();
    if (byName.has(head)) {
      return { item: byName.get(head), variant: words.slice(keep).join(' ') };
    }
  }
  return { item: null, variant: null };
}

/**
 * POST /me/requests/safety
 * body: {
 *   projectId?,
 *   items: [{
 *     userId | workerId,       // `rental: true` means userId is a RentalWorker
 *     rental?: boolean,
 *     items?:   ["خوذة", "حذاء سلامة 42"],
 *     itemIds?: [id],
 *     variants?: [{ itemId?, item?, value }],
 *     quantity?: 1,
 *   }],
 * }
 *
 * The app sends item names because that is what the storekeeper's list shows.
 * Names are resolved against the catalogue here; sending `itemIds` from
 * `GET /me/safety/catalog` is better, because a name can be edited.
 *
 * A size or a kind reaches this three ways, because the app has all three to
 * hand: `variants`, a name with the size on the end, or nothing at all. They
 * all end up in the same place — `row.variant`, frozen onto the issue row the
 * storekeeper hands over against.
 */
exports.requestSafety = asyncHandler(async (req, res) => {
  const account = req.account;
  const groups = req.body.items || req.body.rows || [];
  if (!groups.length) throw ApiError.badRequest('اختر عاملًا وصنفًا واحدًا على الأقل', 'NO_ROWS');

  const projectId = req.body.projectId || myProjectIds(account)[0] || null;
  const catalogue = await SafetyItem.find({ active: true })
    .select('name nameEn quantity variantLabel variantOptions')
    .lean();
  const byName = new Map();
  for (const item of catalogue) {
    byName.set(item.name.trim().toLowerCase(), item);
    if (item.nameEn) byName.set(item.nameEn.trim().toLowerCase(), item);
  }
  const byId = new Map(catalogue.map((i) => [String(i._id), i]));

  const at = time.dayKey();
  const rows = [];
  const warnings = [];
  const unknown = [];

  for (const group of groups) {
    /* The app sends a hired man in the same list as the staff, with his id
       from GET /me/rentals under `userId` and `rental: true`. Either spelling
       is taken, and an id that is not a User is tried against the hired men
       before anybody is told he does not exist. */
    const rentalId = group.workerId || (group.rental ? group.userId : null);
    let who = rentalId
      ? await RentalWorker.findById(rentalId).select('name').lean()
      : await User.findById(group.userId).select('name').lean();
    let isRental = Boolean(rentalId);
    if (!who && !isRental && group.userId) {
      who = await RentalWorker.findById(group.userId).select('name').lean();
      isRental = Boolean(who);
    }
    if (!who) throw ApiError.badRequest('أحد الأشخاص غير موجود', 'PERSON_NOT_FOUND');

    const personId = isRental ? (rentalId || group.userId) : group.userId;
    const whose = isRental ? { worker: personId } : { user: personId };

    /* value by item id, and by item name, whichever the app used */
    const variantById = new Map();
    const variantByName = new Map();
    for (const v of group.variants || []) {
      if (v.value === undefined || v.value === null || v.value === '') continue;
      if (v.itemId) variantById.set(String(v.itemId), String(v.value));
      if (v.item) variantByName.set(String(v.item).trim().toLowerCase(), String(v.value));
    }

    const wanted = [
      ...(group.itemIds || []).map((id) => ({ item: byId.get(String(id)), variant: null })),
      ...(group.items || []).map((name) => splitVariant(name, byName)),
    ];

    (group.items || []).forEach((name, i) => {
      if (!wanted[(group.itemIds || []).length + i].item) unknown.push(name);
    });

    for (const { item, variant: fromName } of wanted.filter((w) => w.item)) {
      const quantity = Number(group.quantity) || 1;
      const variant = variantById.get(String(item._id))
        || variantByName.get(item.name.trim().toLowerCase())
        || fromName
        || null;

      if (variant && item.variantOptions?.length && !item.variantOptions.includes(variant)) {
        throw ApiError.badRequest(
          `${item.name}: ${variant} ليس من الخيارات المتاحة (${item.variantOptions.join('، ')})`,
          'BAD_VARIANT'
        );
      }

      const warning = await safety.reissueWarning(item, whose, at);

      rows.push({
        userId: isRental ? null : group.userId,
        workerId: isRental ? personId : null,
        rental: isRental,
        name: who.name,
        itemId: String(item._id),
        itemName: item.name,
        variant,
        quantity,
      });

      if (warning.warn) {
        warnings.push({
          name: who.name, item: item.name, variant,
          lastIssuedKey: warning.lastIssuedKey, daysSince: warning.daysSince,
          windowDays: warning.windowDays,
        });
      }
      if (item.quantity < quantity) {
        warnings.push({
          name: who.name, item: item.name, variant,
          outOfStock: true, available: item.quantity,
        });
      }
    }
  }

  if (unknown.length) {
    throw ApiError.badRequest(
      `أصناف غير موجودة في المخزون: ${[...new Set(unknown)].join('، ')}`,
      'ITEM_NOT_FOUND'
    );
  }
  if (!rows.length) throw ApiError.badRequest('لم يُختر أي صنف', 'NO_ROWS');

  const request = await approval.createRequest({
    type: REQUEST_TYPE.SAFETY,
    requester: account,
    project: projectId,
    title: strings.t(req.lang, 'requestTitle', 'safety'),
    // the size is half the order, so it belongs in the line the storekeeper reads
    summary: rows
      .map((r) => `${r.name}: ${r.variant ? `${r.itemName} (${r.variant})` : r.itemName}`)
      .join('، '),
    payload: { rows, projectId },
    subjects: rows.map((r) => r.userId).filter(Boolean),
  });

  return created(
    res,
    { code: request.code, request, warnings },
    warnings.length ? 'أُرسل الطلب — راجع التنبيهات' : 'أُرسل طلب السلامة للاعتماد'
  );
});

/* ==================================================================
 * RENTAL WORKERS
 * ================================================================== */

/**
 * GET /me/rentals?projectId=
 * The hired men on his sites. `dupDate`/`dupSite` flag anyone already marked
 * present somewhere else inside an open sheet — the same man cannot be paid
 * twice for one day, and the engineer should see that before he submits.
 */
exports.rentals = asyncHandler(async (req, res) => {
  const picked = req.query.projectId
    ? (await mySite(req.account, req.query.projectId))._id
    : null;
  const scope = picked ? [picked] : myProjectIds(req.account);

  /*
   * The period he is about to be marked for. With none given it is
   * today, because that is what the screen opens on.
   *
   * This matters: a clash is only a clash inside the period being
   * marked. Without it every worker who had ever been marked anywhere
   * came back flagged for ever, and the app locked him out on the
   * strength of a day months gone.
   */
  const asked = [req.query.from || req.query.fromKey || null,
    req.query.to || req.query.toKey || null];
  const [fromKey, toKey] = asked[0] && asked[1] && asked[0] > asked[1]
    ? [asked[1], asked[0]]
    : [asked[0] || asked[1] || time.dayKey(), asked[1] || asked[0] || time.dayKey()];

  const workers = await RentalWorker.find({
    project: { $in: scope },
    status: { $ne: RENTAL_STATUS.STOPPED },
  })
    .populate('project', 'name')
    .sort({ name: 1 })
    .lean();

  const claims = await claimedDays(workers.map((w) => w._id), fromKey, toKey);

  return ok(res, {
    items: workers.map((w) => {
      /*
       * «elsewhere» is measured against the site he is being marked on:
       * the one asked for, or failing that his own. A day already
       * marked HERE is not a reason to grey him out — it is the same
       * sheet being looked at again.
       */
      const here = picked || w.project?._id;
      const away = (claims.get(String(w._id)) || [])
        .filter((c) => String(c.projectId) !== String(here));
      const dup = away[0] || null;

      return {
        id: w._id,
        code: w.code,
        name: w.name,
        job: w.job,
        projectId: w.project?._id || null,
        site: w.project?.name || null,
        dailyRate: w.dailyRate,
        status: w.status,
        since: w.startKey || null,

        /*
         * Set ONLY when he is marked at a DIFFERENT site inside this
         * period. Both are null otherwise, which is the app's signal
         * that he can be marked normally.
         */
        dupDate: dup?.dayKey || null,
        dupSite: dup?.projectName || null,
        dupSiteId: dup?.projectId || null,
        /* every clashing day, for a period longer than one */
        dupDays: away.map((c) => ({
          dayKey: c.dayKey, projectId: c.projectId, site: c.projectName, sheet: c.sheetCode,
        })),

        /*
         * Whether he can be marked at all, and why not — so the app
         * does not have to infer it from `status`. A worker whose
         * appointment has not been signed yet cannot be marked.
         */
        canMark: w.status === RENTAL_STATUS.ACTIVE && !dup,
        blockedBy: w.status !== RENTAL_STATUS.ACTIVE
          ? 'pending_appointment'
          : dup ? 'marked_elsewhere' : null,
      };
    }),
    meta: { from: fromKey, to: toKey, projectId: picked },
  });
});

/**
 * POST /me/rentals
 * body: { projectId, name, job, dailyRate, nationality?, iqama?, phone?,
 *         supplier?, nameEn?, startKey? }
 *
 * The engineer takes a man on at the gate. He starts ACTIVE and the
 * appointment request goes up in the same call, to be signed after the
 * fact — the paperwork catches up with the site rather than the site
 * waiting on the paperwork. He can go on a sheet today, which is the
 * point: the man is standing there.
 *
 * A worker added from the DASHBOARD still starts `pending`, and that is
 * the one `GET /me/rentals` reports as `blockedBy: 'pending_appointment'`.
 */
exports.addRental = asyncHandler(async (req, res) => {
  const account = req.account;
  const project = await mySite(account, req.body.projectId);

  const name = String(req.body.name || '').trim();
  const job = String(req.body.job || '').trim();

  const dailyRate = Number(req.body.dailyRate);
  if (!Number.isFinite(dailyRate) || dailyRate <= 0) {
    throw ApiError.badRequest('أدخل الأجر اليومي', 'BAD_RATE');
  }

  /* The iqama is the one thing that says two men are the same man. */
  const iqama = req.body.iqama ? String(req.body.iqama).trim() : null;
  if (iqama) {
    const twin = await RentalWorker.findOne({ iqama }).populate('project', 'name');
    if (twin) {
      const where = twin.project?.name ? ` في ${twin.project.name}` : '';
      throw ApiError.conflict(
        `هذه الإقامة مسجلة باسم ${twin.name}${where}`,
        'WORKER_EXISTS'
      );
    }
  }

  const startKey = req.body.startKey || req.body.date || time.dayKey();

  const worker = await RentalWorker.create({
    name,
    job,
    dailyRate,
    iqama: iqama || undefined,
    nameEn: req.body.nameEn || undefined,
    nationality: req.body.nationality || undefined,
    phone: req.body.phone || undefined,
    supplier: req.body.supplier || undefined,
    code: await nextCode(CODE_PREFIX.RENTAL, 4),
    project: project._id,
    status: RENTAL_STATUS.ACTIVE,
    addedBy: account._id,
  });

  const request = await approval.createRequest({
    type: REQUEST_TYPE.APPOINT_WORKER,
    requester: account,
    project: project._id,
    title: strings.t(req.lang, 'requestTitle', 'appoint'),
    summary: `${name} • ${job} • ${dailyRate} ريال/يوم • ${project.name}`,
    payload: { workerId: String(worker._id), startKey },
  });

  worker.appointRequest = request._id;
  await worker.save();

  audit.log(req, {
    action: 'rental.create',
    entity: 'RentalWorker',
    entityId: worker._id,
    entityCode: worker.code,
    summary: `${worker.name} raised for appointment from the phone (${request.code})`,
  });

  return created(
    res,
    {
      code: request.code,
      worker: {
        id: worker._id,
        code: worker.code,
        name: worker.name,
        job: worker.job,
        dailyRate: worker.dailyRate,
        status: worker.status,
        since: startKey,
        projectId: project._id,
        site: project.name,
      },
      request,
    },
    'أُرسل طلب التعيين للاعتماد'
  );
});

/**
 * POST /me/rentals/attendance
 * body: { projectId, from, to, workers: [id], note? }
 *
 * The engineer marks his rental men for a period and sends it up. The
 * sheet is created at `pending` with the rate frozen onto each row, so a
 * later rate change cannot rewrite what was agreed on the day.
 */
exports.rentalAttendance = asyncHandler(async (req, res) => {
  const account = req.account;
  const { from, to } = req.body;
  const fromKey = from || req.body.fromKey;
  const toKey = to || req.body.toKey;
  const wanted = req.body.workers || [];

  if (!fromKey || !toKey) throw ApiError.badRequest('حدد الفترة', 'BAD_RANGE');
  if (toKey < fromKey) throw ApiError.badRequest('تاريخ النهاية قبل البداية', 'BAD_RANGE');
  if (!wanted.length) throw ApiError.badRequest('اختر عاملًا واحدًا على الأقل', 'NO_WORKERS');

  const project = await mySite(account, req.body.projectId);

  /*
   * Which of the asked-for workers can actually be marked, and for those
   * who cannot, why — one reason each instead of a single lumped
   * «غير نشط أو ليس على هذا الموقع», which told the man on site nothing
   * he could act on.
   */
  const found = await RentalWorker.find({ _id: { $in: wanted } })
    .select('name code status project dailyRate');
  const byId = new Map(found.map((w) => [String(w._id), w]));

  const refused = [];
  const workers = [];
  for (const id of wanted) {
    const w = byId.get(String(id));
    if (!w) { refused.push({ workerId: id, reason: 'missing' }); continue; }
    if (String(w.project) !== String(project._id)) {
      refused.push({ workerId: id, code: w.code, name: w.name, reason: 'other_site' });
      continue;
    }
    if (w.status === RENTAL_STATUS.PENDING) {
      refused.push({ workerId: id, code: w.code, name: w.name, reason: 'pending_appointment' });
      continue;
    }
    if (w.status !== RENTAL_STATUS.ACTIVE) {
      refused.push({ workerId: id, code: w.code, name: w.name, reason: String(w.status) });
      continue;
    }
    workers.push(w);
  }

  if (refused.length) {
    const pending = refused.filter((r) => r.reason === 'pending_appointment');
    throw ApiError.badRequest(
      pending.length
        ? `${pending.map((r) => r.name).join('، ')}: لم يُعتمد التعيين بعد`
        : 'أحد العمال غير نشط أو ليس على هذا الموقع',
      pending.length === refused.length ? 'APPOINTMENT_PENDING' : 'BAD_WORKERS',
      refused.map((r) => ({ field: r.code || String(r.workerId), message: r.reason }))
    );
  }

  const days = [];
  for (let key = fromKey; key <= toKey; key = time.addDays(key, 1)) days.push(key);

  /*
   * A day already marked for this man is a day about to be paid for
   * twice. The phone was being asked to prevent this, which it cannot:
   * two foremen on two phones never see each other's unsent sheets. The
   * database is the only place the question can be settled, so it is
   * settled here.
   */
  const claims = await claimedDays(workers.map((w) => w._id), fromKey, toKey);
  if (claims.size) {
    const clashes = [];
    for (const w of workers) {
      for (const c of claims.get(String(w._id)) || []) {
        clashes.push({
          workerId: w._id,
          code: w.code,
          name: w.name,
          dayKey: c.dayKey,
          projectId: c.projectId,
          site: c.projectName,
          sheet: c.sheetCode,
          sheetStatus: c.status,
          /* the distinction the app asked for: the same site is one
             sheet entered twice; another site is two sites claiming
             one man for one day */
          sameSite: String(c.projectId) === String(project._id),
        });
      }
    }
    const away = clashes.filter((c) => !c.sameSite);
    const first = away[0] || clashes[0];
    throw ApiError.conflict(
      away.length
        ? `${first.name} محضّر يوم ${first.dayKey} في ${first.site}`
        : `${first.name} محضّر بالفعل يوم ${first.dayKey} على هذا الموقع`,
      away.length ? 'MARKED_ELSEWHERE' : 'ALREADY_MARKED',
      clashes
    );
  }

  const sheet = await RentalSheet.create({
    code: await nextCode(CODE_PREFIX.SHEET, 4),
    project: project._id,
    fromKey,
    toKey,
    // the rate is frozen here, so a later rate change cannot rewrite this sheet
    rows: workers.map((w) => ({
      worker: w._id, workerName: w.name, dailyRate: w.dailyRate, days,
    })),
    createdBy: account._id,
    note: req.body.note || req.body.notes,
    status: SHEET_STATUS.PENDING,
  });

  const request = await approval.createRequest({
    type: REQUEST_TYPE.RENTAL_ATTENDANCE,
    requester: account,
    project: project._id,
    title: strings.t(req.lang, 'requestTitle', 'rental'),
    summary: `${project.name} • ${fromKey} → ${toKey} • ${workers.length} عامل • ${sheet.totals.amount} ريال`,
    payload: { sheetId: String(sheet._id) },
  });

  sheet.request = request._id;
  await sheet.save();

  return created(
    res,
    { code: request.code, request, sheet: { id: sheet._id, code: sheet.code, totals: sheet.totals } },
    'أُرسل التحضير للاعتماد'
  );
});

/**
 * POST /me/rentals/:id/stop
 * body: { date, reason: no_need|worker_request|discipline, notes? }
 * He keeps working, and keeps being counted, until the last signature.
 */
exports.stopRental = asyncHandler(async (req, res) => {
  const account = req.account;
  const worker = await RentalWorker.findById(req.params.id).populate('project', 'name');
  if (!worker) throw ApiError.notFound('العامل غير موجود', 'WORKER_NOT_FOUND');
  if (worker.status === RENTAL_STATUS.STOPPED) {
    throw ApiError.conflict('هذا العامل موقوف بالفعل', 'ALREADY_STOPPED');
  }
  await mySite(account, worker.project?._id);

  const reason = req.body.reason;
  if (reason && !Object.values(STOP_REASON).includes(reason)) {
    throw ApiError.badRequest('سبب الإيقاف غير معروف', 'BAD_REASON');
  }

  const stopKey = req.body.date || req.body.stopKey || time.dayKey();
  const label = STOP_REASON_LABEL[reason] || reason || 'غير محدد';

  const request = await approval.createRequest({
    type: REQUEST_TYPE.STOP_WORKER,
    requester: account,
    project: worker.project?._id || null,
    title: strings.t(req.lang, 'requestTitle', 'stop'),
    summary: `${worker.name} • ${label} • ${stopKey}`,
    payload: {
      workerId: String(worker._id),
      stopKey,
      reason: label,
      reasonCode: reason || null,
      notes: req.body.notes || null,
    },
  });

  return created(res, { code: request.code, request }, 'أُرسل طلب الإيقاف للاعتماد');
});

/* ==================================================================
 * EQUIPMENT
 * ================================================================== */

/**
 * GET /me/equipment
 * Everything on his sites, plus whatever is free to call in.
 * `projectId: null` is the app's "available".
 */
exports.equipment = asyncHandler(async (req, res) => {
  const mine = myProjectIds(req.account);
  const items = await Equipment.find({
    $or: [{ project: { $in: mine } }, { project: null }, { project: { $exists: false } }],
  })
    .populate('project', 'name')
    .sort({ name: 1 })
    .lean();

  return ok(res, {
    items: items.map((e) => {
      const open = (e.assignments || []).find((a) => !a.toKey);
      return {
        id: e._id,
        code: e.code,
        name: e.name,
        type: e.type,
        projectId: e.project?._id || null,
        site: e.project?.name || null,
        from: open?.fromKey || null,
        /* the hour it arrived, when somebody recorded one — the screen can
           show "منذ 07:30" instead of only the day it has always shown */
        fromAt: open?.fromAt || null,
        fromTime: open?.fromAt ? time.minutesToHHmm(time.minutesOfDay(open.fromAt)) : null,
        dailyRate: e.dailyRate,
        down: e.status === EQUIPMENT_STATUS.MAINTENANCE,
      };
    }),
  });
});

/** POST /me/equipment/:id/status — body: { down: true|false } */
exports.equipmentStatus = asyncHandler(async (req, res) => {
  const item = await Equipment.findById(req.params.id);
  if (!item) throw ApiError.notFound('المعدة غير موجودة', 'EQUIPMENT_NOT_FOUND');

  const down = req.body.down === true || req.body.down === 'true';
  // coming back from a breakdown returns it to the site it is standing on
  item.status = down
    ? EQUIPMENT_STATUS.MAINTENANCE
    : item.project ? EQUIPMENT_STATUS.BUSY : EQUIPMENT_STATUS.FREE;
  if (down && req.body.note) item.note = req.body.note;
  await item.save();

  audit.log(req, {
    action: down ? 'equipment.down' : 'equipment.fixed',
    entity: 'Equipment',
    entityId: item._id,
    entityCode: item.code,
    summary: `${item.name} ${down ? 'reported broken' : 'back in service'} by ${req.user.name}`,
  });

  return ok(res, { id: item._id, down, status: item.status }, down ? 'تم تسجيل العطل' : 'تم تسجيل الإصلاح');
});

/** POST /me/equipment/:id/release — take it off the site it is on. */
exports.equipmentRelease = asyncHandler(async (req, res) => {
  const item = await Equipment.findById(req.params.id);
  if (!item) throw ApiError.notFound('المعدة غير موجودة', 'EQUIPMENT_NOT_FOUND');

  const open = (item.assignments || []).find((a) => !a.toKey);
  if (!open) throw ApiError.conflict('هذه المعدة ليست على أي موقع', 'NOT_ASSIGNED');
  await mySite(req.account, open.project);

  const { key: toKey, at: toAt } = time.stampFrom({
    at: req.body.toAt,
    day: req.body.toKey || req.body.date || req.body.to,
    hhmm: req.body.toTime || req.body.time,
  });
  if (toKey < open.fromKey) throw ApiError.badRequest('تاريخ الفك قبل تاريخ التحميل', 'BAD_RANGE');
  /* released the same day it arrived is normal — released the same day at an
     earlier hour is somebody typing the wrong box */
  if (toAt && open.fromAt && toAt < open.fromAt) {
    throw ApiError.badRequest('ساعة الفك قبل ساعة التحميل', 'BAD_RANGE');
  }

  open.toKey = toKey;
  if (toAt) open.toAt = toAt;
  item.project = undefined;
  item.status = EQUIPMENT_STATUS.FREE;
  await item.save();

  const days = time.daysBetween(open.fromKey, toKey);
  audit.log(req, {
    action: 'equipment.release',
    entity: 'Equipment',
    entityId: item._id,
    entityCode: item.code,
    summary: `${item.name} released from ${open.projectName} after ${days} day(s) by ${req.user.name}`,
  });

  /* `days` is what it is billed — the keys, inclusive of both ends. `hours`
     is only there when both instants were recorded, and it is information,
     not an invoice: a machine on site for two hours is still a day's rate. */
  const hours = toAt && open.fromAt
    ? Math.round(((toAt - open.fromAt) / 3600000) * 10) / 10
    : null;

  return ok(
    res,
    { id: item._id, days, hours, fromAt: open.fromAt || null, toAt: toAt || null },
    'تم فك المعدة من الموقع'
  );
});

/** POST /me/equipment/assign — body: { projectId, from, ids: [id] } */
exports.equipmentAssign = asyncHandler(async (req, res) => {
  const ids = req.body.ids || req.body.equipmentIds || [];
  if (!ids.length) throw ApiError.badRequest('اختر معدة واحدة على الأقل', 'NO_EQUIPMENT');

  const project = await mySite(req.account, req.body.projectId);

  /* When it arrived. The phone may send a full instant (`fromAt`), a day and
     a time off two pickers (`from` + `fromTime`), or neither — in which case
     it is being entered as the lorry is unloading, and that is now. */
  const { key: fromKey, at: fromAt } = time.stampFrom({
    at: req.body.fromAt,
    day: req.body.from || req.body.fromKey,
    hhmm: req.body.fromTime || req.body.time,
  });

  const items = await Equipment.find({ _id: { $in: ids } });
  if (items.length !== ids.length) throw ApiError.badRequest('إحدى المعدات غير موجودة', 'EQUIPMENT_NOT_FOUND');

  const moved = [];
  const skipped = [];
  for (const item of items) {
    if (item.status === EQUIPMENT_STATUS.MAINTENANCE) {
      skipped.push({ id: item._id, name: item.name, reason: 'IN_MAINTENANCE' });
      continue;
    }
    const open = (item.assignments || []).find((a) => !a.toKey);
    if (open && String(open.project) === String(project._id)) {
      skipped.push({ id: item._id, name: item.name, reason: 'ALREADY_THERE' });
      continue;
    }
    /* leaving one site closes that stay at the moment it leaves — the same
       moment it arrives at the next one, so the log has no gap and no
       overlap to argue about */
    if (open) {
      if (fromAt && open.fromAt && fromAt < open.fromAt) {
        skipped.push({ id: item._id, name: item.name, reason: 'BEFORE_ARRIVAL' });
        continue;
      }
      open.toKey = fromKey;
      if (fromAt) open.toAt = fromAt;
    }

    item.assignments.push({
      project: project._id,
      projectName: project.name,
      fromKey,
      ...(fromAt ? { fromAt } : {}),
      dailyRate: item.dailyRate,
      by: req.user.id,
    });
    item.project = project._id;
    item.status = EQUIPMENT_STATUS.BUSY;
    await item.save();
    moved.push({ id: item._id, name: item.name });
  }

  audit.log(req, {
    action: 'equipment.assign',
    entity: 'Equipment',
    summary: `${moved.length} machine(s) sent to ${project.name} from ${fromKey}`
      + `${fromAt ? ` ${time.minutesToHHmm(time.minutesOfDay(fromAt))}` : ''} by ${req.user.name}`,
  });

  return created(
    res,
    { moved, skipped, fromKey, fromAt: fromAt || null },
    `تم تحميل ${moved.length} معدة على ${project.name}`
  );
});
