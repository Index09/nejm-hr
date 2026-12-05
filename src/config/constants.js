/* ------------------------------------------------------------------
 * Single source of truth for every enum + fixed value in the system.
 * Phases 6-8 (field ops, HR records, payroll) add their own enums when
 * they are built — nothing speculative is kept here.
 * ------------------------------------------------------------------ */

/** Hard-coded page size for EVERY paginated endpoint. */
const PAGE_SIZE = 20;

/* ---------------- roles ---------------- */
const ROLES = {
  OWNER: 'owner',
  PROJECT_MANAGER: 'pm',
  ENGINEER: 'engineer',
  SUPERVISOR: 'supervisor',
  HR: 'hr',
  FINANCE: 'finance',
  EMPLOYEE: 'employee',
};
const ROLE_VALUES = Object.values(ROLES);

/** Roles whose home is the mobile app. */
const MOBILE_ROLES = [ROLES.EMPLOYEE, ROLES.ENGINEER, ROLES.SUPERVISOR];

/* ---------------- permissions ---------------- */
const PERMISSION_ACTIONS = ['view', 'create', 'update', 'delete', 'approve', 'export'];

const PERMISSION_MODULES = [
  'dashboard',
  'employees',
  'attendance',
  'manual_attendance',
  'shifts',
  'projects',
  'leaves',
  'requests',
  'documents',
  'custody',
  'clearance',
  'rental_workers',
  'rental_attendance',
  'extras',
  'safety',
  'equipment',
  'payroll',
  'messages',
  'roles',
  'approval_chains',
  'settings',
];

/**
 * Old module names kept alive for clients already shipped against them.
 *
 * The phone app asks for `overtime:create` because the screen is called
 * "الإضافي"; the module here is `extras`, because it covers Friday work and
 * occasions too, not only overtime hours. Rather than make an app already in
 * people's hands wrong, the old name is answered as well as the new one — it
 * is never stored on a role, and the rules screen never offers it.
 */
const PERMISSION_ALIASES = { overtime: 'extras' };

/** Every legal "module:action" string. */
const ALL_PERMISSIONS = PERMISSION_MODULES.flatMap((m) =>
  PERMISSION_ACTIONS.map((a) => `${m}:${a}`)
);

/* ---------------- user ---------------- */
const USER_STATUS = {
  ACTIVE: 'active',
  ON_LEAVE: 'on_leave',
  SUSPENDED: 'suspended',
};

const PAY_TYPE = { BANK: 'bank', CASH: 'cash' };

const DEVICE_STATUS = { BOUND: 'bound', PENDING: 'pending', NONE: 'none' };

/* ---------------- shifts ---------------- */
/** Index 0 = Saturday (the work week starts on Saturday here). */
const WEEK_DAYS = ['saturday', 'sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday'];
const SHIFT_TYPE = { DAY: 'day', NIGHT: 'night' };
const SHIFT_KIND = { FIXED: 'fixed', WEEKLY: 'weekly' };

/* ---------------- attendance ---------------- */
const ATTENDANCE_STATUS = {
  PRESENT: 'present',      // checked in on time
  LATE: 'late',            // checked in after the grace window
  EARLY_OUT: 'early_out',  // left before shift end
  ABSENT: 'absent',        // window closed with no punch
  LEAVE: 'leave',          // an approved leave covers the day
  OFF: 'off',              // weekly rest day
  WAITING: 'waiting',      // shift has not started, or is still open
};

const ATTENDANCE_SOURCE = {
  APP: 'app',               // self punch from the mobile app
  MANUAL: 'manual',         // engineer/supervisor entry (goes through approval)
  CORRECTION: 'correction', // fixed afterwards
  ADMIN: 'admin',           // entered directly by an admin
};

/** Reason codes returned by the punch gate so the app can show a clear message. */
const PUNCH_BLOCK = {
  INACTIVE: 'USER_NOT_ACTIVE',
  ON_LEAVE: 'USER_ON_LEAVE',
  NO_PROJECT: 'NO_PROJECT_ASSIGNED',
  NO_SHIFT: 'NO_SHIFT_ASSIGNED',
  OFF_DAY: 'OFF_DAY',
  OUT_OF_WINDOW: 'OUTSIDE_PUNCH_WINDOW',
  OUT_OF_RANGE: 'OUTSIDE_PROJECT_RANGE',
  PROJECT_LOCKED: 'PROJECT_LOCKED_FOR_USER',
  DUPLICATE: 'ALREADY_CHECKED_IN',
  NOT_CHECKED_IN: 'NOT_CHECKED_IN_YET',
  ALREADY_CHECKED_OUT: 'ALREADY_CHECKED_OUT',
  NO_LOCATION: 'LOCATION_REQUIRED',
  DEVICE_NOT_BOUND: 'DEVICE_NOT_BOUND',
};

/**
 * Why a punch was refused, in the words the mobile app shows the employee.
 * A check's own label describes it PASSING ("inside the site range"), so a
 * refusal must never be worded from that label.
 */
const PUNCH_BLOCK_MESSAGE = {
  USER_NOT_ACTIVE: 'حسابك غير مفعّل — راجع الموارد البشرية',
  USER_ON_LEAVE: 'أنت في إجازة معتمدة، لا يمكن تسجيل الحضور',
  NO_PROJECT_ASSIGNED: 'لا يوجد موقع مسند لك',
  NO_SHIFT_ASSIGNED: 'لا توجد وردية مسندة لك',
  OFF_DAY: 'اليوم إجازة أسبوعية حسب ورديتك',
  OUTSIDE_PUNCH_WINDOW: 'خارج وقت البصمة المسموح لورديتك',
  OUTSIDE_PROJECT_RANGE: 'أنت خارج نطاق الموقع',
  PROJECT_LOCKED_FOR_USER: 'هذا الموقع مقفل ولست ضمن المصرّح لهم',
  ALREADY_CHECKED_IN: 'سجّلت حضورك بالفعل اليوم',
  NOT_CHECKED_IN_YET: 'لم تسجّل حضورك بعد',
  ALREADY_CHECKED_OUT: 'سجّلت انصرافك بالفعل اليوم',
  LOCATION_REQUIRED: 'فعّل الموقع (GPS) حتى نتحقق من وجودك في الموقع',
  DEVICE_NOT_BOUND: 'هذا الجهاز غير مرتبط بحسابك — قدّم طلب تفعيل جهاز',
  PHOTO_REQUIRED: 'الصورة مطلوبة',
};

const CORRECTION_TYPE = {
  MISSING_OUT: 'missing_checkout',
  MISSING_IN: 'missing_checkin',
  WRONG_TIME: 'wrong_time',
  WRONG_PROJECT: 'wrong_project',
};

/** Why a hired worker is being let go — the app offers these three. */
const STOP_REASON = {
  NO_NEED: 'no_need',
  WORKER_REQUEST: 'worker_request',
  DISCIPLINE: 'discipline',
};

const MANUAL_REASON = {
  DEVICE_BROKEN: 'device_broken',
  NO_INTERNET: 'no_internet',
  WRONG_LOCATION: 'wrong_location',
  NO_SMARTPHONE: 'no_smartphone',
  WINDOW_CLOSED: 'window_closed',
  EXTERNAL_TASK: 'external_task',
  TRAINING: 'training',
  PERMISSION: 'permission',
  OTHER: 'other',
};

/** Reasons that must NOT be counted as a late arrival. */
const NON_LATE_REASONS = [
  MANUAL_REASON.DEVICE_BROKEN,
  MANUAL_REASON.NO_INTERNET,
  MANUAL_REASON.EXTERNAL_TASK,
  MANUAL_REASON.TRAINING,
  MANUAL_REASON.PERMISSION,
];

const MOVEMENT = { IN: 'in', OUT: 'out', BOTH: 'both' };

/* ---------------- requests / approvals ---------------- */
const REQUEST_TYPE = {
  MANUAL_ATTENDANCE: 'manual',
  CORRECTION: 'correction',
  LEAVE: 'leave',
  DEVICE: 'device',
  OTHER: 'other',
  // configurable chains exist for these; their handlers arrive with phase 6
  EXTRA: 'extra',
  SAFETY: 'safety',
  RENTAL_ATTENDANCE: 'rental',
  STOP_WORKER: 'stop',
  APPOINT_WORKER: 'appoint',
  CLEARANCE: 'clearance',
};
const REQUEST_TYPE_VALUES = Object.values(REQUEST_TYPE);

/** Request type -> the prefix of its human-readable code. */
const REQUEST_CODE_PREFIX = {
  manual: 'MA',
  correction: 'CR',
  leave: 'LV',
  device: 'DV',
  other: 'OT',
  extra: 'EX',
  safety: 'SF',
  rental: 'PR',
  stop: 'ST',
  appoint: 'AP',
  clearance: 'CL',
};

const REQUEST_STATUS = {
  PENDING: 'pending',
  APPROVED: 'approved',
  REJECTED: 'rejected',
  CANCELLED: 'cancelled',
};

const STEP_STATUS = {
  WAITING: 'waiting',   // earlier steps are not done yet
  PENDING: 'pending',   // it is this approver's turn
  APPROVED: 'approved',
  REJECTED: 'rejected',
};

/* ---------------- leaves ---------------- */
const LEAVE_TYPE = {
  ANNUAL: 'annual',
  SICK: 'sick',
  EMERGENCY: 'emergency',
  UNPAID: 'unpaid',
};

/* ---------------- notifications ---------------- */
const NOTIFICATION_TYPE = {
  APPROVAL_WAITING: 'approval_waiting',
  REQUEST_APPROVED: 'request_approved',
  REQUEST_REJECTED: 'request_rejected',
  ATTENDANCE: 'attendance',
  SAFETY: 'safety',
  MESSAGE: 'message',
  DOCUMENT_EXPIRY: 'document_expiry',
};

/* ---------------- HR records & communication ---------------- */

/** The papers that expire and have to be chased. */
const DOCUMENT_TYPE = {
  IQAMA: 'iqama',             // إقامة
  PASSPORT: 'passport',       // جواز سفر
  NATIONAL_ID: 'national_id', // هوية
  LICENCE: 'licence',         // رخصة قيادة
  HEALTH: 'health',           // شهادة صحية
  CONTRACT: 'contract',       // عقد
  OTHER: 'other',
};

/** Company property is either with someone or back in the store. */
const CUSTODY_STATUS = { WITH: 'with', RETURNED: 'returned' };

const MESSAGE_TYPE = {
  CIRCULAR: 'circular',   // تعميم — everyone or a whole site
  WARNING: 'warning',     // إنذار — one person, usually needs a reply
  TASK: 'task',           // تكليف بعمل
  LETTER: 'letter',       // خطاب
  ALERT: 'alert',         // تنبيه raised by the system
};

/** Who a message goes to. `users` is an explicit list. */
const MESSAGE_TARGET = { ALL: 'all', USERS: 'users', PROJECT: 'project', ROLE: 'role' };

/* ---------------- payroll ---------------- */

/** A staff run pays salaries; a rental run settles the daily workers' statements. */
const PAYROLL_KIND = { STAFF: 'staff', RENTAL: 'rental' };

const PAYROLL_STATUS = { DRAFT: 'draft', APPROVED: 'approved' };

/** How lateness turns into money. */
const LATE_MODE = {
  MINUTE: 'minute',    // pro-rata: late minutes past the monthly grace
  QUARTER: 'quarter',  // a quarter day once the month passes the threshold
  NONE: 'none',
};

/** How an absent day turns into money. */
const ABSENCE_MODE = {
  DAY: 'day',          // one day's salary
  DOUBLE: 'double',    // two days — absence with no excuse
  NONE: 'none',
};

/** Whether the system deducts by itself or waits for a human. */
const DECISION_MODE = { MANUAL: 'manual', AUTO: 'auto' };

/** What was decided for one employee on one run. */
const PAYROLL_DECISION = {
  DEDUCT: 'deduct',
  PENDING: 'pending',  // flagged, waiting for someone to decide
  NONE: 'none',        // nothing to deduct
};

/* ---------------- field operations ---------------- */

/** A rental worker is appointed and stopped through the approval engine. */
const RENTAL_STATUS = {
  PENDING: 'pending',   // appointment request still walking the chain
  ACTIVE: 'active',
  STOPPED: 'stopped',
};

/** A ledger line is money owed TO the worker (+) or BY the worker (−). */
const LEDGER_KIND = { CREDIT: 'credit', DEBIT: 'debit' };

const EXTRA_TYPE = {
  FRIDAY: 'friday',       // جمعة
  OCCASION: 'occasion',   // مناسبة
  HOURS: 'hours',         // ساعات
};

/** Where an approved extra row ended up. */
const EXTRA_PAY = {
  NONE: 'none',           // approved, not paid yet
  PAID: 'paid',           // paid in cash
  SETTLED: 'settled',     // settled inside another payment
  ACCOUNT: 'account',     // moved onto a rental worker's statement
};

/**
 * A sheet (rental attendance / extras) is filled in as a draft, sent through
 * the chain, and locked once approved — the rows cannot move after that.
 */
const SHEET_STATUS = {
  DRAFT: 'draft',
  PENDING: 'pending',
  APPROVED: 'approved',
  REJECTED: 'rejected',
};

const SHIPMENT_STATUS = { EXPECTED: 'expected', RECEIVED: 'received' };

const EQUIPMENT_TYPE = { MACHINE: 'machine', VEHICLE: 'vehicle' };
const EQUIPMENT_STATUS = { FREE: 'free', BUSY: 'busy', MAINTENANCE: 'maintenance' };

/* ---------------- code prefixes ---------------- */
const CODE_PREFIX = {
  USER: 'EMP',
  PROJECT: 'PRJ',
  LEAVE: 'LV',
  RENTAL: 'W',
  SHEET: 'RA',
  EXTRA: 'EX',
  SHIPMENT: 'IN',
  EQUIPMENT: 'EQ',
  DOCUMENT: 'DOC',
  CUSTODY: 'CU',
  MESSAGE: 'MS',
  PAYROLL: 'PY',
};

module.exports = {
  PAGE_SIZE,
  ROLES,
  ROLE_VALUES,
  MOBILE_ROLES,
  PERMISSION_ACTIONS,
  PERMISSION_MODULES,
  ALL_PERMISSIONS,
  PERMISSION_ALIASES,
  USER_STATUS,
  PAY_TYPE,
  DEVICE_STATUS,
  WEEK_DAYS,
  SHIFT_TYPE,
  SHIFT_KIND,
  ATTENDANCE_STATUS,
  ATTENDANCE_SOURCE,
  PUNCH_BLOCK,
  PUNCH_BLOCK_MESSAGE,
  CORRECTION_TYPE,
  MANUAL_REASON,
  STOP_REASON,
  NON_LATE_REASONS,
  MOVEMENT,
  REQUEST_TYPE,
  REQUEST_TYPE_VALUES,
  REQUEST_CODE_PREFIX,
  REQUEST_STATUS,
  STEP_STATUS,
  LEAVE_TYPE,
  NOTIFICATION_TYPE,
  RENTAL_STATUS,
  LEDGER_KIND,
  EXTRA_TYPE,
  EXTRA_PAY,
  SHEET_STATUS,
  SHIPMENT_STATUS,
  EQUIPMENT_TYPE,
  EQUIPMENT_STATUS,
  DOCUMENT_TYPE,
  CUSTODY_STATUS,
  MESSAGE_TYPE,
  MESSAGE_TARGET,
  PAYROLL_KIND,
  PAYROLL_STATUS,
  LATE_MODE,
  ABSENCE_MODE,
  DECISION_MODE,
  PAYROLL_DECISION,
  CODE_PREFIX,
};
