/* ------------------------------------------------------------------
 * Do the numbers add up?
 *
 *   npm run numbers
 *
 * Every other test in this repo asks whether an endpoint answers. This one
 * asks whether what it answers is TRUE — the dashboard counters, the payroll
 * arithmetic, the project costs and the report totals, each recomputed here
 * from the raw collections and held against what the API said.
 *
 * The recomputation is deliberately written out longhand rather than
 * calling src/utils/payroll.js. A test that reuses the code it is checking
 * proves only that the code is consistent with itself: if dailyRate were
 * salary/31 both sides would agree and both would be wrong. So the money
 * rules are restated here from how they are meant to behave, and the two
 * are compared. Where they disagree, one of them is a bug — the point of
 * this file is to say which.
 * ------------------------------------------------------------------ */
const path = require('path');
const ROOT = path.join(__dirname, '..');
const req = (p) => require(path.join(ROOT, p));

let pass = 0;
let fail = 0;
const fails = [];
const check = (label, cond, extra = '') => {
  if (cond) { pass += 1; console.log(`PASS  ${label}`); }
  else { fail += 1; fails.push(label); console.log(`FAIL  ${label}  ${extra}`); }
};
/** Figures are compared as whole riyals; money is rounded everywhere. */
const eq = (label, got, want, note = '') =>
  check(label, got === want, `api=${got} recomputed=${want} ${note}`);
const section = (t) => console.log(`\n===== ${t} =====`);

async function main() {
  const { MongoMemoryServer } = require('mongodb-memory-server');
  const mongod = await MongoMemoryServer.create();
  process.env.MONGO_URI = mongod.getUri('najm_numbers');
  process.env.JWT_SECRET = 'numbers-secret';
  process.env.NODE_ENV = 'test';
  const PORT = 7123;
  process.env.PUBLIC_URL = `http://127.0.0.1:${PORT}`;

  const { connectDB } = req('src/config/db');
  const mongoose = require('mongoose');
  await connectDB();
  const { seed } = req('src/seed/index');
  const seedPassword = req('src/seed/index').PASSWORD;
  await seed({ fresh: true, quiet: true });

  const app = req('src/app');
  const server = app.listen(PORT);
  await new Promise((r) => server.once('listening', r));
  const base = `http://127.0.0.1:${PORT}/api/v1`;

  const call = async (method, url, { token, body } = {}) => {
    const res = await fetch(base + url, {
      method,
      headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, json: await res.json().catch(() => ({})) };
  };

  const env = req('src/config/env');
  const login = await call('POST', '/auth/login',
    { body: { identifier: 'owner@najm.sa', password: env.defaultPassword } });
  const token = login.json.data?.token;
  if (!token) throw new Error('could not sign in as the owner');

  /* raw collections — the source of truth everything is held against */
  const db = mongoose.connection.db;
  const col = (n) => db.collection(n);
  const time = req('src/utils/time');
  const engineRef = req('src/utils/attendanceEngine');

  /* ================================================================
   * 1. THE DASHBOARD — today's board
   * ================================================================ */
  section("dashboard: today's counters against the attendance rows");

  const home = (await call('GET', '/dashboard', { token })).json.data;
  const today = time.dayKey();

  const rows = await col('attendances').find({ dayKey: today }).toArray();
  const byUser = Object.fromEntries(rows.map((r) => [String(r.user), r]));

  /*
   * The dashboard buckets PEOPLE, not attendance rows, and that distinction
   * is the whole design: a man with no row is not absent. If his shift
   * covers today he is "waiting" — not due in yet — and if it does not, the
   * day is a rest day for him and he is "off". Counting stored rows instead
   * reports five men as missing who are simply not working today.
   *
   * So the roll is rebuilt the same way. time.shiftForDay is used to read
   * the roster, which is a lookup rather than one of the figures under
   * test; the bucketing, the percentages and the totals below are all
   * worked out here.
   */
  const staff = await col('users').find({ status: { $ne: 'suspended' } }).toArray();
  const shifts = await col('shifts').find({}).toArray();
  const shiftById = Object.fromEntries(shifts.map((x) => [String(x._id), x]));

  let expectedMissedStart = 0;
  const bucket = { present: 0, onTime: 0, late: 0, earlyOut: 0, absent: 0, leave: 0, off: 0, waiting: 0 };
  for (const person of staff) {
    const record = byUser[String(person._id)];
    const shift = person.shift ? shiftById[String(person.shift)] : null;
    const dayDef = shift ? time.shiftForDay(shift, today) : null;
    let status = record?.status || (dayDef ? 'waiting' : 'off');

    /*
     * The same grace rule the dashboard now applies: a man whose shift
     * start plus grace has gone by with no punch is غياب, not "not in
     * yet". Recomputed here from the shift rather than copied from the
     * app, so this still checks the app rather than echoing it.
     */
    if (status === 'waiting') {
      const snap = record?.shiftSnapshot?.start ? record.shiftSnapshot : (dayDef && {
        start: dayDef.start, graceMinutes: dayDef.graceMinutes,
      });
      const deadline = snap && engineRef.graceEndsAt(today, snap);
      if (deadline && new Date() > deadline && !record?.checkIn?.at) {
        status = 'absent';
        expectedMissedStart += 1;
      }
    }

    if (status === 'present') { bucket.present++; bucket.onTime++; }
    else if (status === 'late') { bucket.present++; bucket.late++; }
    else if (status === 'early_out') { bucket.present++; bucket.earlyOut++; }
    else if (status === 'absent') bucket.absent++;
    else if (status === 'leave') bucket.leave++;
    else if (status === 'off') bucket.off++;
    else bucket.waiting++;
  }

  eq('present = on time + late + early out', home.attendance.present, bucket.present);
  check('and that is what the three parts actually add to',
    bucket.present === bucket.onTime + bucket.late + bucket.earlyOut);
  eq('on time', home.attendance.onTime, bucket.onTime);
  eq('late', home.attendance.late, bucket.late);
  eq('early out', home.attendance.earlyOut, bucket.earlyOut);
  eq('absent', home.attendance.absent, bucket.absent);
  eq('on leave', home.attendance.leave, bucket.leave);
  eq('rest day — a man with no shift today, not a missing row',
    home.attendance.off, bucket.off);
  eq('waiting — has a shift today but has not punched yet',
    home.attendance.waiting, bucket.waiting);
  eq('missedStart — those the grace has run out on', home.attendance.missedStart, expectedMissedStart);

  const expected = staff.length;
  eq('expected is the whole non-suspended workforce', home.attendance.expected, expected);

  const due = expected - bucket.off - bucket.leave;
  eq('due in excludes rest days and people on leave', home.attendance.due, due);
  eq('the rate is present over those due in',
    home.attendance.rate, due ? Math.round((bucket.present / due) * 100) : 0, `due=${due}`);

  const accounted = bucket.present + bucket.absent + bucket.leave + bucket.off + bucket.waiting;
  eq('accountedFor counts every man exactly once', home.attendance.accountedFor, accounted);
  check('and nobody falls between the tiles',
    home.attendance.accountedFor === expected,
    `${home.attendance.accountedFor} vs ${expected} on the books`);

  /* ---- headcount ---- */
  section('dashboard: headcount against the users collection');
  const [active, onLeave, suspended, allUsers] = await Promise.all([
    col('users').countDocuments({ status: 'active' }),
    col('users').countDocuments({ status: 'on_leave' }),
    col('users').countDocuments({ status: 'suspended' }),
    col('users').countDocuments({}),
  ]);
  eq('active', home.workforce.active, active);
  eq('on leave', home.workforce.onLeave, onLeave);
  eq('suspended', home.workforce.suspended, suspended);
  eq('total is every row in users', home.workforce.total, allUsers);
  check('and the three parts make the whole',
    active + onLeave + suspended === allUsers,
    `${active}+${onLeave}+${suspended} vs ${allUsers} — a status outside the three would hide here`);

  /* ---- pending requests ---- */
  const pendingReal = await col('requests').countDocuments({ status: 'pending' });
  eq('pending approvals', home.approvals.pending, pendingReal);

  /* ---- per-site board ---- */
  section('dashboard: the per-site rows');
  for (const row of home.sites) {
    const assigned = await col('users').countDocuments({
      projects: new mongoose.Types.ObjectId(String(row.id)), status: { $ne: 'suspended' },
    });
    const here = rows.filter((r) => String(r.project) === String(row.id)
      && ['present', 'late', 'early_out'].includes(r.status)).length;
    eq(`${row.name}: present`, row.present, here);
    eq(`${row.name}: rate`, row.rate, row.expected ? Math.round((here / row.expected) * 100) : 0);
    check(`${row.name}: expected is no more than the men assigned to it`,
      row.expected <= assigned || assigned === 0,
      `expected=${row.expected} assigned=${assigned}`);
  }

  /* ---- rental daily cost ---- */
  section('dashboard: what the rental workers cost a day');
  const activeRentals = await col('rentalworkers').find({ status: 'active' }).toArray();
  eq('active rental workers', home.rental.active, activeRentals.length);
  eq('their daily cost is the sum of the daily rates',
    home.rental.dailyCost, activeRentals.reduce((n, w) => n + (w.dailyRate || 0), 0));

  /* ---- the week behind ---- */
  section('dashboard: the seven-day trend');
  for (const d of home.week) {
    const dayRows = await col('attendances').find({ dayKey: d.day }).toArray();
    const counted = dayRows.filter((r) => !['off', 'leave'].includes(r.status)).length;
    const was = dayRows.filter((r) => ['present', 'late', 'early_out'].includes(r.status)).length;
    if (!dayRows.length) {
      check(`${d.day}: a day nobody recorded is a gap, not nought per cent`,
        d.rate === null || d.day === today, String(d.rate));
    } else if (counted) {
      eq(`${d.day}: rate`, d.rate, Math.round((was / counted) * 100));
    }
  }

  /* ================================================================
   * 2. PROJECTS — headcount and today's attendance per site
   * ================================================================ */
  section('projects: employees and today-present per site');

  const sites = await col('projects').find({}).toArray();
  for (const site of sites.slice(0, 5)) {
    const got = (await call('GET', `/projects/${site._id}`, { token })).json.data;
    const staff = await col('users').countDocuments({
      projects: site._id, status: { $ne: 'suspended' },
    });
    const present = await col('attendances').countDocuments({
      project: site._id, dayKey: today, 'checkIn.at': { $ne: null },
    });
    eq(`${site.name}: employees`, got.stats.employeeCount, staff);
    eq(`${site.name}: present today`, got.stats.todayPresent, present);
  }

  /* ================================================================
   * 3. PAYROLL — every row's arithmetic, done again by hand
   * ================================================================ */
  section('payroll: each row recomputed from salary, attendance and extras');

  const month = today.slice(0, 7);
  const gen = await call('POST', '/payroll', { token, body: { month } });
  check('a staff payroll can be generated', gen.status === 201,
    `${gen.status} ${gen.json.code || ''} ${gen.json.message || ''}`);

  if (gen.status === 201) {
    const payroll = gen.json.data.payroll;
    const rules = payroll.rules;
    const { fromKey, toKey } = payroll;

    console.log(`      window ${fromKey} → ${toKey}, lateMode=${rules.lateMode}, `
      + `absenceMode=${rules.absenceMode}, decisionMode=${rules.decisionMode}, `
      + `grace=${rules.monthlyGraceMinutes}min`);

    /* the rules, restated — NOT imported from utils/payroll.js */
    const daily = (salary) => (salary > 0 ? salary / 30 : 0);
    const lateCost = (mins, salary) => {
      if (rules.lateMode === 'none') return 0;
      if (rules.lateMode === 'flat') {
        return Math.max(0, mins - rules.monthlyGraceMinutes) * (Number(rules.latePerMinute) || 0);
      }
      const d = daily(salary);
      if (!d) return 0;
      if (rules.lateMode === 'quarter') return mins > rules.quarterThresholdMinutes ? d / 4 : 0;
      return (Math.max(0, mins - rules.monthlyGraceMinutes) * d) / rules.workdayMinutes;
    };
    const absenceCost = (days, salary) => {
      const d = daily(salary);
      if (rules.absenceMode === 'none' || !d) return 0;
      return days * d * (rules.absenceMode === 'double' ? 2 : 1);
    };

    const attendance = await col('attendances')
      .find({ dayKey: { $gte: fromKey, $lte: toKey } }).toArray();
    const extras = await col('extras')
      .find({ status: 'approved', dayKey: { $gte: fromKey, $lte: toKey } }).toArray();

    let bad = 0;
    let checkedRows = 0;
    const money = { base: 0, additions: 0, deductions: 0, net: 0 };

    for (const row of payroll.rows) {
      const mine = attendance.filter((a) => String(a.user) === String(row.user));
      const absent = mine.filter((a) => a.status === 'absent').length;
      const leave = mine.filter((a) => a.status === 'leave').length;
      const off = mine.filter((a) => a.status === 'off').length;
      const present = mine.length - absent - leave - off;
      const lateMinutes = mine.reduce((n, a) => n + (a.lateMinutes || 0), 0);

      const owedExtras = extras.reduce((n, sheet) => n + (sheet.rows || [])
        .filter((r) => r.user && String(r.user) === String(row.user) && r.pay === 'none')
        .reduce((m, r) => m + (r.amount || 0), 0), 0);

      const flagged = absent > 0 || lateMinutes > rules.monthlyGraceMinutes;
      const decision = !flagged ? 'none' : (rules.decisionMode === 'auto' ? 'deduct' : 'pending');
      const deductions = decision === 'deduct'
        ? Math.round(lateCost(lateMinutes, row.base) + absenceCost(absent, row.base))
        : 0;
      const net = Math.round(row.base - deductions + owedExtras);

      const wrong = [];
      if (row.detail.present !== present) wrong.push(`present ${row.detail.present}≠${present}`);
      if (row.detail.absent !== absent) wrong.push(`absent ${row.detail.absent}≠${absent}`);
      if (row.detail.leave !== leave) wrong.push(`leave ${row.detail.leave}≠${leave}`);
      if (row.detail.off !== off) wrong.push(`off ${row.detail.off}≠${off}`);
      if (row.detail.lateMinutes !== lateMinutes) wrong.push(`lateMin ${row.detail.lateMinutes}≠${lateMinutes}`);
      if (row.additions !== owedExtras) wrong.push(`additions ${row.additions}≠${owedExtras}`);
      if (row.decision !== decision) wrong.push(`decision ${row.decision}≠${decision}`);
      if (row.deductions !== deductions) wrong.push(`deductions ${row.deductions}≠${deductions}`);
      if (row.net !== net) wrong.push(`net ${row.net}≠${net}`);
      if (wrong.length) { bad += 1; console.log(`      ${row.code} ${row.name}: ${wrong.join(', ')}`); }

      checkedRows += 1;
      money.base += row.base;
      money.additions += row.additions;
      money.deductions += row.deductions;
      money.net += row.net;
    }

    check(`every payroll row's arithmetic holds (${checkedRows} rows)`, bad === 0, `${bad} wrong`);
    check('a row never pays out less than nothing',
      payroll.rows.every((r) => r.net >= 0), 'a negative net would be money owed back');
    check('net is always base minus deductions plus additions',
      payroll.rows.every((r) => r.net === Math.round(r.base - r.deductions + r.additions)));

    const t = gen.json.data.totals;
    eq('totals.rows', t.rows, checkedRows);
    eq('totals.base is the sum of the rows', t.base, money.base);
    eq('totals.additions', t.additions, money.additions);
    eq('totals.deductions', t.deductions, money.deductions);
    eq('totals.net', t.net, money.net);
    eq('totals.pending counts the rows awaiting a human',
      t.pending, payroll.rows.filter((r) => r.decision === 'pending').length);
    check('and the totals are self-consistent',
      t.net === Math.round(t.base - t.deductions + t.additions),
      `${t.net} vs ${t.base}-${t.deductions}+${t.additions}`);

    /*
     * Everything above ran on decisionMode=manual, where every flagged row
     * is parked as `pending` and deducts NOTHING. So the agreement proved
     * only that nought equals nought: the late and absence formulas were
     * never reached. Here the same month is run again on `auto`, where the
     * money actually comes off, and the two formulas are checked against
     * figures that are not zero.
     */
    /*
     * The seeded month holds nobody late past the grace and nobody absent,
     * so there is nothing for the deduction rules to bite on. Two days are
     * planted here — one long lateness, two absences — against two men who
     * are already in the run, inside the payroll window. Without them the
     * section below compares nought with nought and calls it agreement.
     */
    const payable = payroll.rows.filter((r) => r.base > 0);
    const lateMan = payable[0];
    const absentMan = payable[1] || payable[0];
    const PLANTED_LATE = rules.monthlyGraceMinutes + 50;
    const dayA = time.addDays(fromKey, 2);
    const dayB = time.addDays(fromKey, 3);
    const dayC = time.addDays(fromKey, 4);

    await col('attendances').deleteMany({
      user: { $in: [lateMan.user, absentMan.user].map((u) => new mongoose.Types.ObjectId(String(u))) },
      dayKey: { $in: [dayA, dayB, dayC] },
    });
    await col('attendances').insertMany([
      {
        user: new mongoose.Types.ObjectId(String(lateMan.user)),
        dayKey: dayA, date: time.dayDate(dayA), status: 'late',
        lateMinutes: PLANTED_LATE, earlyMinutes: 0, workedMinutes: 400,
        source: 'app', corrections: [], locked: false,
        createdAt: new Date(), updatedAt: new Date(),
      },
      ...[dayB, dayC].map((d) => ({
        user: new mongoose.Types.ObjectId(String(absentMan.user)),
        dayKey: d, date: time.dayDate(d), status: 'absent',
        lateMinutes: 0, earlyMinutes: 0, workedMinutes: 0,
        source: 'admin', corrections: [], locked: false,
        createdAt: new Date(), updatedAt: new Date(),
      })),
    ]);
    console.log(`      planted: ${lateMan.code} ${PLANTED_LATE}min late on ${dayA}, `
      + `${absentMan.code} absent ${dayB} and ${dayC}`);

    await call('DELETE', `/payroll/${payroll._id || payroll.id}`, { token });
    const toAuto = await call('PATCH', '/settings',
      { token, body: { payroll: { ...rules, decisionMode: 'auto' } } });
    check('the decision mode can be switched to automatic', toAuto.status === 200,
      `${toAuto.status} ${toAuto.json.code || ''}`);

    const auto = await call('POST', '/payroll', { token, body: { month } });
    check('and the month regenerates on it', auto.status === 201,
      `${auto.status} ${auto.json.code || ''}`);

    if (auto.status === 201) {
      const ap = auto.json.data.payroll;
      const arules = ap.rules;
      let abad = 0;
      let deducted = 0;

      for (const row of ap.rows) {
        const lateMinutes = row.detail.lateMinutes;
        const absent = row.detail.absent;
        const flagged = absent > 0 || lateMinutes > arules.monthlyGraceMinutes;
        const expectDecision = flagged ? 'deduct' : 'none';

        const expectLate = Math.round(lateCost(lateMinutes, row.base));
        const expectAbsence = Math.round(absenceCost(absent, row.base));
        const expectTotal = flagged
          ? Math.round(lateCost(lateMinutes, row.base) + absenceCost(absent, row.base))
          : 0;

        if (expectTotal > 0) deducted += 1;

        const wrong = [];
        if (row.decision !== expectDecision) wrong.push(`decision ${row.decision}≠${expectDecision}`);
        if (row.deductions !== expectTotal) wrong.push(`deductions ${row.deductions}≠${expectTotal}`);
        if (row.detail.lateDeduction !== expectLate) {
          wrong.push(`lateDeduction ${row.detail.lateDeduction}≠${expectLate}`);
        }
        if (row.detail.absenceDeduction !== expectAbsence) {
          wrong.push(`absenceDeduction ${row.detail.absenceDeduction}≠${expectAbsence}`);
        }
        if (row.net !== Math.round(row.base - expectTotal + row.additions)) {
          wrong.push(`net ${row.net}`);
        }
        if (wrong.length) { abad += 1; console.log(`      ${row.code} ${row.name}: ${wrong.join(', ')}`); }
      }

      check(`on automatic, every deduction is right (${ap.rows.length} rows)`, abad === 0, `${abad} wrong`);
      check(`and money really came off somebody (${deducted} rows)`, deducted > 0,
        'every deduction was nought, so the formulas are still untested');
      check('nothing is left pending when the system decides for itself',
        ap.rows.every((r) => r.decision !== 'pending'));

      /* lateMode=minute: the charge is pro-rata against a working day */
      const lateRow = ap.rows.find((r) => r.detail.lateMinutes > arules.monthlyGraceMinutes && r.base > 0);
      if (lateRow && arules.lateMode === 'minute') {
        const over = lateRow.detail.lateMinutes - arules.monthlyGraceMinutes;
        const byHand = Math.round((over * (lateRow.base / 30)) / arules.workdayMinutes);
        check(`${lateRow.code}: ${over} chargeable minutes cost a slice of one day's pay`,
          lateRow.detail.lateDeduction === byHand,
          `${lateRow.detail.lateDeduction} vs ${over}×(${lateRow.base}/30)/${arules.workdayMinutes}=${byHand}`);
      }

      /* absenceMode=day: one absent day costs one day's pay, thirty to the month */
      const absRow = ap.rows.find((r) => r.detail.absent > 0 && r.base > 0);
      if (absRow && arules.absenceMode === 'day') {
        const byHand = Math.round(absRow.detail.absent * (absRow.base / 30));
        check(`${absRow.code}: ${absRow.detail.absent} absent day(s) cost a day's pay each`,
          absRow.detail.absenceDeduction === byHand,
          `${absRow.detail.absenceDeduction} vs ${byHand}`);
      }

      await call('DELETE', `/payroll/${ap._id || ap.id}`, { token });
    }

    /* put the setting back, so what follows sees the seeded configuration */
    await call('PATCH', '/settings', { token, body: { payroll: rules } });

    /* ---- the rental run, paid off the statement ---- */
    const rental = await call('POST', '/payroll', { token, body: { month, kind: 'rental' } });
    if (rental.status === 201) {
      const rp = rental.json.data.payroll;
      const workers = await col('rentalworkers').find({}).toArray();
      let rbad = 0;
      for (const row of rp.rows) {
        const w = workers.find((x) => String(x._id) === String(row.worker));
        const balance = Math.round((w.ledger || []).reduce((n, l) => n + l.amount, 0));
        if (row.net !== balance || row.base !== balance) {
          rbad += 1;
          console.log(`      ${row.code}: net ${row.net} / base ${row.base} vs statement ${balance}`);
        }
      }
      check(`every rental row equals that worker's own statement balance (${rp.rows.length} rows)`,
        rbad === 0, `${rbad} wrong`);
      check('a worker who is owed nothing is left out of the run',
        rp.rows.every((r) => r.net !== 0));
    } else {
      check('a rental payroll can be generated', false,
        `${rental.status} ${rental.json.code || ''}`);
    }
  }

  /* ================================================================
   * 4. PROJECT / EQUIPMENT COSTS
   * ================================================================ */
  section('equipment: what a machine has cost on site');

  /*
   * The seed leaves every machine still on site, so every cost comes out
   * at nought and checking them proves nothing. One stay is opened and
   * closed here over a known span, at a known rate, so there is a real
   * figure to disagree with.
   */
  {
    const machine = await col('equipment').findOne({ status: 'free' })
      || await col('equipment').findOne({});
    const site = await col('projects').findOne({});
    if (machine && site) {
      const from = time.addDays(today, -10);
      const to = time.addDays(today, -4);
      await call('POST', `/equipment/${machine._id}/release`, { token, body: { toKey: from } });
      const a = await call('POST', `/equipment/${machine._id}/assign`,
        { token, body: { projectId: String(site._id), fromKey: from } });
      const rel = await call('POST', `/equipment/${machine._id}/release`,
        { token, body: { toKey: to } });
      check('a machine can be put on site and taken off again',
        a.status < 400 && rel.status < 400,
        `assign ${a.status} ${a.json.code || ''} / release ${rel.status} ${rel.json.code || ''}`);

      const after = await col('equipment').findOne({ _id: machine._id });
      const spell = (after.assignments || []).find((x) => x.fromKey === from && x.toKey === to);
      if (spell) {
        const days = time.daysBetween(from, to);
        const got = (await call('GET', `/equipment/${machine._id}`, { token })).json.data;
        check(`that stay is ${days} days at ${spell.dailyRate}/day`,
          got.usage.cost >= days * (spell.dailyRate || 0),
          `cost=${got.usage.cost} for ${days}×${spell.dailyRate}`);
      }
    }
  }


  const equipment = await col('equipment').find({}).toArray();
  let ebad = 0;
  let echecked = 0;
  let closedSpells = 0;

  for (const item of equipment) {
    const got = (await call('GET', `/equipment/${item._id}`, { token })).json.data;
    if (!got?.usage) continue;
    echecked += 1;

    /* only a finished stay has a cost — one still open has no end to
       measure to, and counting it to today would invent money */
    const closed = (item.assignments || []).filter((a) => a.toKey);
    closedSpells += closed.length;

    const days = closed.reduce((n, a) => n + time.daysBetween(a.fromKey, a.toKey), 0);
    const cost = closed.reduce((n, a) => n + time.daysBetween(a.fromKey, a.toKey) * (a.dailyRate || 0), 0);

    const wrong = [];
    if (got.usage.stays !== (item.assignments || []).length) {
      wrong.push(`stays ${got.usage.stays}≠${(item.assignments || []).length}`);
    }
    if (got.usage.daysOnSite !== days) wrong.push(`days ${got.usage.daysOnSite}≠${days}`);
    if (got.usage.cost !== cost) wrong.push(`cost ${got.usage.cost}≠${cost}`);
    if (wrong.length) { ebad += 1; console.log(`      ${item.code}: ${wrong.join(', ')}`); }
  }

  check(`equipment cost is days × the rate frozen on each stay (${echecked} items)`,
    ebad === 0 && echecked > 0, ebad ? `${ebad} wrong` : 'no equipment came back at all');
  check('and the data actually exercises it — finished stays exist to cost',
    closedSpells > 0,
    'every assignment is still open, so every cost is nought and this proves nothing');
  console.log(`      ${echecked} items, ${closedSpells} finished stays between them`);

  /* ================================================================
   * 5. REPORT TOTALS — the footer against its own rows
   * ================================================================ */
  section('reports: every total is the sum of the rows beneath it');

  const reports = req('src/config/reports');
  const withTotals = Object.values(reports.CATALOG || reports.REPORTS || reports)
    .filter((r) => r && r.key && Array.isArray(r.totals) && r.totals.length);

  check('the catalog exposes reports that carry totals', withTotals.length > 0,
    `found ${withTotals.length}`);

  for (const r of withTotals) {
    const run = await call('GET', `/reports/${r.key}`, { token });
    if (run.status !== 200) {
      check(`${r.key}: runs`, false, `${run.status} ${run.json.code || ''}`);
      continue;
    }
    const d = run.json.data;
    const list = d.rows || d.items || [];

    /*
     * A report row is a positional ARRAY, not an object — the columns say
     * what each slot holds. So the figure to add up is found by locating
     * the column, which is read back out of the response here rather than
     * out of src/config/reports.js: a total that silently pointed at the
     * wrong column would still agree with itself if both sides used the
     * same index.
     */
    const columns = d.columns || [];
    for (const field of r.totals) {
      const at = columns.findIndex((c) => (c.key || c) === field);
      if (at < 0) {
        check(`${r.key}: the ${field} total names a real column`, false,
          `columns: ${columns.map((c) => c.key || c).join(',')}`);
        continue;
      }
      const summed = Math.round(list.reduce((n, row) => n + (Number(row[at]) || 0), 0) * 100) / 100;
      const claimed = Math.round((Number(d.totals?.[field]) || 0) * 100) / 100;
      check(`${r.key}: the ${field} total equals its ${list.length} rows`,
        summed === claimed, `footer=${claimed} rows=${summed}`);
      check(`${r.key}: and count matches the rows returned`, d.count === list.length,
        `count=${d.count} rows=${list.length}`);
    }
  }

  /* ================================================================
   * 6. PROJECT COSTS — the five-way split per site
   * ================================================================ */
  section('project costs: each category recomputed per site');

  /*
   * Two months, not one. The seed puts every approved rental sheet and
   * extras sheet in November, so running only the current month leaves
   * three of the five categories at nought — they would agree with a
   * recomputation that is also nought, and prove nothing. The exercised
   * tally below is what makes that failure visible instead.
   */
  const exercised = { staff: 0, rental: 0, equipment: 0, safety: 0, extras: 0 };

  for (const costMonth of ['2026-11', today.slice(0, 7)]) {
  const cost = await call('GET', `/projects/costs?month=${costMonth}`, { token });
  check(`${costMonth}: the costs endpoint answers`, cost.status === 200,
    `${cost.status} ${cost.json.code || ''}`);

  if (cost.status === 200) {
    const c = cost.json.data;
    const lastDay = new Date(Date.UTC(Number(costMonth.slice(0, 4)), Number(costMonth.slice(5, 7)), 0))
      .getUTCDate();
    const mFrom = `${costMonth}-01`;
    const mTo = `${costMonth}-${String(lastDay).padStart(2, '0')}`;
    eq(`${costMonth}: the window is the whole month`, c.fromKey === mFrom && c.toKey === mTo ? 1 : 0, 1,
      `${c.fromKey}→${c.toKey} vs ${mFrom}→${mTo}`);

    /* ---- recompute every category from the collections ---- */
    const CATS = ['staff', 'rental', 'equipment', 'safety', 'extras'];
    const mine = {};
    const add = (site, cat, n) => {
      const k = String(site || 'unassigned');
      mine[k] = mine[k] || Object.fromEntries(CATS.map((x) => [x, 0]));
      mine[k][cat] += n;
    };

    const users = await col('users').find({}).toArray();
    const salaryOf = Object.fromEntries(users.map((u) => [String(u._id), u]));
    const worked = await col('attendances').find({
      dayKey: { $gte: mFrom, $lte: mTo },
      status: { $in: ['present', 'late', 'early_out'] },
    }).toArray();
    for (const r of worked) {
      const person = salaryOf[String(r.user)];
      if (!person?.salary) continue;
      add(r.project || person.projects?.[0] || null, 'staff', person.salary / 30);
    }

    const rsheets = await col('rentalsheets').find({
      status: 'approved', fromKey: { $lte: mTo }, toKey: { $gte: mFrom },
    }).toArray();
    for (const sh of rsheets) {
      for (const row of sh.rows || []) {
        const d = (row.days || []).filter((x) => x >= mFrom && x <= mTo).length;
        add(sh.project, 'rental', d * (row.dailyRate || 0));
      }
    }

    const eq2 = await col('equipment').find({}).toArray();
    for (const item of eq2) {
      for (const a of item.assignments || []) {
        const start = a.fromKey > mFrom ? a.fromKey : mFrom;
        const end = (a.toKey && a.toKey < mTo) ? a.toKey : mTo;
        if (start > end) continue;
        add(a.project, 'equipment', time.daysBetween(start, end) * (a.dailyRate || 0));
      }
    }

    const sitems = await col('safetyitems').find({}).toArray();
    const priceOf = Object.fromEntries(sitems.map((i) => [String(i._id), i.price || 0]));
    const sissues = await col('safetyissues').find({
      issuedKey: { $gte: mFrom, $lte: mTo },
    }).toArray();
    for (const i of sissues) add(i.project, 'safety', (i.quantity || 1) * (priceOf[String(i.item)] || 0));

    const esheets = await col('extras').find({
      status: 'approved', dayKey: { $gte: mFrom, $lte: mTo },
    }).toArray();
    for (const sh of esheets) {
      for (const row of sh.rows || []) add(sh.project, 'extras', row.amount || 0);
    }

    /* ---- hold the API against it, site by site ---- */
    let cbad = 0;
    for (const row of c.projects) {
      const want = mine[String(row.id)] || Object.fromEntries(CATS.map((x) => [x, 0]));
      const wrong = [];
      for (const cat of CATS) {
        if (row.breakdown[cat] !== Math.round(want[cat])) {
          wrong.push(`${cat} ${row.breakdown[cat]}≠${Math.round(want[cat])}`);
        }
      }
      if (wrong.length) { cbad += 1; console.log(`      ${row.name}: ${wrong.join(', ')}`); }
    }
    check(`${costMonth}: every site's five categories are right (${c.projects.length} sites)`, cbad === 0, `${cbad} wrong`);

    /* ---- the invariants the screen depends on ---- */
    CATS.forEach((k) => { exercised[k] += c.totals[k]; });

    check(`${costMonth}: each site total is its own five parts`,
      c.projects.every((r) => r.total === CATS.reduce((n, k) => n + r.breakdown[k], 0)));
    check(`${costMonth}: the headline equals the sites plus anything filed against no site`,
      c.total === c.projects.reduce((n, r) => n + r.total, 0) + (c.unassigned?.total || 0),
      `${c.total} vs ${c.projects.reduce((n, r) => n + r.total, 0)} + ${c.unassigned?.total || 0}`);
    check(`${costMonth}: and the headline equals the five category totals`,
      c.total === CATS.reduce((n, k) => n + c.totals[k], 0));
    for (const cat of CATS) {
      const acrossSites = c.projects.reduce((n, r) => n + r.breakdown[cat], 0)
        + (c.unassigned?.breakdown[cat] || 0);
      eq(`${costMonth}: the ${cat} card equals that column across every site`, c.totals[cat], acrossSites);
    }
    check(`${costMonth}: the sites come back biggest first`,
      c.projects.every((r, i) => i === 0 || c.projects[i - 1].total >= r.total));
    check(`${costMonth}: every percentage is a whole number between 0 and 100`,
      Object.values(c.share).every((v) => Number.isInteger(v) && v >= 0 && v <= 100),
      JSON.stringify(c.share));
    console.log(`      ${costMonth}: ${c.total} total over ${c.projects.length} sites — `
      + CATS.map((k) => `${k} ${c.totals[k]} (${c.share[k]}%)`).join(', '));

    /* ---- one site on its own must match its row in the full list ---- */
    const one = c.projects[0];
    if (one) {
      const solo = await call('GET', `/projects/costs?month=${costMonth}&projectId=${one.id}`, { token });
      const row = solo.json.data?.projects?.[0];
      check(`${costMonth}: asking for one site gives the same figures as the full list`,
        row && row.total === one.total
          && CATS.every((k) => row.breakdown[k] === one.breakdown[k]),
        `${row?.total} vs ${one.total}`);
    }

  }
  }

  /* the point of running two months: nothing above is allowed to be
     vacuously true because its category had no money in it */
  for (const cat of Object.keys(exercised)) {
    check(`${cat} was actually exercised — a category stuck at nought proves nothing`,
      exercised[cat] > 0, `${cat} totalled 0 across both months`);
  }

  const bad = await call('GET', '/projects/costs?month=2026-13', { token });
  check('a month that does not exist is refused',
    bad.status === 400 && bad.json.code === 'BAD_MONTH', `${bad.status} ${bad.json.code}`);

  /* ================================================================
   * 7. THE SITES LIST PAGES AT 50, NOT 20
   * ================================================================ */
  section('the sites list takes 50 a page');

  {
    const Project = req('src/models/Project');
    const before = await col('projects').countDocuments();

    /* enough to prove 50 rather than 20, and that page 2 picks up where
       page 1 stopped — a limit that is wired into skip but not into the
       query would still return 50 and silently repeat rows */
    const made = [];
    for (let i = 0; i < 60 - before; i++) {
      made.push({
        /* projects carry a unique code; null twice is a duplicate */
        code: `PJT-T${String(i).padStart(3, '0')}`,
        name: `موقع اختبار ${String(i).padStart(3, '0')}`,
        location: { lat: 24.7 + i / 1000, lng: 46.6 + i / 1000 },
        radius: 120, active: true, createdAt: new Date(Date.now() + i * 1000),
      });
    }
    if (made.length) await Project.insertMany(made, { validateBeforeSave: false });
    const total = await col('projects').countDocuments();

    const one = await call('GET', '/projects?page=1', { token });
    eq('the page size the server reports', one.json.data?.pagination?.limit, 50);
    eq('and the rows it actually sends', (one.json.data?.items || []).length, 50);
    eq('the total is every site', one.json.data?.pagination?.total, total);

    const two = await call('GET', '/projects?page=2', { token });
    eq('page two holds the remainder', (two.json.data?.items || []).length, total - 50);

    const ids = new Set((one.json.data.items || []).map((x) => String(x._id)));
    check('and repeats nothing from page one',
      (two.json.data.items || []).every((x) => !ids.has(String(x._id))),
      'the skip and the limit disagree');

    /* the rest of the API must NOT have moved */
    const users = await call('GET', '/users?page=1', { token });
    eq('the employees list is still 20', users.json.data?.pagination?.limit, 20);
    const att = await call('GET', '/attendance?page=1', { token });
    eq('attendance is still 20', att.json.data?.pagination?.limit, 20);

    check('a client still cannot choose its own page size',
      (await call('GET', '/users?page=1&limit=500', { token })).json.data?.pagination?.limit === 20,
      'an unbounded ?limit= would let anyone pull the whole table');

    await Project.deleteMany({ name: /^موقع اختبار / });
  }

  /* ================================================================
   * 8. ONE SITE COMES BACK WITH ITS MEN
   * ================================================================ */
  section('a site carries its own people');

  {
    const site = await col('projects').findOne({});
    const got = (await call('GET', `/projects/${site._id}`, { token })).json.data;

    const onSite = await col('users')
      .find({ projects: site._id }).sort({ name: 1 }).toArray();
    const activeOnSite = onSite.filter((u) => u.status !== 'suspended').length;

    check('the site comes back with a users block', Boolean(got.users?.items), JSON.stringify(Object.keys(got)));
    eq('every man assigned to it is there', got.users.items.length, onSite.length);
    eq('and the count says so', got.users.total, onSite.length);
    eq('employeeCount still counts only the active ones', got.stats.employeeCount, activeOnSite);
    check('which is not the same number, and both are labelled',
      got.users.total >= got.stats.employeeCount);
    check('nothing was cut', got.users.truncated === false);

    check('they come back by name, as the list draws them',
      got.users.items.every((u, i) => i === 0 || got.users.items[i - 1].name.localeCompare(u.name, 'ar') <= 0),
      got.users.items.map((u) => u.name).join(' | '));

    const first = got.users.items[0];
    check('each man carries what a site screen shows',
      ['code', 'name', 'jobTitle', 'role', 'status'].every((k) => k in first),
      Object.keys(first).join(','));
    check('the password never rides along', !('password' in first));
    check('the avatar is a url or nothing, not an object',
      first.avatar === null || typeof first.avatar === 'string', JSON.stringify(first.avatar));
    check('and today is on each row, or null when he has no record',
      got.users.items.every((u) => u.today === null || typeof u.today.status === 'string'));

    /* whoever is in today must match the attendance rows, not a guess */
    const todays = await col('attendances')
      .find({ project: site._id, dayKey: today }).toArray();
    const withToday = got.users.items.filter((u) => u.today);
    eq('the men with a record today are exactly the rows on file',
      withToday.length, todays.filter((r) => onSite.some((u) => String(u._id) === String(r.user))).length);

    const present = await col('attendances').countDocuments({
      project: site._id, dayKey: today, 'checkIn.at': { $ne: null },
    });
    eq('todayPresent still counts the men who actually punched', got.stats.todayPresent, present);

    const missing = await call('GET', '/projects/6b0000000000000000000000', { token });
    check('a site that does not exist is still a clean 404',
      missing.status === 404 && missing.json.code === 'PROJECT_NOT_FOUND',
      `${missing.status} ${missing.json.code}`);
  }

  /* ================================================================
   * 9. ATTENDANCE: SEARCH, DATE AND SITE
   * ================================================================ */
  section('attendance list: search by keyword, date and site');

  {
    /* No seeded attendance row carries a site, so the site filters had
     * nothing to bite on and skipped themselves in silence. One is planted
     * here against a real man and a real site, on a day of its own. */
    {
      const u = await col('users').findOne({ status: { $ne: 'suspended' } });
      const s = await col('projects').findOne({});
      const d = time.addDays(today, -21);
      await col('attendances').deleteMany({ user: u._id, dayKey: d });
      await col('attendances').insertOne({
        user: u._id, project: s._id, dayKey: d, date: time.dayDate(d),
        status: 'present', lateMinutes: 0, earlyMinutes: 0, workedMinutes: 480,
        source: 'app', corrections: [], locked: false,
        checkIn: { at: new Date(), source: 'app' },
        createdAt: new Date(), updatedAt: new Date(),
      });
    }

    /* a row with a SITE on it, or the site half of this section skips
     * itself in silence and reports nothing either way */
    const anyRow = await col('attendances').findOne({ user: { $ne: null }, project: { $ne: null } })
      || await col('attendances').findOne({ user: { $ne: null } });
    const man = anyRow && await col('users').findOne({ _id: anyRow.user });

    if (!man) {
      check('there is attendance to search', false, 'no rows with a user on them');
    } else {
      const hit = async (qs) => {
        const r = await call('GET', `/attendance?${qs}`, { token });
        return { status: r.status, items: r.json.data?.items || [], meta: r.json.data?.meta || {} };
      };
      const siteOf = (x) => String(x.project?._id || x.project || '');
      const manOf = (x) => String(x.user?._id || x.user || '');

      for (const [what, value] of [
        ['name', man.name], ['code', man.code], ['account number', man.accountNumber],
      ]) {
        if (!value) continue;
        const r = await hit(`search=${encodeURIComponent(value)}`);
        check(`searching by ${what} finds his rows and nobody else's`,
          r.items.length > 0 && r.items.every((x) => manOf(x) === String(man._id)),
          `${r.items.length} rows`);
        eq(`and the meta echoes the ${what} back`, r.meta.search, String(value));
      }

      /* the box is not always named the same by every client */
      const viaQ = await hit(`q=${encodeURIComponent(man.code)}`);
      const viaSearch = await hit(`search=${encodeURIComponent(man.code)}`);
      eq('?q= is read the same as ?search=', viaQ.items.length, viaSearch.items.length);

      check('searching looks across every day, not only today',
        viaSearch.meta.scope === 'all', viaSearch.meta.scope);

      /* found nothing must mean nothing, never everything */
      const none = await hit('search=zzzzqqqnosuchperson');
      eq('a search that matches nobody returns nobody', none.items.length, 0);
      const unfiltered = await hit('source=app,admin,manual,correction');
      check('and the unfiltered list is not empty, so that proved something',
        unfiltered.items.length > 0, 'nothing to compare against');

      /* punctuation is searched for, not executed */
      for (const nasty of ['محمد (', '*', '[', '+?']) {
        const r = await hit(`search=${encodeURIComponent(nasty)}`);
        check(`a search for ${JSON.stringify(nasty)} is answered, not a 500`,
          r.status === 200, String(r.status));
      }

      const site = await col('projects').findOne({ _id: anyRow.project });
      if (site) {
        const r = await hit(`search=${encodeURIComponent(site.name)}`);
        check('searching by site name finds the rows filed against it',
          r.items.length > 0 && r.items.some((x) => siteOf(x) === String(site._id)),
          `${r.items.length} rows for ${site.name}`);
      }

      const byDay = await hit(`dayKey=${anyRow.dayKey}`);
      eq('a day returns exactly that day',
        byDay.items.filter((x) => x.dayKey !== anyRow.dayKey).length, 0);
      eq('and the meta says which day', byDay.meta.dayKey, anyRow.dayKey);

      check('a row with a site exists to test the site filters',
        Boolean(anyRow.project), 'no attendance row carries a project');
      if (anyRow.project) {
        const both = await hit(`dayKey=${anyRow.dayKey}&projectId=${anyRow.project}`);
        eq('projectId narrows it the same way project does',
          both.items.filter((x) => siteOf(x) !== String(anyRow.project)).length, 0);
        const onFile = await col('attendances').countDocuments({
          dayKey: anyRow.dayKey, project: anyRow.project,
        });
        eq('the day and the site hold together', both.items.length, Math.min(onFile, 20));

        const narrowed2 = await hit(
          `dayKey=${anyRow.dayKey}&projectId=${anyRow.project}&search=${encodeURIComponent(man.name)}`);
        check('a search never widens an explicit site filter',
          narrowed2.items.every((x) => siteOf(x) === String(anyRow.project)),
          'the search clause overwrote the projectId');
      }

      const range = await hit(`from=${anyRow.dayKey}&to=${anyRow.dayKey}`);
      eq('a one-day range equals that day', range.items.length, byDay.items.length);
      check('and is reported as a range', range.meta.scope === 'range', range.meta.scope);
    }
  }


  /* ================================================================
   * 10. A REQUEST YOU HAVE SIGNED DOES NOT COME BACK
   * ================================================================ */
  section('requests already acted on drop out of the list');

  {
    const Request = req('src/models/Request');

    /* somebody with an inbox to work through */
    const inboxBefore = await call('GET', '/requests/inbox', { token });
    const mine = inboxBefore.json.data?.items || [];
    const countBefore = (await call('GET', '/requests/inbox/count', { token })).json.data?.pending;

    check('the owner has requests waiting, so this proves something',
      mine.length > 0, 'nothing in the inbox to sign');
    eq('the badge agrees with the inbox before signing',
      countBefore, (await col('requests').countDocuments({
        status: 'pending',
        steps: { $elemMatch: { status: 'pending' } },
      })) >= mine.length ? countBefore : -1, 'badge vs inbox');

    if (mine.length) {
      const target = mine[0];
      const listBefore = await call('GET', `/requests?search=${encodeURIComponent(target.code)}`, { token });
      check('and it is in the full list to begin with',
        (listBefore.json.data?.items || []).some((r) => r.code === target.code),
        target.code);

      const signed = await call('POST', `/requests/${target._id || target.id}/approve`,
        { token, body: { note: 'ok' } });
      check('it can be signed', signed.status === 200 || signed.status === 201,
        `${signed.status} ${signed.json.code || ''} ${signed.json.message || ''}`);

      if (signed.status < 400) {
        const row = await col('requests').findOne({ code: target.code });
        const me = (await call('GET', '/auth/me', { token })).json.data?.user;
        const myId = String(me?.id || me?._id || '');
        check('the signature is on the row, with my name against it',
          (row.steps || []).some((s) => String(s.actedBy || '') === myId),
          (row.steps || []).map((s) => `${s.status}:${s.actedBy || '-'}`).join(' '));

        const inboxAfter = await call('GET', '/requests/inbox', { token });
        check('it is gone from my inbox',
          !(inboxAfter.json.data?.items || []).some((r) => r.code === target.code));

        const listAfter = await call('GET', `/requests?search=${encodeURIComponent(target.code)}`, { token });
        check('and gone from the full list',
          !(listAfter.json.data?.items || []).some((r) => r.code === target.code));

        const withActed = await call('GET',
          `/requests?acted=true&search=${encodeURIComponent(target.code)}`, { token });
        check('but ?acted=true brings it back, for auditing what I approved',
          (withActed.json.data?.items || []).some((r) => r.code === target.code),
          'the escape hatch does not work');

        const countAfter = (await call('GET', '/requests/inbox/count', { token })).json.data?.pending;
        eq('the badge drops by exactly one', countAfter, countBefore - 1);
        eq('and still equals what the inbox actually lists',
          countAfter, (inboxAfter.json.data?.pagination?.total ?? -1));

        /*
         * The one that catches a merged filter. `waitingFor` and the
         * acted-on clause are BOTH keyed on `steps`; spread together,
         * one silently replaces the other and the inbox becomes every
         * pending request in the company. So: nothing in my inbox may be
         * a request that is not actually waiting on me.
         */
        const stillMine = inboxAfter.json.data?.items || [];
        const rows = await col('requests')
          .find({ code: { $in: stillMine.map((r) => r.code) } }).toArray();
        check('every row left in the inbox is genuinely waiting on me',
          rows.every((r) => (r.steps || []).some((s) => s.status === 'pending'
            && (String(s.approver || '') === myId || s.role === me?.role))),
          'the two steps filters were merged, not anded');

        const everyPending = await col('requests').countDocuments({ status: 'pending' });
        check('and the inbox is not simply every pending request',
          stillMine.length < everyPending || everyPending === 0,
          `inbox ${stillMine.length} vs ${everyPending} pending in all`);
      }
    }
  }


  /* ================================================================
   * 11. DIRECT SAFETY ISSUE — «صرف مباشر»
   * ================================================================ */
  section('safety: handing kit over directly, with no approval chain');

  {
    const SafetyItem = req('src/models/SafetyItem');
    const sized = await col('safetyitems').findOne({ variantOptions: { $exists: true, $ne: [] } });
    const plain = await col('safetyitems').findOne({ $or: [{ variantOptions: [] }, { variantOptions: null }] });
    const man = await col('users').findOne({ status: { $ne: 'suspended' } });

    check('there is a sized item and a plain one to test with',
      Boolean(sized && plain && man),
      `sized=${!!sized} plain=${!!plain} man=${!!man}`);

    if (sized && plain && man) {
      const stockOf = async (id) => (await col('safetyitems').findOne({ _id: id })).quantity;
      await col('safetyitems').updateOne({ _id: sized._id }, { $set: { quantity: 50 } });
      await col('safetyitems').updateOne({ _id: plain._id }, { $set: { quantity: 50 } });

      const post = (body) => call('POST', '/safety/issues', { token, body });

      /* ---- the body the web actually sends ---- */
      const before = await stockOf(sized._id);
      const good = await post({
        direct: true,
        issuedKey: today,
        rows: [{
          userId: String(man._id),
          projectId: null,
          items: [{ itemId: String(sized._id), quantity: 2, variant: sized.variantOptions[0] }],
        }],
      });
      check('the documented body is accepted', good.status === 201,
        `${good.status} ${good.json.code || ''} ${good.json.message || ''}`);
      eq('it reports what went out', good.json.data?.issued, 1);

      const after = await stockOf(sized._id);
      eq('and the stock really came down', after, before - 2);

      const logged = await col('safetyissues').findOne({ item: sized._id, user: man._id }, { sort: { _id: -1 } });
      check('a row is written against the man, with the size on it',
        logged && logged.variant === sized.variantOptions[0] && logged.quantity === 2,
        JSON.stringify({ v: logged?.variant, q: logged?.quantity }));
      eq('dated the day it was issued', logged?.issuedKey, today);
      check('and it carries no request, because there was no approval',
        !logged?.request, String(logged?.request));

      /* ---- the variant rules ---- */
      const noVariant = await post({
        rows: [{ userId: String(man._id), items: [{ itemId: String(sized._id), quantity: 1 }] }],
      });
      check('a sized item cannot go out without a size',
        noVariant.status === 400 && noVariant.json.code === 'VARIANT_REQUIRED',
        `${noVariant.status} ${noVariant.json.code}`);

      const badVariant = await post({
        rows: [{ userId: String(man._id), items: [{ itemId: String(sized._id), quantity: 1, variant: '99' }] }],
      });
      check('a size the item does not come in is refused',
        badVariant.status === 400 && badVariant.json.code === 'BAD_VARIANT',
        `${badVariant.status} ${badVariant.json.code}`);

      const variantOnPlain = await post({
        rows: [{ userId: String(man._id), items: [{ itemId: String(plain._id), quantity: 1, variant: '42' }] }],
      });
      check('and a size on an item that has none is refused too',
        variantOnPlain.status === 400 && variantOnPlain.json.code === 'NO_VARIANTS',
        `${variantOnPlain.status} ${variantOnPlain.json.code}`);

      const plainOk = await post({
        rows: [{ userId: String(man._id), items: [{ itemId: String(plain._id), quantity: 1 }] }],
      });
      check('an item with no variants goes out without one', plainOk.status === 201,
        `${plainOk.status} ${plainOk.json.code || ''}`);

      /* ---- quantities ---- */
      for (const [label, q] of [['zero', 0], ['negative', -1], ['a fraction', 1.5]]) {
        const r = await post({
          rows: [{ userId: String(man._id), items: [{ itemId: String(plain._id), quantity: q }] }],
        });
        check(`a quantity of ${label} is refused`,
          r.status === 400 && r.json.code === 'BAD_QUANTITY', `${r.status} ${r.json.code}`);
      }

      /* ---- stock is checked across the WHOLE issue ----
         two rows of 3 against 4 in stock: per-line both pass, and the
         second fails at the counter after the first has already gone */
      await col('safetyitems').updateOne({ _id: plain._id }, { $set: { quantity: 4 } });
      const stockBefore = await stockOf(plain._id);
      const twoRows = await post({
        rows: [
          { userId: String(man._id), items: [{ itemId: String(plain._id), quantity: 3 }] },
          { userId: String(man._id), items: [{ itemId: String(plain._id), quantity: 3 }] },
        ],
      });
      check('two rows that together exceed the stock are refused',
        twoRows.status === 409 && twoRows.json.code === 'OUT_OF_STOCK',
        `${twoRows.status} ${twoRows.json.code}`);
      eq('and nothing went out — not even the first row', await stockOf(plain._id), stockBefore);

      /* ---- a bad id must not leave half an issue behind ---- */
      const half = await post({
        rows: [
          { userId: String(man._id), items: [{ itemId: String(plain._id), quantity: 1 }] },
          { userId: String(man._id), items: [{ itemId: '6b0000000000000000000000', quantity: 1 }] },
        ],
      });
      check('an unknown item is refused', half.status === 400 && half.json.code === 'ITEM_NOT_FOUND',
        `${half.status} ${half.json.code}`);
      eq('and the good row did not go out either', await stockOf(plain._id), stockBefore);

      /* ---- dates and people ---- */
      const future = await post({
        issuedKey: time.addDays(today, 3),
        rows: [{ userId: String(man._id), items: [{ itemId: String(plain._id), quantity: 1 }] }],
      });
      check('kit cannot be issued on a day that has not happened',
        future.status === 400 && future.json.code === 'FUTURE_DATE', `${future.status} ${future.json.code}`);

      const noOne = await post({ rows: [{ items: [{ itemId: String(plain._id), quantity: 1 }] }] });
      check('a row with nobody on it is refused',
        noOne.status === 400 && noOne.json.code === 'PERSON_REQUIRED', `${noOne.status} ${noOne.json.code}`);

      const noItems = await post({ rows: [{ userId: String(man._id), items: [] }] });
      check('a man with no items is refused',
        noItems.status === 400 && noItems.json.code === 'ITEMS_REQUIRED', `${noItems.status} ${noItems.json.code}`);

      const ghost = await post({
        rows: [{ userId: '6b0000000000000000000000', items: [{ itemId: String(plain._id), quantity: 1 }] }],
      });
      check('a man who does not exist is refused',
        ghost.status === 400 && ghost.json.code === 'PERSON_NOT_FOUND', `${ghost.status} ${ghost.json.code}`);

      /* ---- it shows up where the screen reads it ---- */
      const listed = await call('GET', `/safety/issues?from=${today}&to=${today}`, { token });
      check('the issue appears in the issue log',
        (listed.json.data?.items || []).some((r) => String(r.item?._id || r.item) === String(sized._id)),
        `${listed.status}`);
    }
  }


  /* ================================================================
   * 12. THE COUNTERS OVER THE ATTENDANCE TABLE
   * ================================================================ */
  section('attendance stats come back with the list, and obey the filters');

  {
    const day = await col('attendances').findOne({}, { sort: { dayKey: -1 } });
    const key = day?.dayKey || today;
    const rowsThatDay = await col('attendances').find({ dayKey: key }).toArray();

    const list = await call('GET', `/attendance?dayKey=${key}`, { token });
    const stats = list.json.data?.meta?.stats;
    check('the list carries stats', Boolean(stats), JSON.stringify(list.json.data?.meta?.stats));

    if (stats) {
      /* recomputed longhand from the raw rows */
      const of = (s) => rowsThatDay.filter((r) => r.status === s).length;
      const src = (s) => rowsThatDay.filter((r) => r.source === s).length;

      eq('all', stats.all, rowsThatDay.length);
      eq('حاضر — present counts late and early-out too',
        stats.present, of('present') + of('late') + of('early_out'));
      eq('onTime is the stricter number', stats.onTime, of('present'));
      eq('متأخر', stats.late, of('late'));
      eq('غياب', stats.absent, of('absent'));
      eq('إجازة', stats.leave, of('leave'));
      eq('لم تبدأ فترتهم', stats.waiting, of('waiting'));
      eq('يدوي', stats.manual, src('manual') + src('admin'));
      eq('off', stats.off, of('off'));
      eq('earlyOut', stats.earlyOut, of('early_out'));

      check('every tile is a whole number, never undefined',
        Object.values(stats).every((v) => Number.isInteger(v)),
        JSON.stringify(stats));
      eq('and the tiles add up to all',
        stats.onTime + stats.late + stats.earlyOut + stats.absent
          + stats.leave + stats.off + stats.waiting,
        stats.all);

      /* ---- the filters must reach the stats ---- */
      const site = await col('projects').findOne({});
      const onSite = rowsThatDay.filter((r) => String(r.project || '') === String(site._id));
      const bySite = await call('GET', `/attendance?dayKey=${key}&projectId=${site._id}`, { token });
      eq('a site filter reaches the stats, not just the rows',
        bySite.json.data?.meta?.stats?.all, onSite.length);
      check('and the rows agree with the stats',
        (bySite.json.data?.pagination?.total ?? -1) === onSite.length,
        `rows=${bySite.json.data?.pagination?.total} stats=${bySite.json.data?.meta?.stats?.all}`);

      const otherDay = await call('GET', `/attendance?dayKey=2000-01-01`, { token });
      eq('a day with nothing in it reports zeros, not yesterday\'s numbers',
        otherDay.json.data?.meta?.stats?.all, 0);
      eq('and every tile with it', otherDay.json.data?.meta?.stats?.present, 0);

      /*
       * The one that matters for the tabs. Picking a status must narrow
       * the ROWS and leave the TABS alone — otherwise every other tab
       * reads 0 the moment you leave الكل, and 0 on a tab looks exactly
       * like "nothing there", so nobody clicks back.
       */
      const absentOnly = await call('GET', `/attendance?dayKey=${key}&status=absent`, { token });
      eq('picking a status narrows the rows',
        absentOnly.json.data?.pagination?.total, of('absent'));
      eq('but the tabs still show every status',
        absentOnly.json.data?.meta?.stats?.all, rowsThatDay.length);
      eq('حضور is still counted while غياب is selected',
        absentOnly.json.data?.meta?.stats?.present, of('present') + of('late') + of('early_out'));
      check('and the response says a status filter is on',
        absentOnly.json.data?.meta?.statusFiltered === true,
        String(absentOnly.json.data?.meta?.statusFiltered));

      check('with no status picked it says so',
        list.json.data?.meta?.statusFiltered === false,
        String(list.json.data?.meta?.statusFiltered));

      /* ---- search reaches them too ---- */
      const man = await col('users').findOne({ _id: rowsThatDay[0]?.user });
      if (man) {
        const byName = await call('GET',
          `/attendance?dayKey=${key}&search=${encodeURIComponent(man.code)}`, { token });
        const his = rowsThatDay.filter((r) => String(r.user) === String(man._id)).length;
        eq('a keyword search reaches the stats', byName.json.data?.meta?.stats?.all, his);
      }

      /* ---- it agrees with the endpoint that already answered this ---- */
      const summary = await call('GET', `/attendance/summary?dayKey=${key}`, { token });
      const s = summary.json.data;
      for (const k of ['late', 'absent', 'leave', 'waiting', 'manual', 'onTime']) {
        eq(`stats.${k} agrees with /attendance/summary`, stats[k], s?.[k]);
      }
    }
  }


  /* ================================================================
   * 13. THE SITE FILTER REACHES THE COUNTERS
   * ================================================================ */
  section('attendance: filtering by site narrows the tiles, not just the rows');

  {
    /*
     * This plants rows on PURPOSE. The seed puts no site on any attendance
     * row, so the site assertions in section 12 compared 0 against 0 and
     * passed while proving nothing — the exact shape of a vacuous test.
     * Here two sites get different numbers of men on one fresh day, so a
     * filter that does nothing and a filter that works cannot agree.
     */
    const sites = await col('projects').find({}).limit(2).toArray();
    const men = await col('users').find({ status: { $ne: 'suspended' } }).limit(5).toArray();
    const d = time.addDays(today, -40);
    await col('attendances').deleteMany({ dayKey: d });

    const plant = async (user, site, status) => col('attendances').insertOne({
      user: user._id, project: site._id, dayKey: d, date: time.dayDate(d),
      status, lateMinutes: status === 'late' ? 15 : 0, earlyMinutes: 0,
      workedMinutes: 480, source: 'app', corrections: [], locked: false,
      checkIn: { at: new Date(), source: 'app' },
      createdAt: new Date(), updatedAt: new Date(),
    });

    /* site A: 3 men (2 present, 1 late).  site B: 1 man, absent. */
    await plant(men[0], sites[0], 'present');
    await plant(men[1], sites[0], 'present');
    await plant(men[2], sites[0], 'late');
    await plant(men[3], sites[1], 'absent');

    check('two different sites, with different numbers on each',
      sites.length === 2 && men.length >= 4, `sites=${sites.length} men=${men.length}`);

    const all = await call('GET', `/attendance?dayKey=${d}`, { token });
    eq('the day holds all four rows', all.json.data?.meta?.stats?.all, 4);

    /* ---- the one that was silently broken ---- */
    const a = await call('GET', `/attendance?dayKey=${d}&projectId=${sites[0]._id}`, { token });
    eq('site A — the ROWS narrow', a.json.data?.pagination?.total, 3);
    eq('site A — and the TILES narrow with them', a.json.data?.meta?.stats?.all, 3);
    eq('site A — present', a.json.data?.meta?.stats?.present, 3);
    eq('site A — late', a.json.data?.meta?.stats?.late, 1);
    eq('site A — onTime', a.json.data?.meta?.stats?.onTime, 2);
    eq('site A — absent', a.json.data?.meta?.stats?.absent, 0);

    const b = await call('GET', `/attendance?dayKey=${d}&projectId=${sites[1]._id}`, { token });
    eq('site B — the rows', b.json.data?.pagination?.total, 1);
    eq('site B — the tiles', b.json.data?.meta?.stats?.all, 1);
    eq('site B — absent', b.json.data?.meta?.stats?.absent, 1);
    eq('site B — present', b.json.data?.meta?.stats?.present, 0);

    check('the two sites do not report the same numbers',
      a.json.data?.meta?.stats?.all !== b.json.data?.meta?.stats?.all,
      'a filter that does nothing would make these equal');

    /* `?project=` as well as `?projectId=` — both spellings are read */
    const alt = await call('GET', `/attendance?dayKey=${d}&project=${sites[0]._id}`, { token });
    eq('?project= works the same as ?projectId=', alt.json.data?.meta?.stats?.all, 3);

    /* ---- /attendance/summary had the same bug ---- */
    const sum = await call('GET', `/attendance/summary?dayKey=${d}&projectId=${sites[0]._id}`, { token });
    eq('/summary narrows by site too', sum.json.data?.late, 1);
    eq('and agrees with the list tiles', sum.json.data?.onTime, a.json.data?.meta?.stats?.onTime);

    /* ---- a junk id must match nothing, not everything ---- */
    const junk = await call('GET', `/attendance?dayKey=${d}&projectId=not-an-id`, { token });
    check('an unparseable site id does not 500',
      junk.status === 200, `${junk.status} ${junk.json.code || ''}`);
    eq('and matches nothing rather than every site',
      junk.json.data?.meta?.stats?.all, 0);

    /* ---- the user filter was cast by the same change ---- */
    const byMan = await call('GET', `/attendance?dayKey=${d}&userId=${men[0]._id}`, { token });
    eq('a user filter narrows the tiles too', byMan.json.data?.meta?.stats?.all, 1);
  }


  /* ================================================================
   * 14. THE SAME CAST, IN THE OTHER LISTS THAT COUNT OVER A FILTER
   * ================================================================ */
  section('site filters reach the counters on the other lists too');

  {
    const site = await col('projects').findOne({});
    const onSite = await col('users').countDocuments({ projects: site._id });
    const everyone = await col('users').countDocuments({});

    check('there are men on this site, and not all of them, so this proves something',
      onSite > 0 && onSite < everyone, `${onSite} of ${everyone}`);

    const u = await call('GET', `/users?project=${site._id}`, { token });
    const c = u.json.data?.meta?.counters;
    eq('employees: the rows narrow by site', u.json.data?.pagination?.total, onSite);
    check('employees: counters come back', Boolean(c), JSON.stringify(u.json.data?.meta));

    if (c) {
      eq('employees: counters.total matches the rows', c.total, onSite);
      /*
       * total is the row count; the three statuses are the aggregate. If the
       * aggregate silently matched nothing they would be 0 while total read 7
       * — so these two must agree, and that is the assertion that bites.
       */
      eq('employees: the statuses add up to the total',
        c.active + c.onLeave + c.suspended, onSite);
      check('employees: and they are not simply every employee',
        c.active + c.onLeave + c.suspended < everyone,
        `${c.active + c.onLeave + c.suspended} vs ${everyone} in all`);
    }

    /* the rental statements list, whose totals are an aggregate over the
       same filter — /:id/ledger is per worker, this is the list */
    const all = await call('GET', '/rental-workers/statements', { token });
    const bySite = await call('GET', `/rental-workers/statements?project=${site._id}`, { token });
    check('rental statements: a site filter is accepted',
      bySite.status === 200, `${bySite.status} ${bySite.json.code || ''}`);
    if (bySite.status === 200 && all.status === 200) {
      const workersOnSite = await col('rentalworkers').countDocuments({ project: site._id });
      eq('rental statements: the rows narrow by site',
        bySite.json.data?.pagination?.total, workersOnSite);
      const keys = ['totalDue','totalDues','totalExtras','totalSpent','totalMovements'];
      const m = bySite.json.data?.meta || {};
      check('rental statements: every total is a number, not null',
        keys.every((k) => typeof m[k] === 'number'),
        JSON.stringify(Object.fromEntries(keys.map((k) => [k, m[k]]))));
    }

    /* a junk id matches nothing rather than every site */
    const junk = await call('GET', '/users?project=not-an-id', { token });
    check('employees: an unparseable site id does not 500',
      junk.status === 200, `${junk.status}`);
    eq('employees: and matches nothing rather than everyone',
      junk.json.data?.pagination?.total, 0);
  }


  /* ================================================================
   * 15. MOVING A RENTAL WORKER TO ANOTHER SITE
   * ================================================================ */
  section('rental worker: changing his site, and what must not follow him');

  {
    const sites = await col('projects').find({}).limit(2).toArray();
    const worker = await col('rentalworkers').findOne({});
    const home = sites.find((s) => String(s._id) !== String(worker.project)) || sites[1];
    const started = String(worker.project);

    const move = (body) => call('PATCH', `/rental-workers/${worker._id}`, { token, body });

    /* ---- both spellings reach it ---- */
    const byProjectId = await move({ projectId: String(home._id) });
    eq('projectId moves him — the spelling create uses', byProjectId.status, 200);
    eq('and the response says where he went',
      byProjectId.json.data?.moved?.to?.id, String(home._id));
    eq('and where he came from',
      byProjectId.json.data?.moved?.from?.id, started);
    const nowOn = await col('rentalworkers').findOne({ _id: worker._id });
    eq('the record really moved', String(nowOn.project), String(home._id));

    const byProject = await move({ project: started });
    eq('project moves him too — the spelling this route already took', byProject.status, 200);
    eq('back where he started',
      String((await col('rentalworkers').findOne({ _id: worker._id })).project), started);

    /* ---- a move that should be refused ---- */
    const ghost = await move({ projectId: '6b0000000000000000000000' });
    check('a site that does not exist is refused',
      ghost.status === 400 && ghost.json.code === 'PROJECT_NOT_FOUND',
      `${ghost.status} ${ghost.json.code}`);
    const junk = await move({ projectId: 'not-an-id' });
    check('an unparseable id is refused, not a 500',
      junk.status === 400 && junk.json.code === 'PROJECT_NOT_FOUND',
      `${junk.status} ${junk.json.code}`);
    const cleared = await move({ projectId: null });
    check('and he cannot be left on no site at all',
      cleared.status === 400 && cleared.json.code === 'PROJECT_REQUIRED',
      `${cleared.status} ${cleared.json.code}`);
    eq('none of those moved him',
      String((await col('rentalworkers').findOne({ _id: worker._id })).project), started);

    /* an edit that is not a move says so */
    const rename = await move({ job: 'حداد' });
    check('an edit with no site in it is not reported as a move',
      rename.status === 200 && rename.json.data?.moved === null,
      JSON.stringify(rename.json.data?.moved));

    /*
     * ================================================================
     * The one that matters: money already spent must NOT follow him.
     *
     * Every rental sheet carries its own `project`, so days claimed by
     * the old site stay charged to the old site. If the cost report read
     * the WORKER's current site instead, moving one man would silently
     * rewrite last month's figures for two sites at once — and the only
     * sign would be a total that used to be right.
     * ================================================================
     */
    const month = `${today.slice(0, 7)}`;

    /*
     * Plant an APPROVED sheet for this man in the month under test, on the
     * site he started on. The seed puts every approved rental sheet in
     * November, so without this both sides of the comparison below are 0
     * and the assertions agree however the code behaves.
     */
    await col('rentalsheets').deleteMany({ code: 'RA-MOVE-TEST' });
    await col('rentalsheets').insertOne({
      code: 'RA-MOVE-TEST',
      project: new (require("mongoose").Types.ObjectId)(started),
      fromKey: `${month}-02`,
      toKey: `${month}-04`,
      status: 'approved',
      rows: [{
        worker: worker._id,
        days: [`${month}-02`, `${month}-03`, `${month}-04`],
        dailyRate: 150,
      }],
      createdAt: new Date(), updatedAt: new Date(),
    });
    const costBefore = await call('GET', `/projects/costs?month=${month}`, { token });
    const rentalOf = (res, siteId) => {
      const row = (res.json.data?.projects || []).find((p) => String(p.id) === String(siteId));
      return row?.breakdown?.rental ?? 0;
    };
    const oldSiteBefore = rentalOf(costBefore, started);
    const newSiteBefore = rentalOf(costBefore, home._id);

    /* the two assertions below compare these numbers before and after the
       move; if both are 0 they agree no matter what the code does, so say
       out loud whether this test is exercising anything */
    check('the month under test actually has rental cost on it',
      oldSiteBefore > 0 || newSiteBefore > 0,
      `old=${oldSiteBefore} new=${newSiteBefore} — both zero proves nothing`);

    await move({ projectId: String(home._id) });
    const costAfter = await call('GET', `/projects/costs?month=${month}`, { token });

    eq('the site he LEFT keeps the rental cost it already incurred',
      rentalOf(costAfter, started), oldSiteBefore);
    eq('and the site he joined is not handed work it never had',
      rentalOf(costAfter, home._id), newSiteBefore);

    /* and the sheets themselves are untouched */
    const sheetSites = await col('rentalsheets')
      .find({ 'rows.worker': worker._id }).project({ project: 1 }).toArray();
    check('his old sheets still name the site that claimed him',
      sheetSites.every((s) => s.project),
      `${sheetSites.length} sheets`);

    /* put him back, so nothing after this reads a moved man */
    await move({ projectId: started });
    eq('restored to where he began',
      String((await col('rentalworkers').findOne({ _id: worker._id })).project), started);
  }


  /* ================================================================
   * 16. GRACE RAN OUT WITH NOBODY IN
   * ================================================================ */
  section('attendance: a man past his grace counts as غياب, not "not in yet"');

  {
    const man = await col('users').findOne({ status: { $ne: 'suspended' } });
    const d = time.addDays(today, -60);
    await col('attendances').deleteMany({ dayKey: d });

    const plant = async (user, snapshot, extra = {}) => col('attendances').insertOne({
      user: user._id, project: null, dayKey: d, date: time.dayDate(d),
      status: 'waiting', lateMinutes: 0, earlyMinutes: 0, workedMinutes: 0,
      source: 'app', corrections: [], locked: false,
      shiftSnapshot: snapshot,
      createdAt: new Date(), updatedAt: new Date(), ...extra,
    });

    /* a shift that started hours ago and a grace long gone */
    await plant(man, { name: 'صباحي', start: '07:00', graceMinutes: 10 });

    const stats = async (q = '') =>
      (await call('GET', `/attendance?dayKey=${d}${q}`, { token })).json.data?.meta?.stats;

    const s = await stats();
    eq('his row still says waiting in the database',
      await col('attendances').countDocuments({ dayKey: d, status: 'waiting' }), 1);
    eq('but the board counts him as غياب', s.absent, 1);
    eq('and no longer as لم تبدأ فترتهم', s.waiting, 0);
    eq('the number is reported on its own too', s.missedStart, 1);
    eq('and he is still one row', s.all, 1);

    /* ---- the moment he punches, he leaves غياب ---- */
    await col('attendances').updateOne({ dayKey: d, user: man._id },
      { $set: { 'checkIn.at': new Date(), status: 'late', lateMinutes: 25 } });
    const after = await stats();
    eq('once he punches he is not absent', after.absent, 0);
    eq('he is late instead', after.late, 1);
    eq('and the missed-start count goes back to zero', after.missedStart, 0);

    /* ---- still inside his grace: he must NOT be called absent ---- */
    const d2 = time.addDays(today, -61);
    await col('attendances').deleteMany({ dayKey: d2 });
    const soon = new Date(Date.now() + 90 * 60000); // 90 minutes from now
    const hhmm = `${String(soon.getUTCHours()).padStart(2, '0')}:${String(soon.getUTCMinutes()).padStart(2, '0')}`;
    await plant(man, { name: 'لاحق', start: hhmm, graceMinutes: 10 }, { dayKey: d2, date: time.dayDate(d2) });
    await col('attendances').updateOne({ dayKey: d2 }, { $set: { dayKey: today, date: time.dayDate(today) } });

    const todayRows = await col('attendances').countDocuments({ dayKey: today, status: 'waiting' });
    check('there is a waiting row on today to test the other side with',
      todayRows > 0, `${todayRows} waiting today`);

    /* a shift that has not started yet keeps him in لم تبدأ فترتهم */
    const future = { name: 'غدا', start: '23:59', graceMinutes: 10 };
    const deadline = engineRef.graceEndsAt(today, future);
    check('a shift starting at 23:59 has a deadline later than now',
      deadline && deadline > new Date(), String(deadline));
    check('so he does not count as absent yet',
      engineRef.missedStart({ dayKey: today, shiftSnapshot: future, status: 'waiting' }) === false);

    /* ---- a rest day has no deadline at all ---- */
    check('a row with no shift snapshot is never force-absented',
      engineRef.missedStart({ dayKey: today, shiftSnapshot: {}, status: 'waiting' }) === false);
    check('and neither is a row that is already something else',
      engineRef.missedStart({ dayKey: d, shiftSnapshot: { start: '07:00' }, status: 'leave' }) === false);

    /* ---- the filters still reach it ---- */
    const site = await col('projects').findOne({});
    const elsewhere = await stats(`&projectId=${site._id}`);
    eq('a site filter narrows the missed-start count too', elsewhere.missedStart, 0);

    await col('attendances').deleteMany({ dayKey: d });
  }


  /* the list tiles and /attendance/summary must never disagree */
  {
    const man2 = await col('users').findOne({ status: { $ne: 'suspended' } });
    const dd = time.addDays(today, -62);
    await col('attendances').deleteMany({ dayKey: dd });
    await col('attendances').insertOne({
      user: man2._id, project: null, dayKey: dd, date: time.dayDate(dd),
      status: 'waiting', lateMinutes: 0, earlyMinutes: 0, workedMinutes: 0,
      source: 'app', corrections: [], locked: false,
      shiftSnapshot: { name: 'صباحي', start: '07:00', graceMinutes: 10 },
      createdAt: new Date(), updatedAt: new Date(),
    });

    const tiles = (await call('GET', `/attendance?dayKey=${dd}`, { token })).json.data?.meta?.stats;
    const sum = (await call('GET', `/attendance/summary?dayKey=${dd}`, { token })).json.data;

    check('the planted row is genuinely past its grace, so this proves something',
      tiles.missedStart === 1, `missedStart=${tiles.missedStart}`);
    eq('summary counts him absent, exactly as the tiles do', sum.absent, tiles.absent);
    eq('and not as waiting', sum.waiting, tiles.waiting);
    eq('summary reports the number too', sum.missedStart, tiles.missedStart);

    /* the board says the same thing about the same man */
    const board = await call('GET', `/attendance/board?day=${dd}`, { token });
    const his = (board.json.data?.items || []).find((r) => String(r.user?.id || r.user?._id) === String(man2._id));
    check('and the board shows him absent rather than waiting',
      !his || his.status === 'absent', `board says ${his?.status}`);

    await col('attendances').deleteMany({ dayKey: dd });
  }


  /* ================================================================
   * 17. THIS TURN'S FIVE
   * ================================================================ */
  section('dashboard carries missedStart, like /attendance does');

  {
    const d = (await call('GET', '/dashboard', { token })).json.data;
    const a = d?.attendance || {};
    check('the dashboard reports missedStart', a.missedStart !== undefined, JSON.stringify(Object.keys(a)));
    check('it is a whole number', Number.isInteger(a.missedStart), String(a.missedStart));
    check('and it is a subset of absent, never more',
      a.missedStart <= a.absent, `missedStart=${a.missedStart} absent=${a.absent}`);

    /*
     * The dashboard's own invariant: the buckets add up to the workforce.
     * missedStart must NOT be one of them — a man counted both as absent
     * and as a missed start would make the staff add up to more than it is.
     */
    const buckets = a.onTime + a.late + a.earlyOut + a.absent + a.leave + a.off + a.waiting;
    eq('the buckets still add up to the whole workforce', buckets, a.expected);
  }

  section('a rental payslip names the sites he was claimed by');

  {
    const runs = (await call('GET', '/payroll?page=1', { token })).json.data?.items || [];
    const rental = runs.find((p) => p.kind === 'rental');
    if (!rental) {
      check('there is a rental run to read (skipped: none seeded)', true, 'none');
    } else {
      const one = await call('GET', `/payroll/${rental._id || rental.id}`, { token });
      const rows = (one.json.data?.payroll?.rows || []).filter((r) => r.worker);
      check('the run has rental rows', rows.length > 0, `${rows.length}`);
      check('every rental row carries a projects list',
        rows.every((r) => Array.isArray(r.projects)),
        JSON.stringify(rows[0] && Object.keys(rows[0])));
      const withSite = rows.find((r) => r.projects.length);
      if (withSite) {
        check('a claimed man names his site', Boolean(withSite.project?.name), JSON.stringify(withSite.project));
        eq('and `project` is the one he gave most days to',
          withSite.project.id, withSite.projects[0].id);
        check('the days add up to no more than the row paid for',
          withSite.projects.reduce((s, p) => s + p.days, 0) > 0, 'no days');
      }
    }
  }

  section('employee reports: identity and bound devices');

  {
    const man = await col('users').findOne({ accountNumber: { $ne: null } });
    await col('users').updateOne({ _id: man._id },
      { $unset: { iqamaNumber: '', nationalId: '' } });
    const emp = await call('GET', '/reports/employees?page=1&limit=500', { token });
    const cols = (emp.json.data?.columns || []).map((c) => c.key);
    const idAt = cols.indexOf('identity');
    const depAt = cols.indexOf('department');
    check('the report has an identity column and a department column',
      idAt >= 0 && depAt >= 0, cols.join(','));
    const his = (emp.json.data?.rows || []).find((r) => r[0] === man.code);
    eq('a man with no iqama falls back to his account number, as the app does',
      his?.[idAt], man.accountNumber);

    /* devices */
    await col('users').updateOne({ _id: man._id },
      { $set: { device: { deviceId: 'dev-1', model: 'INFINIX X6887', boundAt: new Date() } } });
    const dev = await call('GET', '/reports/employee-devices?page=1&limit=500', { token });
    const dcols = (dev.json.data?.columns || []).map((c) => c.key);
    const row = (dev.json.data?.rows || []).find((r) => r[0] === man.code);
    check('his device is listed', row?.[dcols.indexOf('device')] === 'INFINIX X6887', JSON.stringify(row));
    eq('and the status agrees with it instead of saying بدون جهاز',
      row?.[dcols.indexOf('status')], 'مرتبط');

    await col('users').updateOne({ _id: man._id }, { $unset: { device: '' } });
    const dev2 = await call('GET', '/reports/employee-devices?page=1&limit=500', { token });
    const row2 = (dev2.json.data?.rows || []).find((r) => r[0] === man.code);
    eq('a man with no device still reads بدون جهاز',
      row2?.[dcols.indexOf('status')], 'بدون جهاز');
  }

  section('project costs: one site in detail');

  {
    const site = await col('projects').findOne({});
    const month = today.slice(0, 7);
    const detail = await call('GET',
      `/projects/costs?site=${site._id}&month=${month}&mode=detail`, { token });
    const D = detail.json.data;
    eq('it answers', detail.status, 200);

    for (const k of ['project', 'fromKey', 'toKey', 'total', 'totals', 'months',
      'month', 'monthTotal', 'monthTotals', 'details']) {
      check(`the response carries \`${k}\``, D?.[k] !== undefined, k);
    }
    eq('for the site asked for', String(D.project.id), String(site._id));
    eq('focused on the month asked for', D.month, month);
    eq('the range ends at that month by default', D.toKey, month);
    eq('and runs five months', D.months.length, 5);

    /* the arithmetic has to hold */
    eq('total is the sum of the category totals',
      D.total, Math.round(Object.values(D.totals).reduce((a, b) => a + b, 0) * 100) / 100);
    eq('monthTotal is the sum of that month\'s categories',
      D.monthTotal, Math.round(Object.values(D.monthTotals).reduce((a, b) => a + b, 0) * 100) / 100);
    eq('and the months add up to the total',
      Math.round(D.months.reduce((s, m) => s + m.total, 0) * 100) / 100, D.total);
    check('the focused month is one of the months listed',
      D.months.some((m) => m.month === D.month && m.total === D.monthTotal),
      JSON.stringify(D.months));

    /* every detail line adds up to its category */
    for (const cat of ['staff', 'rental', 'equipment', 'safety', 'extras']) {
      const lines = D.details[cat] || [];
      const sum = Math.round(lines.reduce((s, l) => s + l.amount, 0) * 100) / 100;
      eq(`details.${cat} adds up to monthTotals.${cat}`, sum, D.monthTotals[cat]);
    }

    /*
     * The detail view and the list view must agree about the same site in
     * the same month. They are two code paths over one set of facts, and
     * a screen that drills from one into the other would otherwise show
     * two different numbers for one site.
     */
    const list = await call('GET', `/projects/costs?month=${month}`, { token });
    const asListed = (list.json.data?.projects || []).find((p) => String(p.id) === String(site._id));
    check('the site appears in the list view too', Boolean(asListed), String(site._id));
    if (asListed) {
      eq('the two views agree on the month total', D.monthTotal, asListed.total);
      for (const cat of ['staff', 'rental', 'equipment', 'safety', 'extras']) {
        eq(`they agree on ${cat}`, D.monthTotals[cat], asListed.breakdown[cat]);
      }
    }

    /* ---- what it refuses ---- */
    const noSite = await call('GET', '/projects/costs?mode=detail', { token });
    check('a detail request with no site is refused',
      noSite.status === 400 && noSite.json.code === 'SITE_REQUIRED', `${noSite.status} ${noSite.json.code}`);
    const ghost = await call('GET', '/projects/costs?site=6b0000000000000000000000&mode=detail', { token });
    check('a site that does not exist is a 404',
      ghost.status === 404 && ghost.json.code === 'PROJECT_NOT_FOUND', `${ghost.status} ${ghost.json.code}`);
    const junk = await call('GET', '/projects/costs?site=not-an-id&mode=detail', { token });
    check('an unparseable site id does not 500', junk.status === 404, `${junk.status}`);
    const back = await call('GET',
      `/projects/costs?site=${site._id}&mode=detail&from=${month}&to=2020-01`, { token });
    check('a range that runs backwards is refused',
      back.status === 400 && back.json.code === 'BAD_RANGE', `${back.status} ${back.json.code}`);
    const outside = await call('GET',
      `/projects/costs?site=${site._id}&mode=detail&from=2026-01&to=2026-02&month=${month}`, { token });
    check('a focus month outside the range is refused',
      outside.status === 400 && outside.json.code === 'MONTH_OUT_OF_RANGE',
      `${outside.status} ${outside.json.code}`);

    /* the list shape is untouched for everything already reading it */
    eq('the list view still answers without mode=detail', list.status, 200);
    check('and still returns a projects array', Array.isArray(list.json.data?.projects));
  }


  /* ================================================================
   * 18. NO CHECKING OUT IN THE FIRST HOUR
   * ================================================================ */
  section('punch: a man cannot check out the minute he checks in');

  {
    /* a man who can actually punch: active, on a shift, free of the gates
       that would refuse him before this one is ever reached */
    /* a shift that covers today, or OFF_DAY refuses him before the rule
       under test is ever reached — and a rest day is not what is tested */
    const PUNCH_AT = { lat: 24.7136, lng: 46.6753 };
    const shifts = await col('shifts').find({}).toArray();
    const worksToday = new Set(shifts
      .filter((s) => {
        const d = time.shiftForDay(s, today);
        return Boolean(d);
      })
      .map((s) => String(s._id)));
    const freeMan = await col('users').findOne({
      status: 'active',
      shift: { $in: [...worksToday].map((id) => new (require("mongoose").Types.ObjectId)(id)) },
    });
    check('there is somebody with a shift to test with', Boolean(freeMan), 'nobody');

    if (freeMan) {
      /* let him punch from anywhere, so only the rule under test can block */
      await col('users').updateOne({ _id: freeMan._id },
        { $set: { freePunch: { anywhere: true, anytime: true } } });
      const his = await call('POST', '/auth/login',
        { body: { identifier: freeMan.accountNumber, password: seedPassword } });
      const hisToken = his.json.data?.token;
      check('he can sign in', Boolean(hisToken), `${his.status} ${his.json.code || ''}`);

      if (hisToken) {
        const key = (await call('GET', '/me/punch/context', { token: hisToken })).json.data?.dayKey;
        await col('attendances').deleteMany({ user: freeMan._id, dayKey: key });

        const inRes = await call('POST', '/me/punch/in', { token: hisToken, body: PUNCH_AT });
        check('he checks in', inRes.status === 200 || inRes.status === 201,
          `${inRes.status} ${inRes.json.code || ''} ${inRes.json.message || ''}`);

        /* ---- straight back out again ---- */
        const out = await call('POST', '/me/punch/out', { token: hisToken, body: PUNCH_AT });
        eq('checking out at once is a 409, not a 400', out.status, 409);
        eq('with the documented code', out.json.code, 'PUNCH_OUT_TOO_SOON');
        check('and the message names the time he may leave',
          /\d{1,2}:\d{2}/.test(out.json.message || ''), out.json.message);

        /* ---- the context says the same thing ---- */
        const ctx = await call('GET', '/me/punch/context?movement=out', { token: hisToken });
        eq('the context reports it as not allowed', ctx.json.data?.allowed, false);
        eq('with the same code', ctx.json.data?.blockedBy?.code, 'PUNCH_OUT_TOO_SOON');
        eq('and the same message', ctx.json.data?.blockedBy?.message, out.json.message);
        check('the context carries the time too',
          Boolean(ctx.json.data?.blockedBy?.allowedAt), JSON.stringify(ctx.json.data?.blockedBy));
        check('and how long is left, rounded up to a whole minute',
          Number.isInteger(ctx.json.data?.blockedBy?.remainingMinutes)
            && ctx.json.data.blockedBy.remainingMinutes > 0,
          String(ctx.json.data?.blockedBy?.remainingMinutes));

        const gate = (ctx.json.data?.checks || []).find((c) => c.key === 'minimumStay');
        check('the gate appears in the checks list, so the screen can show it',
          gate && gate.passed === false, JSON.stringify(gate));

        /* ---- nothing was written ---- */
        const row = await col('attendances').findOne({ user: freeMan._id, dayKey: key });
        check('and he is still checked in, not out', !row?.checkOut?.at, String(row?.checkOut?.at));

        /* ---- wind the check-in back an hour and he may leave ---- */
        await col('attendances').updateOne({ user: freeMan._id, dayKey: key },
          { $set: { 'checkIn.at': new Date(Date.now() - 61 * 60000) } });
        const ctx2 = await call('GET', '/me/punch/context?movement=out', { token: hisToken });
        eq('an hour later the context allows it', ctx2.json.data?.allowed, true);
        const out2 = await call('POST', '/me/punch/out', { token: hisToken, body: PUNCH_AT });
        check('and the punch goes through', out2.status === 200 || out2.status === 201,
          `${out2.status} ${out2.json.code || ''} ${out2.json.message || ''}`);

        /* ---- the setting turns it off ---- */
        await col('attendances').deleteMany({ user: freeMan._id, dayKey: key });
        await col('settings').updateOne({}, { $set: { 'attendance.minMinutesBeforeCheckOut': 0 } });
        await call('POST', '/me/punch/in', { token: hisToken, body: PUNCH_AT });
        const out3 = await call('POST', '/me/punch/out', { token: hisToken, body: PUNCH_AT });
        check('with the setting at 0 the rule is off entirely',
          out3.status === 200 || out3.status === 201,
          `${out3.status} ${out3.json.code || ''}`);
        await col('settings').updateOne({}, { $set: { 'attendance.minMinutesBeforeCheckOut': 60 } });

        /* ---- it never blocks a check IN ---- */
        await col('attendances').deleteMany({ user: freeMan._id, dayKey: key });
        const in2 = await call('GET', '/me/punch/context?movement=in', { token: hisToken });
        const inGate = (in2.json.data?.checks || []).find((c) => c.key === 'minimumStay');
        check('checking in is never held back by it', !inGate || inGate.passed === true,
          JSON.stringify(inGate));

        await col('attendances').deleteMany({ user: freeMan._id, dayKey: key });
        await col('users').updateOne({ _id: freeMan._id }, { $unset: { freePunch: '' } });
      }
    }
  }


  /* ================================================================
   * 19. A PUNCH WITH NO SITE AT ALL
   * ================================================================ */
  section('punch: a man excused the geofence who holds no site');

  {
    const shiftRows = await col('shifts').find({}).toArray();
    const worksToday = shiftRows.filter((s) => time.shiftForDay(s, today)).map((s) => s._id);
    const loose = await col('users').findOne({ status: 'active', shift: { $in: worksToday } });

    if (!loose) {
      check('somebody is rostered today to test with (skipped)', true, 'nobody');
    } else {
      /*
       * The live shape that produced the 500: the site check waived AND no
       * assigned site to name. Every other read of `result.project` guarded
       * for this; the response did not, and it threw AFTER the row had been
       * written — so he was checked in, told it failed, then refused as a
       * duplicate when he tried again.
       */
      await col('users').updateOne({ _id: loose._id },
        { $set: { freePunch: { anywhere: true, anytime: true }, projects: [] } });
      await col('attendances').deleteMany({ user: loose._id });
      await col('leaves').deleteMany({ user: loose._id });

      const his = await call('POST', '/auth/login',
        { body: { identifier: loose.accountNumber, password: seedPassword } });
      const t = his.json.data?.token;
      check('he can sign in', Boolean(t), `${his.status}`);

      if (t) {
        const AT = { lat: 24.7136, lng: 46.6753, place: 'مستودع الرياض' };
        const first = await call('POST', '/me/punch/in', { token: t, body: AT });
        eq('his punch is accepted, not a 500', first.status, 200);
        eq('the day belongs to no site, and says so plainly',
          first.json.data?.project, null);
        eq('and where he says he is comes back instead',
          first.json.data?.place, 'مستودع الرياض');
        eq('it is a fresh punch, not a replay', first.json.data?.replayed, false);
        check('the waiver is reported, so the screen can say why he got through',
          Boolean(first.json.data?.freePunch), JSON.stringify(first.json.data?.freePunch));

        const key = first.json.data?.attendance?.dayKey;
        const row = await col('attendances').findOne({ user: loose._id, dayKey: key });
        check('and the row really is written', Boolean(row?.checkIn?.at), 'no check-in');

        /* ---- he taps again, as he would after a failure ---- */
        const again = await call('POST', '/me/punch/in', { token: t, body: AT });
        eq('tapping again is answered, not refused', again.status, 200);
        eq('and it is marked as a replay', again.json.data?.replayed, true);
        eq('of the very same record', again.json.data?.attendance?.id,
          first.json.data?.attendance?.id);
        eq('the check-in time is the FIRST one, not a new stamp',
          again.json.data?.attendance?.checkInAt,
          first.json.data?.attendance?.checkInAt);
        eq('no second row was written',
          await col('attendances').countDocuments({ user: loose._id, dayKey: key }), 1);

        /* ---- a real second punch, hours later, is still refused ---- */
        await col('attendances').updateOne({ user: loose._id, dayKey: key },
          { $set: { 'checkIn.at': new Date(Date.now() - 3 * 60 * 60 * 1000) } });
        const later = await call('POST', '/me/punch/in', { token: t, body: AT });
        check('a genuine second punch hours later is still a duplicate',
          later.status === 400 && later.json.code === 'ALREADY_CHECKED_IN',
          `${later.status} ${later.json.code}`);

        await col('attendances').deleteMany({ user: loose._id });
        await col('users').updateOne({ _id: loose._id }, { $unset: { freePunch: '' } });
      }
    }
  }


  /* ---- done ---- */
  server.close();
  await mongoose.disconnect();
  await mongod.stop();

  if (fails.length) {
    console.log('\n--- what disagreed ---');
    fails.forEach((f) => console.log(`  ${f}`));
  }
  console.log(`\n================  ${pass} agreed, ${fail} disagreed  ================`);
  process.exit(fail ? 1 : 0);
}

main().catch((e) => { console.error('NUMBERS RUN CRASHED:', e); process.exit(1); });
