/* ------------------------------------------------------------------
 * The few strings that reach the employee's screen, in both languages.
 *
 * Only what the clients actually display lives here — the punch gate's
 * labels and refusals, and the title of each request type. Everything else
 * the API returns is data (codes, numbers, names people typed), and data is
 * not translated.
 *
 * Arabic is the fallback for anything missing, never the key.
 * ------------------------------------------------------------------ */

/** Why a punch was refused, by block code. */
const punchBlock = {
  ar: {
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
    PUNCH_OUT_TOO_SOON: 'لا يمكن تسجيل الانصراف قبل',
    PHOTO_REQUIRED: 'الصورة مطلوبة',
  },
  en: {
    USER_NOT_ACTIVE: 'Your account is not active — please see HR',
    USER_ON_LEAVE: 'You are on approved leave, so you cannot punch',
    NO_PROJECT_ASSIGNED: 'You are not assigned to any site',
    NO_SHIFT_ASSIGNED: 'You are not assigned to any shift',
    OFF_DAY: 'Today is your weekly rest day',
    OUTSIDE_PUNCH_WINDOW: 'Outside the punch window for your shift',
    OUTSIDE_PROJECT_RANGE: 'You are outside the site range',
    PROJECT_LOCKED_FOR_USER: 'This site is locked and you are not on its list',
    ALREADY_CHECKED_IN: 'You have already checked in today',
    NOT_CHECKED_IN_YET: 'You have not checked in yet',
    ALREADY_CHECKED_OUT: 'You have already checked out today',
    LOCATION_REQUIRED: 'Turn on location (GPS) so we can confirm you are on site',
    DEVICE_NOT_BOUND: 'This phone is not linked to your account — raise a device request',
    PUNCH_OUT_TOO_SOON: 'You cannot check out before',
    PHOTO_REQUIRED: 'A photo is required',
  },
};

/** The gate's own labels. Each one describes the check PASSING. */
const checkLabel = {
  ar: {
    active: 'موظف نشط',
    shift: 'وردية محددة',
    leave: 'ليس في إجازة',
    project: 'موقع مسند',
    workingDay: 'يوم عمل',
    restDay: 'يوم راحة',
    window: 'داخل نافذة البصمة',
    range: 'داخل نطاق الموقع',
    locked: 'الموقع مفتوح لك',
    location: 'الموقع الجغرافي متاح',
    sequenceIn: 'غير مكرر',
    sequenceOut: 'لديك حضور مفتوح',
    device: 'الجهاز مفعّل',
    minimumStay: 'مضى وقت كافٍ على حضورك',
  },
  en: {
    active: 'Active employee',
    shift: 'Shift assigned',
    leave: 'Not on leave',
    project: 'Site assigned',
    workingDay: 'Working day',
    restDay: 'Rest day',
    window: 'Inside the punch window',
    range: 'Inside the site range',
    locked: 'Site open to you',
    location: 'Location available',
    sequenceIn: 'Not a duplicate',
    sequenceOut: 'You have an open check-in',
    device: 'Phone is linked',
    minimumStay: 'Long enough since check-in',
  },
};

/** The title stored on a request, by request type. */
const requestTitle = {
  ar: {
    manual: 'تسجيل حضور يدوي',
    correction: 'تصحيح بصمة',
    leave: 'طلب إجازة',
    device: 'تفعيل جهاز جديد',
    other: 'طلب عام',
    extra: 'إضافي',
    safety: 'طلب مهمات سلامة',
    rental: 'حضور العمالة المستأجرة',
    stop: 'إيقاف عامل إيجاري',
    appoint: 'تعيين عامل إيجاري',
    clearance: 'إخلاء طرف',
  },
  en: {
    manual: 'Manual attendance',
    correction: 'Punch correction',
    leave: 'Leave request',
    device: 'New device',
    other: 'General request',
    extra: 'Extra work',
    safety: 'Safety gear order',
    rental: 'Rental attendance',
    stop: 'Stop a rental worker',
    appoint: 'Appoint a rental worker',
    clearance: 'Clearance',
  },
};

/** The four kinds of leave, by name — the fallback when nobody typed a reason. */
const leaveType = {
  ar: {
    annual: 'إجازة سنوية',
    sick: 'إجازة مرضية',
    emergency: 'إجازة اضطرارية',
    unpaid: 'إجازة بدون راتب',
  },
  en: {
    annual: 'Annual leave',
    sick: 'Sick leave',
    emergency: 'Emergency leave',
    unpaid: 'Unpaid leave',
  },
};

const BUNDLES = { punchBlock, checkLabel, requestTitle, leaveType };

/**
 * One string. Falls back to Arabic, then to `fallback` — never to the key,
 * because a key on a screen is a bug the user has to read.
 */
function t(lang, bundle, key, fallback = null) {
  const table = BUNDLES[bundle];
  if (!table) return fallback;
  return table[lang]?.[key] ?? table.ar?.[key] ?? fallback;
}

/** Both languages of one bundle — for `GET /settings/enums`. */
const bundle = (name) => BUNDLES[name];

module.exports = { t, bundle, punchBlock, checkLabel, requestTitle, leaveType };
