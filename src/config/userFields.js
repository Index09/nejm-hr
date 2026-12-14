/* ------------------------------------------------------------------
 * Which fields of an employee record can be governed, and what each one is
 * called on screen.
 *
 * The problem this solves: there is one `hr` role, but not every HR person
 * should see every field. Salaries, iqama numbers and the staff file are not
 * things you hand to whoever happens to hold the role. `employees:view` is
 * all-or-nothing, so the rule has to live one level down — on the field.
 *
 * These are NOT `module:action` permissions. `ALL_PERMISSIONS` is 21 modules
 * times 6 actions; folding thirty fields into it would make the rules grid
 * unreadable and the role document enormous. A field rule is its own thing:
 * a level per field, set on the role as the default and overridden on one
 * person where that person is the exception.
 *
 * `group` only arranges the screen — nothing is enforced per group.
 * `locked: true` means the field can never be hidden: without a name, a code
 * and an id there is no row to click on, and without `role` and `status` the
 * list cannot be drawn at all. Locking them keeps a misconfigured rule from
 * producing a blank dashboard nobody can fix.
 * ------------------------------------------------------------------ */

/** The three levels a field can sit at, weakest first — the order matters. */
const FIELD_LEVEL = { HIDDEN: 'hidden', READ: 'read', WRITE: 'write' };
const FIELD_LEVEL_ORDER = [FIELD_LEVEL.HIDDEN, FIELD_LEVEL.READ, FIELD_LEVEL.WRITE];

const USER_FIELDS = [
  /* ---- who he is: never hidden, or there is no row to click ---- */
  { key: 'code', label: 'الرقم الوظيفي', group: 'basic', locked: true },
  { key: 'name', label: 'الاسم', group: 'basic', locked: true },
  { key: 'nameEn', label: 'الاسم بالإنجليزية', group: 'basic' },
  { key: 'role', label: 'الدور', group: 'basic' },
  { key: 'status', label: 'الحالة', group: 'basic', locked: true },
  { key: 'avatar', label: 'الصورة', group: 'basic' },

  /* ---- how to reach him ---- */
  { key: 'email', label: 'البريد الإلكتروني', group: 'contact' },
  { key: 'phone', label: 'الجوال', group: 'contact' },

  /* ---- papers ---- */
  { key: 'accountNumber', label: 'رقم الحساب (رقم الدخول)', group: 'identity' },
  { key: 'iqamaNumber', label: 'رقم الإقامة', group: 'identity' },
  { key: 'nationalId', label: 'رقم الهوية', group: 'identity' },
  { key: 'hasPassport', label: 'جواز سفر', group: 'identity' },
  { key: 'nationality', label: 'الجنسية', group: 'identity' },

  /* ---- the job ---- */
  { key: 'jobTitle', label: 'المسمى الوظيفي', group: 'job' },
  { key: 'department', label: 'الإدارة', group: 'job' },
  { key: 'projects', label: 'المواقع', group: 'job' },
  { key: 'shift', label: 'الوردية', group: 'job' },
  { key: 'directManager', label: 'المدير المباشر', group: 'job' },
  { key: 'team', label: 'الفريق', group: 'job' },

  /* ---- the contract ---- */
  { key: 'hireDate', label: 'تاريخ التعيين', group: 'contract' },
  { key: 'endDate', label: 'تاريخ نهاية الخدمة', group: 'contract' },
  { key: 'returnDate', label: 'تاريخ المباشرة', group: 'contract' },
  { key: 'leaveEntitlement', label: 'رصيد الإجازة السنوية', group: 'contract' },
  { key: 'leaveCarryOver', label: 'رصيد مرحّل من السنة الماضية', group: 'contract' },

  /* ---- money: the reason this feature exists ---- */
  { key: 'salary', label: 'الراتب', group: 'pay' },
  { key: 'payType', label: 'طريقة الصرف', group: 'pay' },

  /* ---- the staff file ---- */
  { key: 'notes', label: 'ملاحظات الملف', group: 'file' },

  /* ---- the phone bound to the account ---- */
  { key: 'device', label: 'الجهاز المربوط', group: 'device' },
  { key: 'mustChangePassword', label: 'تغيير كلمة المرور إجباري', group: 'device' },
  { key: 'lastLoginAt', label: 'آخر دخول', group: 'device' },
];

const FIELD_GROUPS = [
  { key: 'basic', label: 'بيانات أساسية' },
  { key: 'contact', label: 'التواصل' },
  { key: 'identity', label: 'الهوية والوثائق' },
  { key: 'job', label: 'العمل' },
  { key: 'contract', label: 'العقد' },
  { key: 'pay', label: 'الرواتب' },
  { key: 'file', label: 'الملف' },
  { key: 'device', label: 'الحساب والجهاز' },
];

const USER_FIELD_KEYS = USER_FIELDS.map((f) => f.key);
const LOCKED_USER_FIELDS = USER_FIELDS.filter((f) => f.locked).map((f) => f.key);

/**
 * `employees:col:<key>` -> the field it means.
 *
 * Both spellings resolve: the short name the rules grid writes (`iq`) and the
 * field's own key (`iqamaNumber`). Anything else resolves to nothing, which
 * grants nothing — the vocabulary is deliberately not a closed list, so a
 * column the screen invents tomorrow can be saved today.
 */
function fieldForColumn(raw, aliases) {
  const key = String(raw || '').trim();
  if (!key) return null;
  if (USER_FIELD_KEYS.includes(key)) return key;
  const aliased = aliases[key.toLowerCase()];
  return aliased && USER_FIELD_KEYS.includes(aliased) ? aliased : null;
}

/**
 * Keys that are always in a response whatever the rules say, because they
 * identify the record rather than describe the man.
 */
const IDENTITY_KEYS = ['_id', 'id', 'createdAt', 'updatedAt', 'identityNumber'];

module.exports = {
  FIELD_LEVEL,
  FIELD_LEVEL_ORDER,
  USER_FIELDS,
  FIELD_GROUPS,
  USER_FIELD_KEYS,
  LOCKED_USER_FIELDS,
  IDENTITY_KEYS,
  fieldForColumn,
};
