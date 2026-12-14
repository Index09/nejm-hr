const {
  ROLES,
  USER_STATUS,
  PAY_TYPE,
  SHIFT_TYPE,
  SHIFT_KIND,
  REQUEST_TYPE,
  PERMISSION_ACTIONS,
  RENTAL_STATUS,
  SHIPMENT_STATUS,
  EQUIPMENT_TYPE,
  DOCUMENT_TYPE,
  MESSAGE_TYPE,
  MESSAGE_TARGET,
  EXTRA_TYPE,
  EXTRA_PAY,
  SHEET_STATUS,
} = require('../config/constants');
const { NEW_SAFETY_ITEMS } = require('./safetyItems');

/* ------------------------------------------------------------------
 * Demo data lifted from the two prototypes, so the API answers with the
 * same people, sites and shifts the UI was designed against.
 * ------------------------------------------------------------------ */

/** Grants every action of every listed module. */
const all = (...modules) => modules.flatMap((m) => PERMISSION_ACTIONS.map((a) => `${m}:${a}`));
/** Grants only the listed actions. */
const only = (modules, actions) => modules.flatMap((m) => actions.map((a) => `${m}:${a}`));

const READ_WRITE_APPROVE = ['view', 'create', 'update', 'approve', 'export'];

/**
 * Which COLUMNS of an employee record a role may see. These live in the same
 * `permissions` list as the module actions, because that is what the rules
 * grid writes — `employees:col:*` is every column, `employees:col:none` is
 * none but the locked ones, and a list of names is a list of names. A role
 * with no column key at all was never put through the grid and sees them all.
 */
const columns = (...keys) => keys.map((k) => `employees:col:${k}`);
/** Which REPORTS a role may pull. The server checks these, not only the page. */
const reports = (...names) => names.map((n) => `reports:${n}:view`);

const roles = [
  {
    key: ROLES.OWNER,
    name: 'المالك',
    nameEn: 'System Owner',
    description: 'كل الصلاحيات',
    color: '#14213d',
    permissions: ['*'],
    isSystem: true,
  },
  {
    key: ROLES.PROJECT_MANAGER,
    name: 'مدير مشروع',
    nameEn: 'Project Manager',
    description: 'اعتماد طلبات المواقع',
    color: '#2f6bff',
    permissions: only(
      [
        'dashboard', 'attendance', 'manual_attendance', 'leaves', 'requests',
        'rental_workers', 'rental_attendance', 'extras', 'safety', 'equipment', 'projects',
      ],
      READ_WRITE_APPROVE
    ),
  },
  {
    key: ROLES.ENGINEER,
    name: 'مهندس موقع',
    nameEn: 'Site Engineer',
    description: 'تسجيل يدوي، إضافيات، سيفتي',
    color: '#df3156',
    permissions: [
      ...only(['attendance', 'manual_attendance', 'rental_workers', 'safety', 'requests'], ['view', 'create']),
      // he is the one who fills the sheets in, so he may edit his own drafts
      ...only(['rental_attendance', 'extras'], ['view', 'create', 'update']),
      'equipment:view',
    ],
  },
  {
    key: ROLES.SUPERVISOR,
    name: 'مراقب عمال',
    nameEn: 'Labour Supervisor',
    description: 'تحضير وإيقاف وسيفتي',
    color: '#c97a09',
    permissions: only(
      ['rental_workers', 'rental_attendance', 'safety', 'requests', 'attendance'],
      ['view', 'create']
    ),
  },
  {
    key: ROLES.HR,
    name: 'الموارد البشرية',
    nameEn: 'Human Resources',
    description: 'الموظفون والإجازات والوثائق',
    color: '#14a05a',
    permissions: [
      ...only(
        [
          'dashboard', 'employees', 'shifts', 'projects', 'leaves', 'documents',
          'custody', 'clearance', 'messages', 'requests', 'attendance',
        ],
        READ_WRITE_APPROVE
      ),
      /* every column of the employee record. Spelled out rather than left
         off, so the rules grid opens with the boxes ticked instead of
         looking like nobody has decided yet. One HR person who is the
         exception gets a map on her own document — see هدى below. */
      ...columns('*'),
      'reports:view',
      ...reports('attendance-daily', 'attendance-late', 'attendance-absent',
        'attendance-manual', 'employees', 'employee-devices', 'documents-expiring', 'custody'),
    ],
  },
  {
    key: ROLES.FINANCE,
    name: 'المالية',
    nameEn: 'Finance',
    description: 'الرواتب والمسيرات والإضافيات',
    color: '#6d4ae0',
    permissions: [
      ...all('payroll', 'extras', 'rental_workers'),
      'dashboard:view', 'attendance:view', 'employees:view', 'requests:view', 'requests:approve',
      /* finance reads people to pay them: the money and the papers it is
         paid against, and nothing else off the staff file */
      ...columns('code', 'name', 'nameEn', 'status', 'jobTitle', 'department',
        'salary', 'payType', 'iq', 'nid', 'hire', 'end'),
      'reports:view',
      ...reports('extras', 'rental-workers', 'rental-unpaid', 'rental-sheets',
        'safety-stock', 'safety-issued', 'equipment'),
    ],
  },
  {
    key: ROLES.EMPLOYEE,
    name: 'موظف',
    nameEn: 'Employee',
    description: 'التطبيق فقط',
    color: '#6f7790',
    permissions: [],
  },
];

/* ---------------- sites (= projects) ---------------- */
const projects = [
  {
    key: 'rayan',
    code: 'PRJ-01',
    name: 'برج الريان',
    nameEn: 'Al-Rayan Tower',
    fullName: 'مشروع برج الريان',
    area: 'حي الملقا، الرياض',
    location: { lat: 24.8045, lng: 46.617 },
    radius: 150,
  },
  {
    key: 'waha',
    code: 'PRJ-02',
    name: 'الواحة',
    nameEn: 'Al-Waha',
    fullName: 'مشروع الواحة السكني',
    area: 'حي النرجس، الرياض',
    location: { lat: 24.829, lng: 46.679 },
    radius: 200,
  },
  {
    key: 'kharj',
    code: 'PRJ-03',
    name: 'طريق الخرج',
    nameEn: 'Kharj Road',
    fullName: 'مشروع طريق الخرج',
    area: 'جنوب الرياض',
    location: { lat: 24.556, lng: 46.835 },
    radius: 250,
  },
  {
    key: 'store',
    code: 'PRJ-04',
    name: 'المستودع',
    nameEn: 'Warehouse',
    fullName: 'مستودع الشركة',
    area: 'المنطقة الصناعية الثانية',
    location: { lat: 24.642, lng: 46.809 },
    radius: 100,
  },
  {
    key: 'office',
    code: 'PRJ-05',
    name: 'المكتب',
    nameEn: 'Head Office',
    fullName: 'المكتب الرئيسي',
    area: 'العليا، الرياض',
    location: { lat: 24.6905, lng: 46.685 },
    radius: 80,
    locked: true,                       // only the listed staff may punch here
    allowedCodes: ['EMP-0732', 'EMP-0311', 'EMP-0150'],
  },
];

/* ---------------- shifts ---------------- */
const D = (start, end) => ({ start, end });
const OFF = {};            // a rest day

const shifts = [
  {
    key: 'morning',
    name: 'صباحي ثابت',
    nameEn: 'Fixed morning',
    type: SHIFT_TYPE.DAY,
    kind: SHIFT_KIND.FIXED,
    // Saturday .. Friday — Friday is the rest day
    days: [D('07:00', '15:00'), D('07:00', '15:00'), D('07:00', '15:00'), D('07:00', '15:00'), D('07:00', '15:00'), D('07:00', '15:00'), OFF],
    graceMinutes: 10,
    punchWindowHours: 3,
  },
  {
    key: 'night',
    name: 'ليلي متغير — الحراسة',
    nameEn: 'Rotating night guard',
    type: SHIFT_TYPE.NIGHT,
    kind: SHIFT_KIND.WEEKLY,
    days: [D('18:00', '06:00'), D('18:00', '06:00'), D('18:00', '06:00'), D('20:00', '08:00'), D('20:00', '08:00'), D('20:00', '08:00'), OFF],
    graceMinutes: 10,
    punchWindowHours: 3,
  },
  {
    key: 'evening',
    name: 'مسائي',
    nameEn: 'Evening',
    type: SHIFT_TYPE.DAY,
    kind: SHIFT_KIND.FIXED,
    days: [D('15:00', '23:00'), D('15:00', '23:00'), D('15:00', '23:00'), D('15:00', '23:00'), D('15:00', '23:00'), D('15:00', '23:00'), OFF],
    graceMinutes: 10,
    punchWindowHours: 2,
  },
  {
    key: 'office',
    name: 'مكتب',
    nameEn: 'Office',
    type: SHIFT_TYPE.DAY,
    kind: SHIFT_KIND.FIXED,
    days: [D('08:00', '17:00'), D('08:00', '17:00'), D('08:00', '17:00'), D('08:00', '17:00'), D('08:00', '17:00'), OFF, OFF],
    graceMinutes: 15,
    punchWindowHours: 2,
  },
];

/* ---------------- people ----------------
 * `accountNumber` is what the login card shows — it is the national id or
 * iqama number, and it is accepted as the login identifier together with email.
 */
const users = [
  {
    code: 'OWNER-01', name: 'مالك النظام', nameEn: 'System Owner',
    accountNumber: 'owner@najm.sa', email: 'owner@najm.sa',
    role: ROLES.OWNER, jobTitle: 'مالك النظام', department: 'الإدارة',
    nationality: 'سعودي', nationalId: '1000000001', phone: '+966 55 000 0001',
    projects: ['rayan', 'waha', 'kharj', 'store', 'office'], shift: 'office',
    salary: 0, payType: PAY_TYPE.BANK, hireDate: '2019-01-01', hasPassport: true,
  },
  {
    code: 'EMP-0150', name: 'سامي الحربي', nameEn: 'Sami Al-Harbi',
    accountNumber: '1015000150', email: 's.harbi@najm.sa',
    role: ROLES.PROJECT_MANAGER, jobTitle: 'مدير مشروع', department: 'الهندسة',
    nationality: 'سعودي', nationalId: '1015000150', phone: '+966 50 150 0150',
    projects: ['rayan', 'waha', 'kharj', 'office'], shift: 'office',
    salary: 16500, payType: PAY_TYPE.BANK, hireDate: '2019-02-01', hasPassport: true,
  },
  {
    code: 'EMP-0204', name: 'خالد منصور', nameEn: 'Khaled Mansour',
    accountNumber: '2298345521', email: 'k.mansour@najm.sa',
    role: ROLES.ENGINEER, jobTitle: 'مهندس موقع', department: 'الهندسة',
    nationality: 'مصري', iqamaNumber: '2298345521', phone: '+966 55 100 2040',
    projects: ['rayan', 'waha'], shift: 'morning',
    salary: 9500, payType: PAY_TYPE.BANK, hireDate: '2020-01-01', hasPassport: true,
  },
  {
    code: 'EMP-0655', name: 'ناصر الدوسري', nameEn: 'Nasser Al-Dossari',
    accountNumber: '2387711094', email: 'n.dossari@najm.sa',
    role: ROLES.SUPERVISOR, jobTitle: 'مراقب عمال', department: 'التشغيل',
    nationality: 'سعودي', nationalId: '2387711094', phone: '+966 55 880 3127',
    projects: ['rayan'], shift: 'morning',
    salary: 4600, payType: PAY_TYPE.BANK, hireDate: '2022-09-14', hasPassport: false,
  },
  {
    code: 'EMP-0311', name: 'ريم العنزي', nameEn: 'Reem Al-Anazi',
    accountNumber: '1122311000', email: 'r.anazi@najm.sa',
    role: ROLES.HR, jobTitle: 'أخصائية موارد بشرية', department: 'الموارد البشرية',
    nationality: 'سعودية', nationalId: '1122311000', phone: '+966 55 311 0311',
    projects: ['office'], shift: 'office',
    salary: 9000, payType: PAY_TYPE.BANK, hireDate: '2022-05-05', hasPassport: true,
  },
  {
    /* The reason field rules exist. Same `hr` role as ريم, same permissions —
       but she runs files and leaves, not pay, so the money is taken off her
       screen and the id numbers are hers to read, not to change. Nothing
       about her role says this; the rules on her own document do. */
    code: 'EMP-0312', name: 'هدى الشمري', nameEn: 'Huda Al-Shammari',
    accountNumber: '1122312000', email: 'h.shammari@najm.sa',
    role: ROLES.HR, jobTitle: 'منسقة شؤون موظفين', department: 'الموارد البشرية',
    nationality: 'سعودية', nationalId: '1122312000', phone: '+966 55 312 0312',
    projects: ['office'], shift: 'office',
    salary: 6500, payType: PAY_TYPE.BANK, hireDate: '2024-02-01',
    fieldRules: {
      salary: 'hidden',
      payType: 'hidden',
      iqamaNumber: 'read',
      nationalId: 'read',
      notes: 'read',
    },
  },
  {
    code: 'EMP-0732', name: 'طارق المطيري', nameEn: 'Tarek Al-Mutairi',
    accountNumber: '1065502194', email: 't.mutairi@najm.sa',
    role: ROLES.FINANCE, jobTitle: 'محاسب', department: 'المالية',
    nationality: 'سعودي', nationalId: '1065502194', phone: '+966 50 455 0732',
    projects: ['office'], shift: 'office',
    salary: 8200, payType: PAY_TYPE.BANK, hireDate: '2021-04-11', hasPassport: true,
  },

  /* --- field employees (mobile only) --- */
  {
    code: 'EMP-1107', name: 'سعيد الغامدي', nameEn: 'Saeed Al-Ghamdi',
    accountNumber: '1087745210', email: 's.ghamdi@najm.sa',
    role: ROLES.EMPLOYEE, jobTitle: 'حارس أمن', department: 'الأمن',
    nationality: 'سعودي', nationalId: '1087745210', iqamaNumber: '2410773950',
    phone: '+966 55 410 2201', projects: ['rayan'], shift: 'night',
    salary: 4200, payType: PAY_TYPE.BANK, hireDate: '2022-03-12', hasPassport: true,
  },
  {
    code: 'EMP-0981', name: 'محمد رفيق', nameEn: 'Mohammed Rafiq',
    accountNumber: '2311904476', email: 'm.rafiq@najm.sa',
    role: ROLES.EMPLOYEE, jobTitle: 'فني كهرباء', department: 'الصيانة',
    nationality: 'باكستاني', iqamaNumber: '2311904476', phone: '+966 56 118 9034',
    projects: ['waha', 'rayan'], shift: 'morning',
    salary: 5100, payType: PAY_TYPE.BANK, hireDate: '2021-07-02', hasPassport: true,
  },
  {
    code: 'EMP-1042', name: 'أحمد سالم العتيبي', nameEn: 'Ahmed Salem Al-Otaibi',
    accountNumber: '2410773951', email: 'a.salem@najm.sa',
    role: ROLES.EMPLOYEE, jobTitle: 'حارس أمن', department: 'الأمن',
    nationality: 'سعودي', nationalId: '2410773951', phone: '+966 55 214 7720',
    projects: ['rayan', 'waha', 'store'], shift: 'night',
    salary: 4200, payType: PAY_TYPE.CASH, hireDate: '2023-01-19', hasPassport: false,
  },
  {
    code: 'EMP-0877', name: 'عمر الشهري', nameEn: 'Omar Al-Shehri',
    accountNumber: '1099203317', email: 'o.shehri@najm.sa',
    role: ROLES.EMPLOYEE, jobTitle: 'مشرف سلامة', department: 'السلامة',
    nationality: 'سعودي', nationalId: '1099203317', phone: '+966 50 772 1180',
    projects: ['kharj'], shift: 'morning',
    salary: 6800, payType: PAY_TYPE.BANK, hireDate: '2020-11-08', hasPassport: true,
  },
  {
    code: 'EMP-1320', name: 'فيصل القحطاني', nameEn: 'Faisal Al-Qahtani',
    accountNumber: '1054418832',
    role: ROLES.EMPLOYEE, jobTitle: 'سائق', department: 'النقل',
    nationality: 'سعودي', nationalId: '1054418832', phone: '+966 53 909 4411',
    projects: ['store'], shift: 'morning',
    salary: 3900, payType: PAY_TYPE.BANK, hireDate: '2024-05-25', hasPassport: true,
  },
  {
    code: 'EMP-1401', name: 'بدر الحربي', nameEn: 'Badr Al-Harbi',
    accountNumber: '1076532018',
    role: ROLES.EMPLOYEE, jobTitle: 'مساح', department: 'الهندسة',
    nationality: 'سعودي', nationalId: '1076532018', phone: '+966 54 222 6091',
    projects: ['kharj'], shift: 'morning', status: USER_STATUS.SUSPENDED,
    salary: 5200, payType: PAY_TYPE.CASH, hireDate: '2025-02-03', hasPassport: true,
  },
  {
    code: 'EMP-1213', name: 'يوسف عبدالله', nameEn: 'Yousef Abdullah',
    accountNumber: '2299018463',
    role: ROLES.EMPLOYEE, jobTitle: 'نجار', department: 'التشطيبات',
    nationality: 'مصري', iqamaNumber: '2299018463', phone: '+966 57 330 1902',
    projects: ['waha'], shift: 'morning',
    salary: 4300, payType: PAY_TYPE.BANK, hireDate: '2023-06-21', hasPassport: true,
  },
  {
    code: 'EMP-1188', name: 'سلمان الزهراني', nameEn: 'Salman Al-Zahrani',
    accountNumber: '1044187725',
    role: ROLES.EMPLOYEE, jobTitle: 'فني سباكة', department: 'الصيانة',
    nationality: 'سعودي', nationalId: '1044187725', phone: '+966 56 771 1188',
    projects: ['kharj'], shift: 'morning',
    salary: 4100, payType: PAY_TYPE.CASH, hireDate: '2024-10-09', hasPassport: false,
  },
  {
    code: 'EMP-0590', name: 'هاني السبيعي', nameEn: 'Hani Al-Subaie',
    accountNumber: '2033478201',
    role: ROLES.EMPLOYEE, jobTitle: 'كهربائي', department: 'الصيانة',
    nationality: 'يمني', iqamaNumber: '2033478201', phone: '+966 59 590 0590',
    projects: ['waha'], shift: 'morning', status: USER_STATUS.SUSPENDED,
    salary: 4700, payType: PAY_TYPE.BANK, hireDate: '2019-08-17', hasPassport: true,
  },
];

/* ---------------- approval chains ----------------
 * A step is either a named person (by employee code) or a role.
 */
const chains = [
  { type: REQUEST_TYPE.MANUAL_ATTENDANCE, name: 'الحضور اليدوي', steps: [{ code: 'EMP-0150' }, { role: ROLES.OWNER }] },
  { type: REQUEST_TYPE.CORRECTION, name: 'تصحيح البصمة', steps: [{ code: 'EMP-0204' }, { code: 'EMP-0311' }] },
  { type: REQUEST_TYPE.LEAVE, name: 'الإجازات', steps: [{ code: 'EMP-0150' }, { code: 'EMP-0311' }, { role: ROLES.OWNER }] },
  { type: REQUEST_TYPE.SAFETY, name: 'طلب سيفتي', steps: [{ role: ROLES.OWNER }] },
  { type: REQUEST_TYPE.EXTRA, name: 'الإضافيات والمتأخرات', steps: [{ code: 'EMP-0150' }, { role: ROLES.OWNER }] },
  { type: REQUEST_TYPE.RENTAL_ATTENDANCE, name: 'تحضير الإيجارات', steps: [{ code: 'EMP-0150' }] },
  { type: REQUEST_TYPE.STOP_WORKER, name: 'إيقاف عامل إيجاري', steps: [{ code: 'EMP-0150' }, { role: ROLES.OWNER }] },
  { type: REQUEST_TYPE.APPOINT_WORKER, name: 'تعيين عامل إيجاري', steps: [{ code: 'EMP-0150' }, { role: ROLES.OWNER }] },
  { type: REQUEST_TYPE.DEVICE, name: 'تفعيل جهاز جديد', steps: [{ role: ROLES.OWNER }] },
  { type: REQUEST_TYPE.CLEARANCE, name: 'إخلاء الطرف', steps: [{ code: 'EMP-0204' }, { code: 'EMP-0732' }, { code: 'EMP-0311' }, { role: ROLES.OWNER }] },
  { type: REQUEST_TYPE.OTHER, name: 'طلبات أخرى', steps: [{ code: 'EMP-0311' }] },

  /* the three the rules screen drew but had no chain behind */
  /* payroll is signed by finance (طارق المطيري) before the owner */
  { type: REQUEST_TYPE.PAYROLL, name: 'المسيرات والرواتب', steps: [{ code: 'EMP-0732' }, { role: ROLES.OWNER }] },
  { type: REQUEST_TYPE.PASSWORD_RESET, name: 'استعادة كلمة المرور', steps: [{ role: ROLES.OWNER }] },
  /* standing an employee down is HR's (ريم العنزي) before the owner */
  { type: REQUEST_TYPE.STOP_EMPLOYEE, name: 'إيقاف موظف شركة', steps: [{ code: 'EMP-0311' }, { role: ROLES.OWNER }] },
];

/* ---------------- rental workers (phase 6) ----------------
 * `project` is a site key, `status` decides whether he can be put on a sheet.
 */
const rentalWorkers = [
  { code: 'W-0001', name: 'راجو كومار', nameEn: 'Raju Kumar', job: 'عامل بناء', nationality: 'هندي', iqama: '2511020031', phone: '+966 58 100 2031', supplier: 'مؤسسة الإمداد للعمالة', project: 'rayan', dailyRate: 120, status: RENTAL_STATUS.ACTIVE, startKey: '2026-09-03', addedBy: 'EMP-0204' },
  { code: 'W-0002', name: 'محمد إقبال', nameEn: 'Mohammed Iqbal', job: 'حداد', nationality: 'باكستاني', iqama: '2511020087', phone: '+966 58 100 2087', supplier: 'مؤسسة الإمداد للعمالة', project: 'rayan', dailyRate: 140, status: RENTAL_STATUS.ACTIVE, startKey: '2026-08-15', addedBy: 'EMP-0204' },
  { code: 'W-0003', name: 'سانجاي ثابا', nameEn: 'Sanjay Thapa', job: 'نجار', nationality: 'نيبالي', iqama: '2511020110', phone: '+966 58 100 2110', supplier: 'شركة البناء للتوريد', project: 'waha', dailyRate: 130, status: RENTAL_STATUS.ACTIVE, startKey: '2026-08-01', addedBy: 'EMP-0655' },
  { code: 'W-0004', name: 'أنيل شارما', nameEn: 'Anil Sharma', job: 'عامل', nationality: 'هندي', iqama: '2511020166', phone: '+966 58 100 2166', supplier: 'مؤسسة الإمداد للعمالة', project: 'kharj', dailyRate: 110, status: RENTAL_STATUS.ACTIVE, startKey: '2026-07-20', addedBy: 'EMP-0655' },
  { code: 'W-0005', name: 'عبدالرحمن نور', nameEn: 'Abdulrahman Noor', job: 'عامل', nationality: 'سوداني', iqama: '2511020201', phone: '+966 58 100 2201', supplier: 'شركة البناء للتوريد', project: 'waha', dailyRate: 110, status: RENTAL_STATUS.ACTIVE, startKey: '2026-08-01', addedBy: 'EMP-0655' },
  { code: 'W-0006', name: 'بيتر جوزيف', nameEn: 'Peter Joseph', job: 'لحام', nationality: 'فلبيني', iqama: '2511020145', phone: '+966 58 100 2145', supplier: 'مؤسسة الإمداد للعمالة', project: 'rayan', dailyRate: 150, status: RENTAL_STATUS.STOPPED, startKey: '2026-06-03', stopKey: '2026-10-25', stopReason: 'عدم الحاجة', addedBy: 'EMP-0204' },
  { code: 'W-0007', name: 'كومار راج', nameEn: 'Kumar Raj', job: 'عامل بناء', nationality: 'هندي', iqama: '2511020250', phone: '+966 58 100 2250', supplier: 'شركة البناء للتوريد', project: 'rayan', dailyRate: 120, status: RENTAL_STATUS.PENDING, addedBy: 'EMP-0204' },
];

/* ---------------- safety stock ---------------- */
const safetyItems = [
  { name: 'حذاء سلامة', nameEn: 'Safety boots', unit: 'زوج', quantity: 42, price: 85, minQuantity: 10, reissueDays: 180,
    variantLabel: 'المقاس', variantOptions: ['40', '41', '42', '43', '44', '45'] },
  { name: 'خوذة', nameEn: 'Helmet', unit: 'قطعة', quantity: 18, price: 35, minQuantity: 10, reissueDays: 365,
    variantLabel: 'النوع', variantOptions: ['عامل', 'مهندس'] },
  { name: 'سترة عاكسة', nameEn: 'Hi-vis vest', unit: 'قطعة', quantity: 6, price: 25, minQuantity: 10, reissueDays: 180,
    variantLabel: 'النوع', variantOptions: ['عامل', 'مهندس'] },
  { name: 'نظارة واقية', nameEn: 'Safety goggles', unit: 'قطعة', quantity: 25, price: 20, minQuantity: 10, reissueDays: 120 },
  { name: 'قفازات عمل', nameEn: 'Work gloves', unit: 'زوج', quantity: 60, price: 15, minQuantity: 20, reissueDays: 30 },
  { name: 'كمامة', nameEn: 'Dust mask', unit: 'قطعة', quantity: 120, price: 3, minQuantity: 30, reissueDays: 7 },
  /* the rest of the shelf — shared with scripts/add-safety-items.js so the
     demo and a live database never hold different catalogues */
  ...NEW_SAFETY_ITEMS,
];

/* `lines` name items by name; the seeder resolves them. */
const shipments = [
  { code: 'IN-0031', supplier: 'مؤسسة الأمان للسلامة', expectedKey: '2026-11-20', status: SHIPMENT_STATUS.RECEIVED, lines: [['حذاء سلامة', 30], ['خوذة', 20]] },
  { code: 'IN-0032', supplier: 'شركة درع الخليج', expectedKey: '2026-12-05', status: SHIPMENT_STATUS.EXPECTED, lines: [['سترة عاكسة', 40], ['كمامة', 200]] },
];

/* ---------------- equipment ---------------- */
const equipment = [
  { code: 'EQ-01', name: 'رافعة شوكية 3 طن', nameEn: 'Forklift 3t', type: EQUIPMENT_TYPE.MACHINE, dailyRate: 450, serial: 'FL-3T-0091', at: { project: 'rayan', fromKey: '2026-11-01' } },
  { code: 'EQ-02', name: 'خلاطة خرسانة', nameEn: 'Concrete mixer', type: EQUIPMENT_TYPE.MACHINE, dailyRate: 300, serial: 'CM-0442', at: { project: 'waha', fromKey: '2026-11-15' } },
  { code: 'EQ-03', name: 'ونيت تويوتا هايلكس', nameEn: 'Toyota Hilux', type: EQUIPMENT_TYPE.VEHICLE, dailyRate: 180, plate: 'ع ط ر 4471' },
  { code: 'EQ-04', name: 'مولد كهرباء 100 KVA', nameEn: 'Generator 100 KVA', type: EQUIPMENT_TYPE.MACHINE, dailyRate: 380, serial: 'GN-100-0012', at: { project: 'kharj', fromKey: '2026-10-01' } },
  { code: 'EQ-05', name: 'باص نقل عمال 30 راكب', nameEn: 'Worker bus 30 seats', type: EQUIPMENT_TYPE.VEHICLE, dailyRate: 400, plate: 'ب ن ق 8820', maintenance: true },
];

/* ---------------- documents (phase 7) ----------------
 * Dates are deliberately close to the demo "today" so the expiry window has
 * something in it the moment the system is seeded.
 */
const documents = [
  { user: 'EMP-0877', type: DOCUMENT_TYPE.IQAMA, number: '2299013311', issueKey: '2024-12-09', expiryKey: '2026-12-09' },
  { user: 'EMP-0590', type: DOCUMENT_TYPE.PASSPORT, number: 'A88213400', issueKey: '2021-12-20', expiryKey: '2026-12-20' },
  { user: 'EMP-1188', type: DOCUMENT_TYPE.NATIONAL_ID, number: '1044187725', issueKey: '2016-12-25', expiryKey: '2026-12-25' },
  { user: 'EMP-1213', type: DOCUMENT_TYPE.IQAMA, number: '2299018463', issueKey: '2024-12-28', expiryKey: '2026-12-28' },
  { user: 'EMP-1107', type: DOCUMENT_TYPE.LICENCE, number: 'DL-77120', issueKey: '2021-01-03', expiryKey: '2027-01-03' },
  { user: 'EMP-0981', type: DOCUMENT_TYPE.IQAMA, number: '2311904476', issueKey: '2025-02-14', expiryKey: '2027-02-14' },
  { user: 'EMP-1320', type: DOCUMENT_TYPE.LICENCE, number: 'DL-13200', issueKey: '2023-06-01', expiryKey: '2028-06-01' },
  { worker: 'W-0002', type: DOCUMENT_TYPE.IQAMA, number: '2511020087', issueKey: '2024-12-18', expiryKey: '2026-12-18' },
];

/* ---------------- custody ---------------- */
const custody = [
  { code: 'CU-0001', item: 'شريحة جوال', serial: '0551002040', value: 0, holder: 'EMP-0204', assignedKey: '2020-01-01' },
  { code: 'CU-0002', item: 'لابتوب Dell Latitude', serial: 'DL-5520-8812', value: 4200, holder: 'EMP-0204', assignedKey: '2023-03-10' },
  { code: 'CU-0003', item: 'سيارة — ونيت هايلكس', serial: 'أ ب ج 4411', value: 85000, holder: 'EMP-1320', assignedKey: '2024-05-25' },
  { code: 'CU-0004', item: 'جهاز لاسلكي', serial: 'MT-2201', value: 900, holder: 'EMP-1107', assignedKey: '2022-03-12' },
  { code: 'CU-0005', item: 'شريحة جوال', serial: '0542226091', value: 0, holder: 'EMP-1401', assignedKey: '2025-02-03' },
  { code: 'CU-0006', item: 'عدة كهربائي', serial: 'TK-0590', value: 1500, holder: null, returnedKey: '2026-11-15' },
];

/* ---------------- messages ----------------
 * `to` is a list of employee codes; `target: all` ignores it.
 */
const messages = [
  {
    code: 'MS-0001', type: MESSAGE_TYPE.CIRCULAR, target: MESSAGE_TARGET.ALL,
    from: 'EMP-0311', subject: 'مواعيد العمل خلال شهر رمضان',
    body: 'نحيطكم علمًا بأن مواعيد العمل خلال شهر رمضان ستكون من 9 صباحًا حتى 3 عصرًا للمكتب، وتُبلغ المواقع بجداولها من المهندسين.',
    expiryKey: '2027-12-31',
  },
  {
    code: 'MS-0002', type: MESSAGE_TYPE.WARNING, target: MESSAGE_TARGET.USERS,
    from: 'EMP-0311', to: ['EMP-1401'], needReply: true,
    subject: 'إنذار بالغياب بدون عذر',
    body: 'نظرًا لتغيبك عن العمل بدون عذر، نوجه لك هذا الإنذار الأول، ونأمل الالتزام بمواعيد العمل وإلا ستُتخذ الإجراءات النظامية.',
  },
  {
    code: 'MS-0003', type: MESSAGE_TYPE.TASK, target: MESSAGE_TARGET.USERS,
    from: 'EMP-0204', to: ['EMP-0981', 'EMP-1320'], needReply: true, dueKey: '2026-12-10',
    subject: 'مهمة خارجية — استلام مواد كهربائية',
    body: 'يُكلف المذكوران بالتوجه إلى مستودع المورد لاستلام شحنة المواد الكهربائية وتسليمها لموقع الواحة.',
  },
];

/* ------------------------------------------------------------------
 * Extras — work outside the normal schedule.
 *
 * `status` is where each sheet stands. A `draft` is still being filled in by
 * the engineer; `pending` has been sent and is walking its chain, so it gets a
 * request in the list below; `approved` is signed and its rows are payable,
 * which is what the "unpaid" counter on the screen adds up.
 *
 * Nobody appears on two live sheets for the same day — that is what
 * `Extra.duplicates()` refuses, so the demo data must not contradict it.
 * ------------------------------------------------------------------ */
const extras = [
  {
    code: 'EX-0001', type: EXTRA_TYPE.FRIDAY, dayKey: '2026-11-20', project: 'rayan',
    status: SHEET_STATUS.APPROVED, locked: true, createdBy: 'EMP-0204',
    note: 'صب خرسانة الدور الثالث',
    rows: [
      { user: 'EMP-0981', amount: 300, note: 'صب خرسانة' },
      { user: 'EMP-1042', amount: 300, pay: EXTRA_PAY.PAID, paidKey: '2026-11-25' },
      { worker: 'W-0001', amount: 240 },
      { worker: 'W-0002', amount: 280 },
    ],
  },
  {
    code: 'EX-0002', type: EXTRA_TYPE.FRIDAY, dayKey: '2026-11-27', project: 'waha',
    status: SHEET_STATUS.PENDING, createdBy: 'EMP-0655',
    note: 'استكمال أعمال النجارة',
    rows: [
      { worker: 'W-0003', amount: 260 },
      { worker: 'W-0005', amount: 220 },
      { user: 'EMP-0981', amount: 300 },
    ],
  },
  {
    code: 'EX-0003', type: EXTRA_TYPE.HOURS, dayKey: '2026-12-01', project: 'kharj',
    status: SHEET_STATUS.PENDING, createdBy: 'EMP-0655',
    note: 'ساعات إضافية — تجهيز الموقع للتسليم',
    rows: [
      { user: 'EMP-0877', amount: 170, hours: 4 },
      { worker: 'W-0004', amount: 110, hours: 4 },
    ],
  },
  {
    code: 'EX-0004', type: EXTRA_TYPE.OCCASION, dayKey: '2026-12-11', project: 'rayan',
    status: SHEET_STATUS.DRAFT, createdBy: 'EMP-0204',
    note: 'بدل مناسبة — لم يُرسل بعد',
    rows: [
      { user: 'EMP-1107', amount: 200 },
      { worker: 'W-0002', amount: 200 },
    ],
  },
];

/* ------------------------------------------------------------------
 * Rental attendance sheets — a range of days per site, filled in by the
 * engineer because hired labour has no phone and no geofence.
 *
 * `dailyRate` is frozen onto each row at creation, so these keep the rate that
 * applied then even if the worker's rate changes later. Only an approved sheet
 * has been posted to the workers' statements; the seeder posts those credits
 * itself rather than letting a handler run.
 * ------------------------------------------------------------------ */
const rentalSheets = [
  {
    code: 'RA-0001', project: 'rayan', fromKey: '2026-11-01', toKey: '2026-11-07',
    status: SHEET_STATUS.APPROVED, locked: true, createdBy: 'EMP-0204',
    rows: [
      { worker: 'W-0001', dailyRate: 120, days: ['2026-11-01', '2026-11-02', '2026-11-03', '2026-11-04', '2026-11-05'] },
      { worker: 'W-0002', dailyRate: 140, days: ['2026-11-01', '2026-11-02', '2026-11-04', '2026-11-05'] },
    ],
  },
  {
    code: 'RA-0002', project: 'waha', fromKey: '2026-11-22', toKey: '2026-11-28',
    status: SHEET_STATUS.PENDING, createdBy: 'EMP-0655',
    rows: [
      { worker: 'W-0003', dailyRate: 130, days: ['2026-11-22', '2026-11-23', '2026-11-24', '2026-11-25', '2026-11-26'] },
      { worker: 'W-0005', dailyRate: 110, days: ['2026-11-22', '2026-11-23', '2026-11-25', '2026-11-26'], note: 'غاب يومين' },
    ],
  },
  {
    code: 'RA-0003', project: 'kharj', fromKey: '2026-11-29', toKey: '2026-12-05',
    status: SHEET_STATUS.DRAFT, createdBy: 'EMP-0655',
    rows: [
      { worker: 'W-0004', dailyRate: 110, days: ['2026-11-29', '2026-11-30', '2026-12-01'] },
    ],
  },
];

/* ------------------------------------------------------------------
 * Requests in flight.
 *
 * `stage` is how far each one has got, and it is what fills the approvals
 * inbox: `0` is sitting on the first signature, `1` means the first is signed
 * and it is waiting on the second, and so on. `approved` and `rejected` are
 * finished — they are what `/requests/history` shows.
 *
 * Between them these cover every signer in the seeded chains, so whoever you
 * sign in as, `GET /requests/inbox` has something waiting:
 *
 *   EMP-0150 سامي (pm)      leave step 1, manual step 1, appoint step 1
 *   EMP-0204 خالد (engineer) correction step 1, clearance step 1
 *   EMP-0311 ريم (hr)        other step 1, leave step 2, correction step 2
 *   EMP-0732 طارق (finance)  clearance step 2
 *   owner                    device step 1, safety step 1, manual step 2, stop step 2
 *
 * `extra` and `rental` carry no payload here: they point at a sheet, and the
 * seeder fills in the id from `sheet` once the sheets above exist.
 * ------------------------------------------------------------------ */
const requests = [
  /* ---- waiting on سامي الحربي (pm) ---- */
  {
    type: REQUEST_TYPE.LEAVE, requester: 'EMP-0877', subject: 'EMP-0877',
    project: 'kharj', stage: 0,
    summary: 'إجازة سنوية 5 أيام',
    payload: { type: 'annual', fromKey: '2027-01-10', toKey: '2027-01-14', reason: 'ظروف عائلية' },
  },
  {
    type: REQUEST_TYPE.MANUAL_ATTENDANCE, requester: 'EMP-0204', subject: 'EMP-1320',
    project: 'store', stage: 0,
    summary: 'بصمة يدوية — جهاز معطل',
    payload: { dayKey: '2026-12-02', movement: 'both', reason: 'device_broken', checkInAt: '2026-12-02T07:00:00+03:00', checkOutAt: '2026-12-02T16:00:00+03:00' },
  },
  {
    type: REQUEST_TYPE.APPOINT_WORKER, requester: 'EMP-0655', worker: 'W-0007',
    project: 'rayan', stage: 0,
    summary: 'تعيين عامل إيجاري — كومار راج',
    payload: { startKey: '2026-12-07' },
  },
  {
    type: REQUEST_TYPE.EXTRA, requester: 'EMP-0655', sheet: 'EX-0003',
    project: 'kharj', stage: 0,
    summary: 'ساعات إضافية — الخرج — شخصان — 280 ريال',
  },
  {
    type: REQUEST_TYPE.RENTAL_ATTENDANCE, requester: 'EMP-0655', sheet: 'RA-0002',
    project: 'waha', stage: 0,
    summary: 'حضور العمالة المستأجرة — الواحة — 22/11 إلى 28/11 — عاملان — 1090 ريال',
  },

  /* ---- waiting on خالد منصور (engineer) ---- */
  {
    type: REQUEST_TYPE.CORRECTION, requester: 'EMP-1042', subject: 'EMP-1042',
    project: 'rayan', stage: 0,
    summary: 'نسي تسجيل الانصراف',
    payload: { dayKey: '2026-12-01', correctionType: 'missing_checkout', checkOutAt: '2026-12-01T19:00:00+03:00', reason: 'انشغال في تسليم الموقع' },
  },
  {
    type: REQUEST_TYPE.CLEARANCE, requester: 'EMP-0311', subject: 'EMP-1401',
    stage: 0,
    summary: 'إخلاء طرف — استقالة',
    payload: { reason: 'استقالة', lastDayKey: '2027-01-31' },
  },

  /* ---- waiting on ريم العنزي (hr) ---- */
  {
    type: REQUEST_TYPE.OTHER, requester: 'EMP-0877', subject: 'EMP-0877',
    stage: 0,
    summary: 'طلب شهادة راتب',
    payload: { category: 'شهادة راتب', title: 'طلب شهادة راتب', details: 'لغرض فتح حساب بنكي' },
  },
  {
    type: REQUEST_TYPE.LEAVE, requester: 'EMP-1042', subject: 'EMP-1042',
    project: 'rayan', stage: 1,
    summary: 'إجازة مرضية 3 أيام',
    payload: { type: 'sick', fromKey: '2026-12-20', toKey: '2026-12-22', reason: 'تقرير طبي مرفق' },
  },
  {
    type: REQUEST_TYPE.CORRECTION, requester: 'EMP-0981', subject: 'EMP-0981',
    project: 'waha', stage: 1,
    summary: 'توقيت حضور خاطئ',
    payload: { dayKey: '2026-11-30', correctionType: 'wrong_time', checkInAt: '2026-11-30T06:55:00+03:00', reason: 'البصمة سجلت متأخرة' },
  },

  /* ---- waiting on طارق المطيري (finance) ---- */
  {
    type: REQUEST_TYPE.CLEARANCE, requester: 'EMP-0311', subject: 'EMP-0590',
    stage: 1,
    summary: 'إخلاء طرف — انتهاء عقد',
    payload: { reason: 'انتهاء العقد', lastDayKey: '2026-12-31' },
  },

  /* ---- waiting on the owner ---- */
  {
    type: REQUEST_TYPE.DEVICE, requester: 'EMP-1042', subject: 'EMP-1042',
    stage: 0,
    summary: 'تفعيل جهاز جديد — iPhone 13',
    payload: { deviceId: 'IOS-A1B2C3D4', model: 'iPhone 13' },
  },
  {
    type: REQUEST_TYPE.SAFETY, requester: 'EMP-0204', project: 'rayan', stage: 0,
    summary: 'صرف مهمات سلامة — 3 عمال',
    safetyRows: [
      { user: 'EMP-1107', item: 'خوذة', quantity: 1 },
      { user: 'EMP-0981', item: 'حذاء سلامة', quantity: 1 },
      { user: 'EMP-1042', item: 'سترة عاكسة', quantity: 2 },
    ],
  },
  {
    type: REQUEST_TYPE.EXTRA, requester: 'EMP-0655', sheet: 'EX-0002',
    project: 'waha', stage: 1,
    summary: 'إضافي يوم جمعة — الواحة — 3 أشخاص — 780 ريال',
  },
  {
    type: REQUEST_TYPE.MANUAL_ATTENDANCE, requester: 'EMP-0150', subject: 'EMP-0877',
    project: 'kharj', stage: 1,
    summary: 'بصمة يدوية — مهمة خارجية',
    payload: { dayKey: '2026-12-01', movement: 'both', reason: 'external_task', checkInAt: '2026-12-01T07:30:00+03:00', checkOutAt: '2026-12-01T15:30:00+03:00' },
  },
  {
    type: REQUEST_TYPE.STOP_WORKER, requester: 'EMP-0655', worker: 'W-0003',
    project: 'rayan', stage: 1,
    summary: 'إيقاف عامل إيجاري — انتهاء الأعمال',
    payload: { stopKey: '2026-12-31', reason: 'انتهاء أعمال الحديد في الموقع' },
  },

  /* ---- finished — these are what /requests/history shows ---- */
  {
    type: REQUEST_TYPE.LEAVE, requester: 'EMP-1320', subject: 'EMP-1320',
    project: 'store', stage: 'approved',
    summary: 'إجازة اضطرارية يومان',
    payload: { type: 'emergency', fromKey: '2026-11-18', toKey: '2026-11-19', reason: 'ظرف طارئ' },
    note: 'موافق — الرصيد يسمح',
  },
  {
    type: REQUEST_TYPE.OTHER, requester: 'EMP-1107', subject: 'EMP-1107',
    stage: 'approved',
    summary: 'طلب تعريف بالراتب للسفارة',
    payload: { category: 'خطاب تعريف', title: 'خطاب تعريف', details: 'لاستخراج تأشيرة' },
    note: 'تم إصدار الخطاب',
  },
  {
    type: REQUEST_TYPE.LEAVE, requester: 'EMP-1401', subject: 'EMP-1401',
    stage: 'rejected',
    summary: 'إجازة سنوية 10 أيام',
    payload: { type: 'annual', fromKey: '2026-12-10', toKey: '2026-12-19', reason: 'سفر' },
    note: 'الرصيد لا يكفي، ويوجد إنذار غياب قائم',
  },
  {
    type: REQUEST_TYPE.CORRECTION, requester: 'EMP-1042', subject: 'EMP-1042',
    project: 'rayan', stage: 'rejected',
    summary: 'تصحيح بصمة يوم 25/11',
    payload: { dayKey: '2026-11-25', correctionType: 'missing_checkin', checkInAt: '2026-11-25T07:10:00+03:00', reason: 'تأخر الجهاز' },
    note: 'سجلات الموقع تثبت عدم الحضور',
  },
];

module.exports = {
  roles,
  projects,
  shifts,
  users,
  chains,
  rentalWorkers,
  safetyItems,
  shipments,
  equipment,
  documents,
  custody,
  messages,
  extras,
  rentalSheets,
  requests,
};
