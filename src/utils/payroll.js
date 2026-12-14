const {
  ATTENDANCE_STATUS,
  LATE_MODE,
  ABSENCE_MODE,
  DECISION_MODE,
  PAYROLL_DECISION,
} = require('../config/constants');

/* ------------------------------------------------------------------
 * The money rules, in one place.
 *
 * Nothing here touches the database — it takes a salary, a pile of
 * attendance days and the frozen rules, and returns numbers. That is what
 * makes the deduction maths checkable on its own.
 * ------------------------------------------------------------------ */

/** A day's pay. Thirty, always — not the length of the month. */
const dailyRate = (salary) => (salary > 0 ? salary / 30 : 0);

/** Counts a month of attendance into the figures a payslip shows. */
function summarise(records) {
  const sum = {
    present: 0, absent: 0, leave: 0, off: 0, late: 0, lateMinutes: 0,
  };
  for (const r of records) {
    if (r.status === ATTENDANCE_STATUS.ABSENT) sum.absent += 1;
    else if (r.status === ATTENDANCE_STATUS.LEAVE) sum.leave += 1;
    else if (r.status === ATTENDANCE_STATUS.OFF) sum.off += 1;
    else sum.present += 1;

    if (r.status === ATTENDANCE_STATUS.LATE) sum.late += 1;
    sum.lateMinutes += r.lateMinutes || 0;
  }
  return sum;
}

/**
 * What lateness costs over the month.
 *
 * `minute` charges the minutes left after the monthly grace, pro-rata against
 * a working day. `quarter` is the blunter rule: once the month's lateness
 * passes the threshold it is a quarter of a day, however far past.
 */
function lateDeduction(lateMinutes, salary, rules) {
  if (rules.lateMode === LATE_MODE.NONE) return 0;

  /*
   * `flat` is settled first, and deliberately BEFORE the salary check
   * below: it is a fixed fine per minute, so unlike the other two modes
   * it does not need to know what the man earns. Requiring a salary here
   * would silently forgive anyone whose salary is not on file yet.
   */
  if (rules.lateMode === LATE_MODE.FLAT) {
    const chargeable = Math.max(0, lateMinutes - rules.monthlyGraceMinutes);
    return chargeable * (Number(rules.latePerMinute) || 0);
  }

  const daily = dailyRate(salary);
  if (!daily) return 0;

  if (rules.lateMode === LATE_MODE.QUARTER) {
    return lateMinutes > rules.quarterThresholdMinutes ? daily / 4 : 0;
  }
  const chargeable = Math.max(0, lateMinutes - rules.monthlyGraceMinutes);
  return (chargeable * daily) / rules.workdayMinutes;
}

/**
 * What today's lateness costs, for showing a man the moment he marks
 * himself in.
 *
 * `record.lateMinutes` is ALREADY past his shift's daily grace —
 * `time.lateMinutes` subtracts it — so twenty minutes late on a fifteen
 * minute grace arrives here as five, and five is what is charged.
 *
 * Only `flat` mode can answer this at punch time. The other two cannot:
 * `minute` needs a slice of his salary and `quarter` depends on the
 * whole month's lateness, neither of which is a figure you can put in
 * front of someone at 7am.
 *
 * `monthlyGraceMinutes` comes back with it and is NOT applied. That
 * forgiveness is a pool across the month, so whether today's five
 * minutes fall inside it depends on days that have not happened yet.
 * The caller gets both numbers and can say "five minutes, 5 ر.س, unless
 * your monthly grace covers it" — which is true, where a single figure
 * would have been a guess.
 */
function latePenalty(lateMinutes, settings) {
  const rules = (settings && settings.payroll) || {};
  if (rules.lateMode !== LATE_MODE.FLAT) return null;

  const perMinute = Number(rules.latePerMinute) || 0;
  const minutes = Math.max(0, Math.round(Number(lateMinutes) || 0));

  return {
    minutes,
    perMinute,
    /* whole riyals, as every other figure in this file is rounded */
    amount: Math.round(minutes * perMinute),
    monthlyGraceMinutes: Number(rules.monthlyGraceMinutes) || 0,
    settled: 'payroll',
  };
}

/** What absent days cost. `double` is the no-excuse rule. */
function absenceDeduction(absentDays, salary, rules) {
  const daily = dailyRate(salary);
  if (rules.absenceMode === ABSENCE_MODE.NONE || !daily) return 0;
  return absentDays * daily * (rules.absenceMode === ABSENCE_MODE.DOUBLE ? 2 : 1);
}

/**
 * Whether this row deducts, waits, or has nothing to answer for.
 *
 * On `manual` the system never takes money by itself: anything to deduct is
 * flagged `pending` for a human, and a run cannot be approved while one is
 * still open. That is the whole reason the setting exists.
 */
function decide(sum, rules) {
  const flagged = sum.absent > 0 || sum.lateMinutes > rules.monthlyGraceMinutes;
  if (!flagged) return PAYROLL_DECISION.NONE;
  return rules.decisionMode === DECISION_MODE.AUTO
    ? PAYROLL_DECISION.DEDUCT
    : PAYROLL_DECISION.PENDING;
}

/**
 * One staff row, start to finish.
 * `extras` is what approved-but-unsettled extras add to the month.
 */
function staffRow({ salary = 0, records = [], extras = 0, daysInPeriod, rules }) {
  const sum = summarise(records);
  const late = lateDeduction(sum.lateMinutes, salary, rules);
  const absence = absenceDeduction(sum.absent, salary, rules);
  const decision = decide(sum, rules);
  const deductions = decision === PAYROLL_DECISION.DEDUCT ? Math.round(late + absence) : 0;

  return {
    base: salary,
    detail: {
      daysInPeriod,
      present: sum.present,
      absent: sum.absent,
      leave: sum.leave,
      off: sum.off,
      lateMinutes: sum.lateMinutes,
      lateDeduction: Math.round(late),
      absenceDeduction: Math.round(absence),
    },
    additions: extras,
    deductions,
    net: Math.round(salary - deductions + extras),
    decision,
  };
}

/**
 * One rental row. A rental worker has no salary — what he is owed is the
 * balance of his own statement, which the attendance sheets already built.
 */
function rentalRow({ worker, daysWorked = 0 }) {
  const balance = (worker.ledger || []).reduce((n, l) => n + l.amount, 0);
  return {
    base: Math.round(balance),
    detail: {
      daysWorked,
      dailyRate: worker.dailyRate,
      statementBalance: Math.round(balance),
    },
    additions: 0,
    deductions: 0,
    net: Math.round(balance),
    decision: PAYROLL_DECISION.NONE,
  };
}

/** Re-totals a row after someone changes its decision or its salary. */
function retotal(row) {
  const gross = row.decision === PAYROLL_DECISION.DEDUCT
    ? Math.round((row.detail.lateDeduction || 0) + (row.detail.absenceDeduction || 0))
    : 0;
  row.deductions = gross;
  row.net = Math.round(row.base - gross + row.additions);
  return row;
}

module.exports = {
  dailyRate,
  summarise,
  lateDeduction,
  latePenalty,
  absenceDeduction,
  decide,
  staffRow,
  rentalRow,
  retotal,
};
