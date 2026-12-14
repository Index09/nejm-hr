const Setting = require('../models/Setting');
const User = require('../models/User');
const asyncHandler = require('../utils/asyncHandler');
const { ok } = require('../utils/response');
const audit = require('../utils/audit');
const c = require('../config/constants');
const strings = require('../config/strings');
const language = require('../middlewares/language');

/** GET /settings */
exports.get = asyncHandler(async (_req, res) => ok(res, { settings: await Setting.current() }));

/** PATCH /settings — send only the section you changed. */
exports.update = asyncHandler(async (req, res) => {
  const settings = await Setting.current();

  for (const section of ['company', 'attendance', 'alerts', 'payroll', 'leave']) {
    if (!req.body[section]) continue;
    Object.entries(req.body[section]).forEach(([key, value]) => {
      if (value !== undefined) settings[section][key] = value;
    });
  }
  await settings.save();

  audit.log(req, { action: 'settings.update', entity: 'Setting', summary: 'Company settings updated' });
  return ok(res, { settings }, 'Settings updated');
});

/**
 * GET /settings/enums
 * Every enum both clients need to render labels and dropdowns, in one call,
 * so the lists never drift between the API and the UI.
 */
exports.enums = asyncHandler(async (req, res) => {
  /*
   * `payType` is NOT an enum and never was — the field is a plain string
   * with no list behind it, so a company that pays by شيك or by محفظة
   * can just say so.
   *
   * `payTypes` is therefore not a closed list but what is actually in
   * use, with the two common ones always present so a fresh database
   * still offers something. The client should treat it as suggestions
   * for a free-text box, not as the only answers allowed: any string is
   * accepted on create and update.
   */
  const inUse = await User.distinct('payType', { payType: { $nin: [null, ''] } });
  const payTypes = [...new Set([...Object.values(c.PAY_TYPE), ...inUse])];

  return ok(res, {
    pageSize: c.PAGE_SIZE,
    lang: req.lang,
    languages: language.SUPPORTED,
    roles: c.ROLE_VALUES,
    permissionModules: c.PERMISSION_MODULES,
    permissionActions: c.PERMISSION_ACTIONS,
    userStatus: c.USER_STATUS,
    /* kept: the two the system has always known */
    payType: c.PAY_TYPE,
    /* and every value actually in use — see the note above */
    payTypes,
    deviceStatus: c.DEVICE_STATUS,
    weekDays: c.WEEK_DAYS,
    shiftType: c.SHIFT_TYPE,
    shiftKind: c.SHIFT_KIND,
    attendanceStatus: c.ATTENDANCE_STATUS,
    attendanceSource: c.ATTENDANCE_SOURCE,
    punchBlockCodes: c.PUNCH_BLOCK,
    // the wording for the language asked for, and both for a client that caches
    punchBlockMessages: strings.punchBlock[req.lang] || strings.punchBlock.ar,
    punchBlockMessagesByLang: strings.punchBlock,
    checkLabels: strings.checkLabel[req.lang] || strings.checkLabel.ar,
    requestTitles: strings.requestTitle[req.lang] || strings.requestTitle.ar,
    leaveTypeNames: strings.leaveType[req.lang] || strings.leaveType.ar,
    correctionType: c.CORRECTION_TYPE,
    manualReason: c.MANUAL_REASON,
    stopReason: c.STOP_REASON,
    movement: c.MOVEMENT,
    requestType: c.REQUEST_TYPE,
    requestTypeLabels: c.REQUEST_TYPE_LABEL,
    lateModeLabels: c.LATE_MODE_LABEL,
    requestStatus: c.REQUEST_STATUS,
    stepStatus: c.STEP_STATUS,
    leaveType: c.LEAVE_TYPE,
    notificationType: c.NOTIFICATION_TYPE,
    rentalStatus: c.RENTAL_STATUS,
    ledgerKind: c.LEDGER_KIND,
    extraType: c.EXTRA_TYPE,
    extraPay: c.EXTRA_PAY,
    sheetStatus: c.SHEET_STATUS,
    shipmentStatus: c.SHIPMENT_STATUS,
    equipmentType: c.EQUIPMENT_TYPE,
    equipmentStatus: c.EQUIPMENT_STATUS,
    documentType: c.DOCUMENT_TYPE,
    custodyStatus: c.CUSTODY_STATUS,
    messageType: c.MESSAGE_TYPE,
    messageTarget: c.MESSAGE_TARGET,
    payrollKind: c.PAYROLL_KIND,
    payrollStatus: c.PAYROLL_STATUS,
    lateMode: c.LATE_MODE,
    absenceMode: c.ABSENCE_MODE,
    decisionMode: c.DECISION_MODE,
    payrollDecision: c.PAYROLL_DECISION,
  });
});
