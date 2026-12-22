/* ------------------------------------------------------------------
 * The report catalogue.
 *
 * One entry per report on the التقارير screen: what it is called, which
 * columns it has, and the query that fills it. The screen draws itself from
 * `GET /reports` and asks for one by key, so a report added here appears in
 * the dashboard with no front-end change.
 *
 * Each report's key is also its PERMISSION: a role holding
 * `reports:attendance-daily:view` may pull that one and no other. The key is
 * therefore part of the contract — renaming one silently revokes it from
 * every role that had it, so keys do not get renamed.
 *
 * Every `run` takes the same filters and returns plain rows:
 *
 *   ctx = { from, to, projectId, time }      from/to are dayKeys, inclusive
 *   -> [[cell, cell, …], …]                  in `columns` order
 *
 * Cells are strings and numbers only. Formatting money, dates and chips is
 * the screen's job; a report that returned HTML could not be exported.
 * ------------------------------------------------------------------ */
const {
  ATTENDANCE_STATUS,
  ATTENDANCE_SOURCE,
  USER_STATUS,
  CUSTODY_STATUS,
  RENTAL_STATUS,
  EQUIPMENT_STATUS,
  EXTRA_TYPE,
  EXTRA_PAY,
  SHEET_STATUS,
} = require('./constants');

/* ---------------- Arabic labels for the enums ---------------- */
const AR = {
  attendance: {
    [ATTENDANCE_STATUS.PRESENT]: 'حاضر',
    [ATTENDANCE_STATUS.LATE]: 'متأخر',
    [ATTENDANCE_STATUS.EARLY_OUT]: 'خروج مبكر',
    [ATTENDANCE_STATUS.ABSENT]: 'غياب',
    [ATTENDANCE_STATUS.LEAVE]: 'إجازة',
    [ATTENDANCE_STATUS.OFF]: 'راحة',
    [ATTENDANCE_STATUS.WAITING]: 'لم تبدأ فترته',
  },
  source: {
    [ATTENDANCE_SOURCE.APP]: 'التطبيق',
    [ATTENDANCE_SOURCE.MANUAL]: 'تسجيل يدوي',
    [ATTENDANCE_SOURCE.CORRECTION]: 'تصحيح',
    [ATTENDANCE_SOURCE.ADMIN]: 'تحضير إداري',
  },
  user: {
    [USER_STATUS.ACTIVE]: 'نشط',
    [USER_STATUS.ON_LEAVE]: 'في إجازة',
    [USER_STATUS.SUSPENDED]: 'متوقف',
  },
  custody: { [CUSTODY_STATUS.WITH]: 'بعهدته', [CUSTODY_STATUS.RETURNED]: 'أُعيدت' },
  rental: {
    [RENTAL_STATUS.PENDING]: 'بانتظار التعيين',
    [RENTAL_STATUS.ACTIVE]: 'يعمل',
    [RENTAL_STATUS.STOPPED]: 'متوقف',
  },
  equipment: {
    [EQUIPMENT_STATUS.FREE]: 'متاحة',
    [EQUIPMENT_STATUS.BUSY]: 'مرتبطة بموقع',
    [EQUIPMENT_STATUS.MAINTENANCE]: 'صيانة',
  },
  extraType: {
    [EXTRA_TYPE.FRIDAY]: 'جمعة',
    [EXTRA_TYPE.OCCASION]: 'مناسبة',
    [EXTRA_TYPE.HOURS]: 'ساعات',
  },
  pay: {
    [EXTRA_PAY.NONE]: 'لم يُصرف',
    [EXTRA_PAY.PAID]: 'نقداً',
    [EXTRA_PAY.SETTLED]: 'ضمن دفعة',
    [EXTRA_PAY.ACCOUNT]: 'على الحساب',
  },
  sheet: {
    [SHEET_STATUS.DRAFT]: 'مسودة',
    [SHEET_STATUS.PENDING]: 'بانتظار الاعتماد',
    [SHEET_STATUS.APPROVED]: 'معتمد',
    [SHEET_STATUS.REJECTED]: 'مرفوض',
  },
};

const DASH = '—';
const label = (table, value) => AR[table][value] || value || DASH;

/** Column helpers: `n` right-aligns a number, `m` marks money. */
const col = (key, label_, kind) => ({ key, label: label_, ...(kind ? { kind } : {}) });

/* A day filter that is open at either end. */
const dayRange = ({ from, to }) => {
  const q = {};
  if (from) q.$gte = from;
  if (to) q.$lte = to;
  return Object.keys(q).length ? q : null;
};

/* ------------------------------------------------------------------
 * The reports, in the order the screen lays them out.
 * ------------------------------------------------------------------ */
const REPORTS = [
  /* ============ الحضور ============ */
  {
    key: 'attendance-daily',
    group: 'attendance',
    title: 'تقرير الحضور اليومي',
    titleEn: 'Daily attendance',
    columns: [
      col('code', 'الكود'), col('name', 'الاسم'), col('site', 'الموقع'),
      col('day', 'اليوم'), col('in', 'دخول'), col('out', 'خروج'),
      col('status', 'الحالة'), col('source', 'المصدر'),
    ],
    async run({ from, to, projectId, models, time }) {
      const filter = {};
      const day = dayRange({ from, to });
      if (day) filter.dayKey = day;
      if (projectId) filter.project = projectId;

      const rows = await models.Attendance.find(filter)
        .populate('user', 'code name')
        .populate('project', 'name')
        .sort({ dayKey: -1, 'checkIn.at': 1 })
        .limit(5000)
        .lean();

      return rows.map((r) => [
        r.user?.code || DASH,
        r.user?.name || DASH,
        r.project?.name || DASH,
        r.dayKey,
        r.checkIn?.at ? time.minutesToHHmm(time.minutesOfDay(r.checkIn.at)) : DASH,
        r.checkOut?.at ? time.minutesToHHmm(time.minutesOfDay(r.checkOut.at)) : DASH,
        label('attendance', r.status),
        label('source', r.source),
      ]);
    },
  },

  {
    key: 'attendance-late',
    group: 'attendance',
    title: 'تقرير التأخير',
    titleEn: 'Late arrivals',
    columns: [
      col('code', 'الكود'), col('name', 'الاسم'), col('site', 'الموقع'),
      col('day', 'اليوم'), col('late', 'دقائق التأخير', 'number'),
    ],
    totals: ['late'],
    async run({ from, to, projectId, models }) {
      const filter = { lateMinutes: { $gt: 0 } };
      const day = dayRange({ from, to });
      if (day) filter.dayKey = day;
      if (projectId) filter.project = projectId;

      const rows = await models.Attendance.find(filter)
        .populate('user', 'code name').populate('project', 'name')
        .sort({ lateMinutes: -1 }).limit(5000).lean();

      return rows.map((r) => [
        r.user?.code || DASH, r.user?.name || DASH, r.project?.name || DASH,
        r.dayKey, r.lateMinutes,
      ]);
    },
  },

  {
    key: 'attendance-absent',
    group: 'attendance',
    title: 'تقرير الغياب',
    titleEn: 'Absences',
    columns: [
      col('code', 'الكود'), col('name', 'الاسم'), col('site', 'الموقع'), col('day', 'اليوم'),
    ],
    async run({ from, to, projectId, models }) {
      const filter = { status: ATTENDANCE_STATUS.ABSENT };
      const day = dayRange({ from, to });
      if (day) filter.dayKey = day;
      if (projectId) filter.project = projectId;

      const rows = await models.Attendance.find(filter)
        .populate('user', 'code name').populate('project', 'name')
        .sort({ dayKey: -1 }).limit(5000).lean();

      return rows.map((r) => [
        r.user?.code || DASH, r.user?.name || DASH, r.project?.name || DASH, r.dayKey,
      ]);
    },
  },

  {
    key: 'attendance-manual',
    group: 'attendance',
    title: 'التسجيل اليدوي والتحضير الإداري',
    titleEn: 'Manual and admin entries',
    columns: [
      col('code', 'الكود'), col('name', 'الاسم'), col('site', 'الموقع'),
      col('day', 'اليوم'), col('source', 'المصدر'), col('by', 'سجّله'),
    ],
    async run({ from, to, projectId, models }) {
      const filter = {
        source: {
          $in: [ATTENDANCE_SOURCE.MANUAL, ATTENDANCE_SOURCE.ADMIN, ATTENDANCE_SOURCE.CORRECTION],
        },
      };
      const day = dayRange({ from, to });
      if (day) filter.dayKey = day;
      if (projectId) filter.project = projectId;

      const rows = await models.Attendance.find(filter)
        .populate('user', 'code name').populate('project', 'name')
        .populate('checkIn.by', 'name')
        .sort({ dayKey: -1 }).limit(5000).lean();

      return rows.map((r) => [
        r.user?.code || DASH, r.user?.name || DASH, r.project?.name || DASH,
        r.dayKey, label('source', r.source), r.checkIn?.by?.name || DASH,
      ]);
    },
  },

  /* ============ الموظفون ============ */
  {
    key: 'employees',
    group: 'employees',
    title: 'بيانات الموظفين',
    titleEn: 'Employee data',
    /* the identity columns here are the ones field rules govern, so this
       report is redacted per caller like the staff screen is */
    fields: ['code', 'name', 'iqamaNumber', 'nationalId', 'jobTitle', 'department',
      'payType', 'hasPassport', 'status'],
    columns: [
      col('code', 'الكود'), col('name', 'الاسم'), col('identity', 'الإقامة/الهوية'),
      col('jobTitle', 'المهنة'), col('department', 'القسم'), col('payType', 'الصرف'),
      col('passport', 'الجواز'), col('status', 'الحالة'),
    ],
    async run({ projectId, models, levels }) {
      const filter = {};
      if (projectId) filter.projects = projectId;
      const rows = await models.User.find(filter).sort({ code: 1 }).limit(5000).lean();

      const hidden = (f) => levels && levels[f] === 'hidden';
      return rows.map((u) => [
        u.code,
        u.name,
        /*
         * Falls back to the account number, as the model's own
         * `identityNumber` virtual does. Without it a man registered on
         * his account number alone read — here while every other screen
         * showed him an id, which looks like missing data rather than a
         * report that asked for the wrong two fields.
         */
        hidden('iqamaNumber') && hidden('nationalId')
          ? DASH
          : (u.iqamaNumber || u.nationalId || u.accountNumber || DASH),
        u.jobTitle || DASH,
        u.department || DASH,
        hidden('payType') ? DASH : (u.payType || DASH),
        u.hasPassport ? 'نعم' : 'لا',
        label('user', u.status),
      ]);
    },
  },

  {
    key: 'employee-devices',
    group: 'employees',
    title: 'الأجهزة المرتبطة',
    titleEn: 'Bound devices',
    columns: [
      col('code', 'الكود'), col('name', 'الاسم'), col('device', 'الجهاز'),
      col('bound', 'تاريخ الربط'), col('status', 'الحالة'),
    ],
    async run({ projectId, models }) {
      const filter = {};
      if (projectId) filter.projects = projectId;
      const rows = await models.User.find(filter).select('code name device status')
        .sort({ code: 1 }).limit(5000).lean();

      return rows.map((u) => [
        u.code,
        u.name,
        /*
         * `deviceId`, not `id`. The schema calls it deviceId, so
         * `u.device?.id` was undefined on every row ever written and the
         * status column read بدون جهاز for everybody — beside a column
         * showing the man's phone and the date it was bound, because
         * those fell back to `model` and `boundAt` and did exist.
         */
        u.device?.model || u.device?.deviceId || DASH,
        u.device?.boundAt ? String(u.device.boundAt).slice(0, 10) : DASH,
        u.device?.deviceId ? 'مرتبط' : 'بدون جهاز',
      ]);
    },
  },

  {
    key: 'documents-expiring',
    group: 'employees',
    title: 'الوثائق المنتهية',
    titleEn: 'Expiring documents',
    columns: [
      col('code', 'الكود'), col('holder', 'الاسم'), col('type', 'الوثيقة'),
      col('number', 'الرقم'), col('expiry', 'الانتهاء'), col('left', 'المتبقي', 'number'),
    ],
    async run({ from, to, models, time }) {
      const today = time.dayKey();
      const filter = { active: true };
      /* the filter bar means "expiring between these dates"; with no range
         it is the standing question — what has already expired or is close */
      const day = dayRange({ from, to });
      filter.expiryKey = day || { $lte: time.addDays(today, 60) };

      const rows = await models.Document.find(filter)
        .populate('user', 'code').populate('worker', 'code')
        .sort({ expiryKey: 1 }).limit(5000).lean();

      return rows.map((d) => [
        d.user?.code || d.worker?.code || DASH,
        d.holderName || DASH,
        d.type,
        d.number || DASH,
        d.expiryKey,
        time.daysUntil(d.expiryKey, today),
      ]);
    },
  },

  {
    key: 'custody',
    group: 'employees',
    title: 'العهد',
    titleEn: 'Custody',
    columns: [
      col('code', 'الكود'), col('holder', 'الاسم'), col('item', 'العهدة'),
      col('serial', 'الرقم'), col('value', 'القيمة', 'money'), col('status', 'الحالة'),
    ],
    totals: ['value'],
    async run({ from, to, models }) {
      const filter = {};
      const day = dayRange({ from, to });
      if (day) filter.assignedKey = day;

      const rows = await models.Custody.find(filter)
        .populate('holder', 'code')
        .sort({ assignedKey: -1 }).limit(5000).lean();

      return rows.map((c) => [
        c.holder?.code || DASH,
        c.holderName || DASH,
        c.item,
        c.serial || DASH,
        c.value || 0,
        label('custody', c.status),
      ]);
    },
  },

  /* ============ العمالة الإيجارية ============ */
  {
    key: 'rental-workers',
    group: 'rental',
    title: 'العمال والتعيينات',
    titleEn: 'Rental workers and appointments',
    columns: [
      col('code', 'الكود'), col('name', 'الاسم'), col('iqama', 'الإقامة'),
      col('site', 'الموقع'), col('daily', 'اليومية', 'money'),
      col('by', 'عيّنه'), col('status', 'الحالة'),
    ],
    async run({ from, to, projectId, models }) {
      const filter = {};
      if (projectId) filter.project = projectId;
      const day = dayRange({ from, to });
      if (day) filter.startKey = day;

      const rows = await models.RentalWorker.find(filter)
        .populate('project', 'name').populate('addedBy', 'name')
        .sort({ code: 1 }).limit(5000).lean();

      return rows.map((w) => [
        w.code, w.name, w.iqama || DASH,
        w.project?.name || DASH, w.dailyRate || 0,
        w.addedBy?.name || DASH,
        label('rental', w.status),
      ]);
    },
  },

  {
    key: 'rental-unpaid',
    group: 'rental',
    title: 'المستحقات غير المصروفة',
    titleEn: 'Unpaid rental dues',
    columns: [
      col('code', 'الكود'), col('name', 'الاسم'), col('site', 'الموقع'),
      col('stopped', 'متوقف'), col('paidTo', 'مصروف حتى'), col('due', 'المستحق', 'money'),
    ],
    totals: ['due'],
    async run({ projectId, models }) {
      const filter = {};
      if (projectId) filter.project = projectId;

      const rows = await models.RentalWorker.find(filter)
        .populate('project', 'name').sort({ code: 1 }).limit(5000).lean();

      /* what the ledger still owes him: credits minus debits */
      return rows.map((w) => {
        const due = (w.ledger || []).reduce(
          (a, l) => a + (l.kind === 'debit' ? -(l.amount || 0) : (l.amount || 0)), 0
        );
        return [
          w.code, w.name, w.project?.name || DASH,
          w.stopKey || DASH, w.paidTo || DASH, due,
        ];
      }).filter((r) => r[5] !== 0);
    },
  },

  /* ============ الإضافيات ============ */
  {
    key: 'extras',
    group: 'extras',
    title: 'كل الإضافيات',
    titleEn: 'All extras',
    columns: [
      col('day', 'التاريخ'), col('type', 'النوع'), col('site', 'الموقع'),
      col('code', 'الكود'), col('name', 'الاسم'), col('amount', 'المبلغ', 'money'),
      col('status', 'الاعتماد'), col('pay', 'الصرف'), col('note', 'ملاحظة'),
    ],
    totals: ['amount'],
    async run({ from, to, projectId, models }) {
      const filter = {};
      const day = dayRange({ from, to });
      if (day) filter.dayKey = day;
      if (projectId) filter.project = projectId;

      const sheets = await models.Extra.find(filter)
        .populate('project', 'name')
        .populate('rows.user', 'code')
        .populate('rows.worker', 'code')
        .sort({ dayKey: -1 }).limit(2000).lean();

      /* one line per PERSON, not per sheet — the sheet is how it was
         entered, the person is what is being asked about */
      const out = [];
      for (const s of sheets) {
        for (const r of s.rows || []) {
          out.push([
            s.dayKey,
            label('extraType', s.type),
            s.project?.name || DASH,
            r.user?.code || r.worker?.code || DASH,
            r.name || DASH,
            r.amount || 0,
            label('sheet', s.status),
            label('pay', r.pay),
            r.note || DASH,
          ]);
        }
      }
      return out;
    },
  },

  /* ============ السيفتي والمعدات ============ */
  {
    key: 'safety-stock',
    group: 'safety',
    title: 'المخزون',
    titleEn: 'Stock on hand',
    columns: [
      col('item', 'الصنف'), col('unit', 'الوحدة'), col('qty', 'الكمية', 'number'),
      col('min', 'الحد الأدنى', 'number'), col('price', 'سعر الوحدة', 'money'),
      col('value', 'القيمة', 'money'), col('state', 'الحالة'),
    ],
    totals: ['value'],
    async run({ models }) {
      const rows = await models.SafetyItem.find({ active: { $ne: false } })
        .sort({ name: 1 }).lean();

      return rows.map((i) => [
        i.name,
        i.unit || DASH,
        i.quantity || 0,
        i.minQuantity || 0,
        i.price || 0,
        (i.price || 0) * (i.quantity || 0),
        /* an unpriced item is said so rather than counted at nothing */
        i.price ? (i.quantity <= i.minQuantity ? 'تحت الحد' : 'كافية') : 'بدون سعر',
      ]);
    },
  },

  {
    key: 'safety-issued',
    group: 'safety',
    title: 'سجل الصرف',
    titleEn: 'Issue log',
    columns: [
      col('code', 'الكود'), col('name', 'الاسم'), col('item', 'الصنف'),
      col('variant', 'المقاس/النوع'), col('qty', 'العدد', 'number'),
      col('day', 'التاريخ'), col('site', 'الموقع'), col('cost', 'التكلفة', 'money'),
    ],
    totals: ['cost'],
    async run({ from, to, projectId, models }) {
      const filter = {};
      const day = dayRange({ from, to });
      if (day) filter.issuedKey = day;
      if (projectId) filter.project = projectId;

      const [rows, items] = await Promise.all([
        models.SafetyIssue.find(filter)
          .populate('user', 'code name').populate('worker', 'code name')
          .populate('project', 'name')
          .sort({ issuedKey: -1 }).limit(5000).lean(),
        models.SafetyItem.find().select('name price').lean(),
      ]);
      const priceOf = Object.fromEntries(items.map((i) => [String(i._id), i.price || 0]));

      return rows.map((r) => [
        r.user?.code || r.worker?.code || DASH,
        r.user?.name || r.worker?.name || DASH,
        r.itemName || DASH,
        r.variant || DASH,
        r.quantity || 1,
        r.issuedKey,
        r.project?.name || DASH,
        (priceOf[String(r.item)] || 0) * (r.quantity || 1),
      ]);
    },
  },

  {
    key: 'equipment',
    group: 'safety',
    title: 'المعدات',
    titleEn: 'Equipment',
    columns: [
      col('code', 'الكود'), col('name', 'المعدة'), col('plate', 'اللوحة/الرقم'),
      col('site', 'الموقع'), col('daily', 'اليومية', 'money'), col('status', 'الحالة'),
    ],
    async run({ projectId, models }) {
      const rows = await models.Equipment.find({ active: { $ne: false } })
        .populate('project', 'name').sort({ code: 1 }).limit(5000).lean();

      return rows
        .filter((e) => !projectId || String(e.project?._id || e.project) === String(projectId))
        .map((e) => [
          e.code, e.name, e.plate || e.serial || DASH,
          e.project?.name || DASH, e.dailyRate || 0,
          label('equipment', e.status),
        ]);
    },
  },

  /* ============ المالية ============ */
  {
    key: 'rental-sheets',
    group: 'finance',
    title: 'مسيرات الإيجارات',
    titleEn: 'Rental payrolls',
    columns: [
      col('code', '#'), col('site', 'الموقع'), col('from', 'من'), col('to', 'إلى'),
      col('workers', 'العمال', 'number'), col('days', 'الأيام', 'number'),
      col('total', 'الإجمالي', 'money'), col('status', 'الحالة'),
    ],
    totals: ['total'],
    async run({ from, to, projectId, models }) {
      const filter = {};
      if (projectId) filter.project = projectId;
      if (from) filter.toKey = { $gte: from };
      if (to) filter.fromKey = { ...(filter.fromKey || {}), $lte: to };

      const rows = await models.RentalSheet.find(filter)
        .populate('project', 'name').sort({ fromKey: -1 }).limit(2000).lean();

      /* `row.days` is the LIST of days he worked, not a count, and the
         `amount` virtual that multiplies it out does not survive `.lean()` —
         so both are worked out here rather than read off the document. */
      return rows.map((s) => {
        const list = s.rows || [];
        const days = list.reduce((a, r) => a + (r.days?.length || 0), 0);
        const total = list.reduce((a, r) => a + (r.days?.length || 0) * (r.dailyRate || 0), 0);
        return [
          s.code,
          s.project?.name || DASH,
          s.fromKey, s.toKey,
          list.length,
          days,
          total,
          label('sheet', s.status),
        ];
      });
    },
  },
];

/* ---------------- group labels, in screen order ---------------- */
const GROUPS = [
  { key: 'attendance', title: 'الحضور', titleEn: 'Attendance', icon: 'finger' },
  { key: 'employees', title: 'الموظفون', titleEn: 'Employees', icon: 'users' },
  { key: 'rental', title: 'العمالة الإيجارية', titleEn: 'Rental labor', icon: 'truck' },
  { key: 'extras', title: 'الإضافيات', titleEn: 'Extras', icon: 'star' },
  { key: 'safety', title: 'السيفتي والمعدات', titleEn: 'Safety and equipment', icon: 'hard' },
  { key: 'finance', title: 'المالية', titleEn: 'Finance', icon: 'cash' },
];

const byKey = Object.fromEntries(REPORTS.map((r) => [r.key, r]));
const REPORT_KEYS = REPORTS.map((r) => r.key);

module.exports = { REPORTS, GROUPS, byKey, REPORT_KEYS, AR, DASH };
