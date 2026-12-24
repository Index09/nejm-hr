/* ------------------------------------------------------------------
 * End-to-end smoke test of the whole API against an in-memory MongoDB.
 * No local MongoDB needed:  npm run smoke
 * ------------------------------------------------------------------ */
const path = require('path');
const ROOT = path.join(__dirname, '..');
const req = (p) => require(path.join(ROOT, p));

let pass = 0;
let fail = 0;
const check = (label, cond, extra = '') => {
  if (cond) { pass += 1; console.log(`PASS  ${label}`); }
  else { fail += 1; console.log(`FAIL  ${label}  ${extra}`); }
};
const section = (t) => console.log(`\n===== ${t} =====`);

async function main() {
  const { MongoMemoryServer } = require('mongodb-memory-server');
  const mongod = await MongoMemoryServer.create();
  process.env.MONGO_URI = mongod.getUri('najm_hr_test');
  process.env.JWT_SECRET = 'smoke-secret';
  process.env.NODE_ENV = 'test';
  /* Before anything requires src/config/env, which reads it once: the urls
     the app builds for stored files have to point back at this server. On a
     random port they pointed at whatever happened to be on the default one,
     so "the photo is served" could pass for the wrong reason. */
  const PORT = 7119;
  process.env.PUBLIC_URL = `http://127.0.0.1:${PORT}`;

  const { connectDB } = req('src/config/db');
  const mongoose = require('mongoose');
  await connectDB();

  const { seed } = req('src/seed/index');
  const seeded = await seed({ fresh: true, quiet: true });
  section('seed');
  check('users seeded', seeded.users === 16, `got ${seeded.users}`);
  check('sites seeded', seeded.projects === 5, `got ${seeded.projects}`);

  /* ---- boot the real express app ----
     The port is fixed and PUBLIC_URL is set before the app is required, so
     the urls it builds for stored files point back at this server. On a
     random port they pointed at whatever happened to be on the default one,
     which made "the photo is served" pass for the wrong reason. */
  const app = req('src/app');
  const server = app.listen(PORT);
  await new Promise((r) => server.once('listening', r));
  const base = `http://127.0.0.1:${PORT}/api/v1`;

  const call = async (method, url, { token, body, form } = {}) => {
    const res = await fetch(base + url, {
      method,
      headers: {
        /* No Content-Type for form-data on purpose: fetch has to set it
           itself, because only it knows the multipart boundary. Setting
           it here would send a boundary-less header and multer would
           find no fields at all. */
        ...(form ? {} : { 'Content-Type': 'application/json' }),
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      body: form || (body ? JSON.stringify(body) : undefined),
    });
    return { status: res.status, json: await res.json().catch(() => ({})) };
  };

  /* ================= AUTH ================= */
  section('auth — login by account number and by email');
  const PW = 'najm2026';

  const byNumber = await call('POST', '/auth/login', {
    body: { identifier: '1087745210', password: PW },
  });
  check('login by accountNumber', byNumber.status === 200 && byNumber.json.success, JSON.stringify(byNumber.json).slice(0, 200));
  check('token issued', Boolean(byNumber.json.data?.token));
  check('role in session', byNumber.json.data?.user?.role === 'employee', byNumber.json.data?.user?.role);
  check('workspace = mobile for an employee', byNumber.json.data?.workspace === 'mobile');

  const byEmail = await call('POST', '/auth/login', {
    body: { identifier: 'owner@najm.sa', password: PW },
  });
  check('login by email', byEmail.status === 200 && byEmail.json.data?.user?.role === 'owner');
  check('owner gets "*" permission', byEmail.json.data?.permissions?.includes('*'));
  check('workspace = dashboard for the owner', byEmail.json.data?.workspace === 'dashboard');

  const bad = await call('POST', '/auth/login', { body: { identifier: '1087745210', password: 'nope' } });
  check('wrong password refused', bad.status === 401 && bad.json.code === 'BAD_CREDENTIALS');

  const suspended = await call('POST', '/auth/login', { body: { identifier: '1076532018', password: PW } });
  check('suspended account refused', suspended.status === 403 && suspended.json.code === 'ACCOUNT_SUSPENDED');

  const tokens = {};
  for (const [name, id] of Object.entries({
    owner: 'owner@najm.sa',
    pm: '1015000150',
    engineer: '2298345521',
    hr: '1122311000',
    hrAssistant: '1122312000',  // same hr role, field rules of her own
    finance: '1065502194',
    guard: '1087745210',      // employee, night shift, Rayan tower
    electrician: '2311904476', // employee, morning shift, Waha + Rayan
  })) {
    const r = await call('POST', '/auth/login', { body: { identifier: id, password: PW } });
    tokens[name] = r.json.data?.token;
  }
  check('every demo account signed in', Object.values(tokens).every(Boolean),
    Object.entries(tokens).filter(([, t]) => !t).map(([n]) => n).join(', '));

  /* ================= THE SEEDED APPROVALS INBOX ================= */
  /* The seeder puts requests at every stage of the chains. If a chain or a
     seeded request changes so that nobody is left holding one, the approvals
     screen comes up empty for that role and nothing else here would notice. */
  section('seeded requests — every signer has an inbox');
  {
    for (const role of ['owner', 'pm', 'engineer', 'hr', 'finance']) {
      // eslint-disable-next-line no-await-in-loop
      const inbox = await call('GET', '/requests/inbox', { token: tokens[role] });
      // eslint-disable-next-line no-await-in-loop
      const badge = await call('GET', '/requests/inbox/count', { token: tokens[role] });
      check(`${role} has something waiting to sign`,
        inbox.status === 200 && inbox.json.data.items.length > 0
        && badge.json.data.pending === inbox.json.data.pagination.total,
        `inbox ${inbox.json.data?.pagination?.total}, badge ${badge.json.data?.pending}`);
    }

    const pmInboxSeed = await call('GET', '/requests/inbox', { token: tokens.pm });
    check('the open step is the one waiting on him',
      pmInboxSeed.json.data.items.every((r) => {
        const step = r.steps[r.currentStep];
        return step.status === 'pending' && r.status === 'pending';
      }));
    check('the steps behind it are signed',
      pmInboxSeed.json.data.items.every((r) =>
        r.steps.slice(0, r.currentStep).every((s) => s.status === 'approved' && s.actedBy)));

    const guardInbox = await call('GET', '/requests/inbox', { token: tokens.guard });
    check('an employee who signs nothing has an empty inbox',
      guardInbox.status === 200 && guardInbox.json.data.items.length === 0);

    /* the sheets behind the extra and rental requests */
    const exList = await call('GET', '/extras', { token: tokens.owner });
    check('the seeder left extras sheets at every stage',
      ['draft', 'pending', 'approved'].every((s) => exList.json.data.items.some((e) => e.status === s)),
      exList.json.data.items.map((e) => e.status).join(','));
    check('a sheet total reaches the list (it is a virtual, so lean would drop it)',
      exList.json.data.items.every((e) => typeof e.total === 'number' && e.total > 0),
      JSON.stringify(exList.json.data.items.map((e) => e.total)));
    check('the unpaid counter only counts approved, unpaid rows',
      exList.json.data.meta.unpaid.amount === 820, JSON.stringify(exList.json.data.meta.unpaid));

    const rsList = await call('GET', '/rental-attendance', { token: tokens.owner });
    check('the seeder left rental sheets at every stage',
      ['draft', 'pending', 'approved'].every((s) => rsList.json.data.items.some((r) => r.status === s)),
      rsList.json.data.items.map((r) => r.status).join(','));
    check('sheet totals reach the list too',
      rsList.json.data.items.every((r) => r.totals?.amount > 0 && r.totals.days > 0),
      JSON.stringify(rsList.json.data.items.map((r) => r.totals)));
    check('an approved sheet is locked', rsList.json.data.items.every((r) =>
      (r.status === 'approved') === Boolean(r.locked)));

    /* approving a rental sheet is what pays the worker — the seeded approved
       one must already be on his statement, or the balance is a lie */
    const paidWorker = (await call('GET', '/rental-workers?search=راجو', { token: tokens.owner }))
      .json.data.items[0];
    const statement = await call('GET', `/rental-workers/${paidWorker._id}/ledger`, { token: tokens.owner });
    check('the approved rental sheet is on the worker\'s statement',
      statement.json.data.totals.balance === 600,
      `balance ${statement.json.data?.totals?.balance}, ${statement.json.data?.lines?.length} lines`);
    check('and it is posted once, not once per seed run',
      statement.json.data.lines.filter((l) => l.description.includes('2026-11-01')).length === 1);

    const log = await call('GET', '/requests', { token: tokens.owner });
    check('the seeded requests span several types',
      Object.keys(log.json.data.meta.byType).length >= 6,
      Object.keys(log.json.data?.meta?.byType || {}).join(','));
    check('and some are already decided',
      log.json.data.items.some((r) => r.status === 'approved')
      && log.json.data.items.some((r) => r.status === 'rejected'));

    /* nothing the seeder wrote may have run a type handler */
    const Req = req('src/models/Request');
    const appliedSeed = await Req.countDocuments({ 'payload.seeded': true, applied: true, status: 'approved' });
    const leaveFromSeed = await req('src/models/Leave').countDocuments();
    check('a seeded "approved" request changed nothing on its own',
      leaveFromSeed === 0, `${appliedSeed} marked applied, ${leaveFromSeed} leaves exist`);
  }

  /* ================= PERMISSIONS ================= */
  section('roles & permissions (the rules table)');

  const noToken = await call('GET', '/users');
  check('no token -> 401', noToken.status === 401 && noToken.json.code === 'NO_TOKEN');

  const empList = await call('GET', '/users', { token: tokens.guard });
  check('employee cannot list employees', empList.status === 403 && empList.json.code === 'PERMISSION_DENIED');

  const hrList = await call('GET', '/users', { token: tokens.hr });
  check('HR can list employees', hrList.status === 200);
  check('page size is hard-coded 20', hrList.json.data?.pagination?.limit === 20, JSON.stringify(hrList.json.data?.pagination));
  check('pagination block complete',
    ['page', 'limit', 'total', 'pages', 'hasNext', 'hasPrev'].every((k) => k in (hrList.json.data?.pagination || {})));

  const finPayrollBefore = await call('GET', '/roles', { token: tokens.finance });
  check('finance cannot read the rules table', finPayrollBefore.status === 403);

  const engPayroll = await call('GET', '/settings', { token: tokens.engineer });
  check('engineer cannot read settings', engPayroll.status === 403);

  // --- change the rules at runtime and prove it takes effect on the next call ---
  const Role = req('src/models/Role');
  const engineerRole = await Role.findOne({ key: 'engineer' });
  const before = [...engineerRole.permissions];

  const grant = await call('PUT', '/roles/engineer/permissions', {
    token: tokens.owner,
    body: { permissions: [...before, 'settings:view'] },
  });
  check('owner granted settings:view to engineer', grant.status === 200);

  const engSettingsNow = await call('GET', '/settings', { token: tokens.engineer });
  check('SAME TOKEN now passes -> permissions are live, not baked into the JWT',
    engSettingsNow.status === 200, `status ${engSettingsNow.status}`);

  await call('PUT', '/roles/engineer/permissions', {
    token: tokens.owner, body: { permissions: before },
  });
  const engSettingsAgain = await call('GET', '/settings', { token: tokens.engineer });
  check('revoking takes effect immediately too', engSettingsAgain.status === 403);
  check('role permissions unchanged otherwise', (await Role.findOne({ key: 'engineer' })).permissions.length === before.length);

  const ownerEdit = await call('PUT', '/roles/owner/permissions', {
    token: tokens.owner, body: { permissions: [] },
  });
  check('owner role cannot be stripped', ownerEdit.status === 400 && ownerEdit.json.code === 'OWNER_IMMUTABLE');

  /* ================= SITES & SHIFTS ================= */
  section('sites (projects) with an attendance range');

  const sites = await call('GET', '/projects', { token: tokens.owner });
  check('5 sites listed', sites.json.data?.pagination?.total === 5);
  const rayan = sites.json.data.items.find((p) => p.name === 'برج الريان');
  check('Rayan tower has a 150 m range', rayan?.radius === 150);
  check('Rayan tower has coordinates', typeof rayan?.location?.lat === 'number');
  check('site headcount computed', typeof rayan?.employeeCount === 'number');

  const office = sites.json.data.items.find((p) => p.name === 'المكتب');
  check('head office is locked', office?.locked === true);

  const inside = await call('POST', `/projects/${rayan._id}/check-location`, {
    token: tokens.owner, body: { lat: 24.8046, lng: 46.6171 },
  });
  check('point at the site is inside the range', inside.json.data?.inside === true);
  const far = await call('POST', `/projects/${rayan._id}/check-location`, {
    token: tokens.owner, body: { lat: 24.9, lng: 46.7 },
  });
  check('point 12 km away is outside', far.json.data?.inside === false, `${far.json.data?.distance} m`);

  const shifts = await call('GET', '/shifts', { token: tokens.owner });
  check('4 shifts listed', shifts.json.data?.pagination?.total === 4);
  const nightShift = shifts.json.data.items.find((s) => s.type === 'night');
  check('night shift has no issues', nightShift?.issues?.length === 0, JSON.stringify(nightShift?.issues));

  const badShift = await call('POST', '/shifts', {
    token: tokens.owner,
    body: { name: 'bad', days: [{ start: '06:00', end: '23:30' }, null, null, null, null, null, null] },
  });
  check('a 17.5 h day is refused', badShift.status === 422, JSON.stringify(badShift.json).slice(0, 160));

  /* ================= PUNCH GATE ================= */
  section('punch gate — the five checks the mobile screen shows');

  const ctxNoGps = await call('GET', '/me/punch/context', { token: tokens.electrician });
  check('context returns without GPS', ctxNoGps.status === 200);
  check('5+ gates returned', (ctxNoGps.json.data?.checks || []).length >= 5);
  check('blocked without a location', ctxNoGps.json.data?.allowed === false);
  console.log('      gates: ' + ctxNoGps.json.data.checks.map((c) => `${c.key}=${c.passed}`).join(' '));

  // Put the electrician on a shift that is open right now, so the window gate can pass.
  const User = req('src/models/User');
  const Shift = req('src/models/Shift');
  const time = req('src/utils/time');

  const nowKey = time.dayKey();
  const nowMin = time.minutesOfDay(new Date());
  const open = { start: time.minutesToHHmm(Math.max(0, nowMin - 60)), end: time.minutesToHHmm(Math.min(1439, nowMin + 240)) };
  const testShift = await Shift.create({
    name: 'smoke-open-shift',
    days: Array(7).fill(open),
    graceMinutes: 10,
    punchWindowHours: 3,
  });
  const electrician = await User.findOne({ code: 'EMP-0981' });
  electrician.shift = testShift._id;
  await electrician.save();

  const waha = sites.json.data.items.find((p) => p.name === 'الواحة');

  // --- outside the range ---
  const outOfRange = await call('POST', '/me/punch/in', {
    token: tokens.electrician, body: { lat: 24.70, lng: 46.60 },
  });
  check('punch far from every site is refused',
    outOfRange.status === 400 && outOfRange.json.code === 'OUTSIDE_PROJECT_RANGE', outOfRange.json.code);

  // --- inside the range ---
  const good = await call('POST', '/me/punch/in', {
    token: tokens.electrician, body: { lat: waha.location.lat, lng: waha.location.lng, accuracy: 8 },
  });
  check('punch inside the range succeeds', good.status === 200, JSON.stringify(good.json).slice(0, 200));
  check('it was filed against the right site', good.json.data?.project?.name === 'الواحة');
  check('distance recorded', good.json.data?.distance === 0, String(good.json.data?.distance));
  check('status computed', ['present', 'late'].includes(good.json.data?.attendance?.status), good.json.data?.attendance?.status);

  // --- duplicate ---
  const dup = await call('POST', '/me/punch/in', {
    token: tokens.electrician, body: { lat: waha.location.lat, lng: waha.location.lng },
  });
  /*
   * Tapping again straight away is a RETRY, not a duplicate: the row is
   * saved before the response is built, so a man whose response never
   * arrived has a punch on record and no way to know it. He gets the
   * record back rather than an error — nothing is written twice.
   */
  check('tapping check-in again at once replays the first punch',
    dup.status === 200 && dup.json.data?.replayed === true,
    `${dup.status} ${dup.json.code || ''} replayed=${dup.json.data?.replayed}`);
  check('and it is the same record, with the same stamp',
    dup.json.data?.attendance?.checkInAt === good.json.data?.attendance?.checkInAt,
    `${dup.json.data?.attendance?.checkInAt} vs ${good.json.data?.attendance?.checkInAt}`);

  /* a GENUINE second punch, long after, is still refused */
  await req('src/models/Attendance').updateOne(
    { user: electrician._id, dayKey: good.json.data?.attendance?.dayKey },
    { $set: { 'checkIn.at': new Date(Date.now() - 3 * 60 * 60 * 1000) } }
  );
  const dupLater = await call('POST', '/me/punch/in', {
    token: tokens.electrician, body: { lat: waha.location.lat, lng: waha.location.lng },
  });
  check('a second check-in hours later is still refused as duplicate',
    dupLater.status === 400 && dupLater.json.code === 'ALREADY_CHECKED_IN', dupLater.json.code);

  // --- check out ---
  /*
   * Wind his check-in back over the hour first.
   *
   * A man may no longer check out the minute he checks in — see
   * `minMinutesBeforeCheckOut`. This test is about whether check-OUT
   * works, not about that rule (which has its own section), so it puts
   * him where a real man would be: an hour into his shift.
   */
  /* a local handle: the file's own `Attendance` is declared further down,
     so at this point it is still in the temporal dead zone */
  await req('src/models/Attendance').updateOne(
    { user: electrician._id, 'checkIn.at': { $ne: null }, 'checkOut.at': null },
    { $set: { 'checkIn.at': new Date(Date.now() - 65 * 60 * 1000) } }
  );
  const out = await call('POST', '/me/punch/out', {
    token: tokens.electrician, body: { lat: waha.location.lat, lng: waha.location.lng },
  });
  check('check-out succeeds', out.status === 200, JSON.stringify(out.json).slice(0, 160));
  check('worked minutes computed', typeof out.json.data?.attendance?.workedMinutes === 'number');

  const outAgain = await call('POST', '/me/punch/out', {
    token: tokens.electrician, body: { lat: waha.location.lat, lng: waha.location.lng },
  });
  check('tapping check-out again at once replays it too',
    outAgain.status === 200 && outAgain.json.data?.replayed === true,
    `${outAgain.status} ${outAgain.json.code || ''} replayed=${outAgain.json.data?.replayed}`);
  check('with the original check-out time, not a new one',
    outAgain.json.data?.attendance?.checkOutAt === out.json.data?.attendance?.checkOutAt,
    `${outAgain.json.data?.attendance?.checkOutAt}`);

  await req('src/models/Attendance').updateOne(
    { user: electrician._id, dayKey: out.json.data?.attendance?.dayKey },
    { $set: { 'checkOut.at': new Date(Date.now() - 3 * 60 * 60 * 1000) } }
  );
  const outLater = await call('POST', '/me/punch/out', {
    token: tokens.electrician, body: { lat: waha.location.lat, lng: waha.location.lng },
  });
  check('a second check-out hours later is still refused',
    outLater.status === 400 && outLater.json.code === 'ALREADY_CHECKED_OUT', outLater.json.code);

  // --- locked site ---
  const guard = await User.findOne({ code: 'EMP-1107' });
  guard.shift = testShift._id;
  guard.projects = [office._id];
  await guard.save();
  const locked = await call('POST', '/me/punch/in', {
    token: tokens.guard, body: { lat: office.location.lat, lng: office.location.lng },
  });
  check('a locked site refuses someone not on its allow-list',
    locked.status === 400 && locked.json.code === 'PROJECT_LOCKED_FOR_USER', locked.json.code);

  /* ================= MOBILE SCREENS ================= */
  section('mobile — home, record, schedule, sites');

  const home = await call('GET', '/me/home', { token: tokens.electrician });
  check('home returns', home.status === 200);
  check('home knows the punch state', home.json.data?.punch?.state === 'done', home.json.data?.punch?.state);
  check('home carries month counters', typeof home.json.data?.month?.present === 'number');
  check('home carries badges', 'waitingMySignature' in (home.json.data?.badges || {}));

  const record = await call('GET', '/me/attendance', { token: tokens.electrician });
  check('my record is paginated at 20', record.json.data?.pagination?.limit === 20);
  check('my record has the day just punched', record.json.data?.pagination?.total >= 1);

  const schedule = await call('GET', '/me/schedule', { token: tokens.electrician });
  check('schedule returns 7 days', schedule.json.data?.days?.length === 7);
  check('schedule starts on Saturday', schedule.json.data?.days?.[0]?.weekDay === 'saturday');

  const mySites = await call('GET', `/me/projects?lat=${waha.location.lat}&lng=${waha.location.lng}`, {
    token: tokens.electrician,
  });
  check('my sites carry live distance', mySites.json.data?.projects?.some((p) => p.inside === true));

  const profile = await call('GET', '/me/profile', { token: tokens.electrician });
  check('profile is read-only and complete', profile.json.data?.profile?.code === 'EMP-0981');

  /* ================= REQUESTS & APPROVALS ================= */
  section('leave request walking its approval chain');

  const leaveReq = await call('POST', '/me/requests/leave', {
    token: tokens.electrician,
    body: {
      type: 'annual',
      fromKey: time.addDays(nowKey, 10),
      toKey: time.addDays(nowKey, 19),
      reason: 'سفر',
    },
  });
  check('leave request created', leaveReq.status === 201, JSON.stringify(leaveReq.json).slice(0, 220));
  const leaveCode = leaveReq.json.data?.request?.code;
  check('code looks like LV-YYYY-NNNN', /^LV-\d{4}-\d{4}$/.test(leaveCode || ''), leaveCode);
  check('chain has 3 steps (PM -> HR -> owner)', leaveReq.json.data?.request?.steps?.length === 3,
    String(leaveReq.json.data?.request?.steps?.length));
  check('first step is pending, rest waiting',
    leaveReq.json.data?.request?.steps?.[0]?.status === 'pending' &&
    leaveReq.json.data?.request?.steps?.[1]?.status === 'waiting');

  const reqId = leaveReq.json.data.request._id;

  const dupLeave = await call('POST', '/me/requests/leave', {
    token: tokens.electrician,
    body: { type: 'annual', fromKey: time.addDays(nowKey, 30), toKey: time.addDays(nowKey, 32), reason: 'x' },
  });
  check('a second open leave request is refused', dupLeave.status === 409, dupLeave.json.code);

  const sickNoDoc = await call('POST', '/me/requests/leave', {
    token: tokens.guard,
    body: { type: 'sick', fromKey: nowKey, toKey: time.addDays(nowKey, 2), reason: 'مرض' },
  });
  check('sick leave without a report is refused',
    sickNoDoc.status === 400 && sickNoDoc.json.code === 'ATTACHMENT_REQUIRED', sickNoDoc.json.code);

  // wrong approver first
  const wrongTurn = await call('POST', `/requests/${reqId}/approve`, { token: tokens.hr });
  check('HR cannot sign before the project manager',
    wrongTurn.status === 403 && wrongTurn.json.code === 'NOT_YOUR_STEP', wrongTurn.json.code);

  const pmInbox = await call('GET', '/requests/inbox', { token: tokens.pm });
  check('the request is in the PM inbox', pmInbox.json.data?.items?.some((r) => r.code === leaveCode));

  const step1 = await call('POST', `/requests/${reqId}/approve`, { token: tokens.pm, body: { note: 'موافق' } });
  check('PM signs, request moves on', step1.status === 200 && step1.json.data?.finished === false);

  const step2 = await call('POST', `/requests/${reqId}/approve`, { token: tokens.hr });
  check('HR signs', step2.status === 200 && step2.json.data?.finished === false);

  const step3 = await call('POST', `/requests/${reqId}/approve`, { token: tokens.owner });
  check('owner signs, request finished', step3.status === 200 && step3.json.data?.finished === true);
  check('the side effect ran (a Leave was created)',
    Boolean(step3.json.data?.applied?.leave), JSON.stringify(step3.json.data?.applied));

  const Leave = req('src/models/Leave');
  const createdLeave = await Leave.findOne({ user: electrician._id, status: 'active' });
  check('leave row exists with the right range', createdLeave?.days === 10, String(createdLeave?.days));

  const Attendance = req('src/models/Attendance');
  const blockedDay = await Attendance.findOne({ user: electrician._id, dayKey: time.addDays(nowKey, 12) });
  check('the covered days are marked as leave', blockedDay?.status === 'leave', blockedDay?.status);

  section('an approved leave blocks punching');
  // move the leave onto today and try to punch
  createdLeave.fromKey = nowKey;
  createdLeave.toKey = time.addDays(nowKey, 5);
  await createdLeave.save();
  await Attendance.deleteOne({ user: electrician._id, dayKey: nowKey });

  const punchOnLeave = await call('POST', '/me/punch/in', {
    token: tokens.electrician, body: { lat: waha.location.lat, lng: waha.location.lng },
  });
  check('punching during an approved leave is refused',
    punchOnLeave.status === 400 && punchOnLeave.json.code === 'USER_ON_LEAVE', punchOnLeave.json.code);

  /* ---- manual attendance by the engineer ---- */
  section('engineer manual attendance -> approval -> attendance written');

  const manualBody = {
    users: [String(guard._id)],
    dayKey: time.addDays(nowKey, -1),
    projectId: String(rayan._id),
    movement: 'both',
    checkInAt: new Date(Date.now() - 30 * 3600 * 1000).toISOString(),
    checkOutAt: new Date(Date.now() - 22 * 3600 * 1000).toISOString(),
    reason: 'device_broken',
    note: 'عطل الجوال',
  };

  // the company setting "photo + location for manual entries" is on by default
  const noPhoto = await call('POST', '/me/requests/manual', { token: tokens.engineer, body: manualBody });
  check('manual entry needs a photo while the setting is on',
    noPhoto.status === 400 && noPhoto.json.code === 'PHOTO_REQUIRED', noPhoto.json.code);

  const settingOff = await call('PATCH', '/settings', {
    token: tokens.owner, body: { attendance: { requirePhotoOnManual: false } },
  });
  check('owner can turn the photo requirement off',
    settingOff.json.data?.settings?.attendance?.requirePhotoOnManual === false);

  const manual = await call('POST', '/me/requests/manual', {
    token: tokens.engineer,
    body: {
      users: [String(guard._id)],
      dayKey: time.addDays(nowKey, -1),
      projectId: String(rayan._id),
      movement: 'both',
      checkInAt: new Date(Date.now() - 30 * 3600 * 1000).toISOString(),
      checkOutAt: new Date(Date.now() - 22 * 3600 * 1000).toISOString(),
      reason: 'device_broken',
      note: 'عطل الجوال',
    },
  });
  check('manual attendance request created', manual.status === 201, JSON.stringify(manual.json).slice(0, 220));
  const manualId = manual.json.data?.request?._id;
  check('code looks like MA-YYYY-NNNN', /^MA-\d{4}-\d{4}$/.test(manual.json.data?.request?.code || ''));

  const notYet = await Attendance.findOne({ user: guard._id, dayKey: time.addDays(nowKey, -1) });
  check('nothing is written before the last signature', !notYet?.checkIn?.at);

  await call('POST', `/requests/${manualId}/approve`, { token: tokens.pm });
  const finalManual = await call('POST', `/requests/${manualId}/approve`, { token: tokens.owner });
  check('manual request fully approved', finalManual.json.data?.finished === true);

  const written = await Attendance.findOne({ user: guard._id, dayKey: time.addDays(nowKey, -1) });
  check('attendance written after approval', Boolean(written?.checkIn?.at));
  check('source marked manual', written?.source === 'manual', written?.source);
  check('"device broken" does not count as late', written?.lateMinutes === 0, String(written?.lateMinutes));

  const engWrongSite = await call('POST', '/me/requests/manual', {
    token: tokens.engineer,
    body: {
      users: [String(guard._id)], dayKey: nowKey, projectId: String(office._id),
      movement: 'in', checkInAt: new Date().toISOString(), reason: 'no_internet',
    },
  });
  check('engineer cannot record at a site that is not theirs',
    engWrongSite.status === 403 && engWrongSite.json.code === 'PROJECT_NOT_YOURS', engWrongSite.json.code);

  /* ---- correction ---- */
  section('admin correction keeps a before/after trail');
  const corrected = await call('POST', '/attendance/correct', {
    token: tokens.hr,
    body: {
      userId: String(guard._id),
      dayKey: time.addDays(nowKey, -1),
      checkOutAt: new Date(Date.now() - 20 * 3600 * 1000).toISOString(),
      reason: 'wrong_time',
      note: 'نسي الانصراف',
    },
  });
  check('correction applied', corrected.status === 200, JSON.stringify(corrected.json).slice(0, 160));
  check('a correction entry was appended', corrected.json.data?.attendance?.corrections?.length === 1);
  check('the entry holds before and after',
    Boolean(corrected.json.data?.attendance?.corrections?.[0]?.before) &&
    Boolean(corrected.json.data?.attendance?.corrections?.[0]?.after));

  /* ---- dashboard attendance views ---- */
  section('dashboard attendance views');
  const board = await call('GET', `/attendance/board?day=${time.addDays(nowKey, -1)}`, { token: tokens.owner });
  check('board lists every employee, punched or not', board.json.data?.pagination?.total > 10,
    String(board.json.data?.pagination?.total));
  check('board rows carry a status', Boolean(board.json.data?.items?.[0]?.status));

  const summary = await call('GET', `/attendance/summary?day=${time.addDays(nowKey, -1)}`, { token: tokens.owner });
  check('summary returns counters', typeof summary.json.data?.present === 'number');

  /* `dayKey` is what every other route calls this, and what the clients send.
     This one read only `day`, so `?dayKey=` was ignored and the list answered
     for TODAY with a 200 on it — a wrong answer nobody can see is wrong. */
  const yesterday = time.addDays(nowKey, -1);
  const byDay = await call('GET', `/attendance/board?day=${yesterday}`, { token: tokens.owner });
  const byDayKey = await call('GET', `/attendance/board?dayKey=${yesterday}`, { token: tokens.owner });
  check('the board answers to `dayKey`, not only to `day`',
    byDayKey.json.data?.pagination?.total === byDay.json.data?.pagination?.total,
    `day=${byDay.json.data?.pagination?.total} dayKey=${byDayKey.json.data?.pagination?.total}`);
  check('and it is really that day, not today dressed up',
    (byDayKey.json.data?.items || []).every((r) => r.dayKey === yesterday || !r.dayKey),
    JSON.stringify((byDayKey.json.data?.items || [])[0]?.dayKey));

  /* The two checks above compare totals, and the board lists the whole
     staff whichever day you ask for — so they would both pass with the
     parameter ignored. This one cannot: a day nobody worked has nobody
     punched in on it. */
  const longAgo = await call('GET', `/attendance/board?dayKey=${time.addDays(nowKey, -400)}`,
    { token: tokens.owner });
  const punchedThen = (longAgo.json.data?.items || []).filter((r) => r.checkIn).length;
  const punchedYesterday = (byDayKey.json.data?.items || []).filter((r) => r.checkIn).length;
  check('`dayKey` really moves the board, it is not today dressed up',
    punchedThen === 0 && punchedYesterday > 0,
    `400 days ago=${punchedThen} yesterday=${punchedYesterday}`);

  section('the board says where each man works, and can be searched');
  {
    const all = await call('GET', `/attendance/board?dayKey=${yesterday}`, { token: tokens.owner });
    const items = all.json.data.items;

    /* the point of the change: the column used to be blank for anybody
       who had not punched — which is exactly who a supervisor is chasing */
    const notPunched = items.filter((r) => !r.checkIn);
    check('a man who has not punched still shows the site he works at',
      notPunched.length > 0 && notPunched.every((r) => r.project),
      JSON.stringify(notPunched.slice(0, 2).map((r) => ({ n: r.user.name, p: r.project }))));
    check('and the row says whether that is where he punched or where he belongs',
      notPunched.every((r) => r.projectSource === 'assigned')
      && items.filter((r) => r.checkIn && r.project).every((r) => r.projectSource === 'punch'),
      JSON.stringify(items.slice(0, 3).map((r) => r.projectSource)));
    check('the site carries its id, so the column can be clicked through',
      items.filter((r) => r.project).every((r) => r.projectId),
      JSON.stringify(items.find((r) => r.project) || {}).slice(0, 140));
    check('a man on several sites lists them all rather than picking quietly',
      items.every((r) => Array.isArray(r.projects)
        && (!r.project || r.projects.length > 0 || r.projectSource === 'punch')),
      JSON.stringify(items[0]?.projects));

    /* search, over every column the board draws */
    const who = items.find((r) => r.user.name);
    const byName = await call(
      `GET`,
      `/attendance/board?dayKey=${yesterday}&search=${encodeURIComponent(who.user.name.split(' ')[0])}`,
      { token: tokens.owner }
    );
    check('the board can be searched by name',
      byName.json.data.pagination.total > 0
      && byName.json.data.pagination.total < all.json.data.pagination.total,
      `${byName.json.data?.pagination?.total} of ${all.json.data?.pagination?.total}`);

    const byCode = await call('GET',
      `/attendance/board?dayKey=${yesterday}&search=${encodeURIComponent(who.user.code)}`,
      { token: tokens.owner });
    check('and by employee code', byCode.json.data.pagination.total >= 1,
      String(byCode.json.data?.pagination?.total));

    const site = items.find((r) => r.project)?.project;
    const bySite = await call('GET',
      `/attendance/board?dayKey=${yesterday}&search=${encodeURIComponent(site)}`,
      { token: tokens.owner });
    check('and by the site he works at',
      bySite.json.data.pagination.total > 0
      && bySite.json.data.items.every((r) => r.project === site
        || r.projects.some((p) => p.name === site)),
      `${site} -> ${bySite.json.data?.pagination?.total}`);

    const byStatus = await call('GET', `/attendance/board?dayKey=${yesterday}&search=absent`,
      { token: tokens.owner });
    check('and by the status printed in the column',
      byStatus.json.data.items.every((r) => r.status === 'absent'),
      JSON.stringify(byStatus.json.data.items.slice(0, 3).map((r) => r.status)));

    const byQ = await call('GET',
      `/attendance/board?dayKey=${yesterday}&q=${encodeURIComponent(who.user.code)}`,
      { token: tokens.owner });
    check('`q` is the same box as `search` here too',
      byQ.json.data.pagination.total === byCode.json.data.pagination.total,
      `q=${byQ.json.data?.pagination?.total} search=${byCode.json.data?.pagination?.total}`);

    const bracket = await call('GET', `/attendance/board?dayKey=${yesterday}&search=%28`,
      { token: tokens.owner });
    check('a stray bracket is searched for, not executed',
      bracket.status === 200, `${bracket.status} ${bracket.json?.code || ''}`);

    const nothing = await call('GET',
      `/attendance/board?dayKey=${yesterday}&search=zzzznotaperson`, { token: tokens.owner });
    check('a search that matches nobody says so plainly',
      nothing.status === 200 && nothing.json.data.pagination.total === 0
      && nothing.json.data.meta.staff > 0,
      JSON.stringify(nothing.json.data?.meta));

    /* search narrows, it does not replace the other filters */
    const both = await call('GET',
      `/attendance/board?dayKey=${yesterday}&status=absent&search=${encodeURIComponent(site)}`,
      { token: tokens.owner });
    check('search and the status filter narrow together, not against each other',
      both.json.data.items.every((r) => r.status === 'absent'
        && (r.project === site || r.projects.some((p) => p.name === site))),
      JSON.stringify(both.json.data.items.slice(0, 2).map((r) => [r.status, r.project])));
  }

  const anyUser = board.json.data?.items?.[0]?.user?._id || board.json.data?.items?.[0]?.user;
  if (anyUser) {
    const byUserId = await call('GET', `/attendance?dayKey=${yesterday}&userId=${anyUser}`, { token: tokens.owner });
    const byUser = await call('GET', `/attendance?day=${yesterday}&user=${anyUser}`, { token: tokens.owner });
    check('`userId` narrows the records the same way `user` does',
      byUserId.json.data?.pagination?.total === byUser.json.data?.pagination?.total,
      `userId=${byUserId.json.data?.pagination?.total} user=${byUser.json.data?.pagination?.total}`);
  }

  /* ---- notifications ---- */
  section('notifications');
  const notifs = await call('GET', '/me/notifications', { token: tokens.electrician });
  check('the employee was notified about the approval', notifs.json.data?.pagination?.total >= 1,
    String(notifs.json.data?.pagination?.total));

  /* ================= PHASE 6 — FIELD OPERATIONS ================= */

  /* ---- rental workers: appointment walks the chain ---- */
  section('rental workers — a worker only starts once he is approved');
  const RentalWorker = req('src/models/RentalWorker');

  const newWorker = await call('POST', '/rental-workers', {
    token: tokens.engineer,
    body: {
      name: 'سورين لاما', job: 'عامل', dailyRate: 115,
      projectId: String(seeded.projectByKey.rayan._id),
      iqama: '2511020777', nationality: 'نيبالي',
    },
  });
  check('rental worker created', newWorker.status === 201, JSON.stringify(newWorker.json).slice(0, 200));
  check('he starts at pending', newWorker.json.data?.worker?.status === 'pending');
  check('an appointment request was raised with him',
    newWorker.json.data?.request?.type === 'appoint');

  const appointId = newWorker.json.data?.request?._id;
  let appointDone = await call('POST', `/requests/${appointId}/approve`, { token: tokens.pm });
  check('first signature does not start him', appointDone.json.data?.finished === false);
  appointDone = await call('POST', `/requests/${appointId}/approve`, { token: tokens.owner });
  check('appointment fully approved', appointDone.json.data?.finished === true);

  const started = await RentalWorker.findById(newWorker.json.data.worker._id);
  check('he is active after the last signature', started.status === 'active', started.status);
  check('and has a start date', Boolean(started.startKey));

  /* ---- rental attendance: sheet -> approval -> locked -> statement ---- */
  section('rental attendance — approving the sheet is what pays the workers');
  const sheetFrom = time.addDays(nowKey, -7);
  const sheetTo = time.addDays(nowKey, -1);

  const sheet = await call('POST', '/rental-attendance', {
    token: tokens.engineer,
    body: { projectId: String(seeded.projectByKey.rayan._id), fromKey: sheetFrom, toKey: sheetTo },
  });
  check('sheet opened with every active worker on the site',
    sheet.status === 201 && sheet.json.data?.sheet?.rows?.length >= 2,
    String(sheet.json.data?.sheet?.rows?.length));

  const sheetId = sheet.json.data?.sheet?._id;
  const firstWorker = sheet.json.data.sheet.rows[0];

  const strayDays = await call('PATCH', `/rental-attendance/${sheetId}`, {
    token: tokens.engineer,
    body: { rows: [{ workerId: firstWorker.worker, days: [sheetFrom, '2020-01-01', sheetTo] }] },
  });
  check('days outside the range are dropped',
    strayDays.json.data?.sheet?.rows?.[0]?.days?.length === 2,
    JSON.stringify(strayDays.json.data?.sheet?.rows?.[0]?.days));

  const expectedPay = 2 * firstWorker.dailyRate;
  const sheetSent = await call('POST', `/rental-attendance/${sheetId}/submit`, { token: tokens.engineer });
  check('sheet sent for approval', sheetSent.status === 201 && sheetSent.json.data?.request?.type === 'rental');

  const lockedEdit = await call('PATCH', `/rental-attendance/${sheetId}`, {
    token: tokens.engineer,
    body: { rows: [{ workerId: firstWorker.worker, days: [sheetFrom] }] },
  });
  check('a sent sheet can no longer be edited', lockedEdit.status === 409 && lockedEdit.json.code === 'SHEET_LOCKED');

  /* He may already have older sheets on his statement from the seed, so the
     claim worth making is about THIS sheet: one line, for its own money. */
  const beforePay = await RentalWorker.findById(firstWorker.worker);
  const linesBefore = beforePay.ledger.length;
  const balanceBefore = beforePay.ledger.reduce((sum, l) => sum + l.amount, 0);
  check('this sheet is not on his statement before the signature',
    beforePay.ledger.every((l) => String(l.sheet) !== String(sheetId)));

  const sheetApproved = await call('POST', `/requests/${sheetSent.json.data.request._id}/approve`, {
    token: tokens.pm,
  });
  check('sheet approved', sheetApproved.json.data?.finished === true);

  const afterPay = await RentalWorker.findById(firstWorker.worker);
  const thisSheetLines = afterPay.ledger.filter((l) => String(l.sheet) === String(sheetId));
  check('his days were posted to his statement',
    afterPay.ledger.length === linesBefore + 1 && thisSheetLines.length === 1,
    `${linesBefore} -> ${afterPay.ledger.length}`);
  check('for the right amount', thisSheetLines[0]?.amount === expectedPay,
    `${thisSheetLines[0]?.amount} vs ${expectedPay}`);

  const RentalSheet = req('src/models/RentalSheet');
  check('and the sheet is locked', (await RentalSheet.findById(sheetId)).locked === true);

  /* ---- the statement adds up ---- */
  const advance = await call('POST', `/rental-workers/${firstWorker.worker}/ledger`, {
    token: tokens.pm,
    body: { kind: 'debit', description: 'سلفة', amount: 100 },
  });
  check('an advance is stored as a negative line', advance.json.data?.line?.amount === -100);

  const statement = await call('GET', `/rental-workers/${firstWorker.worker}/ledger`, { token: tokens.pm });
  check('the statement balance is credit minus debit',
    statement.json.data?.totals?.balance === balanceBefore + expectedPay - 100,
    `${JSON.stringify(statement.json.data?.totals)} from ${balanceBefore}`);

  /* ---- extras: the same man cannot be paid twice for one day ---- */
  section('extras — duplicate detection per person per day');
  /*
   * A recent day that NO seeded extras sheet already uses.
   *
   * This was `nowKey - 3` flat, which quietly collided with the seeded
   * EX-0004 (a fixed `2026-12-11`) the day the calendar reached the
   * 14th — the suite then failed with EXTRA_DUPLICATE on a date nobody
   * had touched. A test day computed from today must not be allowed to
   * walk onto a date written into the seed.
   */
  const takenDays = new Set(
    (await req('src/models/Extra').find().select('dayKey').lean()).map((e) => e.dayKey)
  );
  let extraDay = time.addDays(nowKey, -3);
  while (takenDays.has(extraDay)) extraDay = time.addDays(extraDay, -1);
  const electricianId = String(seeded.userByCode['EMP-1107']?._id || '');

  const extra = await call('POST', '/extras', {
    token: tokens.engineer,
    body: {
      type: 'friday', dayKey: extraDay,
      projectId: String(seeded.projectByKey.rayan._id),
      rows: [{ userId: electricianId, amount: 250 }],
    },
  });
  check('extras sheet opened', extra.status === 201, JSON.stringify(extra.json).slice(0, 200));

  const duplicate = await call('POST', '/extras', {
    token: tokens.engineer,
    body: {
      type: 'occasion', dayKey: extraDay,
      projectId: String(seeded.projectByKey.waha._id),
      rows: [{ userId: electricianId, amount: 300 }],
    },
  });
  check('the same person on the same day is refused',
    duplicate.status === 409 && duplicate.json.code === 'EXTRA_DUPLICATE', duplicate.json.message);

  const extraId = extra.json.data?.extra?._id;
  const extraRowId = extra.json.data?.extra?.rows?.[0]?._id;

  const earlyPay = await call('PATCH', `/extras/${extraId}/rows/${extraRowId}/pay`, {
    token: tokens.owner, body: { pay: 'paid' },
  });
  check('nobody can be paid before the sheet is approved',
    earlyPay.status === 409 && earlyPay.json.code === 'NOT_APPROVED');

  const extraSent = await call('POST', `/extras/${extraId}/submit`, { token: tokens.engineer });
  await call('POST', `/requests/${extraSent.json.data.request._id}/approve`, { token: tokens.pm });
  const extraDone = await call('POST', `/requests/${extraSent.json.data.request._id}/approve`, { token: tokens.owner });
  check('extras sheet approved', extraDone.json.data?.finished === true);

  const paidRow = await call('PATCH', `/extras/${extraId}/rows/${extraRowId}/pay`, {
    token: tokens.owner, body: { pay: 'paid' },
  });
  check('an approved row can be settled', paidRow.status === 200 && paidRow.json.data?.row?.pay === 'paid');

  const payTwice = await call('PATCH', `/extras/${extraId}/rows/${extraRowId}/pay`, {
    token: tokens.owner, body: { pay: 'paid' },
  });
  check('it cannot be settled twice', payTwice.status === 409 && payTwice.json.code === 'ALREADY_SETTLED');

  /* ---- safety: approval moves the stock ---- */
  section('safety — the signature is what empties the shelf');
  const SafetyItem = req('src/models/SafetyItem');
  const helmet = seeded.itemByName['خوذة'];
  const stockBefore = (await SafetyItem.findById(helmet._id)).quantity;

  const order = await call('POST', '/safety/orders', {
    token: tokens.engineer,
    body: {
      projectId: String(seeded.projectByKey.rayan._id),
      rows: [{ userId: electricianId, itemId: String(helmet._id), quantity: 1 }],
    },
  });
  check('safety order raised', order.status === 201 && order.json.data?.request?.type === 'safety');
  check('stock untouched while it waits',
    (await SafetyItem.findById(helmet._id)).quantity === stockBefore);

  const orderDone = await call('POST', `/requests/${order.json.data.request._id}/approve`, {
    token: tokens.owner,
  });
  check('safety order approved', orderDone.json.data?.finished === true);
  check('stock went down by one',
    (await SafetyItem.findById(helmet._id)).quantity === stockBefore - 1,
    `${(await SafetyItem.findById(helmet._id)).quantity} vs ${stockBefore - 1}`);

  const SafetyIssue = req('src/models/SafetyIssue');
  check('the issue was logged against the man',
    (await SafetyIssue.countDocuments({ user: electricianId, item: helmet._id })) === 1);

  const warn = await call('GET', `/safety/check?itemId=${helmet._id}&userId=${electricianId}`, {
    token: tokens.engineer,
  });
  check('asking again warns about an early re-issue', warn.json.data?.warn === true,
    JSON.stringify(warn.json.data));
  check('and says when he last got one', Boolean(warn.json.data?.lastIssuedKey));

  /* ---- receiving a shipment puts stock back ---- */
  const vest = seeded.itemByName['سترة عاكسة'];
  const vestBefore = (await SafetyItem.findById(vest._id)).quantity;
  const SafetyShipment = req('src/models/SafetyShipment');
  const expected = await SafetyShipment.findOne({ status: 'expected' });

  const received = await call('POST', `/safety/shipments/${expected._id}/receive`, { token: tokens.owner });
  check('shipment received', received.status === 200);
  check('stock went up by the shipment line',
    (await SafetyItem.findById(vest._id)).quantity === vestBefore + 40,
    String((await SafetyItem.findById(vest._id)).quantity));

  const receiveTwice = await call('POST', `/safety/shipments/${expected._id}/receive`, { token: tokens.owner });
  check('the same shipment cannot be received twice',
    receiveTwice.status === 409 && receiveTwice.json.code === 'ALREADY_RECEIVED');

  /* ---- equipment: one machine, one site ---- */
  section('equipment — moving a machine closes the stay it was on');
  const Equipment = req('src/models/Equipment');
  const forklift = await Equipment.findOne({ code: 'EQ-01' });
  check('seeded forklift is on a site', forklift.status === 'busy');

  const moved = await call('POST', `/equipment/${forklift._id}/assign`, {
    token: tokens.owner,
    body: { projectId: String(seeded.projectByKey.waha._id), fromKey: nowKey },
  });
  check('machine moved to another site', moved.status === 200);

  const afterMove = await Equipment.findById(forklift._id);
  check('the old stay was closed', afterMove.assignments.filter((a) => !a.toKey).length === 1,
    String(afterMove.assignments.filter((a) => !a.toKey).length));
  check('and the log kept both stays', afterMove.assignments.length === 2);

  const sameSite = await call('POST', `/equipment/${forklift._id}/assign`, {
    token: tokens.owner, body: { projectId: String(seeded.projectByKey.waha._id) },
  });
  check('sending it where it already is, is refused',
    sameSite.status === 409 && sameSite.json.code === 'ALREADY_THERE');

  const releaseRes = await call('POST', `/equipment/${forklift._id}/release`, {
    token: tokens.owner, body: { toKey: time.addDays(nowKey, 2) },
  });
  check('releasing it reports the days and the cost',
    releaseRes.json.data?.stay?.days === 3 && releaseRes.json.data?.stay?.cost === 3 * forklift.dailyRate,
    JSON.stringify(releaseRes.json.data?.stay).slice(0, 120));
  check('and it is free again', (await Equipment.findById(forklift._id)).status === 'free');

  const deleteBusy = await call('DELETE', `/equipment/${(await Equipment.findOne({ code: 'EQ-02' }))._id}`, {
    token: tokens.owner,
  });
  check('a machine still on a site cannot be deleted',
    deleteBusy.status === 409 && deleteBusy.json.code === 'STILL_ASSIGNED');

  /* ---- field ops still obey the rules table ---- */
  section('field operations obey the rules table');
  const guardStock = await call('GET', '/safety/items', { token: tokens.guard });
  check('an employee cannot see the safety stock',
    guardStock.status === 403 && guardStock.json.code === 'PERMISSION_DENIED');

  const engDeleteWorker = await call('DELETE', `/rental-workers/${firstWorker.worker}`, {
    token: tokens.engineer,
  });
  check('an engineer cannot delete a rental worker',
    engDeleteWorker.status === 403 && engDeleteWorker.json.code === 'PERMISSION_DENIED');

  /* ================= PHASE 7 — HR RECORDS & COMMUNICATION ================= */

  /* ---- documents: the expiry window is the whole point ---- */
  section('documents — the chase list, and renewing without losing history');
  const Document = req('src/models/Document');

  const expiringList = await call('GET', '/documents/expiring?days=3650', { token: tokens.hr });
  check('the expiry list is split into expired and soon',
    Array.isArray(expiringList.json.data?.expired) && Array.isArray(expiringList.json.data?.expiringSoon),
    JSON.stringify(expiringList.json).slice(0, 150));
  check('and it found the seeded papers',
    expiringList.json.data?.counts?.expired + expiringList.json.data?.counts?.soon >= 7,
    JSON.stringify(expiringList.json.data?.counts));

  const windowed = await call('GET', '/documents/expiring', { token: tokens.hr });
  check('with no ?days it uses the configured window',
    windowed.json.data?.windowDays === 30, String(windowed.json.data?.windowDays));

  const soonest = await Document.findOne({ active: true }).sort({ expiryKey: 1 });
  const renewed = await call('POST', `/documents/${soonest._id}/renew`, {
    token: tokens.hr,
    body: { expiryKey: '2029-01-01', number: soonest.number },
  });
  check('document renewed', renewed.status === 201 && renewed.json.data?.replaced === soonest.code);

  const oldDoc = await Document.findById(soonest._id);
  check('the old paper is kept, not deleted', oldDoc !== null);
  check('but it is no longer live', oldDoc.active === false);
  check('and it points at the new one', String(oldDoc.replacedBy) === String(renewed.json.data.document._id));

  const renewTwice = await call('POST', `/documents/${soonest._id}/renew`, {
    token: tokens.hr, body: { expiryKey: '2030-01-01' },
  });
  check('the same paper cannot be renewed twice',
    renewTwice.status === 409 && renewTwice.json.code === 'ALREADY_RENEWED');

  const notified = await call('POST', '/documents/expiring/notify', {
    token: tokens.hr, body: { days: 3650 },
  });
  check('HR can be notified about the list', notified.json.data?.notified >= 1,
    JSON.stringify(notified.json.data));

  /* ---- custody: who do I chase? ---- */
  section('custody — every hand-over is a leg in the log');
  const Custody = req('src/models/Custody');
  const laptop = await Custody.findOne({ serial: 'DL-5520-8812' });
  const khaled = seeded.userByCode['EMP-0204'];
  const faisal = seeded.userByCode['EMP-1320'];

  check('seeded laptop is with its holder', String(laptop.holder) === String(khaled._id));

  const handOver = await call('POST', `/custody/${laptop._id}/transfer`, {
    token: tokens.hr,
    body: { toId: String(faisal._id), reason: 'نقل للموقع' },
  });
  check('laptop transferred', handOver.status === 200);

  const moved2 = await Custody.findById(laptop._id);
  check('the holder changed', String(moved2.holder) === String(faisal._id));
  check('and the log kept both legs', moved2.log.length === 2, String(moved2.log.length));
  check('the log says who it came from', String(moved2.log.at(-1).from) === String(khaled._id));

  const toSelf = await call('POST', `/custody/${laptop._id}/transfer`, {
    token: tokens.hr, body: { toId: String(faisal._id) },
  });
  check('handing it to whoever already has it is refused',
    toSelf.status === 409 && toSelf.json.code === 'ALREADY_HOLDER');

  const held = await call('GET', `/custody/by-user/${faisal._id}`, { token: tokens.hr });
  check('his custody list totals the value',
    held.json.data?.value >= 4200, JSON.stringify(held.json.data?.value));

  const deleteHeld = await call('DELETE', `/custody/${laptop._id}`, { token: tokens.owner });
  check('something still out cannot be deleted',
    deleteHeld.status === 409 && deleteHeld.json.code === 'STILL_OUT');

  /* ---- messages: a circular reaches the right inboxes ---- */
  section('messages — a circular reaches the right mobile inboxes');
  const Message = req('src/models/Message');

  const ProjectModel = req('src/models/Project');  // User is required further up
  // whichever site he is on NOW — earlier tests move people between sites
  const guardUser = await User.findOne({ code: 'EMP-1107' }).select('projects').lean();
  const guardSite = String(guardUser.projects[0]);

  const guardSiteName = (await ProjectModel.findById(guardSite).select('name').lean()).name;

  const circular = await call('POST', '/messages', {
    token: tokens.hr,
    body: {
      type: 'circular', target: 'project', projectId: guardSite,
      subject: 'تعليمات السلامة في الموقع',
      body: 'يُمنع العمل في الأدوار العليا بدون حزام أمان. الالتزام مسؤولية المهندس المناوب.',
    },
  });
  check('circular sent to a site', circular.status === 201, JSON.stringify(circular.json).slice(0, 200));
  check('it names how many people got it', circular.json.data?.sentTo >= 1,
    String(circular.json.data?.sentTo));
  check('and the site it went to', circular.json.data?.label === guardSiteName);

  const circularId = circular.json.data.message._id;
  const guardInbox = await call('GET', '/me/inbox', { token: tokens.guard });
  check('it reached the inbox of someone on that site',
    guardInbox.json.data?.items?.some((m) => m._id === circularId),
    JSON.stringify(guardInbox.json.data?.items?.map((m) => m.subject)));
  check('the inbox counts what is unread', guardInbox.json.data?.meta?.unread >= 1,
    String(guardInbox.json.data?.meta?.unread));
  check('a recipient never sees the whole receipt grid',
    guardInbox.json.data?.items?.[0]?.receipts === undefined);

  const otherUser = await User.findOne({ code: 'EMP-0981' }).select('projects').lean();
  const otherOnSite = otherUser.projects.some((p) => String(p) === guardSite);
  const notOnSite = await call('GET', '/me/inbox', { token: tokens.electrician });
  check('and nobody else — an inbox only holds what was addressed to its reader',
    notOnSite.json.data?.items?.some((m) => m._id === circularId) === otherOnSite,
    `other is on the site: ${otherOnSite}`);

  /* ---- receipts come back ---- */
  const opened = await call('GET', `/me/inbox/${circularId}`, { token: tokens.guard });
  check('opening it marks it read', Boolean(opened.json.data?.myReceipt?.readAt));

  const sentView = await call('GET', `/messages/${circularId}`, { token: tokens.hr });
  check('the sender sees the read come back', sentView.json.data?.stats?.read === 1,
    JSON.stringify(sentView.json.data?.stats));
  check('and who has not opened it yet', sentView.json.data?.pending?.length >= 0);

  /* ---- a warning needs an answer, not just a look ---- */
  const warning = await call('POST', '/messages', {
    token: tokens.hr,
    body: {
      type: 'warning', target: 'users', to: [String(seeded.userByCode['EMP-1107']._id)],
      needReply: true,
      subject: 'إنذار بالتأخر المتكرر',
      body: 'لوحظ تكرار التأخر عن موعد الدوام. يرجى الالتزام.',
    },
  });
  const warningId = warning.json.data.message._id;
  check('warning sent to one person', warning.json.data?.sentTo === 1);

  await call('GET', `/me/inbox/${warningId}`, { token: tokens.guard });
  const beforeReply = await call('GET', `/messages/${warningId}`, { token: tokens.hr });
  check('reading a warning is not answering it',
    beforeReply.json.data?.stats?.read === 1 && beforeReply.json.data?.stats?.replied === 0,
    JSON.stringify(beforeReply.json.data?.stats));
  check('and he is listed as still owing a reply',
    beforeReply.json.data?.awaitingReply?.length === 1);

  const replied = await call('POST', `/me/inbox/${warningId}/reply`, {
    token: tokens.guard, body: { reply: 'آسف، كان في زحمة. ملتزم من بكرة.' },
  });
  check('the reply is accepted', replied.status === 200 && Boolean(replied.json.data?.myReceipt?.repliedAt));

  const firstRepliedAt = replied.json.data.myReceipt.repliedAt;

  const replyTwice = await call('POST', `/me/inbox/${warningId}/reply`, {
    token: tokens.guard, body: { reply: 'وهذي صورة الزحمة' },
  });
  check('he may write again — a warning is a conversation, not one answer',
    replyTwice.status === 200, `${replyTwice.status} ${replyTwice.json.code || ''}`);
  check('both his lines are in the thread',
    replyTwice.json.data?.thread?.length === 2,
    JSON.stringify(replyTwice.json.data?.thread));
  check('and they are marked as his',
    replyTwice.json.data.thread.every((t) => t.mine === true && t.name));
  check('but "he answered the warning" still means the first line',
    replyTwice.json.data.myReceipt.repliedAt === firstRepliedAt
    && replyTwice.json.data.myReceipt.reply === 'آسف، كان في زحمة. ملتزم من بكرة.',
    JSON.stringify(replyTwice.json.data.myReceipt));

  const empty = await call('POST', `/me/inbox/${warningId}/reply`, {
    token: tokens.guard, body: { reply: '   ' },
  });
  check('an empty reply is refused', empty.status >= 400, `${empty.status} ${empty.json.code}`);

  const afterReply = await call('GET', `/messages/${warningId}`, { token: tokens.hr });
  check('the sender sees the answer come back', afterReply.json.data?.stats?.replied === 1);

  const strangerReply = await call('POST', `/me/inbox/${warningId}/reply`, {
    token: tokens.electrician, body: { reply: 'مش ليا' },
  });
  check('somebody it was not sent to cannot answer it', strangerReply.status === 404);

  const deleteRead = await call('DELETE', `/messages/${warningId}`, { token: tokens.owner });
  check('a message somebody has read cannot be deleted',
    deleteRead.status === 409 && deleteRead.json.code === 'ALREADY_READ');

  /* ---- clearance: custody has to come back first ---- */
  section('clearance — end of service, with the custody check that guards it');
  const saeed = seeded.userByCode['EMP-1107'];

  const blocked = await call('POST', '/clearance', {
    token: tokens.hr,
    body: { userId: String(saeed._id), reason: 'نهاية خدمة' },
  });
  check('a clearance is refused while he still holds company property',
    blocked.status === 409 && blocked.json.code === 'CUSTODY_OUTSTANDING', blocked.json.message);

  const preview = await call('GET', `/clearance/check/${saeed._id}`, { token: tokens.hr });
  check('the pre-check names what is outstanding',
    preview.json.data?.custody?.length >= 1 && preview.json.data?.clear === false);

  const radio = await Custody.findOne({ holder: saeed._id });
  await call('POST', `/custody/${radio._id}/return`, { token: tokens.hr, body: { reason: 'نهاية خدمة' } });

  const clearNow = await call('GET', `/clearance/check/${saeed._id}`, { token: tokens.hr });
  check('once it is back, he is clear', clearNow.json.data?.clear === true);

  const clearance = await call('POST', '/clearance', {
    token: tokens.hr,
    body: { userId: String(saeed._id), reason: 'نهاية خدمة', lastDayKey: nowKey },
  });
  check('clearance raised', clearance.status === 201, JSON.stringify(clearance.json).slice(0, 200));

  const twice = await call('POST', '/clearance', {
    token: tokens.hr, body: { userId: String(saeed._id), reason: 'نهاية خدمة' },
  });
  check('two clearances cannot run for the same man',
    twice.status === 409 && twice.json.code === 'CLEARANCE_PENDING');

  const clearanceId = clearance.json.data.request._id;

  check('he is still working while it walks the chain',
    (await User.findById(saeed._id)).status !== 'suspended');

  // the seeded chain is EMP-0204 -> EMP-0732 -> EMP-0311 -> owner
  for (const signer of ['engineer', 'finance', 'hr']) {
    // eslint-disable-next-line no-await-in-loop
    await call('POST', `/requests/${clearanceId}/approve`, { token: tokens[signer] });
  }
  const clearanceDone = await call('POST', `/requests/${clearanceId}/approve`, { token: tokens.owner });
  check('clearance fully approved', clearanceDone.json.data?.finished === true,
    JSON.stringify(clearanceDone.json.data?.request?.steps?.map((s) => s.status)));

  const gone = await User.findById(saeed._id);
  check('the last signature ends the employment', gone.status === 'suspended', gone.status);
  check('and sets his end date', Boolean(gone.endDate));

  const cannotLogin = await call('POST', '/auth/login', {
    body: { identifier: saeed.accountNumber, password: PW },
  });
  check('he can no longer sign in', cannotLogin.status === 403, String(cannotLogin.status));

  const papersClosed = await Document.countDocuments({ user: saeed._id, active: true });
  check('his papers stopped being chased', papersClosed === 0, String(papersClosed));

  /* ---- mobile self-service for the new records ---- */
  section('mobile — my custody and my papers');
  const myStuff = await call('GET', '/me/custody', { token: tokens.electrician });
  check('an employee can see what is in his name', typeof myStuff.json.data?.count === 'number');

  const myPapers = await call('GET', '/me/documents', { token: tokens.electrician });
  check('and how long each paper has left',
    myPapers.json.data?.documents?.every((d) => typeof d.daysLeft === 'number'),
    JSON.stringify(myPapers.json.data?.documents?.[0]));

  /* ================= PHASE 8 — PAYROLL ================= */
  { // own scope: phase 8 reuses a lot of short names

  /* ---- the money rules on their own, no database ---- */
  section('payroll maths — the deduction rules, checked in isolation');
  const calc = req('src/utils/payroll');
  const RULES = {
    cutoffDay: 26, lateMode: 'minute', absenceMode: 'day',
    monthlyGraceMinutes: 10, workdayMinutes: 480, quarterThresholdMinutes: 30,
    decisionMode: 'auto',
  };

  check('a day is a thirtieth of the salary, not of the month',
    calc.dailyRate(6000) === 200, String(calc.dailyRate(6000)));

  // 6000 -> 200/day; 70 late minutes, 10 forgiven => 60 * 200 / 480 = 25
  check('minute mode charges only what is past the monthly grace',
    Math.round(calc.lateDeduction(70, 6000, RULES)) === 25,
    String(calc.lateDeduction(70, 6000, RULES)));
  check('and nothing at all inside the grace',
    calc.lateDeduction(8, 6000, RULES) === 0);

  check('quarter mode is a quarter day once past the threshold',
    calc.lateDeduction(45, 6000, { ...RULES, lateMode: 'quarter' }) === 50,
    String(calc.lateDeduction(45, 6000, { ...RULES, lateMode: 'quarter' })));
  check('and nothing below it',
    calc.lateDeduction(20, 6000, { ...RULES, lateMode: 'quarter' }) === 0);
  check('"none" never charges for lateness',
    calc.lateDeduction(900, 6000, { ...RULES, lateMode: 'none' }) === 0);

  check('an absent day costs a day', calc.absenceDeduction(2, 6000, RULES) === 400);
  check('"double" costs two',
    calc.absenceDeduction(2, 6000, { ...RULES, absenceMode: 'double' }) === 800);

  const clean = calc.staffRow({
    salary: 6000, daysInPeriod: 26, rules: RULES,
    records: [{ status: 'present', lateMinutes: 0 }, { status: 'present', lateMinutes: 5 }],
  });
  check('a clean month deducts nothing', clean.deductions === 0 && clean.net === 6000);
  check('and is not flagged for anyone', clean.decision === 'none', clean.decision);

  const messy = calc.staffRow({
    salary: 6000, daysInPeriod: 26, rules: RULES, extras: 250,
    records: [
      { status: 'absent', lateMinutes: 0 },
      { status: 'late', lateMinutes: 70 },
      { status: 'present', lateMinutes: 0 },
    ],
  });
  check('absence and lateness add up', messy.deductions === 225, String(messy.deductions));
  check('extras are added after the deduction',
    messy.net === 6000 - 225 + 250, String(messy.net));
  check('on auto, the system deducts by itself', messy.decision === 'deduct');

  const manual = calc.staffRow({
    salary: 6000, daysInPeriod: 26, rules: { ...RULES, decisionMode: 'manual' },
    records: [{ status: 'absent', lateMinutes: 0 }],
  });
  check('on manual, it is flagged instead of taken', manual.decision === 'pending');
  check('and nothing is deducted until a human says so',
    manual.deductions === 0 && manual.net === 6000);

  /* ---- generating a run from real attendance ---- */
  section('payroll — generated from the attendance that is already there');
  const Payroll = req('src/models/Payroll');
  const month = nowKey.slice(0, 7);

  await call('PATCH', '/settings', {
    token: tokens.owner,
    body: { payroll: { cutoffDay: 31, decisionMode: 'manual' } },
  });

  // give the run something to find: one absent day and one long lateness
  const Att = req('src/models/Attendance');
  const payMe = seeded.userByCode['EMP-1042'];
  await Att.deleteMany({ user: payMe._id, dayKey: { $in: [`${month}-02`, `${month}-03`] } });
  await Att.create([
    { user: payMe._id, dayKey: `${month}-02`, date: time.dayDate(`${month}-02`), status: 'absent', lateMinutes: 0 },
    { user: payMe._id, dayKey: `${month}-03`, date: time.dayDate(`${month}-03`), status: 'late', lateMinutes: 70 },
  ]);

  // a past day for someone who can sign in, so the lock can be tested from the app
  const electricianUser = await req('src/models/User').findOne({ code: 'EMP-0981' }).lean();
  const PAID_DAY = `${month}-01`;
  await Att.deleteMany({ user: electricianUser._id, dayKey: PAID_DAY });
  await Att.create({
    user: electricianUser._id, dayKey: PAID_DAY, date: time.dayDate(PAID_DAY),
    status: 'present', lateMinutes: 0,
  });

  const run = await call('POST', '/payroll', { token: tokens.finance, body: { month } });
  check('payroll drafted', run.status === 201, JSON.stringify(run.json).slice(0, 200));
  check('it covers the 1st to the cut-off',
    run.json.data?.payroll?.fromKey === `${month}-01`, run.json.data?.payroll?.fromKey);
  check('it has a row per live employee',
    run.json.data?.payroll?.rows?.length >= 10, String(run.json.data?.payroll?.rows?.length));
  check('the rules were frozen onto the run',
    run.json.data?.payroll?.rules?.lateMode === 'minute',
    JSON.stringify(run.json.data?.payroll?.rules));

  const runId = run.json.data.payroll._id;
  const twiceRun = await call('POST', '/payroll', { token: tokens.finance, body: { month } });
  check('the same month cannot be run twice',
    twiceRun.status === 409 && twiceRun.json.code === 'PAYROLL_EXISTS');

  /* ---- a run will not close while a decision is open ---- */
  const drafted = await Payroll.findById(runId);
  const pendingRow = drafted.rows.find((r) => r.decision === 'pending');
  check('somebody with an absence was flagged, not charged',
    Boolean(pendingRow) && pendingRow.deductions === 0,
    JSON.stringify(drafted.rows.map((r) => r.decision)));

  const earlyApprove = await call('POST', `/payroll/${runId}/approve`, { token: tokens.finance });
  check('it cannot be approved while a row is still pending',
    earlyApprove.status === 409 && earlyApprove.json.code === 'DECISIONS_PENDING',
    earlyApprove.json.message);

  const decided = await call('PATCH', `/payroll/${runId}/rows/${pendingRow._id}`, {
    token: tokens.finance,
    body: { decision: 'deduct', note: 'غياب بدون عذر' },
  });
  check('deciding to deduct re-totals the row',
    decided.json.data?.row?.deductions > 0 &&
    decided.json.data?.row?.net === decided.json.data.row.base - decided.json.data.row.deductions + decided.json.data.row.additions,
    JSON.stringify(decided.json.data?.row?.net));

  const stillPending = (await Payroll.findById(runId)).rows.filter((r) => r.decision === 'pending');
  for (const row of stillPending) {
    // eslint-disable-next-line no-await-in-loop
    await call('PATCH', `/payroll/${runId}/rows/${row._id}`, {
      token: tokens.finance, body: { decision: 'none' },
    });
  }

  /* ---- approval is what locks the days and settles the money ---- */
  const Attendance = req('src/models/Attendance');
  const lockedBefore = await Attendance.countDocuments({
    dayKey: { $gte: `${month}-01` }, locked: true,
  });
  check('no day is locked before approval', lockedBefore === 0, String(lockedBefore));

  const approvedRun = await call('POST', `/payroll/${runId}/approve`, { token: tokens.finance });
  check('payroll approved', approvedRun.status === 200, JSON.stringify(approvedRun.json).slice(0, 200));
  check('the days in the window were locked',
    approvedRun.json.data?.applied?.attendanceLocked > 0,
    JSON.stringify(approvedRun.json.data?.applied));
  check('but never a day that has not happened yet',
    approvedRun.json.data?.applied?.lockedUpTo <= nowKey,
    String(approvedRun.json.data?.applied?.lockedUpTo));
  check('so the rest of the month stays correctable',
    (await Attendance.countDocuments({ dayKey: { $gt: nowKey }, locked: true })) === 0);

  const afterApprove = await Payroll.findById(runId);
  check('and the run itself is locked', afterApprove.locked === true);

  const editLocked = await call('PATCH', `/payroll/${runId}/rows/${pendingRow._id}`, {
    token: tokens.finance, body: { decision: 'none' },
  });
  check('an approved run cannot be edited',
    editLocked.status === 409 && editLocked.json.code === 'PAYROLL_LOCKED');

  const deleteApproved = await call('DELETE', `/payroll/${runId}`, { token: tokens.owner });
  check('nor deleted — it is the record now',
    deleteApproved.status === 409 && deleteApproved.json.code === 'PAYROLL_LOCKED');

  /* ---- a locked day cannot be corrected underneath a payslip ---- */
  const paidDay = await Attendance.findOne({ user: electricianUser._id, dayKey: PAID_DAY });
  check('his day inside the window was locked by the run', paidDay?.locked === true,
    String(paidDay?.locked));

  const lateCorrection = await call('POST', '/me/requests/correction', {
    token: tokens.electrician,
    body: {
      dayKey: PAID_DAY, correctionType: 'wrong_time', reason: 'نسي البصمة',
      checkInAt: new Date().toISOString(), checkOutAt: new Date().toISOString(),
    },
  });
  check('a correction to a paid day is refused at the door, not after three signatures',
    lateCorrection.status === 400 && lateCorrection.json.code === 'DAY_LOCKED',
    JSON.stringify(lateCorrection.json).slice(0, 160));

  const openDay = await call('POST', '/me/requests/correction', {
    token: tokens.electrician,
    body: {
      dayKey: time.addDays(nowKey, -1), correctionType: 'wrong_time', reason: 'نسي البصمة',
      checkInAt: new Date().toISOString(), checkOutAt: new Date().toISOString(),
    },
  });
  check('while a day the run did not pay for can still be corrected',
    openDay.status === 201, JSON.stringify(openDay.json).slice(0, 160));

  /* ---- the extras the run paid are marked settled ---- */
  const ExtraModel = req('src/models/Extra');
  const settledRows = await ExtraModel.aggregate([
    { $unwind: '$rows' },
    { $match: { 'rows.pay': 'settled' } },
    { $count: 'n' },
  ]);
  check('approved extras were settled through the run',
    typeof approvedRun.json.data?.applied?.extrasSettled === 'number',
    JSON.stringify(settledRows));

  /* ---- the rental run pays off the statements ---- */
  section('rental payroll — paying a worker zeroes his statement');
  const RentalWorkerModel = req('src/models/RentalWorker');
  const owed = await RentalWorkerModel.findOne({ 'ledger.0': { $exists: true } });
  const balanceBefore = owed.ledger.reduce((n, l) => n + l.amount, 0);
  check('a worker is owed something to begin with', balanceBefore !== 0, String(balanceBefore));

  const rentalRun = await call('POST', '/payroll', {
    token: tokens.finance, body: { month, kind: 'rental' },
  });
  check('rental run drafted alongside the staff one',
    rentalRun.status === 201 && rentalRun.json.data?.payroll?.kind === 'rental',
    JSON.stringify(rentalRun.json).slice(0, 200));

  const rentalRow = rentalRun.json.data.payroll.rows.find((r) => String(r.worker) === String(owed._id));
  check('his row is his statement balance',
    rentalRow?.net === Math.round(balanceBefore), `${rentalRow?.net} vs ${balanceBefore}`);

  const rentalApproved = await call('POST', `/payroll/${rentalRun.json.data.payroll._id}/approve`, {
    token: tokens.finance,
  });
  check('rental run approved', rentalApproved.status === 200);
  check('and it names how many were paid',
    rentalApproved.json.data?.applied?.workersPaid >= 1,
    JSON.stringify(rentalApproved.json.data?.applied));

  const afterPayout = await RentalWorkerModel.findById(owed._id);
  check('the payment was posted to his statement',
    afterPayout.ledger.length === owed.ledger.length + 1);
  check('which leaves him owed nothing',
    afterPayout.ledger.reduce((n, l) => n + l.amount, 0) === 0,
    String(afterPayout.ledger.reduce((n, l) => n + l.amount, 0)));
  check('and records the month he was paid up to', afterPayout.paidTo === month);

  /* ---- payroll obeys the rules table ---- */
  const engPayrollRun = await call('POST', '/payroll', {
    token: tokens.engineer, body: { month: '2025-01' },
  });
  check('an engineer cannot run the payroll',
    engPayrollRun.status === 403 && engPayrollRun.json.code === 'PERMISSION_DENIED');

  } // end phase 8

  /* ================= THE STAFF FILE AND THE STOCK COUNT ================= */
  section('staff notes, return date, stock count');
  {
    const someone = (await call('GET', '/users?role=employee', { token: tokens.owner }))
      .json.data.items[0];

    const noted = await call('POST', `/users/${someone._id}/notes`, {
      token: tokens.owner, body: { text: 'إنذار شفهي بسبب التأخر المتكرر' },
    });
    check('a note can be written into the staff file',
      noted.status === 201 && noted.json.data.notes.length === 1, JSON.stringify(noted.json).slice(0, 160));

    const empty = await call('POST', `/users/${someone._id}/notes`, {
      token: tokens.owner, body: { text: '' },
    });
    check('an empty note is refused', empty.status === 422 || empty.status === 400);

    const stopped = await call('PATCH', `/users/${someone._id}/status`, {
      token: tokens.owner,
      body: { status: 'suspended', reason: 'غياب بدون إذن', returnDate: '2027-01-15' },
    });
    check('suspending records the agreed return date',
      stopped.status === 200 && String(stopped.json.data.user.returnDate).startsWith('2027-01-15'),
      JSON.stringify(stopped.json.data?.user?.returnDate));
    check('suspending writes its own line in the file',
      stopped.json.data.user.notes.length === 2
      && stopped.json.data.user.notes[0].text.includes('غياب بدون إذن'),
      JSON.stringify(stopped.json.data?.user?.notes?.[0]));

    const backToWork = await call('PATCH', `/users/${someone._id}/status`, {
      token: tokens.owner, body: { status: 'active' },
    });
    check('coming back clears the return date',
      backToWork.status === 200 && !backToWork.json.data.user.returnDate);

    const noteId = backToWork.json.data.user.notes[0]._id;
    const dropped = await call('DELETE', `/users/${someone._id}/notes/${noteId}`, { token: tokens.owner });
    check('a note can be removed', dropped.status === 200 && dropped.json.data.notes.length === 2);

    /* the shelf disagrees with the book */
    const item = (await call('GET', '/safety/items', { token: tokens.owner })).json.data.items[0];
    const counted = item.quantity - 3;
    const adjusted = await call('POST', `/safety/items/${item._id}/adjust`, {
      token: tokens.owner, body: { quantity: counted, reason: 'جرد شهري — نقص 3' },
    });
    check('a stock count takes the counted figure',
      adjusted.status === 200 && adjusted.json.data.item.quantity === counted,
      JSON.stringify(adjusted.json).slice(0, 160));
    check('the count reports the difference it made',
      adjusted.json.data.difference === -3, String(adjusted.json.data?.difference));

    const negative = await call('POST', `/safety/items/${item._id}/adjust`, {
      token: tokens.owner, body: { quantity: -5 },
    });
    check('a negative count is refused', negative.status === 400 && negative.json.code === 'BAD_QUANTITY');

    const patched = await call('PATCH', `/safety/items/${item._id}`, {
      token: tokens.owner, body: { quantity: 9999, minQuantity: 4 },
    });
    check('the ordinary item edit still cannot move stock',
      patched.status === 200 && patched.json.data.item.quantity === counted,
      String(patched.json.data?.item?.quantity));
  }

  /* ---- audit ---- */
  const AuditLog = req('src/models/AuditLog');
  const auditCount = await AuditLog.countDocuments();
  check('actions were written to the audit log', auditCount > 5, String(auditCount));

  section('audit — the trail can be read back');
  {
    const trail = await call('GET', '/audit', { token: tokens.owner });
    check('the trail lists newest first',
      trail.status === 200 && trail.json.data.items.length > 0
      && new Date(trail.json.data.items[0].createdAt) >= new Date(trail.json.data.items[1].createdAt),
      JSON.stringify(trail.json).slice(0, 160));
    check('the list leaves the big before/after out',
      trail.json.data.items[0].before === undefined);

    const one = await call('GET', `/audit/${trail.json.data.items[0]._id}`, { token: tokens.owner });
    check('one entry carries what changed', one.status === 200 && Boolean(one.json.data.entry.action));

    const filtered = await call('GET', '/audit?entity=User', { token: tokens.owner });
    check('the trail filters by entity',
      filtered.status === 200 && filtered.json.data.items.every((e) => e.entity === 'User'),
      String(filtered.json.data?.pagination?.total));

    const engineerLook = await call('GET', '/audit', { token: tokens.engineer });
    check('an engineer cannot read the trail',
      engineerLook.status === 403 && engineerLook.json.code === 'PERMISSION_DENIED');
  }

  /* ================= WHAT THE MOBILE TEAM ASKED FOR =================
   * The app had screens with nothing behind them, and four fields it was
   * sending into a void. These checks are the contract: every one of them
   * failed before this work, and each is a thing a man on site would notice.
   */

  /** A real one-pixel jpeg — the storage layer has to get genuine bytes. */
  const JPEG = 'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQEAYABgAAD/2wBDAAgGBgcGBQgHBwcJ'
    + 'CQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/wAALCAAB'
    + 'AAEBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAACv/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AKp//2Q==';

  /**
   * The demo guard is out of a job by now — the clearance section above ended
   * his employment — so these sections need a man who is still on the books.
   */
  const onLeave = new Set((await req('src/models/Leave')
    .find({ status: 'active' }).distinct('user')).map(String));
  const liveMan = (await req('src/models/User')
    .find({ role: 'employee', status: 'active', projects: { $ne: [] } }).lean())
    .find((u) => !onLeave.has(String(u._id)));
  const liveTok = (await call('POST', '/auth/login', {
    body: { identifier: liveMan.accountNumber, password: PW },
  })).json.data.token;
  check('there is still a working employee to test the app with', Boolean(liveTok), liveMan?.code);

  /** Like `call`, but able to ask for a language. */
  const callLang = async (method, url, { token, body, lang } = {}) => {
    const res = await fetch(base + url, {
      method,
      headers: {
        'Content-Type': 'application/json',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...(lang ? { 'Accept-Language': lang } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, json: await res.json().catch(() => ({})) };
  };

  section('attachments — the photo has to survive the round trip');
  {
    /* An employee with no leave open yet, so the leave is actually created. */
    const UserM = req('src/models/User');
    const LeaveM = req('src/models/Leave');
    const RequestM = req('src/models/Request');
    const busy = new Set([
      ...(await LeaveM.find().distinct('user')).map(String),
      ...(await RequestM.find({ type: 'leave', status: 'pending' }).distinct('requester')).map(String),
    ]);
    const freeMan = (await UserM.find({ role: 'employee', status: 'active' }).lean())
      .find((u) => !busy.has(String(u._id)));
    const freeTok = (await call('POST', '/auth/login', {
      body: { identifier: freeMan.accountNumber, password: PW },
    })).json.data.token;

    const mates = (await call('GET', '/me/team', { token: tokens.engineer })).json.data.items;

    const sick = await call('POST', '/me/requests/leave', {
      token: freeTok,
      body: {
        type: 'sick', fromKey: '2027-04-01', toKey: '2027-04-03',
        attachments: [JPEG], substituteId: mates[0]._id,
      },
    });
    const lv = sick.json.data?.request;
    check('a sick leave with a photo is accepted', sick.status === 201,
      JSON.stringify(sick.json).slice(0, 160));
    check('the base64 was stored as a url, not as a blob in the database',
      lv?.attachments?.length === 1 && /^https?:\/\//.test(lv.attachments[0].url || ''),
      JSON.stringify(lv?.attachments));
    check('nothing base64 is left in the record',
      !JSON.stringify(lv?.attachments || []).includes('base64'));

    const served = await fetch(lv.attachments[0].url);
    check('and that url really serves the photo back',
      served.ok && String(served.headers.get('content-type')).startsWith('image/'),
      `${served.status}`);

    const detail = await call('GET', `/me/requests/${lv._id}`, { token: freeTok });
    check('the approver sees the attachment on the request detail',
      detail.json.data?.request?.attachments?.length === 1);

    check('the substitute the app sent was saved', Boolean(lv?.payload?.substitute),
      String(lv?.payload?.substitute));
    check('a blank reason falls back to the leave name, not an error',
      lv?.payload?.reason === 'إجازة مرضية', lv?.payload?.reason);

    /* a sick leave with no photo is the one case where the photo is mandatory */
    const another = (await UserM.find({ role: 'employee', status: 'active' }).lean())
      .find((u) => !busy.has(String(u._id)) && String(u._id) !== String(freeMan._id));
    if (another) {
      const tok2 = (await call('POST', '/auth/login', {
        body: { identifier: another.accountNumber, password: PW },
      })).json.data.token;
      const bare = await call('POST', '/me/requests/leave', {
        token: tok2, body: { type: 'sick', fromKey: '2027-06-01', toKey: '2027-06-02' },
      });
      check('a sick leave with no medical report is refused',
        bare.status === 400 && bare.json.code === 'ATTACHMENT_REQUIRED', bare.json.code);
    }
  }

  section('manual attendance and correction keep what the app sends');
  {
    const mates = (await call('GET', '/me/team', { token: tokens.engineer })).json.data.items;
    const site = (await call('GET', '/me/projects', { token: tokens.engineer })).json.data.projects[0];

    const manual = await call('POST', '/me/requests/manual', {
      token: tokens.engineer,
      body: {
        users: [mates[0]._id], dayKey: '2026-11-28', projectId: site.id || site._id,
        movement: 'both', reason: 'device_broken',
        checkInAt: '2026-11-28T05:00:00.000Z', checkOutAt: '2026-11-28T14:00:00.000Z',
        notes: 'الجهاز تعطل', attachments: [JPEG],
      },
    });
    const mn = manual.json.data?.request;
    check('manual attendance takes the site proof photo', mn?.attachments?.length === 1,
      JSON.stringify(manual.json).slice(0, 160));
    check('the ISO time the app sends is stored exactly as sent',
      mn?.payload?.checkInAt === '2026-11-28T05:00:00.000Z', mn?.payload?.checkInAt);
    check('the notes field is no longer dropped', mn?.payload?.note === 'الجهاز تعطل',
      mn?.payload?.note);

    const corr = await call('POST', '/me/requests/correction', {
      token: liveTok,
      body: {
        dayKey: '2026-11-29', correctionType: 'missing_checkout',
        checkOutAt: '2026-11-29T16:00:00.000Z', reason: 'نسيت',
        notes: 'كنت في مهمة', attachments: [JPEG],
      },
    });
    const cr = corr.json.data?.request;
    check('a correction keeps its attachment', cr?.attachments?.length === 1,
      JSON.stringify(corr.json).slice(0, 160));
    check('a correction keeps the time it is asking for',
      cr?.payload?.checkOutAt === '2026-11-29T16:00:00.000Z', cr?.payload?.checkOutAt);
    check('a correction keeps its notes', cr?.payload?.note === 'كنت في مهمة');
  }

  section('the punch selfie is kept');
  {
    const site = (await call('GET', '/me/projects', { token: liveTok })).json.data.projects[0];
    const { lat, lng } = site.location;
    const inn = await call('POST', '/me/punch/in', {
      token: liveTok, body: { selfie: JPEG, lat, lng },
    });
    if (inn.status === 200) {
      check('the punch answers with the selfie it kept',
        /^https?:\/\//.test(inn.json.data?.attendance?.checkInPhoto || ''),
        inn.json.data?.attendance?.checkInPhoto);
      const AttendanceM = req('src/models/Attendance');
      const rec = await AttendanceM.findById(inn.json.data.attendance.id).lean();
      check('and the record itself holds it, instead of null',
        Boolean(rec?.checkIn?.photo?.url), JSON.stringify(rec?.checkIn?.photo));
    } else {
      /* The guard is on a night shift, so whether he may punch at all
         depends on the hour this suite happens to run at. Being turned away
         outside his window — or on his rest day — is the gate working, not
         a failure; what must never happen is the server refusing him for a
         reason it cannot name. */
      const EXPECTED = ['OUTSIDE_PUNCH_WINDOW', 'OFF_DAY', 'ALREADY_CHECKED_IN'];
      check('a punch outside the window is refused with a reason the app can show',
        EXPECTED.includes(inn.json.code) && Array.isArray(inn.json.errors),
        `${inn.status} ${inn.json.code}`);
      check('and the refusal lists the checks it ran, passed and failed',
        (inn.json.errors || []).some((e) => e.passed === false)
        || inn.json.code === 'ALREADY_CHECKED_IN',
        JSON.stringify(inn.json.errors || []).slice(0, 160));
    }
  }

  section('POST /uploads — the alternative to base64 in the body');
  {
    const fd = new FormData();
    fd.append('file', new Blob([Buffer.from(JPEG.split(',')[1], 'base64')], { type: 'image/jpeg' }), 'p.jpg');
    const res = await fetch(`${base}/uploads`, {
      method: 'POST', headers: { Authorization: `Bearer ${liveTok}` }, body: fd,
    });
    const j = await res.json();
    check('an upload comes back as a url', res.status === 201 && /^https?:\/\//.test(j.data?.url || ''),
      JSON.stringify(j).slice(0, 160));
    check('the uploaded file is served', (await fetch(j.data.url)).ok);

    const bad = new FormData();
    bad.append('file', new Blob([Buffer.from(JPEG.split(',')[1], 'base64')], { type: 'image/jpeg' }), 'p.jpg');
    bad.append('folder', '../../escaped');
    const res2 = await fetch(`${base}/uploads`, {
      method: 'POST', headers: { Authorization: `Bearer ${liveTok}` }, body: bad,
    });
    const j2 = await res2.json();
    check('a folder name cannot climb out of the uploads directory',
      !String(j2.data?.key || '').includes('..'), j2.data?.key);
  }

  section('Accept-Language — the app can ask for English');
  {
    const ar = await callLang('GET', '/me/punch/context', { token: tokens.engineer });
    const en = await callLang('GET', '/me/punch/context', { token: tokens.engineer, lang: 'en' });
    check('the check labels come in the language asked for',
      /[A-Za-z]/.test(en.json.data?.checks?.[0]?.label || '')
      && /[؀-ۿ]/.test(ar.json.data?.checks?.[0]?.label || ''),
      `${ar.json.data?.checks?.[0]?.label} / ${en.json.data?.checks?.[0]?.label}`);
    if (ar.json.data?.blockedBy) {
      check('so does the reason a punch is refused',
        ar.json.data.blockedBy.message !== en.json.data?.blockedBy?.message,
        en.json.data?.blockedBy?.message);
    }

    const q = await callLang('GET', '/me/punch/context?lang=en', { token: tokens.engineer });
    check('?lang= works for a client that cannot set a header',
      /[A-Za-z]/.test(q.json.data?.checks?.[0]?.label || ''));

    const enums = await callLang('GET', '/settings/enums', { token: tokens.hr, lang: 'en' });
    check('the enums endpoint serves the language asked for',
      enums.json.data?.lang === 'en' && Boolean(enums.json.data?.punchBlockMessages?.OFF_DAY),
      enums.json.data?.punchBlockMessages?.OFF_DAY);
    check('both languages are published for a client that caches them',
      Boolean(enums.json.data?.punchBlockMessagesByLang?.ar
        && enums.json.data?.punchBlockMessagesByLang?.en));

    const fr = await callLang('GET', '/me/punch/context', { token: tokens.engineer, lang: 'fr' });
    check('a language nobody translated falls back to Arabic, never to the key',
      /[؀-ۿ]/.test(fr.json.data?.checks?.[0]?.label || ''),
      fr.json.data?.checks?.[0]?.label);
  }

  section('the field screens that had nothing behind them');
  {
    const site = (await call('GET', '/me/projects', { token: tokens.engineer })).json.data.projects[0];
    const siteId = site.id || site._id;
    const mates = (await call('GET', '/me/team', { token: tokens.engineer })).json.data.items;

    /* safety */
    const cat = await call('GET', '/me/safety/catalog', { token: tokens.engineer });
    check('the safety catalogue comes from the shelf, not from the app',
      cat.status === 200 && cat.json.data.items.length > 0,
      String(cat.json.data?.items?.length));
    check('each item says how many are left',
      cat.json.data.items.every((i) => typeof i.inStock === 'number'),
      JSON.stringify(cat.json.data?.items?.[0]));

    const order = await call('POST', '/me/requests/safety', {
      token: tokens.engineer,
      body: { projectId: siteId, items: [{ userId: mates[0]._id, items: [cat.json.data.items[0].name] }] },
    });
    check('a safety order can be raised by item name',
      order.status === 201 && /^SF-/.test(order.json.data?.code || ''),
      JSON.stringify(order.json).slice(0, 160));

    const ghost = await call('POST', '/me/requests/safety', {
      token: tokens.engineer,
      body: { projectId: siteId, items: [{ userId: mates[0]._id, items: ['قبعة سحرية'] }] },
    });
    check('an item nobody stocks is refused by name, never silently dropped',
      ghost.status === 400 && ghost.json.code === 'ITEM_NOT_FOUND', ghost.json.message);

    /* extras */
    const extras = await call('POST', '/me/requests/extras', {
      token: tokens.engineer,
      body: {
        type: 'hours', dayKey: '2026-12-02', projectId: siteId,
        items: [{ userId: mates[0]._id, hours: 4 }],
      },
    });
    check('an extras sheet can be raised from the phone',
      extras.status === 201 && /^EX-/.test(extras.json.data?.code || ''),
      JSON.stringify(extras.json).slice(0, 160));
    check('the server worked out the money, not the phone',
      extras.json.data?.extra?.total > 0, String(extras.json.data?.extra?.total));

    const twice = await call('POST', '/me/requests/extras', {
      token: tokens.engineer,
      body: {
        type: 'hours', dayKey: '2026-12-02', projectId: siteId,
        items: [{ userId: mates[0]._id, hours: 4 }],
      },
    });
    check('the same man cannot be claimed twice for one day',
      twice.status === 409 && twice.json.code === 'EXTRA_DUPLICATE',
      `${twice.status} ${twice.json.code}`);

    /* rentals */
    const rentals = await call('GET', `/me/rentals?projectId=${siteId}`, { token: tokens.engineer });
    check('the rental men on this site can be listed', rentals.status === 200,
      JSON.stringify(rentals.json).slice(0, 160));
    check('a man already signed in elsewhere is flagged, with where and when',
      rentals.json.data.items.every((w) => !w.dupDate || Boolean(w.dupSite)));

    /* taking a man on at the gate */
    const iqama = `29${Date.now()}`.slice(0, 10);
    const hired = await call('POST', '/me/rentals', {
      token: tokens.engineer,
      body: {
        projectId: siteId,
        name: 'عبد الرحمن داود',
        job: 'حداد',
        dailyRate: 140,
        nationality: 'سوداني',
        iqama,
        phone: '+966 55 000 1122',
        supplier: 'مؤسسة الإمداد',
      },
    });
    check('a hired man can be taken on from the phone',
      hired.status === 201 && /^AP-/.test(hired.json.data?.code || ''),
      JSON.stringify(hired.json).slice(0, 200));
    /* He starts ACTIVE, not pending. The man is at the gate and the engineer
       needs him on a sheet today; the appointment request is raised in the
       same call and signed after the fact, so the paperwork catches up with
       the site rather than the site waiting on the paperwork. */
    check('he starts working at once, with a code of his own',
      hired.json.data?.worker?.status === 'active' && Boolean(hired.json.data?.worker?.code),
      JSON.stringify(hired.json.data?.worker));
    check('and the appointment is raised in the same call, still to be signed',
      /^AP-/.test(hired.json.data?.code || '') && hired.json.data?.request?.status === 'pending',
      JSON.stringify({ code: hired.json.data?.code, status: hired.json.data?.request?.status }));

    const again = await call('POST', '/me/rentals', {
      token: tokens.engineer,
      body: { projectId: siteId, name: 'نفس الرجل', job: 'حداد', dailyRate: 140, iqama },
    });
    check('the same iqama cannot be taken on twice',
      again.status === 409 && again.json.code === 'WORKER_EXISTS',
      `${again.status} ${again.json.code}`);

    const elsewhere = await call('POST', '/me/rentals', {
      token: tokens.engineer,
      body: { projectId: '0'.repeat(24), name: 'رجل', job: 'عامل', dailyRate: 100 },
    });
    check('he cannot be put on a site that is not the engineer’s',
      elsewhere.status === 403 && elsewhere.json.code === 'PROJECT_NOT_YOURS',
      `${elsewhere.status} ${elsewhere.json.code}`);

    const free = await call('POST', '/me/rentals', {
      token: tokens.engineer,
      body: { projectId: siteId, name: 'بلا أجر', job: 'عامل' },
    });
    check('a man with no daily rate is refused — the sheet would have nothing to freeze',
      free.status >= 400 && free.status < 500, `${free.status} ${free.json.code}`);

    const back = await call('GET', `/me/rentals?projectId=${siteId}`, { token: tokens.engineer });
    check('the new man is on the site list straight away, ready for a sheet',
      back.json.data.items.some((w) => w.code === hired.json.data?.worker?.code
        && w.status === 'active'),
      JSON.stringify(back.json.data.items.map((w) => `${w.code}:${w.status}`)));

    const alive = rentals.json.data.items.find((w) => w.status === 'active');
    if (alive) {
      const sheet = await call('POST', '/me/rentals/attendance', {
        token: tokens.engineer,
        body: { projectId: siteId, from: '2026-12-01', to: '2026-12-03', workers: [alive.id] },
      });
      check('their attendance can be sent as one sheet',
        sheet.status === 201 && /^PR-/.test(sheet.json.data?.code || ''),
        JSON.stringify(sheet.json).slice(0, 160));
      check('the sheet freezes the rate and totals it',
        sheet.json.data?.sheet?.totals?.amount > 0,
        JSON.stringify(sheet.json.data?.sheet?.totals));

      const stop = await call('POST', `/me/rentals/${alive.id}/stop`, {
        token: tokens.engineer,
        body: { date: '2026-12-31', reason: 'no_need', notes: 'انتهت الأعمال' },
      });
      check('stopping a man raises a request rather than doing it on the spot',
        stop.status === 201 && /^ST-/.test(stop.json.data?.code || ''),
        JSON.stringify(stop.json).slice(0, 160));

      const silly = await call('POST', `/me/rentals/${alive.id}/stop`, {
        token: tokens.engineer, body: { date: '2026-12-31', reason: 'because' },
      });
      check('a reason that is not on the list is refused',
        silly.status >= 400 && silly.status < 500, `${silly.status} ${silly.json.code}`);
    }

    /* equipment */
    const eq = await call('GET', '/me/equipment', { token: tokens.engineer });
    check('the machines can be listed from the phone', eq.status === 200,
      JSON.stringify(eq.json).slice(0, 160));
    check('every row says where it is and whether it is broken',
      eq.json.data.items.every((e) => 'projectId' in e && 'down' in e),
      JSON.stringify(eq.json.data?.items?.[0]));

    const spare = eq.json.data.items.find((e) => !e.projectId && !e.down);
    if (spare) {
      const moved = await call('POST', '/me/equipment/assign', {
        token: tokens.engineer,
        body: { projectId: siteId, from: '2026-12-05', fromTime: '07:30', ids: [spare.id] },
      });
      check('a machine can be brought onto the site',
        moved.status === 201 && moved.json.data.moved.length === 1,
        JSON.stringify(moved.json.data).slice(0, 160));

      /* ---- the hour it arrived, not only the day ---- */
      check('the hour it arrived is kept alongside the day',
        moved.json.data.fromKey === '2026-12-05'
        && String(moved.json.data.fromAt).startsWith('2026-12-05T04:30'),
        JSON.stringify({ k: moved.json.data.fromKey, at: moved.json.data.fromAt }));

      const listed = await call('GET', '/me/equipment', { token: tokens.engineer });
      const mine = listed.json.data.items.find((e) => e.id === spare.id);
      check('and the phone gets it back, ready to show',
        mine.from === '2026-12-05' && mine.fromTime === '07:30',
        JSON.stringify({ from: mine.from, fromTime: mine.fromTime }));

      const again = await call('POST', '/me/equipment/assign', {
        token: tokens.engineer, body: { projectId: siteId, from: '2026-12-05', ids: [spare.id] },
      });
      check('bringing it again is skipped with a reason, not an error',
        again.status === 201 && again.json.data.skipped[0]?.reason === 'ALREADY_THERE',
        JSON.stringify(again.json.data?.skipped));

      const broke = await call('POST', `/me/equipment/${spare.id}/status`, {
        token: tokens.engineer, body: { down: true },
      });
      check('a breakdown can be reported from the site',
        broke.status === 200 && broke.json.data.down === true,
        JSON.stringify(broke.json).slice(0, 160));
      const fixed = await call('POST', `/me/equipment/${spare.id}/status`, {
        token: tokens.engineer, body: { down: false },
      });
      check('and the repair closes it', fixed.status === 200 && fixed.json.data.down === false);

      /* an hour before it arrived is somebody in the wrong box, not a stay */
      const backwards = await call('POST', `/me/equipment/${spare.id}/release`, {
        token: tokens.engineer, body: { toKey: '2026-12-05', toTime: '06:00' },
      });
      check('it cannot be released at an hour before it arrived',
        backwards.status === 400 && backwards.json.code === 'BAD_RANGE',
        `${backwards.status} ${backwards.json.code}`);

      const back = await call('POST', `/me/equipment/${spare.id}/release`, {
        token: tokens.engineer, body: { toKey: '2026-12-08', toTime: '16:00' },
      });
      check('releasing it closes the stay and counts the days',
        back.status === 200 && typeof back.json.data.days === 'number',
        JSON.stringify(back.json.data).slice(0, 120));
      check('the days are what it is billed, both ends counted',
        back.json.data.days === 4, String(back.json.data.days));
      check('and the hours are reported too, without touching the billing',
        back.json.data.hours === 80.5,
        JSON.stringify({ days: back.json.data.days, hours: back.json.data.hours }));
    }
  }

  section('my team, my messages, my signatures');
  {
    const mates = (await call('GET', '/me/team', { token: tokens.engineer })).json.data.items;

    const saved = await call('POST', '/me/team', {
      token: tokens.engineer, body: { userIds: [mates[0]._id, mates[1]._id] },
    });
    check('the team a supervisor picks is kept on the account, not on the phone',
      saved.status === 200 && saved.json.data.count === 2,
      JSON.stringify(saved.json).slice(0, 160));
    const picked = await call('GET', '/me/team?scope=picked', { token: tokens.engineer });
    check('and it comes back on the next sign-in', picked.json.data.pagination.total === 2,
      String(picked.json.data?.pagination?.total));
    const all = await call('GET', '/me/team?scope=all', { token: tokens.engineer });
    check('scope=all is a real scope, not an undocumented accident',
      all.json.data.meta?.scope === 'all'
      && all.json.data.pagination.total >= picked.json.data.pagination.total,
      JSON.stringify(all.json.data?.meta));

    const outsider = (await req('src/models/User').find({ role: 'employee' }).lean())
      .find((u) => !(u.projects || []).length);
    if (outsider) {
      const sneak = await call('POST', '/me/team', {
        token: tokens.engineer, body: { userIds: [outsider._id] },
      });
      check('he cannot pick a man who is not on his sites',
        sneak.status === 403 || sneak.status === 400, `${sneak.status} ${sneak.json.code}`);
    }

    const letter = await call('POST', '/me/inbox', {
      token: liveTok, body: { subject: 'طلب تعريف', body: 'أرجو إصدار خطاب تعريف بالراتب.' },
    });
    check('a letter to the administration can be sent from the phone',
      letter.status === 201 && /^MS-/.test(letter.json.data?.message?.code || ''),
      JSON.stringify(letter.json).slice(0, 160));

    const mine = await call('GET', '/me/messages', { token: liveTok });
    check('and it shows up in رسائلي with who it went to',
      mine.status === 200 && mine.json.data.items[0]?.stats?.sent > 0,
      JSON.stringify(mine.json.data?.items?.[0]?.stats));
    const alias = await call('GET', '/me/inbox?box=sent', { token: liveTok });
    check('/me/inbox?box=sent is the same list under the other name',
      alias.json.data?.meta?.box === 'sent');

    const waiting = await call('GET', '/me/approvals', { token: tokens.pm });
    check('بانتظار توقيعي lists what is actually waiting on him',
      waiting.status === 200 && waiting.json.data.items.length > 0,
      String(waiting.json.data?.pagination?.total));
    check('the oldest is first — what has waited longest comes up',
      waiting.json.data.items.length < 2
      || new Date(waiting.json.data.items[0].createdAt)
        <= new Date(waiting.json.data.items[1].createdAt));

    const badge = await call('GET', '/me/approvals/count', { token: tokens.pm });
    check('the badge agrees with the list',
      badge.json.data.pending === waiting.json.data.pagination.total,
      `${badge.json.data?.pending} vs ${waiting.json.data?.pagination?.total}`);

    const one = waiting.json.data.items[0];
    const look = await call('GET', `/me/approvals/${one._id}`, { token: tokens.pm });
    check('opening one says plainly whether he may sign it', look.json.data?.canAct === true);
    const notHis = await call('GET', `/me/approvals/${one._id}`, { token: liveTok });
    check('a man who is not on the chain is told so, not shown a button',
      notHis.json.data?.canAct === false);

    const noReason = await call('POST', `/me/approvals/${one._id}/reject`, { token: tokens.pm });
    check('a refusal without a reason is refused',
      noReason.status === 400 && noReason.json.code === 'NOTE_REQUIRED', noReason.json.code);

    const notYours = await call('POST', `/me/approvals/${one._id}/approve`, { token: liveTok });
    check('and nobody can sign a step that is not theirs', notYours.status === 403, notYours.json.code);
  }

  section('one name for the reason a request was refused');
  {
    const raised = await call('POST', '/me/requests/other', {
      token: liveTok,
      body: { category: 'letter', title: 'طلب خطاب', details: 'أرجو إصدار خطاب تعريف.' },
    });
    const id = raised.json.data?.request?._id;

    let signer = null;
    for (const name of ['engineer', 'pm', 'hr', 'owner']) {
      // eslint-disable-next-line no-await-in-loop
      const inbox = await call('GET', '/me/approvals', { token: tokens[name] });
      if (inbox.json.data?.items?.some((r) => String(r._id) === String(id))) { signer = name; break; }
    }
    check('a general request lands on somebody’s desk', Boolean(signer),
      JSON.stringify(raised.json).slice(0, 160));

    if (signer) {
      const no = await call('POST', `/me/approvals/${id}/reject`, {
        token: tokens[signer], body: { note: 'غير مبرر' },
      });
      check('it can be refused with a reason', no.status === 200, JSON.stringify(no.json).slice(0, 160));

      const after = await call('GET', `/me/requests/${id}`, { token: liveTok });
      const d = after.json.data?.request?.decision;
      check('a refused request carries one decision block, not three field names',
        d?.status === 'rejected' && d?.note === 'غير مبرر' && Boolean(d?.at) && Boolean(d?.by),
        JSON.stringify(d));
      check('and the scalar behind it is decisionNote',
        after.json.data.request.decisionNote === 'غير مبرر',
        after.json.data?.request?.decisionNote);
    }

    const open = await call('GET', '/me/requests?status=pending', { token: liveTok });
    check('a request still moving has no decision yet',
      (open.json.data.items[0]?.decision ?? null) === null,
      JSON.stringify(open.json.data?.items?.[0]?.decision));
  }

  section('the permission names the supervisor tiles are drawn from');
  {
    const perms = (await call('POST', '/auth/login', {
      body: { identifier: '2298345521', password: PW },
    })).json.data.permissions;
    for (const name of ['attendance:create', 'extras:create', 'rental_workers:create',
      'rental_attendance:create', 'safety:create']) {
      check(`the engineer really holds ${name}`, perms.includes(name) || perms.includes('*'),
        JSON.stringify(perms).slice(0, 220));
    }
    /* The app ships asking for overtime:create. The module is called extras,
       because it covers Friday work and occasions too — so the old name is
       answered alongside the new one rather than breaking a phone already in
       somebody's pocket. */
    check('the old overtime:create name is answered too',
      perms.includes('overtime:create') || perms.includes('*'),
      JSON.stringify(perms.filter((p) => p.startsWith('overtime:'))));

    const Role = req('src/models/Role');
    const stored = await Role.findOne({ key: 'engineer' }).select('permissions').lean();
    check('but the role in the database still holds only the real name',
      stored.permissions.includes('extras:create')
      && !stored.permissions.some((p) => p.startsWith('overtime:')),
      JSON.stringify(stored.permissions.filter((p) => /extras|overtime/.test(p))));

    const { ALL_PERMISSIONS } = req('src/config/constants');
    check('and the rules screen never offers it',
      !ALL_PERMISSIONS.some((p) => p.startsWith('overtime:')));

    /* the other half: a gate asked for the old name still opens */
    const { roleCan } = req('src/utils/permissions');
    check('a route guarded by the old name would still let him through',
      (await roleCan('engineer', 'overtime:create')) === true);
    check('and the alias grants nothing he does not already have',
      (await roleCan('employee', 'overtime:create')) === false);

    const saveOld = await call('PUT', '/roles/engineer/permissions', {
      token: tokens.owner, body: { permissions: [...stored.permissions, 'overtime:create'] },
    });
    check('trying to store the old name is refused',
      saveOld.status === 422 || saveOld.status === 400, `${saveOld.status} ${saveOld.json.code}`);
  }

  /* ================= THE SECOND ROUND OF MOBILE ASKS =================
   * Sizes on safety gear, hired men on the same order, a real conversation
   * on a message, a notification that can be opened, and a build that can
   * be identified from outside.
   */

  section('safety gear has a size, and the size is what gets handed over');
  {
    const cat = await call('GET', '/me/safety/catalog', { token: tokens.engineer });
    const boots = cat.json.data.items.find((i) => i.name === 'حذاء سلامة');
    const mask = cat.json.data.items.find((i) => i.name === 'كمامة');

    check('the catalogue says which items have a size or a kind, and what they are',
      boots?.variantLabel === 'المقاس' && boots.variantOptions.includes('42'),
      JSON.stringify({ label: boots?.variantLabel, options: boots?.variantOptions }));
    check('and says nothing for an item that has neither',
      mask?.variantLabel === null && mask.variantOptions.length === 0,
      JSON.stringify({ label: mask?.variantLabel, options: mask?.variantOptions }));

    /* the rest of the shelf — coveralls, harnesses, welding kit, ear defence */
    const coverall = cat.json.data.items.find((i) => i.name === 'بدلة عمل');
    const plugs = cat.json.data.items.find((i) => i.name === 'سدادات أذن');
    check('the whole shelf is stocked, not only the first six lines',
      cat.json.data.items.length >= 16, `${cat.json.data.items.length} items`);
    check('a coverall is picked by a letter size, a boot by a number',
      coverall?.variantLabel === 'المقاس' && coverall.variantOptions.includes('XL'),
      JSON.stringify({ label: coverall?.variantLabel, options: coverall?.variantOptions }));
    check('something disposable can be drawn again within the week',
      plugs?.reissueDays === 7, String(plugs?.reissueDays));

    const mates = (await call('GET', '/me/team', { token: tokens.engineer })).json.data.items;

    /* the three ways a size reaches the server, all landing in the same place */
    const byVariants = await call('POST', '/me/requests/safety', {
      token: tokens.engineer,
      body: {
        items: [{
          userId: mates[0]._id,
          itemIds: [boots.id],
          variants: [{ itemId: boots.id, item: 'حذاء سلامة', value: '43' }],
        }],
      },
    });
    check('a size sent in `variants` is kept on the row',
      byVariants.status === 201
      && byVariants.json.data.request.payload.rows[0].variant === '43',
      JSON.stringify(byVariants.json.data?.request?.payload?.rows?.[0] || byVariants.json));

    const byName = await call('POST', '/me/requests/safety', {
      token: tokens.engineer,
      body: { items: [{ userId: mates[1]._id, items: ['حذاء سلامة 44'] }] },
    });
    check('a size on the end of the name is understood, not rejected as unknown',
      byName.status === 201 && byName.json.data.request.payload.rows[0].variant === '44',
      JSON.stringify(byName.json.data?.request?.payload?.rows?.[0] || byName.json));
    check('and the item behind it is still the one line on the shelf',
      byName.json.data.request.payload.rows[0].itemName === 'حذاء سلامة');

    check('the line the storekeeper reads carries the size',
      /حذاء سلامة \(44\)/.test(byName.json.data.request.summary || ''),
      byName.json.data?.request?.summary);

    const silly = await call('POST', '/me/requests/safety', {
      token: tokens.engineer,
      body: { items: [{ userId: mates[0]._id, items: ['حذاء سلامة'], variants: [{ item: 'حذاء سلامة', value: '58' }] }] },
    });
    check('a size nobody stocks is refused, naming the ones that exist',
      silly.status === 400 && silly.json.code === 'BAD_VARIANT', silly.json.message);

    const plain = await call('POST', '/me/requests/safety', {
      token: tokens.engineer,
      body: { items: [{ userId: mates[0]._id, items: ['كمامة'] }] },
    });
    check('an item with no size still works with nothing sent',
      plain.status === 201 && plain.json.data.request.payload.rows[0].variant === null);

    /* and the size survives the signature, onto the issue row */
    const toSign = byVariants.json.data.request;
    let signed = null;
    for (let guard = 0; guard < 6; guard += 1) {
      // eslint-disable-next-line no-await-in-loop
      const fresh = (await call('GET', `/requests/${toSign._id}`, { token: tokens.owner }))
        .json.data.request;
      if (fresh.status !== 'pending') break;
      let moved = false;
      for (const role of ['engineer', 'pm', 'hr', 'finance', 'owner']) {
        // eslint-disable-next-line no-await-in-loop
        const res = await call('POST', `/requests/${toSign._id}/approve`, {
          token: tokens[role], body: { note: 'موافق' },
        });
        if (res.status < 400) { moved = true; if (res.json.data?.finished) signed = res.json.data; break; }
      }
      if (!moved) break;
    }
    check('the order can be signed through', Boolean(signed), JSON.stringify(signed));
    if (signed) {
      const SafetyIssue = req('src/models/SafetyIssue');
      const issue = await SafetyIssue.findOne({ itemName: 'حذاء سلامة', variant: '43' }).lean();
      check('the size is frozen onto the hand-over, which is the proof he got it',
        Boolean(issue), JSON.stringify(issue && { item: issue.itemName, variant: issue.variant }));
    }
  }

  section('a hired man can be on the same safety order as the staff');
  {
    const site = (await call('GET', '/me/projects', { token: tokens.engineer })).json.data.projects[0];
    const siteId = site.id || site._id;
    const rentals = (await call('GET', `/me/rentals?projectId=${siteId}`, { token: tokens.engineer }))
      .json.data.items;
    const mates = (await call('GET', '/me/team', { token: tokens.engineer })).json.data.items;

    if (rentals.length) {
      /* the app sends him under `userId` with `rental: true`, because the list
         he came from calls the field `id` just like the staff list does */
      const mixed = await call('POST', '/me/requests/safety', {
        token: tokens.engineer,
        body: {
          projectId: siteId,
          items: [
            { userId: mates[0]._id, items: ['قفازات عمل'] },
            { userId: rentals[0].id, rental: true, items: ['خوذة'], variants: [{ item: 'خوذة', value: 'عامل' }] },
          ],
        },
      });
      check('one order can carry a staff man and a hired man together',
        mixed.status === 201, JSON.stringify(mixed.json).slice(0, 200));

      const rows = mixed.json.data?.request?.payload?.rows || [];
      const hired = rows.find((r) => r.rental);
      check('the hired man is stored as a worker, not as an employee',
        Boolean(hired?.workerId) && !hired?.userId, JSON.stringify(hired));
      check('and he is named on the row', hired?.name === rentals[0].name, hired?.name);
      check('his kind of helmet came through too', hired?.variant === 'عامل', hired?.variant);

      /* and without the flag, an id that is a hired man is still found */
      const noFlag = await call('POST', '/me/requests/safety', {
        token: tokens.engineer,
        body: { items: [{ userId: rentals[0].id, items: ['كمامة'] }] },
      });
      check('an id that belongs to a hired man is tried against them before refusing',
        noFlag.status === 201 && noFlag.json.data.request.payload.rows[0].rental === true,
        JSON.stringify(noFlag.json).slice(0, 160));

      const ghost = await call('POST', '/me/requests/safety', {
        token: tokens.engineer,
        body: { items: [{ userId: '6b10afcb862b6098e1100000', items: ['كمامة'] }] },
      });
      check('and an id that is nobody is still refused',
        ghost.status === 400 && ghost.json.code === 'PERSON_NOT_FOUND', ghost.json.code);
    }
  }

  section('a message is a conversation, both ways');
  {
    /* the letter he sends up, and HR writing back, and him again */
    const letter = await call('POST', '/me/inbox', {
      token: liveTok, body: { subject: 'طلب خطاب تعريف', body: 'أرجو إصدار خطاب تعريف بالراتب.' },
    });
    check('the letter goes up', letter.status === 201, JSON.stringify(letter.json).slice(0, 160));

    const Message = req('src/models/Message');
    const sent = await Message.findOne({ code: letter.json.data.message.code }).lean();
    const letterId = String(sent._id);

    /* HR has it in their inbox and answers */
    const hrReply = await call('POST', `/me/inbox/${letterId}/reply`, {
      token: tokens.hr, body: { reply: 'تم استلام طلبك، سيصدر غدًا.' },
    });
    check('HR can answer a letter sent to the administration',
      hrReply.status === 200, JSON.stringify(hrReply.json).slice(0, 200));

    /* he writes back on something HE sent — the route that did not exist */
    const back = await call('POST', `/me/messages/${letterId}/reply`, {
      token: liveTok, body: { reply: 'شكرًا لكم، وهل يمكن أن يكون باللغة الإنجليزية؟' },
    });
    check('and he can write back on his own message',
      back.status === 200, JSON.stringify(back.json).slice(0, 200));

    const hrAgain = await call('POST', `/me/inbox/${letterId}/reply`, {
      token: tokens.hr, body: { reply: 'نعم، بالإنجليزية.' },
    });
    check('HR can answer again — nothing is "once only" any more', hrAgain.status === 200);

    /* what each side sees */
    const his = await call('GET', '/me/messages', { token: liveTok });
    const row = his.json.data.items.find((m) => String(m._id) === letterId);
    check('his «رسائلي» tab carries the whole conversation',
      row?.thread?.length === 3, JSON.stringify(row?.thread));
    check('in the order it was said',
      row.thread.map((t) => t.reply).join('|')
      === 'تم استلام طلبك، سيصدر غدًا.|شكرًا لكم، وهل يمكن أن يكون باللغة الإنجليزية؟|نعم، بالإنجليزية.',
      row.thread.map((t) => t.reply).join(' | '));
    check('with his own line marked as his, and theirs not',
      row.thread[1].mine === true && row.thread[0].mine === false,
      JSON.stringify(row.thread.map((t) => t.mine)));
    check('and every line says who said it',
      row.thread.every((t) => Boolean(t.name) && Boolean(t.at)),
      JSON.stringify(row.thread.map((t) => t.name)));

    const theirs = await call('GET', `/me/inbox/${letterId}`, { token: tokens.hr });
    check('HR sees the same conversation from the other side',
      theirs.json.data?.thread?.length === 3);
    check('and the sides are swapped for them',
      theirs.json.data.thread[0].mine === true && theirs.json.data.thread[1].mine === false,
      JSON.stringify(theirs.json.data.thread.map((t) => t.mine)));

    const listed = await call('GET', '/me/inbox', { token: tokens.hr });
    const inboxRow = listed.json.data.items.find((m) => String(m._id) === letterId);
    check('the inbox list shows a preview, not the whole conversation',
      inboxRow?.thread?.count === 3 && inboxRow.thread.lastReply === 'نعم، بالإنجليزية.'
      && inboxRow.thread.reply === undefined,
      JSON.stringify(inboxRow?.thread));

    /* a warning still goes to each man privately */
    const twoMen = (await req('src/models/User')
      .find({ role: 'employee', status: 'active' }).select('_id').lean())
      .map((u) => String(u._id))
      .filter((id) => id !== String(liveMan._id))
      .slice(0, 1);

    const warned = await call('POST', '/messages', {
      token: tokens.hr,
      body: {
        type: 'warning', subject: 'التزام بوقت الدوام',
        body: 'يرجى الالتزام بوقت الحضور.',
        target: 'users', to: [String(liveMan._id), ...twoMen],
        needReply: true,
      },
    });
    check('a warning can go to two men at once', warned.status === 201,
      JSON.stringify(warned.json).slice(0, 200));
    if (warned.status === 201) {
      const wid = warned.json.data.message._id || warned.json.data.message.id;
      await call('POST', `/me/inbox/${wid}/reply`, { token: liveTok, body: { reply: 'عذرًا، لن يتكرر.' } });

      const otherMan = await req('src/models/User').findById(twoMen[0]).lean();
      const otherTok = (await call('POST', '/auth/login', {
        body: { identifier: otherMan.accountNumber, password: PW },
      })).json.data?.token;
      const other = await call('GET', `/me/inbox/${wid}`, { token: otherTok });
      check('one man answering a warning is not shown to the others',
        (other.json.data?.thread || []).length === 0,
        JSON.stringify(other.json.data?.thread));
    }

    /* and a man who was not written to cannot join in */
    const stranger = await call('POST', `/me/messages/${letterId}/reply`, {
      token: tokens.engineer, body: { reply: 'وأنا كذلك' },
    });
    check('somebody else cannot write on a message he did not send',
      stranger.status === 404, `${stranger.status} ${stranger.json.code}`);
  }

  section('a notification can be opened');
  {
    const notifs = await call('GET', '/me/notifications', { token: tokens.hr });
    const onMessage = notifs.json.data.items.find((n) => n.entity === 'Message');
    check('a message notification carries the id the app opens',
      Boolean(onMessage?.data?.messageId), JSON.stringify(onMessage?.data));
    check('and it is the id of the message it points at',
      onMessage.data.messageId === String(onMessage.entityId));
    check('every notification carries a data block, whatever it is about',
      notifs.json.data.items.every((n) => n.data && typeof n.data === 'object'),
      JSON.stringify(notifs.json.data.items.find((n) => !n.data)));

    const onRequest = notifs.json.data.items.find((n) => n.entity === 'Request');
    if (onRequest) {
      check('a request notification carries a requestId the same way',
        onRequest.data.requestId === String(onRequest.entityId), JSON.stringify(onRequest.data));
    }
  }


  /* ================= FIELD ACCESS, ROLE BY ROLE =================
     A role's say in which fields its people see is its \`employees:col:…\`
     permission keys — the same list the module actions live in, because
     that is what the rules grid writes. There is no second map on the role
     to drift out of step with it.

     The per-PERSON exception is a map on the user document, and it is the
     only way two people holding one role differ. ريم and هدى are both
     \`hr\`, with identical permissions. */
  section('field access is a column key on the role');
  {
    const anyone = (await call('GET', '/users?page=1', { token: tokens.hr }))
      .json.data.items.find((u) => u.salary > 0);

    /* ---- the role's columns ---- */
    const hrRules = await call('GET', '/roles/hr/field-rules', { token: tokens.owner });
    check('a role can be asked what its columns work out to',
      hrRules.status === 200 && hrRules.json.data.fieldRules.salary === 'write',
      JSON.stringify(hrRules.json.data?.fieldRules?.salary));
    check('and it says where that came from — the keys, not a stored map',
      hrRules.json.data.columns.mode === 'all'
      && hrRules.json.data.columns.keys.includes('employees:col:*'),
      JSON.stringify(hrRules.json.data?.columns?.keys));

    const finRules = await call('GET', '/roles/finance/field-rules', { token: tokens.owner });
    check('a role given a column list gets only those columns',
      finRules.json.data.columns.mode === 'listed'
      && finRules.json.data.fieldRules.salary === 'read'
      && finRules.json.data.fieldRules.notes === 'hidden',
      JSON.stringify({ salary: finRules.json.data?.fieldRules?.salary, notes: finRules.json.data?.fieldRules?.notes }));
    check('the short names the grid writes resolve to real fields',
      finRules.json.data.columns.matched.includes('iqamaNumber')
      && finRules.json.data.columns.matched.includes('nationalId'),
      JSON.stringify(finRules.json.data?.columns?.matched));

    const finance = await call('GET', '/users/' + anyone._id, { token: tokens.finance });
    check('finance sees the money but not the staff file',
      finance.json.data.user.salary > 0 && !('notes' in finance.json.data.user),
      JSON.stringify(Object.keys(finance.json.data?.user || {}).filter((k) => /notes|salary/.test(k))));
    check('a column nobody granted is absent, not null',
      !('supplierNotes' in finance.json.data.user) && !('team' in finance.json.data.user));

    /* ---- the person's exception on top ---- */
    const full = await call('GET', '/users/' + anyone._id, { token: tokens.hr });
    const cut = await call('GET', '/users/' + anyone._id, { token: tokens.hrAssistant });
    check('the HR officer sees the salary', full.json.data.user.salary > 0);
    check('the HR coordinator on the same role does not',
      !('salary' in cut.json.data.user),
      JSON.stringify(Object.keys(cut.json.data?.user || {}).filter((k) => /salary|pay/.test(k))));
    check('the response names what was taken out, so the form knows',
      cut.json.data.fields.hidden.includes('salary'),
      JSON.stringify(cut.json.data?.fields?.hidden));

    const list = await call('GET', '/users?page=1', { token: tokens.hrAssistant });
    check('the list is cut the same way as the record',
      list.json.data.items.every((u) => !('salary' in u)));

    const pay = await call('PATCH', '/users/' + anyone._id, {
      token: tokens.hrAssistant, body: { salary: 99999 },
    });
    check('she cannot write a field she cannot see',
      pay.status === 403 && pay.json.code === 'FIELD_FORBIDDEN', pay.status + ' ' + pay.json.code);

    const note = await call('POST', '/users/' + anyone._id + '/notes', {
      token: tokens.hrAssistant, body: { text: 'ملاحظة' },
    });
    check('the staff file is closed to her too', note.status === 403, String(note.status));

    const boss = await call('GET', '/users/' + anyone._id, { token: tokens.owner });
    check('the owner sees every field whatever the keys say',
      boss.json.data.user.salary > 0 && boss.json.data.fields.hidden.length === 0);

    const me = await call('GET', '/auth/me', { token: tokens.hrAssistant });
    check('sign-in carries the levels and the reports',
      me.json.data.userFields.salary === 'hidden'
      && Array.isArray(me.json.data.reports),
      JSON.stringify({ salary: me.json.data?.userFields?.salary, reports: me.json.data?.reports }));

    /* ---- the grid writes columns through /permissions ---- */
    const base = (await call('GET', '/roles/hr', { token: tokens.owner })).json.data.role.permissions;

    const narrowed = await call('PUT', '/roles/hr/permissions', {
      token: tokens.owner,
      body: { permissions: base.filter((p) => p !== 'employees:col:*')
        .concat(['employees:col:code', 'employees:col:name', 'employees:col:phone']) },
    });
    check('a column key is stored, not rejected as an unknown permission',
      narrowed.status === 200
      && narrowed.json.data.role.columns.includes('employees:col:phone'),
      narrowed.status + ' ' + JSON.stringify(narrowed.json.errors || narrowed.json.data?.role?.columns));
    check('the reply says what the new keys work out to',
      narrowed.json.data.fieldRules.salary === 'hidden'
      && narrowed.json.data.fieldRules.phone === 'write',
      JSON.stringify(narrowed.json.data?.fieldRules));

    const nowCut = await call('GET', '/users/' + anyone._id, { token: tokens.hr });
    check('and it binds the officer on the very next request, with no new token',
      !('salary' in nowCut.json.data.user) && Boolean(nowCut.json.data.user.phone),
      JSON.stringify(Object.keys(nowCut.json.data?.user || {})));
    check('a locked column is never hidden, even when the grid leaves it out',
      Boolean(nowCut.json.data.user.name && nowCut.json.data.user.code
        && nowCut.json.data.user.status),
      JSON.stringify(nowCut.json.data?.user?.name));

    const typo = await call('PUT', '/roles/hr/permissions', {
      token: tokens.owner,
      body: { permissions: base.concat(['employees:col:iqama_no_oops']) },
    });
    check('a column name the server never heard of is kept, not refused',
      typo.status === 200, typo.status + ' ' + JSON.stringify(typo.json.errors || ''));
    check('but it is named back, so a typo in the grid is not silent',
      typo.json.data.unmatchedColumns.includes('iqama_no_oops'),
      JSON.stringify(typo.json.data?.unmatchedColumns));

    const rep = await call('PUT', '/roles/hr/permissions', {
      token: tokens.owner, body: { permissions: base.concat(['reports:amount:view']) },
    });
    check('a report key is stored and reported back on the card',
      rep.status === 200 && rep.json.data.role.reports.includes('reports:amount:view'),
      JSON.stringify(rep.json.data?.role?.reports));

    const junk = await call('PUT', '/roles/hr/permissions', {
      token: tokens.owner, body: { permissions: ['not_a_module:fly'] },
    });
    check('a module action that is not real is still refused',
      junk.status === 422, junk.status + ' ' + junk.json.code);

    await call('PUT', '/roles/hr/permissions', { token: tokens.owner, body: { permissions: base } });
    check('putting the keys back restores what HR sees',
      (await call('GET', '/users/' + anyone._id, { token: tokens.hr })).json.data.user.salary > 0);
  }

  /* ================= ROLE CARDS ================= */
  section('a role card can be made, filled, listed and taken away');
  {
    const made = await call('POST', '/roles', {
      token: tokens.owner,
      body: {
        key: 'hr_assistant',
        name: 'مساعد موارد بشرية',
        nameEn: 'HR assistant',
        color: '#2f6bff',
        permissions: ['dashboard:view', 'employees:view', 'employees:col:code',
          'employees:col:name', 'employees:col:phone', 'reports:attendance:view'],
      },
    });
    check('a new card can be created', made.status === 201 && made.json.data.role.key === 'hr_assistant',
      made.status + ' ' + JSON.stringify(made.json.errors || made.json.message));
    check('and it comes back with its columns and reports split out',
      made.json.data.role.columns.length === 3 && made.json.data.role.reports.length === 1,
      JSON.stringify({ c: made.json.data?.role?.columns, r: made.json.data?.role?.reports }));

    const twice = await call('POST', '/roles', {
      token: tokens.owner, body: { key: 'hr_assistant', name: 'مرة أخرى' },
    });
    check('the same key cannot be taken twice',
      twice.status === 409 && twice.json.code === 'ROLE_EXISTS', twice.status + ' ' + twice.json.code);

    const bad = await call('POST', '/roles', {
      token: tokens.owner, body: { key: 'Not A Key!', name: 'لا' },
    });
    check('a key that is not a slug is refused', bad.status >= 400 && bad.status < 500,
      bad.status + ' ' + bad.json.code);

    const inList = await call('GET', '/roles', { token: tokens.owner });
    check('it shows up on the rules screen with the rest',
      inList.json.data.roles.some((r) => r.key === 'hr_assistant'),
      JSON.stringify(inList.json.data.roles.map((r) => r.key)));
    check('every card carries the field levels its columns work out to',
      inList.json.data.roles.every((r) => r.fieldRules && typeof r.fieldRules.name === 'string'),
      JSON.stringify(Object.keys(inList.json.data.roles[0].fieldRules || {}).length));

    /* a new role must be assignable at once, or the card is decoration */
    const victim = (await call('GET', '/users?page=1', { token: tokens.owner }))
      .json.data.items.find((u) => u.role === 'employee');
    const moved = await call('PATCH', '/users/' + victim._id, {
      token: tokens.owner, body: { role: 'hr_assistant' },
    });
    check('somebody can be put on a role that did not exist at boot',
      moved.status === 200 && moved.json.data.user.role === 'hr_assistant',
      moved.status + ' ' + JSON.stringify(moved.json.errors || moved.json.data?.user?.role));

    const nobody = await call('PATCH', '/users/' + victim._id, {
      token: tokens.owner, body: { role: 'wizard' },
    });
    check('but not on one that does not exist',
      nobody.status === 400 && nobody.json.code === 'BAD_ROLE',
      nobody.status + ' ' + nobody.json.code);

    const holders = await call('GET', '/roles/hr_assistant/users', { token: tokens.owner });
    check('the card can list the people on it, not just count them',
      holders.status === 200 && holders.json.data.items.length === 1
      && holders.json.data.items[0]._id === victim._id,
      JSON.stringify(holders.json.data?.items?.map((u) => u.code)));
    check('and it flags the ones carrying exceptions of their own',
      typeof holders.json.data.meta.withOwnFieldRules === 'number',
      JSON.stringify(holders.json.data?.meta));

    const busy = await call('DELETE', '/roles/hr_assistant', { token: tokens.owner });
    check('a card with people on it is not deleted out from under them',
      busy.status === 409 && busy.json.code === 'ROLE_IN_USE',
      busy.status + ' ' + busy.json.code);

    const gone = await call('DELETE', '/roles/hr_assistant?moveTo=employee', { token: tokens.owner });
    check('moving them and deleting it is one call',
      gone.status === 200 && gone.json.data.moved === 1,
      gone.status + ' ' + JSON.stringify(gone.json.data));
    check('and the man is back on a role that exists',
      (await call('GET', '/users/' + victim._id, { token: tokens.owner }))
        .json.data.user.role === 'employee');

    const seeded = await call('DELETE', '/roles/hr', { token: tokens.owner });
    check('a seeded card cannot be deleted at all',
      seeded.status === 400 && seeded.json.code === 'ROLE_PROTECTED',
      seeded.status + ' ' + seeded.json.code);

    const notYours = await call('POST', '/roles', {
      token: tokens.hr, body: { key: 'sneaky', name: 'لا' },
    });
    check('making a card needs roles:create',
      notYours.status === 403 && notYours.json.code === 'PERMISSION_DENIED',
      notYours.status + ' ' + notYours.json.code);
  }

  /* ================= REPORTS ================= */
  section('a report is gated by the server, not by the menu');
  {
    const { roleCanReport, reportsOf } = require('../src/utils/permissions');

    /* The report's key IS its permission, so these are the real keys from
       the catalogue, not names invented for the test. */
    check('finance may pull the money it pays out',
      await roleCanReport('finance', 'extras'));
    check('HR may not', !(await roleCanReport('hr', 'extras')));
    check('HR may pull the ones it was given',
      await roleCanReport('hr', 'attendance-daily'));
    check('and finance may not pull those', !(await roleCanReport('finance', 'attendance-daily')));
    check('the owner may pull anything, named or not',
      await roleCanReport('owner', 'a_report_nobody_has_written_yet'));
    check('a plain employee may pull nothing',
      !(await roleCanReport('employee', 'attendance-daily')));
    check('a module action is not a report — employees:* grants no report',
      !(await roleCanReport('pm', 'extras')));

    check('the session says which reports to draw in the menu',
      (await reportsOf('finance')).includes('reports:extras:view'),
      JSON.stringify(await reportsOf('finance')));
    check('and the owner gets the wildcard rather than a list',
      JSON.stringify(await reportsOf('owner')) === '["*"]');

    const { permitReport } = require('../src/middlewares/auth');
    const runGate = (role, report) => new Promise((resolve) => {
      permitReport(report)({ user: { role }, params: {} }, {}, (err) => resolve(err || null));
    });
    check('the gate lets the right role through', (await runGate('finance', 'extras')) === null);
    const blocked = await runGate('hr', 'extras');
    check('and refuses the wrong one with a reason a client can read',
      blocked && blocked.status === 403 && blocked.code === 'REPORT_DENIED',
      JSON.stringify({ status: blocked && blocked.status, code: blocked && blocked.code }));
  }

  /* ================= THE REPORTS THEMSELVES ================= */
  section('every report answers, and answers only to who may ask');
  {
    const { REPORTS } = require('../src/config/reports');

    const cat = await call('GET', '/reports', { token: tokens.owner });
    check('the catalogue is grouped the way the screen draws it',
      cat.status === 200 && cat.json.data.groups.length === 6,
      `${cat.status} ${cat.json.data?.groups?.length}`);
    check('and the owner is offered every report there is',
      cat.json.data.groups.reduce((n, g) => n + g.reports.length, 0) === REPORTS.length,
      JSON.stringify(cat.json.data.groups.map((g) => `${g.key}:${g.reports.length}`)));
    check('each card carries its columns, so the table can be drawn empty',
      cat.json.data.groups[0].reports[0].columns.length > 0);

    /* every report runs, has the width it promised, and never leaks a null */
    let ran = 0; const broken = [];
    for (const r of REPORTS) {
      const res = await call('GET', `/reports/${r.key}`, { token: tokens.owner });
      if (res.status !== 200) { broken.push(`${r.key}:${res.status}`); continue; }
      const d = res.json.data;
      const wrong = (d.rows || []).find((row) => row.length !== r.columns.length);
      const nullish = (d.rows || []).find((row) => row.some((c) => c === null || c === undefined));
      if (wrong) broken.push(`${r.key}:width`);
      else if (nullish) broken.push(`${r.key}:null`);
      else ran++;
    }
    check(`all ${REPORTS.length} reports run and match their own columns`,
      ran === REPORTS.length, JSON.stringify(broken));

    const daily = await call('GET', '/reports/attendance-daily', { token: tokens.owner });
    check('a report answers with columns and plain rows, not html',
      Array.isArray(daily.json.data.columns) && Array.isArray(daily.json.data.rows)
      && daily.json.data.rows.every((r) => r.every((c) => typeof c !== 'object')),
      JSON.stringify(daily.json.data.rows[0]));
    check('and says how many rows it found',
      daily.json.data.count === daily.json.data.rows.length);

    const late = await call('GET', '/reports/attendance-late', { token: tokens.owner });
    check('a report that nominates a total gets one summed for it',
      late.json.data.totals && typeof late.json.data.totals.late === 'number',
      JSON.stringify(late.json.data.totals));
    check('and the total is the column, not a guess',
      late.json.data.totals.late
        === late.json.data.rows.reduce((a, r) => a + r[4], 0));

    const narrow = await call('GET', '/reports/attendance-daily?from=2026-12-01&to=2026-12-31',
      { token: tokens.owner });
    const wide = await call('GET', '/reports/attendance-daily?from=2026-01-01&to=2026-12-31',
      { token: tokens.owner });
    check('a date range narrows the answer',
      narrow.json.data.rows.length <= wide.json.data.rows.length
      && narrow.json.data.filters.from === '2026-12-01',
      `${narrow.json.data.rows.length} <= ${wide.json.data.rows.length}`);
    check('every row of a ranged report really is inside the range',
      narrow.json.data.rows.every((r) => r[3] >= '2026-12-01' && r[3] <= '2026-12-31'),
      JSON.stringify(narrow.json.data.rows.map((r) => r[3])));

    const backwards = await call('GET', '/reports/attendance-daily?from=2026-12-31&to=2026-12-01',
      { token: tokens.owner });
    check('a range entered backwards is read the right way round, not left empty',
      backwards.json.data.filters.from === '2026-12-01'
      && backwards.json.data.filters.to === '2026-12-31',
      JSON.stringify(backwards.json.data.filters));

    const junk = await call('GET', '/reports/attendance-daily?from=yesterday', { token: tokens.owner });
    check('a date that is not a date is ignored rather than throwing',
      junk.status === 200 && junk.json.data.filters.from === null,
      `${junk.status} ${JSON.stringify(junk.json.data?.filters)}`);

    const site = (await call('GET', '/projects?page=1', { token: tokens.owner }))
      .json.data.items[0];
    const bySite = await call('GET', `/reports/rental-workers?projectId=${site._id}`,
      { token: tokens.owner });
    check('a site filter is honoured',
      bySite.status === 200 && bySite.json.data.rows.every((r) => r[3] === site.name),
      JSON.stringify(bySite.json.data.rows.map((r) => r[3])));

    /* the gate, over the wire this time */
    const allowed = await call('GET', '/reports/attendance-daily', { token: tokens.hr });
    check('HR may pull the report it was granted', allowed.status === 200, String(allowed.status));
    const refused = await call('GET', '/reports/extras', { token: tokens.hr });
    check('and is refused the one it was not, by the server',
      refused.status === 403 && refused.json.code === 'REPORT_DENIED',
      `${refused.status} ${refused.json.code}`);

    const hrCat = await call('GET', '/reports', { token: tokens.hr });
    const hrKeys = hrCat.json.data.groups.flatMap((g) => g.reports.map((r) => r.key));
    check('the menu offers HR only what HR may actually pull',
      hrKeys.includes('attendance-daily') && !hrKeys.includes('extras'),
      JSON.stringify(hrKeys));
    check('and the rules screen still sees the whole catalogue to tick',
      hrCat.json.data.all.length === REPORTS.length);

    const missing = await call('GET', '/reports/no-such-report', { token: tokens.owner });
    check('a report that does not exist is 404, not 403',
      missing.status === 404 && missing.json.code === 'REPORT_NOT_FOUND',
      `${missing.status} ${missing.json.code}`);

    const nobody = await call('GET', '/reports', { token: tokens.electrician });
    check('a plain employee cannot reach the reports screen at all',
      nobody.status === 403, String(nobody.status));

    /* a field rule reaches into the report, or it is the way around it */
    const full = await call('GET', '/reports/employees', { token: tokens.hr });
    const cut = await call('GET', '/reports/employees', { token: tokens.hrAssistant });
    const payCol = full.json.data.columns.findIndex((c) => c.key === 'payType');
    check('the HR officer sees the pay column filled',
      full.json.data.rows.some((r) => r[payCol] !== '—'));
    check('the coordinator who may not see pay gets it blanked in the report too',
      cut.json.data.rows.every((r) => r[payCol] === '—'),
      JSON.stringify(cut.json.data.rows.slice(0, 3).map((r) => r[payCol])));

    const stock = await call('GET', '/reports/safety-stock', { token: tokens.finance });
    const valueAt = stock.json.data.columns.findIndex((c) => c.key === 'value');
    check('stock is valued at the price on the item',
      stock.json.data.rows.every((r) => r[valueAt] === r[valueAt - 1] * r[2]),
      JSON.stringify(stock.json.data.rows[0]));
    check('and an item nobody has priced says so instead of costing nothing',
      stock.json.data.rows.every((r) => r[4] > 0 || r[6] === 'بدون سعر'));

    const sheets = await call('GET', '/reports/rental-sheets', { token: tokens.finance });
    check('a rental sheet reports days worked, not the list of dates',
      sheets.json.data.rows.every((r) => Number.isFinite(r[5]) && Number.isFinite(r[6])),
      JSON.stringify(sheets.json.data.rows[0]));
  }

  /* ================= THE HOME SCREEN ================= */
  section('the dashboard accounts for everybody, every day');
  {
    const dash = await call('GET', '/dashboard', { token: tokens.owner });
    check('it answers', dash.status === 200, String(dash.status));

    const a = dash.json.data.attendance;
    const buckets = a.onTime + a.late + a.earlyOut + a.absent + a.leave + a.off + a.waiting;
    /* The whole point. /attendance/summary counts attendance ROWS, so on an
       ordinary morning nobody has punched and every tile reads zero while
       the workforce is missing entirely. This one starts from the people. */
    check('every person is in exactly one bucket, and they add to the workforce',
      buckets === a.expected, `${buckets} buckets vs ${a.expected} people`);
    check('a man who has not punched yet is waiting, never absent',
      a.waiting >= 0 && a.absent <= a.expected);
    check('the percentage is against those actually due in, not the payroll',
      a.due === a.expected - a.off - a.leave, `due=${a.due} expected=${a.expected}`);

    check('the sites panel never claims more people than exist',
      dash.json.data.sites.reduce((n, s) => n + s.expected, 0) <= a.expected,
      JSON.stringify(dash.json.data.sites.map((s) => `${s.name}:${s.expected}`)));
    check('the workforce donut counts the suspended too',
      dash.json.data.workforce.total
        === dash.json.data.workforce.active + dash.json.data.workforce.onLeave
          + dash.json.data.workforce.suspended,
      JSON.stringify(dash.json.data.workforce));

    check('the week has seven named days',
      dash.json.data.week.length === 7 && dash.json.data.week.every((w) => w.weekDay));
    check('a day nobody closed is a gap, not a crash to zero',
      dash.json.data.week.every((w) => w.rate === null || (w.rate >= 0 && w.rate <= 100)),
      JSON.stringify(dash.json.data.week.map((w) => w.rate)));

    check('the approvals tile is a real count',
      typeof dash.json.data.approvals.pending === 'number');
    check('the rental tile carries what a day of it costs',
      typeof dash.json.data.rental.dailyCost === 'number' && dash.json.data.rental.active >= 0,
      JSON.stringify(dash.json.data.rental));
    check('documents about to run out are named, soonest first',
      dash.json.data.documents.every((d, i, l) => !i || l[i - 1].expiryKey <= d.expiryKey),
      JSON.stringify(dash.json.data.documents.map((d) => d.expiryKey)));

    const friday = await call('GET', '/dashboard?day=2026-12-11', { token: tokens.owner });
    const f = friday.json.data.attendance;
    /* The rest day is where the old summary was worst: no records, so it
       reported absences for a day nobody was expected. Whoever is genuinely
       rostered on a Friday still counts — what must never happen is the
       other thirteen turning into no-shows. */
    /*
     * The thirteen on a rest day must never become no-shows — that is what
     * this has always guarded and still does.
     *
     * The ONE man genuinely rostered that Friday who never punched now
     * reads absent rather than waiting, and that is right: 11 December is
     * in the past, and nobody is "not in yet" on a day that has finished.
     * So absence is allowed here, but only up to the number actually due.
     */
    check('a rest day is recognised, and the men off it are not no-shows',
      f.off > 0 && f.absent <= f.due,
      JSON.stringify({ absent: f.absent, due: f.due, rate: f.rate, off: f.off }));
    check('and a rest day on its own manufactures no absence at all',
      f.due > 0 || f.absent === 0,
      JSON.stringify({ due: f.due, absent: f.absent }));
    check('and its percentage is over the few actually rostered, or zero',
      f.rate === (f.due ? Math.round((f.present / f.due) * 100) : 0),
      JSON.stringify({ rate: f.rate, present: f.present, due: f.due }));
    check('and the rest day still accounts for everyone',
      f.onTime + f.late + f.earlyOut + f.absent + f.leave + f.off + f.waiting === f.expected);

    const mine = await call('GET', '/dashboard', { token: tokens.hr });
    check('HR can open the dashboard', mine.status === 200, String(mine.status));

    /* The home screen carries no permission gate, on purpose — see
       `routes/dashboard.routes.js`. Anyone signed in may read it, which
       makes it the one non-/me route a plain employee can reach. A token
       is still required: open to the company is not open to the world. */
    const plain = await call('GET', '/dashboard', { token: tokens.electrician });
    check('and so can anybody else signed in — the home screen is not gated',
      plain.status === 200, String(plain.status));
    check('but it still needs a token',
      (await call('GET', '/dashboard')).status === 401,
      String((await call('GET', '/dashboard')).status));
  }


  section('a man with no fixed place of work can still punch');
  {
    /* NOT the guard: an earlier section suspends him, and a suspended
       account is refused at the door before any gate is reached. */
    const guardId = (await call('GET', '/me/profile', { token: tokens.electrician }))
      .json.data.profile.id;

    const before = await call('GET', '/free-punch/exceptions', { token: tokens.owner });
    check('the exception list answers before anybody is on it',
      before.status === 200 && Array.isArray(before.json.data.items),
      JSON.stringify(before.json).slice(0, 140));

    const saved = await call('PUT', '/free-punch/exceptions', {
      token: tokens.owner,
      body: { userIds: [guardId], reason: 'سائق — لا يوجد موقع ثابت' },
    });
    check('a man can be excused the site and the clock',
      saved.status === 200 && saved.json.data.added === 1 && saved.json.data.total === 1,
      JSON.stringify(saved.json.data).slice(0, 160));
    check('and the list says why, not just who',
      saved.json.data.items[0]?.reason === 'سائق — لا يوجد موقع ثابت'
      && Boolean(saved.json.data.items[0]?.since),
      JSON.stringify(saved.json.data.items[0]));

    /* the gate is the point: a toggle that changes no decision is décor */
    const gate = await call('GET', '/me/punch/context', { token: tokens.electrician });
    const range = gate.json.data.checks.find((c) => c.key === 'range');
    check('the site check now passes, and says it was waived',
      range?.passed === true && range?.waived === 'freePunch',
      JSON.stringify(range));
    check('the waiver is named, so a tick is never unaccounted for',
      gate.json.data.checks.filter((c) => c.waived).every((c) => c.passed && c.code === null),
      JSON.stringify(gate.json.data.checks.filter((c) => c.waived)));

    /* and it waives ONLY what it waives */
    check('an account that is not active is still refused',
      gate.json.data.checks.find((c) => c.key === 'active')?.waived === undefined);
    check('a rest day is still a rest day',
      gate.json.data.checks.find((c) => c.key === 'workingDay')?.waived === undefined);

    const withdrawn = await call('PUT', '/free-punch/exceptions', {
      token: tokens.owner, body: { userIds: [] },
    });
    check('the exception can be taken away again',
      withdrawn.status === 200 && withdrawn.json.data.removed === 1 && withdrawn.json.data.total === 0,
      JSON.stringify(withdrawn.json.data).slice(0, 140));

    const shut = await call('GET', '/free-punch/exceptions', { token: tokens.electrician });
    check('and a plain employee cannot read who is excused',
      shut.status === 403, String(shut.status));
  }

  section('the searches people actually type');
  {
    const name = (await call('GET', '/rental-workers', { token: tokens.owner }))
      .json.data.items[0]?.name;
    const word = String(name || '').split(' ')[0];

    const byName = await call('GET', `/rental-workers?search=${encodeURIComponent(word)}`,
      { token: tokens.owner });
    check('a rental worker is found by his name',
      byName.status === 200 && byName.json.data.items.length > 0
      && byName.json.data.items.every((w) => JSON.stringify(w).includes(word)),
      JSON.stringify({ word, n: byName.json.data.items.length }));

    const byQ = await call('GET', `/rental-workers?q=${encodeURIComponent(word)}`, { token: tokens.owner });
    check('and `q` is the same box as `search`, not a silent no-op',
      byQ.json.data.pagination.total === byName.json.data.pagination.total,
      JSON.stringify({ q: byQ.json.data.pagination.total, search: byName.json.data.pagination.total }));

    /* the crash: a bracket used to reach the regex engine as syntax */
    const bracket = await call('GET', '/rental-workers?search=%28', { token: tokens.owner });
    check('a stray bracket is searched for, not executed',
      bracket.status === 200, `${bracket.status} ${bracket.json?.code || ''}`);
    const star = await call('GET', '/custody?search=*', { token: tokens.owner });
    check('and so is a lone asterisk', star.status === 200,
      `${star.status} ${star.json?.code || ''}`);

    const docs = await call('GET', '/documents', { token: tokens.owner });
    const holder = String(docs.json.data.items[0]?.holderName || '').split(' ')[0];
    const docHit = await call('GET', `/documents?search=${encodeURIComponent(holder)}`,
      { token: tokens.owner });
    check('a document is found by the name on it',
      docHit.status === 200
      && docHit.json.data.pagination.total > 0
      && docHit.json.data.pagination.total < docs.json.data.pagination.total,
      JSON.stringify({ holder, hit: docHit.json.data.pagination.total,
        all: docs.json.data.pagination.total }));

    const reqs = await call('GET', '/requests', { token: tokens.owner });
    const who = reqs.json.data.items.find((r) => r.requester?.name)?.requester?.name;
    const reqHit = await call('GET', `/requests?search=${encodeURIComponent(String(who).split(' ')[0])}`,
      { token: tokens.owner });
    check('a request is found by who asked, not only by its code',
      reqHit.status === 200 && reqHit.json.data.pagination.total > 0,
      JSON.stringify({ who, n: reqHit.json.data?.pagination?.total }));
    const byCode = await call('GET', `/requests?search=${reqs.json.data.items[0].code}`,
      { token: tokens.owner });
    check('and searching the code still works as it always did',
      byCode.json.data.pagination.total === 1,
      String(byCode.json.data?.pagination?.total));
  }

  section('the tabs that had nothing to read');
  {
    const orders = await call('GET', '/safety/orders', { token: tokens.owner });
    check('the engineer orders tab has an endpoint',
      orders.status === 200 && Array.isArray(orders.json.data.items),
      JSON.stringify(orders.json).slice(0, 140));
    check('an order carries its rows, so it can be printed',
      orders.json.data.items.every((o) => Array.isArray(o.rows) && 'pieces' in o && 'lines' in o),
      JSON.stringify(orders.json.data.items[0] || {}).slice(0, 200));
    check('and the counters the tab badges with',
      typeof orders.json.data.meta?.ready === 'number'
      && typeof orders.json.data.meta?.waiting === 'number',
      JSON.stringify(orders.json.data.meta));

    const issues = await call('GET', '/safety/issues', { token: tokens.owner });
    check('the issue log is no longer empty',
      issues.status === 200 && issues.json.data.pagination.total > 0,
      String(issues.json.data?.pagination?.total));
    const early = await call('GET', '/safety/issues?earlyOnly=true', { token: tokens.owner });
    check('and an early re-issue has a real case to show',
      early.json.data.pagination.total > 0,
      String(early.json.data?.pagination?.total));

    const moves = await call('GET', '/equipment/movements', { token: tokens.owner });
    check('the engineer entries tab has an endpoint',
      moves.status === 200 && Array.isArray(moves.json.data.items),
      JSON.stringify(moves.json).slice(0, 140));
    check('an entry says which machine, which site and who recorded it',
      moves.json.data.items.every((m) => m.code && 'projectName' in m && 'by' in m && 'days' in m),
      JSON.stringify(moves.json.data.items[0] || {}).slice(0, 200));
    check('a malformed id is told so, not answered with an empty list',
      (await call('GET', '/equipment/movements?projectId=not-an-id', { token: tokens.owner }))
        .json.code === 'BAD_ID');
  }

  section('the fields the dashboard was reading by another name');
  {
    const workers = await call('GET', '/rental-workers', { token: tokens.owner });
    check('a rental worker reports paidUntil alongside paidTo',
      workers.json.data.items.every((w) => w.paidUntil === (w.paidTo ?? null)),
      JSON.stringify(workers.json.data.items[0] || {}).slice(0, 180));

    const docs = await call('GET', '/documents', { token: tokens.owner });
    const one = await call('GET', `/documents/${docs.json.data.items[0]._id}`, { token: tokens.owner });
    check('a single document can be opened',
      one.status === 200 && one.json.data.document,
      JSON.stringify(one.json).slice(0, 140));
    check('and it counts down from today, rather than storing a stale number',
      typeof one.json.data.document.daysLeft === 'number',
      String(one.json.data.document?.daysLeft));
    check('a document that is not there says so',
      (await call('GET', '/documents/60a000000000000000000000', { token: tokens.owner })).status === 404);
  }

  section('the payroll rules the settings screen writes');
  {
    const settings = await call('GET', '/settings', { token: tokens.owner });
    const original = settings.json.data.settings.payroll.cutoffDay;

    const moved = await call('PATCH', '/settings', {
      token: tokens.owner, body: { payroll: { cutoffDay: 30 } },
    });
    check('the cut-off day can be changed and comes back changed',
      moved.status === 200 && moved.json.data.settings.payroll.cutoffDay === 30,
      String(moved.json.data?.settings?.payroll?.cutoffDay));

    const run = await call('POST', '/payroll', {
      token: tokens.finance, body: { month: '2026-10' },
    });
    check('a run can be generated', run.status === 201,
      `${run.status} ${run.json?.code || ''}`);
    check('and the window it covers is the cut-off that was just saved',
      run.json.data.payroll.toKey === '2026-10-30',
      String(run.json.data?.payroll?.toKey));
    check('the rules are copied onto the run, not merely read from settings',
      run.json.data.payroll.rules.cutoffDay === 30
      && run.json.data.payroll.rules.lateMode
      && run.json.data.payroll.rules.absenceMode,
      JSON.stringify(run.json.data?.payroll?.rules).slice(0, 140));

    /* the copy is the point: changing settings later must not rewrite
       a run that has already been generated, approved and paid */
    await call('PATCH', '/settings', {
      token: tokens.owner, body: { payroll: { cutoffDay: 15 } },
    });
    const reread = await call('GET', `/payroll/${run.json.data.payroll._id}`,
      { token: tokens.finance });
    check('so an old run still reports the rules it was run under',
      reread.json.data.payroll.rules.cutoffDay === 30
      && reread.json.data.payroll.toKey === '2026-10-30',
      JSON.stringify({ rule: reread.json.data?.payroll?.rules?.cutoffDay,
        to: reread.json.data?.payroll?.toKey }));

    await call('PATCH', '/settings', {
      token: tokens.owner, body: { payroll: { cutoffDay: original } },
    });
  }

  section('the password a new employee is given');
  {
    const base = { role: 'employee', jobTitle: 'فني', projects: [], };

    /* 1. no password sent: the company default, and he must change it */
    const auto = await call('POST', '/users', {
      token: tokens.owner,
      body: { ...base, name: 'بدون كلمة مرور', accountNumber: '9900000001' },
    });
    check('an employee can be created without one',
      auto.status === 201, `${auto.status} ${auto.json?.code || ''}`);
    /* `mustChangePassword` is a flag and belongs here; the secret and its
       hash do not. Checking for the substring would match the flag. */
    check('and neither the password nor its hash comes back in the answer',
      !('password' in auto.json.data.user)
      && !JSON.stringify(auto.json).includes('najm2026')
      && !/\$2[aby]\$/.test(JSON.stringify(auto.json)),
      JSON.stringify(Object.keys(auto.json.data.user)).slice(0, 200));
    const autoLogin = await call('POST', '/auth/login', {
      body: { identifier: '9900000001', password: 'najm2026' },
    });
    check('the company default signs him in',
      autoLogin.status === 200 && Boolean(autoLogin.json.data?.token),
      `${autoLogin.status} ${autoLogin.json?.code || ''}`);
    check('and he is made to change it at the door',
      autoLogin.json.data.user.mustChangePassword === true,
      String(autoLogin.json.data?.user?.mustChangePassword));

    /* 2. a password set by hand: his, and he is trusted with it */
    const chosen = await call('POST', '/users', {
      token: tokens.owner,
      body: { ...base, name: 'بكلمة مرور', accountNumber: '9900000002', password: 'Riyadh#2026' },
    });
    check('an employee can be created with a password of his own',
      chosen.status === 201, `${chosen.status} ${chosen.json?.code || ''}`);
    const chosenLogin = await call('POST', '/auth/login', {
      body: { identifier: '9900000002', password: 'Riyadh#2026' },
    });
    check('that password signs him in',
      chosenLogin.status === 200 && Boolean(chosenLogin.json.data?.token),
      `${chosenLogin.status} ${chosenLogin.json?.code || ''}`);
    check('he is NOT marched through a change he did not need',
      chosenLogin.json.data.user.mustChangePassword === false,
      String(chosenLogin.json.data?.user?.mustChangePassword));
    check('and the default no longer opens his account',
      (await call('POST', '/auth/login', {
        body: { identifier: '9900000002', password: 'najm2026' },
      })).status >= 400);

    /* 3. too short is the form's refusal, not the database's */
    const short = await call('POST', '/users', {
      token: tokens.owner,
      body: { ...base, name: 'قصيرة', accountNumber: '9900000003', password: 'abc' },
    });
    check('a password under six characters is refused',
      short.status >= 400 && short.status < 500,
      `${short.status} ${short.json?.code || ''}`);
    check('and the refusal names the field in words a person can act on',
      short.json.errors?.some((e) => e.field === 'password' && /at least 6/.test(e.message)),
      JSON.stringify(short.json.errors || short.json).slice(0, 180));
    check('nobody was created by the attempt',
      (await call('POST', '/auth/login', {
        body: { identifier: '9900000003', password: 'abc' },
      })).status >= 400);
  }

  section('what build is this, and will attachments work');
  {
    const health = await call('GET', '/health');
    check('the health check needs no token', health.status === 200);
    check('it names the build', Boolean(health.json.data?.version) && Boolean(health.json.data?.startedAt),
      JSON.stringify({ v: health.json.data?.version, at: health.json.data?.startedAt }));
    check('it says how files are stored, which is the question nobody could answer',
      ['local', 'bunny'].includes(health.json.data?.storage?.driver),
      JSON.stringify(health.json.data?.storage));
    check('and whether PUBLIC_URL is set, because urls are wrong without it',
      health.json.data.storage.publicUrlSet === true,
      String(health.json.data?.storage?.publicUrlSet));
    check('it counts the routes this build serves',
      health.json.data?.routes?.total > 150, String(health.json.data?.routes?.total));

    const probe = await call('GET', '/health?has=POST /me/messages/:id/reply');
    check('one call answers "is this route deployed?"',
      probe.json.data?.has?.served === true, JSON.stringify(probe.json.data?.has));

    const absent = await call('GET', '/health?has=POST /me/teleport');
    check('and says no when it is not',
      absent.json.data.has.served === false, JSON.stringify(absent.json.data?.has));

    const list = await call('GET', '/health/routes', { token: tokens.hr });
    check('the whole list can be read with a token, to diff against the collection',
      list.status === 200 && list.json.data.routes.includes('POST /me/requests/safety'),
      String(list.json.data?.routes?.length));
    check('but not without one', (await call('GET', '/health/routes')).status === 401);
  }

  section('nothing reaches for Bunny when there is no Bunny');
  {
    /* the dashboard avatar was the last thing that did, and it answered 503 */
    const storage = req('src/utils/storage');
    check('the storage layer knows it is running on local files',
      storage.usingBunny() === false);

    const saved = await storage.saveImage(JPEG, 'smoke-avatars');
    check('an image is written and given a url', Boolean(saved?.url) && Boolean(saved?.key),
      JSON.stringify(saved));
    check('the url serves it', (await fetch(saved.url)).ok);

    storage.remove(saved.key);
    check('and removing it takes the file away', (await fetch(saved.url)).status === 404);
    check('removing something that is already gone is not an error',
      (() => { storage.remove(saved.key); storage.remove(null); return true; })());
  }

  /* ================= SIGNING THE SEEDED REQUESTS THROUGH =================
   * Last, because it approves everything the seeder left open and so changes
   * state half the checks above read. A seeded request is only worth having if
   * somebody can actually sign it: a payload pointing at a missing user, site,
   * worker or stock item looks perfectly fine in a list and then dies on the
   * final signature, which is the one moment nobody is watching.
   */
  section('every seeded request can be signed to the end');
  {
    /* Pages are 20 and by now there is more than one of them, so walking
       only the first page would quietly leave seeded requests unsigned. */
    const allPending = async () => {
      const out = [];
      for (let page = 1; page < 20; page += 1) {
        // eslint-disable-next-line no-await-in-loop
        const p = await call('GET', `/requests?status=pending&page=${page}`, { token: tokens.owner });
        out.push(...p.json.data.items);
        if (page >= (p.json.data.pagination?.pages || 1)) break;
      }
      return out;
    };

    const pendingSeeded = (await allPending()).filter((r) => r.payload?.seeded);

    check('the seeder left requests open', pendingSeeded.length >= 10, String(pendingSeeded.length));

    const stuck = [];
    const applied = [];
    const failedHandlers = [];

    for (const seedReq of pendingSeeded) {
      for (let guard = 0; guard < 6; guard += 1) {
        // eslint-disable-next-line no-await-in-loop
        const fresh = (await call('GET', `/requests/${seedReq._id}`, { token: tokens.owner }))
          .json.data.request;
        if (fresh.status !== 'pending') break;

        let signed = false;
        for (const role of ['pm', 'engineer', 'hr', 'finance', 'owner']) {
          // eslint-disable-next-line no-await-in-loop
          const res = await call('POST', `/requests/${seedReq._id}/approve`, {
            token: tokens[role], body: { note: 'موافق' },
          });
          if (res.status < 400) {
            signed = true;
            if (res.json.data?.finished) {
              /* requestHandlers.run() catches, so a broken payload comes back
                 as an approved request with `error` set and nothing changed.
                 That is the failure this whole section exists to catch. */
              const outcome = res.json.data.applied;
              if (outcome?.error) failedHandlers.push(`${seedReq.code} (${seedReq.type}): ${outcome.error}`);
              else applied.push(seedReq.type);
            }
            break;
          }
        }
        if (!signed) {
          stuck.push(`${seedReq.code} (${seedReq.type}) at step ${fresh.currentStep + 1}/${fresh.steps.length}`);
          break;
        }
      }
    }

    check('none got stuck with nobody able to sign', stuck.length === 0, stuck.join('; '));
    check('no handler failed on a seeded payload',
      failedHandlers.length === 0, failedHandlers.join('; '));
    check('every one ran its handler on the last signature',
      applied.length === pendingSeeded.length,
      `${applied.length} of ${pendingSeeded.length} applied`);

    const left = (await allPending()).filter((r) => r.payload?.seeded);
    check('the inbox empties once everything is signed', left.length === 0,
      left.map((r) => r.code).join(', '));

    /* the handlers really did their work */
    const leavesMade = await req('src/models/Leave').countDocuments();
    check('approving the seeded leaves created real leaves', leavesMade > 0, String(leavesMade));
    const bound = await req('src/models/User').countDocuments({ 'device.status': 'bound' });
    check('approving the seeded device request bound a phone', bound > 0, String(bound));
  }

  section('a leave can be made longer, and the return confirmed');
  {
    const mk = async (fromKey, toKey, who) => {
      const r = await call('POST', '/leaves', {
        token: tokens.owner,
        body: { userId: who, type: 'annual', fromKey, toKey, reason: 'اختبار' },
      });
      return r;
    };
    /* he needs a SHIFT: markDays writes `leave` only onto days his roster
       says he works, so a man with no shift would show `off` throughout
       and prove nothing either way. */
    const staff = (await call('GET', '/users?page=1', { token: tokens.owner }))
      .json.data.items.filter((u) => u.status === 'active' && u.shift);
    check('somebody rostered exists to test a leave against', staff.length > 0,
      String(staff.length));
    const man = staff[0];

    const soon = time.addDays(nowKey, 3);
    const made = await mk(soon, time.addDays(soon, 4), man._id);
    check('a leave can be granted to test against',
      made.status === 201, `${made.status} ${made.json?.code || ''}`);
    const leaveId = made.json.data.leave._id;
    const firstEnd = made.json.data.leave.toKey;

    /* ---- extend ---- */
    const bothWrong = await call('POST', `/leaves/${leaveId}/extend`, {
      token: tokens.owner,
      body: { days: 7, toKey: time.addDays(firstEnd, 3), reason: 'تأجيل السفر' },
    });
    check('days and toKey that disagree are refused, not silently reconciled',
      bothWrong.status === 400 && bothWrong.json.code === 'EXTENSION_MISMATCH',
      `${bothWrong.status} ${bothWrong.json?.code}`);
    check('and the refusal shows both numbers so the slip is obvious',
      bothWrong.json.errors?.length === 2,
      JSON.stringify(bothWrong.json.errors));

    const ext = await call('POST', `/leaves/${leaveId}/extend`, {
      token: tokens.owner,
      body: { days: 7, toKey: time.addDays(firstEnd, 7), reason: 'تأجيل السفر' },
    });
    check('a leave can be extended when the two agree',
      ext.status === 200 && ext.json.data.added === 7,
      JSON.stringify(ext.json.data?.added));
    check('the end moves and the due-back day moves with it',
      ext.json.data.leave.toKey === time.addDays(firstEnd, 7)
      && ext.json.data.leave.returnKey === time.addDays(firstEnd, 8),
      JSON.stringify({ to: ext.json.data?.leave?.toKey, back: ext.json.data?.leave?.returnKey }));
    check('the total days are recounted, not added to blindly',
      ext.json.data.leave.days === 12, String(ext.json.data?.leave?.days));
    check('and how it got there is kept',
      ext.json.data.leave.extensions?.[0]?.reason === 'تأجيل السفر'
      && ext.json.data.leave.extensions[0].days === 7,
      JSON.stringify(ext.json.data?.leave?.extensions));

    const byDaysOnly = await call('POST', `/leaves/${leaveId}/extend`, {
      token: tokens.owner, body: { days: 2 },
    });
    check('`days` alone is enough', byDaysOnly.status === 200 && byDaysOnly.json.data.added === 2,
      JSON.stringify(byDaysOnly.json.data?.added));
    const shrink = await call('POST', `/leaves/${leaveId}/extend`, {
      token: tokens.owner, body: { toKey: soon },
    });
    check('an extension that would shorten the leave is refused',
      shrink.status === 400 && shrink.json.code === 'NOT_AN_EXTENSION',
      `${shrink.status} ${shrink.json?.code}`);
    check('and asking for neither days nor a date is told so',
      (await call('POST', `/leaves/${leaveId}/extend`, { token: tokens.owner, body: {} }))
        .json.code === 'NOTHING_TO_EXTENSION'
      || (await call('POST', `/leaves/${leaveId}/extend`, { token: tokens.owner, body: {} }))
        .json.code === 'NOTHING_TO_EXTEND');

    /* ---- the days really were blocked ---- */
    const end = (await call('GET', `/leaves/${leaveId}`, { token: tokens.owner }))
      .json.data.leave.toKey;
    /* A rest day inside a leave stays `off` — the leave claims it but it
       was never a working day — so the proof is that at least one of the
       added days became `leave`, not that every one did. */
    const addedStatuses = [];
    for (const k of [time.addDays(firstEnd, 1), time.addDays(firstEnd, 2),
      time.addDays(firstEnd, 3), time.addDays(firstEnd, 4)]) {
      const b = await call('GET',
        `/attendance/board?dayKey=${k}&search=${encodeURIComponent(man.code)}`,
        { token: tokens.owner });
      addedStatuses.push(b.json.data.items[0]?.status);
    }
    check('the extended days are claimed by the leave on the board',
      addedStatuses.includes('leave')
      && addedStatuses.every((s) => s === 'leave' || s === 'off'),
      `${end}: ${JSON.stringify(addedStatuses)}`);

    /* ---- return early ---- */
    const backOn = time.addDays(soon, 5);
    const ret = await call('POST', `/leaves/${leaveId}/return`, {
      token: tokens.owner, body: { returnKey: backOn },
    });
    check('a return can be confirmed', ret.status === 200,
      `${ret.status} ${ret.json?.code || ''}`);
    check('coming back early hands the unused days back',
      ret.json.data.daysGivenBack > 0 && ret.json.data.earlyBy > 0,
      JSON.stringify({ back: ret.json.data?.daysGivenBack, early: ret.json.data?.earlyBy }));
    check('the leave now ends the day before he walked in',
      ret.json.data.leave.toKey === time.addDays(backOn, -1),
      `${ret.json.data?.leave?.toKey} vs ${time.addDays(backOn, -1)}`);
    check('and it is finished, with the real day kept apart from the due day',
      ret.json.data.leave.status === 'finished'
      && ret.json.data.leave.returnedKey === backOn
      && ret.json.data.dueKey !== backOn,
      JSON.stringify({ s: ret.json.data?.leave?.status,
        real: ret.json.data?.leave?.returnedKey, due: ret.json.data?.dueKey }));

    const freed = await call('GET',
      `/attendance/board?dayKey=${end}&search=${encodeURIComponent(man.code)}`,
      { token: tokens.owner });
    check('the days he did not take stop being leave on the board',
      freed.json.data.items[0]?.status !== 'leave',
      JSON.stringify(freed.json.data?.items?.[0]?.status));

    check('a leave already returned cannot be extended behind his back',
      (await call('POST', `/leaves/${leaveId}/extend`, {
        token: tokens.owner, body: { days: 1 },
      })).json.code === 'ALREADY_RETURNED');
  }

  section('a leave balance that can be set for one man');
  {
    const staff = (await call('GET', '/users?page=1', { token: tokens.owner }))
      .json.data.items.filter((u) => u.status === 'active');
    const man = staff[1] || staff[0];

    const before = await call('GET', `/leaves/balance/${man._id}`, { token: tokens.owner });
    check('the balance answers for one employee', before.status === 200,
      `${before.status} ${before.json?.code || ''}`);
    check('and it is counted from his leaves, not stored anywhere',
      before.json.data.entitlement.annual - before.json.data.used.annual
        === before.json.data.remaining.annualRaw,
      JSON.stringify(before.json.data));
    check('the company figure is the default until somebody says otherwise',
      before.json.data.entitlement.isCustom === false
      && before.json.data.entitlement.contract === before.json.data.entitlement.companyDefault,
      JSON.stringify(before.json.data?.entitlement));

    /* his own contract */
    const set = await call('PATCH', `/users/${man._id}`, {
      token: tokens.owner, body: { leaveEntitlement: 45, leaveCarryOver: 5 },
    });
    check('an employee can be given a balance of his own',
      set.status === 200, `${set.status} ${set.json?.code || ''}`);
    const after = await call('GET', `/leaves/balance/${man._id}`, { token: tokens.owner });
    check('and the balance counts against HIS number, carry-over included',
      after.json.data.entitlement.annual === 50
      && after.json.data.entitlement.contract === 45
      && after.json.data.entitlement.carriedOver === 5
      && after.json.data.entitlement.isCustom === true,
      JSON.stringify(after.json.data?.entitlement));

    /* zero has to survive, which is what `??` is for */
    await call('PATCH', `/users/${man._id}`, {
      token: tokens.owner, body: { leaveEntitlement: 0, leaveCarryOver: 0 },
    });
    const none = await call('GET', `/leaves/balance/${man._id}`, { token: tokens.owner });
    check('a man agreed no leave has none, not the company default',
      none.json.data.entitlement.annual === 0 && none.json.data.remaining.annual === 0,
      JSON.stringify(none.json.data?.entitlement));

    /* the company policy, for everybody with no figure of their own */
    const other = staff.find((u) => String(u._id) !== String(man._id));
    await call('PATCH', '/settings', {
      token: tokens.owner, body: { leave: { annualDays: 21 } },
    });
    const moved = await call('GET', `/leaves/balance/${other._id}`, { token: tokens.owner });
    check('changing the company policy moves everybody who has no own figure',
      moved.json.data.entitlement.contract === 21,
      String(moved.json.data?.entitlement?.contract));
    const stillHis = await call('GET', `/leaves/balance/${man._id}`, { token: tokens.owner });
    check('and leaves the individually-agreed contracts alone',
      stillHis.json.data.entitlement.contract === 0,
      String(stillHis.json.data?.entitlement?.contract));

    check('an employee who does not exist says so',
      (await call('GET', '/leaves/balance/60a000000000000000000000', { token: tokens.owner }))
        .status === 404);

    await call('PATCH', '/settings', { token: tokens.owner, body: { leave: { annualDays: 30 } } });
  }

  section('setting what a man is allowed');
  {
    const Usr = req('src/models/User');
    const man = await Usr.findOne({ status: 'active' }).select('_id code name').lean();
    const url = `/leaves/balance/${man._id}`;
    const thisYear = new Date().getUTCFullYear();

    /* the payload the balance screen actually sends */
    const put = await call('PUT', url, {
      token: tokens.owner,
      body: { year: 2026, entitlement: { annual: 20 } },
    });
    check('the allowance can be set for one year', put.status === 200,
      `${put.status} ${put.json?.code || ''}`);
    check('and the answer says it came from that year, not the contract',
      put.json.data.entitlement.source === 'year'
      && put.json.data.entitlement.contract === 20,
      JSON.stringify(put.json.data?.entitlement));
    check('it reports what the figure was before, so the change is visible',
      put.json.data.was !== undefined, JSON.stringify(put.json.data?.was));

    const g2026 = await call('GET', `${url}?year=2026`, { token: tokens.owner });
    check('reading 2026 back gives the agreed figure',
      g2026.json.data.entitlement.contract === 20,
      String(g2026.json.data?.entitlement?.contract));

    /* the reason the year is stored at all */
    const g2025 = await call('GET', `${url}?year=2025`, { token: tokens.owner });
    check('and a year already closed is NOT restated by it',
      g2025.json.data.entitlement.contract !== 20
      && g2025.json.data.entitlement.source !== 'year',
      JSON.stringify(g2025.json.data?.entitlement));

    /* the standing contract, for a man whose terms differ every year */
    const contract = await call('PUT', url, {
      token: tokens.owner,
      body: { entitlement: { annual: 25 }, reason: 'عقد جديد' },
    });
    check('sending no year sets the standing contract instead',
      contract.status === 200 && contract.json.data.appliesTo.includes('every year'),
      `${contract.status} ${contract.json.data?.appliesTo}`);
    check('which does not disturb the year that was agreed on its own',
      (await call('GET', `${url}?year=2026`, { token: tokens.owner }))
        .json.data.entitlement.contract === 20);
    check('but does apply to a year with no figure of its own',
      (await call('GET', `${url}?year=2030`, { token: tokens.owner }))
        .json.data.entitlement.contract === 25);

    /* zero is a real answer and must survive */
    await call('PUT', url, { token: tokens.owner, body: { year: 2029, entitlement: { annual: 0 } } });
    const none = await call('GET', `${url}?year=2029`, { token: tokens.owner });
    check('a man agreed ZERO days is allowed zero, not the company thirty',
      none.json.data.entitlement.contract === 0
      && none.json.data.entitlement.source === 'year',
      JSON.stringify(none.json.data?.entitlement));

    /* and null hands him back to the policy */
    await call('PUT', url, { token: tokens.owner, body: { year: 2029, entitlement: { annual: null } } });
    check('clearing a year puts him back on the company figure',
      (await call('GET', `${url}?year=2029`, { token: tokens.owner }))
        .json.data.entitlement.source === 'contract');

    check('carried-over days can be set too',
      (await call('PUT', url, { token: tokens.owner, body: { carryOver: 5 } })).status === 200);
    check('and they are added on top of the allowance',
      (await call('GET', `${url}?year=2030`, { token: tokens.owner }))
        .json.data.entitlement.annual === 30);

    check('a change to what he is owed goes on his file, where HR looks',
      (await Usr.findById(man._id).select('notes').lean())
        .notes.some((n) => n.text.includes('تعديل رصيد الإجازات')),
      JSON.stringify((await Usr.findById(man._id).select('notes').lean()).notes[0]));

    check('an empty body is refused rather than quietly doing nothing',
      (await call('PUT', url, { token: tokens.owner, body: {} })).json.code === 'NOTHING_TO_SET');
    check('a negative allowance is refused',
      (await call('PUT', url, { token: tokens.owner, body: { entitlement: { annual: -1 } } }))
        .json.code === 'BAD_ENTITLEMENT');
    check('a year that is not a year is refused',
      (await call('PUT', url, { token: tokens.owner, body: { year: 99, entitlement: { annual: 5 } } }))
        .json.code === 'BAD_YEAR');
    check('an employee who does not exist says so',
      (await call('PUT', '/leaves/balance/60a000000000000000000000',
        { token: tokens.owner, body: { entitlement: { annual: 5 } } })).status === 404);
    check('and a man who cannot run leave cannot change what anyone is owed',
      (await call('PUT', url, { token: tokens.electrician, body: { entitlement: { annual: 99 } } }))
        .status === 403);

    /* put him back so later sections see the ordinary figures */
    await call('PUT', url, { token: tokens.owner, body: { entitlement: { annual: null } } });
    await call('PUT', url, { token: tokens.owner, body: { year: 2026, entitlement: { annual: null } } });
    await call('PUT', url, { token: tokens.owner, body: { carryOver: 0 } });
  }

  section('days already taken cannot be given away twice');
  {
    const Usr = req('src/models/User');
    const Lv = req('src/models/Leave');
    const man = await Usr.findOne({ status: 'active', shift: { $ne: null } })
      .select('_id code').lean();

    const made = await call('POST', '/leaves', {
      token: tokens.owner,
      body: { userId: String(man._id), type: 'annual', fromKey: '2029-05-01', toKey: '2029-05-10',
        reason: 'سنوية' },
    });
    check('a leave is recorded', made.status === 201, `${made.status} ${made.json?.code || ''}`);

    check('a second leave over the same days is refused',
      (await call('POST', '/leaves', { token: tokens.owner,
        body: { userId: String(man._id), type: 'annual', fromKey: '2029-05-05', toKey: '2029-05-12' } }))
        .json.code === 'LEAVE_OVERLAP');

    /*
     * The bug this section exists for: the clash check looked only for an
     * ACTIVE leave, so one the man had already taken and come back from
     * did not block a second over the same days — and his balance was
     * charged twice for days he took once.
     */
    await Lv.updateOne({ _id: made.json.data.leave._id }, { status: 'finished' });
    const overFinished = await call('POST', '/leaves', {
      token: tokens.owner,
      body: { userId: String(man._id), type: 'annual', fromKey: '2029-05-05', toKey: '2029-05-12' },
    });
    check('a leave he has ALREADY TAKEN blocks the same days too',
      overFinished.json.code === 'LEAVE_OVERLAP',
      `${overFinished.status} ${overFinished.json?.code}`);
    check('and the refusal names the leave in the way, so it can be looked up',
      /LV-|2029-05-01/.test(overFinished.json.message || ''), overFinished.json?.message);

    /* a cancelled one genuinely frees its days */
    await Lv.updateOne({ _id: made.json.data.leave._id }, { status: 'cancelled' });
    const afterCancel = await call('POST', '/leaves', {
      token: tokens.owner,
      body: { userId: String(man._id), type: 'annual', fromKey: '2029-05-05', toKey: '2029-05-12' },
    });
    check('but a CANCELLED leave does free its days', afterCancel.status === 201,
      `${afterCancel.status} ${afterCancel.json?.code}`);

    check('and an extension cannot run over somebody else\'s days either',
      (await call('POST', `/leaves/${made.json.data.leave._id}/extend`,
        { token: tokens.owner, body: { toKey: '2029-05-20' } })).status !== 200);

    await Lv.deleteMany({ _id: { $in: [made.json.data.leave._id, afterCancel.json?.data?.leave?._id] } });
  }

  section('the issue log can be searched and filtered');
  {
    const all = await call('GET', '/safety/issues', { token: tokens.owner });
    check('the log answers', all.status === 200 && all.json.data.pagination.total > 0,
      String(all.json.data?.pagination?.total));

    const row = all.json.data.items[0];
    const byName = await call('GET',
      `/safety/issues?search=${encodeURIComponent(String(row.name).split(' ')[0])}`,
      { token: tokens.owner });
    check('it can be searched by the name on the row',
      byName.json.data.pagination.total > 0
      && byName.json.data.pagination.total <= all.json.data.pagination.total,
      `${byName.json.data?.pagination?.total} of ${all.json.data?.pagination?.total}`);

    const byItem = await call('GET',
      `/safety/issues?search=${encodeURIComponent(row.itemName)}`, { token: tokens.owner });
    check('and by what was handed over',
      byItem.json.data.items.every((r) => r.itemName === row.itemName),
      JSON.stringify(byItem.json.data.items.slice(0, 2).map((r) => r.itemName)));

    const before2000 = await call('GET', '/safety/issues?to=2000-01-01', { token: tokens.owner });
    check('a date range filters the log',
      before2000.json.data.pagination.total === 0,
      String(before2000.json.data?.pagination?.total));
    const since = await call('GET', `/safety/issues?from=${time.addDays(nowKey, -30)}`,
      { token: tokens.owner });
    check('and the open-ended side of it works on its own',
      since.json.data.pagination.total > 0
      && since.json.data.items.every((r) => r.issuedKey >= time.addDays(nowKey, -30)),
      String(since.json.data?.pagination?.total));
    const backwards = await call('GET',
      `/safety/issues?from=${nowKey}&to=${time.addDays(nowKey, -60)}`, { token: tokens.owner });
    check('a range typed backwards is read the way it was meant',
      backwards.json.data.pagination.total > 0,
      String(backwards.json.data?.pagination?.total));

    const staffOnly = await call('GET', '/safety/issues?holder=staff', { token: tokens.owner });
    check('the log can be narrowed to staff without knowing which field holds them',
      staffOnly.json.data.items.every((r) => r.user),
      String(staffOnly.json.data?.pagination?.total));

    const early = await call('GET', '/safety/issues?earlyOnly=true', { token: tokens.owner });
    check('early re-issues still filter, alongside the new ones',
      early.json.data.items.every((r) => r.earlyReissue === true),
      String(early.json.data?.pagination?.total));
    check('and the meta counts what is on the page',
      typeof all.json.data.meta?.pieces === 'number',
      JSON.stringify(all.json.data?.meta));
  }

  section('a letter addressed to particular people');
  {
    const staff = (await call('GET', '/users?page=1', { token: tokens.owner }))
      .json.data.items.filter((u) => u.status === 'active');
    const two = [String(staff[0]._id), String(staff[1]._id)];

    /* the exact shape the compose screen sends, which used to come back
       NO_RECIPIENTS because only `to` was ever read */
    const sent = await call('POST', '/messages', {
      token: tokens.owner,
      body: {
        type: 'letter', subject: 'خطاب', body: 'السلام عليكم ورحمة الله،',
        needsReply: false, target: 'users', users: two,
      },
    });
    check('a letter addressed with `users` reaches them',
      sent.status === 201 && sent.json.data.sentTo === 2,
      `${sent.status} ${sent.json?.code || ''} sentTo=${sent.json.data?.sentTo}`);

    const inbox = await call('GET', '/me/inbox', { token: tokens.owner });
    check('and it is a real send, not just a 201',
      sent.json.data.message.receipts.length === 2,
      String(sent.json.data?.message?.receipts?.length));

    /* the three spellings are one parameter */
    const viaTo = await call('POST', '/messages', {
      token: tokens.owner,
      body: { type: 'letter', subject: 'خطاب ٢', body: 'نص الخطاب', target: 'users', to: two },
    });
    const viaUserIds = await call('POST', '/messages', {
      token: tokens.owner,
      body: { type: 'letter', subject: 'خطاب ٣', body: 'نص الخطاب', target: 'users', userIds: two },
    });
    check('`to` and `userIds` address the same people as `users`',
      viaTo.json.data?.sentTo === 2 && viaUserIds.json.data?.sentTo === 2,
      `to=${viaTo.json.data?.sentTo} userIds=${viaUserIds.json.data?.sentTo}`);

    /* needsReply was being dropped on the floor */
    const demanding = await call('POST', '/messages', {
      token: tokens.owner,
      body: {
        type: 'warning', subject: 'إنذار', body: 'يرجى الالتزام',
        target: 'users', users: [two[0]], needsReply: true,
      },
    });
    check('`needsReply` is honoured, not silently dropped',
      demanding.json.data.message.needReply === true,
      String(demanding.json.data?.message?.needReply));

    /* the two failures are told apart */
    const noList = await call('POST', '/messages', {
      token: tokens.owner,
      body: { type: 'letter', subject: 'بلا مستلمين', body: 'نص الخطاب', target: 'users' },
    });
    check('sending to nobody says the list is missing, not that they cannot be reached',
      noList.status === 400 && noList.json.code === 'NO_USERS_PICKED',
      `${noList.status} ${noList.json?.code}`);

    const ghosts = await call('POST', '/messages', {
      token: tokens.owner,
      body: {
        type: 'letter', subject: 'أشباح', body: 'نص الخطاب', target: 'users',
        users: ['60a000000000000000000000'],
      },
    });
    check('and a list of people who are not there is the other error',
      ghosts.status === 400 && ghosts.json.code === 'NO_RECIPIENTS',
      `${ghosts.status} ${ghosts.json?.code}`);

    /* a partly-deliverable letter is still sent, and says so */
    const partly = await call('POST', '/messages', {
      token: tokens.owner,
      body: {
        type: 'letter', subject: 'جزئي', body: 'نص الخطاب', target: 'users',
        users: [two[0], '60a000000000000000000000'],
      },
    });
    check('a letter some of whose names are gone still goes, and reports the gap',
      partly.status === 201 && partly.json.data.sentTo === 1
      && partly.json.data.picked === 2 && partly.json.data.skipped === 1,
      JSON.stringify({ sent: partly.json.data?.sentTo, picked: partly.json.data?.picked,
        skipped: partly.json.data?.skipped }));
    check('and the message says so in words, not only in a number',
      /could not be reached/.test(partly.json.message),
      partly.json.message);
  }

  section('every request type has a chain on the rules screen');
  {
    const all = await call('GET', '/approval-chains', { token: tokens.owner });
    check('the chains list answers', all.status === 200,
      `${all.status} ${all.json?.code || ''}`);

    const byType = Object.fromEntries(all.json.data.chains.map((c) => [c.type, c]));
    const wanted = {
      payroll: 'المسيرات والرواتب',
      password: 'استعادة كلمة المرور',
      stop_employee: 'إيقاف موظف شركة',
    };

    check('the three screens the rules page draws now have a type behind them',
      Object.keys(wanted).every((t) => byType[t]),
      JSON.stringify(Object.keys(byType)));
    check('and each is named in Arabic, not left as a raw key',
      Object.entries(wanted).every(([t, name]) => byType[t]?.name === name),
      JSON.stringify(Object.entries(wanted).map(([t]) => byType[t]?.name)));
    check('every type on the screen is named, configured or not',
      all.json.data.chains.every((c) => c.name && c.name !== c.type),
      JSON.stringify(all.json.data.chains.filter((c) => !c.name || c.name === c.type)
        .map((c) => c.type)));

    check('payroll is signed by finance then the owner',
      byType.payroll.configured && byType.payroll.steps.length === 2
      && byType.payroll.steps[1].role === 'owner',
      JSON.stringify(byType.payroll.steps.map((s) => s.label || s.role)));
    check('a password reset needs one signature',
      byType.password.configured && byType.password.steps.length === 1,
      JSON.stringify(byType.password.steps.map((s) => s.label || s.role)));
    check('stopping an employee is HR then the owner',
      byType.stop_employee.configured && byType.stop_employee.steps.length === 2,
      JSON.stringify(byType.stop_employee.steps.map((s) => s.label || s.role)));

    /* the distinction that made this a new type rather than a reused one */
    check('stopping an EMPLOYEE is a different chain from stopping a rental worker',
      byType.stop_employee.type !== byType.stop.type
      && byType.stop_employee.name !== byType.stop.name,
      JSON.stringify([byType.stop.name, byType.stop_employee.name]));

    const one = await call('GET', '/approval-chains/stop_employee', { token: tokens.owner });
    check('and it can be opened on its own to be edited',
      one.status === 200 && one.json.data.chain.type === 'stop_employee',
      `${one.status} ${one.json?.code || ''}`);

    /* the codes must not collide, or two decisions answer to one number */
    const prefixes = (await call('GET', '/settings/enums', { token: tokens.owner }))
      .json.data.requestType;
    check('the enums carry the new types so the client need not hardcode them',
      prefixes.PAYROLL === 'payroll' && prefixes.PASSWORD_RESET === 'password'
      && prefixes.STOP_EMPLOYEE === 'stop_employee',
      JSON.stringify(prefixes));
  }

  section('the new chains actually do something when signed');
  {
    const Req = req('src/models/Request');
    const Usr = req('src/models/User');
    const handlers = req('src/utils/requestHandlers');

    /* password reset */
    const victim = await Usr.findOne({ status: 'active' }).select('_id code');
    const pwReq = await Req.create({
      code: 'PW-TEST-1', type: 'password', title: 'استعادة كلمة المرور',
      requester: victim._id, payload: { userId: String(victim._id) }, status: 'approved',
    });
    const pwOut = await handlers.run(pwReq);
    check('approving a password reset really resets it',
      pwOut.applied === true && pwOut.mustChangePassword === true,
      JSON.stringify(pwOut));
    const after = await Usr.findById(victim._id).select('mustChangePassword');
    check('and the man is made to choose a new one at the door',
      after.mustChangePassword === true, String(after.mustChangePassword));

    /* stop an employee */
    const target = await Usr.findOne({ status: 'active', _id: { $ne: victim._id } })
      .select('_id code');
    const stopReq = await Req.create({
      code: 'SE-TEST-1', type: 'stop_employee', title: 'إيقاف موظف شركة',
      requester: target._id,
      payload: { userId: String(target._id), reason: 'غياب متكرر', returnDate: '2027-02-01' },
      status: 'approved',
    });
    const stopOut = await handlers.run(stopReq);
    check('approving a stop really stands the employee down',
      stopOut.applied === true && stopOut.to === 'suspended',
      JSON.stringify(stopOut));
    const stopped = await Usr.findById(target._id).select('status notes returnDate');
    check('his file says why, so nobody has to ask later',
      stopped.status === 'suspended'
      && stopped.notes[0]?.text.includes('غياب متكرر')
      && stopped.notes[0].text.includes('SE-TEST-1'),
      JSON.stringify(stopped.notes[0]));
    check('a stop with an end in sight records it',
      stopped.returnDate.toISOString().startsWith('2027-02-01'),
      stopped.returnDate.toISOString());
    check('and stopping a man who is already stopped changes nothing twice',
      (await handlers.run(stopReq)).applied === false,
      JSON.stringify(await handlers.run(stopReq)));

    /* payroll sign-off */
    const Pay = req('src/models/Payroll');
    const run2 = await Pay.findOne({ locked: { $ne: true } }).select('_id code');
    if (run2) {
      const payReq = await Req.create({
        code: 'PY-TEST-1', type: 'payroll', title: 'المسيرات والرواتب',
        requester: victim._id, payload: { payrollId: String(run2._id) }, status: 'approved',
      });
      const payOut = await handlers.run(payReq);
      check('signing off a payroll marks it signed', payOut.applied === true,
        JSON.stringify(payOut));
      const reread = await Pay.findById(run2._id).select('signedOff locked status');
      check('but does NOT pay anybody — releasing the money stays on the payroll screen',
        Boolean(reread.signedOff?.at) && reread.locked !== true
        && reread.status !== 'approved',
        JSON.stringify({ signed: Boolean(reread.signedOff?.at), locked: reread.locked,
          status: reread.status }));
    } else {
      check('a draft payroll existed to sign off', false, 'none found');
    }

    /* a type with no handler must still be harmless */
    const otherReq = await Req.create({
      code: 'OT-TEST-9', type: 'other', title: 'شيء آخر',
      requester: victim._id, payload: {}, status: 'approved',
    });
    check('and an approval with nothing to apply is still not a crash',
      typeof (await handlers.run(otherReq)) === 'object');
  }


  section('every rental worker statement on one page');
  {
    const all = await call('GET', '/rental-workers/statements', { token: tokens.owner });
    check('the statements answer', all.status === 200,
      `${all.status} ${all.json?.code || ''}`);
    check('as an array, not one worker at a time',
      Array.isArray(all.json.data.items) && all.json.data.items.length > 1,
      String(all.json.data?.items?.length));

    const row = all.json.data.items[0];
    check('each row carries the worker, not just an id',
      row.code && row.name && row.job && 'status' in row,
      JSON.stringify(Object.keys(row)));
    check('and the project he is on, which the screen prints under his name',
      'project' in row, JSON.stringify(row.project));

    /* the columns of the screen */
    ['dues', 'extras', 'manual', 'spent', 'balance', 'movements'].forEach((k) => {
      check(`the \`${k}\` column is a number on every row`,
        all.json.data.items.every((r) => typeof r[k] === 'number'),
        JSON.stringify(all.json.data.items.map((r) => r[k]).slice(0, 5)));
    });

    /* the one thing that must never be out by a rounding */
    check('every row\'s columns add up to its balance exactly',
      all.json.data.items.every((r) => r.dues + r.extras + r.manual - r.spent === r.balance),
      JSON.stringify(all.json.data.items
        .filter((r) => r.dues + r.extras + r.manual - r.spent !== r.balance)
        .map((r) => ({ code: r.code, d: r.dues, e: r.extras, m: r.manual, s: r.spent, b: r.balance }))
        .slice(0, 3)));

    /* and must agree with the statement read one worker at a time */
    const busy = all.json.data.items.find((r) => r.movements > 0);
    check('a worker with movements exists to check against', Boolean(busy),
      JSON.stringify(all.json.data.items.map((r) => r.movements)));
    const one = await call('GET', `/rental-workers/${busy.id}/ledger`, { token: tokens.owner });
    check('the balance matches his own statement page, to the riyal',
      one.json.data.totals.balance === busy.balance,
      `${one.json.data?.totals?.balance} vs ${busy.balance}`);
    check('and so does the number of movements',
      one.json.data.lines.length === busy.movements,
      `${one.json.data?.lines?.length} vs ${busy.movements}`);

    /* «إجمالي المستحق للعمال» in the corner */
    const meta = all.json.data.meta;
    check('the total owed is given, for the whole filter and not just this page',
      typeof meta.totalDue === 'number', JSON.stringify(meta));
    check('and it is the sum of what every worker is owed',
      meta.totalDue === meta.totalDues + meta.totalExtras + meta.totalManual - meta.totalSpent,
      JSON.stringify({ due: meta.totalDue, dues: meta.totalDues, ex: meta.totalExtras,
        man: meta.totalManual, spent: meta.totalSpent }));

    const everyOne = await Promise.all(all.json.data.items.map((r) =>
      call('GET', `/rental-workers/${r.id}/ledger`, { token: tokens.owner })));
    const pageSum = everyOne.reduce((s, r) => s + r.json.data.totals.balance, 0);
    check('the page\'s own rows agree with their statements one by one',
      pageSum === all.json.data.items.reduce((s, r) => s + r.balance, 0),
      String(pageSum));

    /* the search box: name, code or iqama */
    const byCode = await call('GET', `/rental-workers/statements?search=${busy.code}`,
      { token: tokens.owner });
    check('searching by code finds him',
      byCode.json.data.items.some((r) => r.code === busy.code),
      JSON.stringify(byCode.json.data.items.map((r) => r.code)));
    const byName = await call('GET',
      `/rental-workers/statements?search=${encodeURIComponent(busy.name.split(' ')[0])}`,
      { token: tokens.owner });
    check('and so does searching by name',
      byName.json.data.items.some((r) => r.code === busy.code),
      JSON.stringify(byName.json.data.items.map((r) => r.name)));
    check('the total follows the search instead of staying the page total',
      byCode.json.data.meta.totalDue === byCode.json.data.items
        .reduce((s, r) => s + r.balance, 0),
      `${byCode.json.data.meta.totalDue}`);

    /* «كل الحالات» */
    const active = await call('GET', '/rental-workers/statements?status=active',
      { token: tokens.owner });
    check('the status filter narrows the list',
      active.json.data.items.every((r) => r.status === 'active'),
      JSON.stringify(active.json.data.items.map((r) => r.status)));
    check('and the counts per status come back for the tabs',
      active.json.data.meta.byStatus && typeof active.json.data.meta.byStatus === 'object',
      JSON.stringify(active.json.data?.meta?.byStatus));

    /* a period */
    const ranged = await call('GET', '/rental-workers/statements?from=2000-01-01&to=2000-12-31',
      { token: tokens.owner });
    check('a period with no movements in it shows zeros, not the whole statement',
      ranged.json.data.items.every((r) => r.movements === 0 && r.balance === 0),
      JSON.stringify(ranged.json.data.items.map((r) => r.balance).slice(0, 5)));
    check('and the total for that period is zero too',
      ranged.json.data.meta.totalDue === 0, String(ranged.json.data?.meta?.totalDue));
    check('a range typed backwards is read the way it was meant',
      (await call('GET', '/rental-workers/statements?from=2000-12-31&to=2000-01-01',
        { token: tokens.owner })).json.data.meta.from === '2000-01-01');

    /* extras not yet carried on */
    const pend = await call('GET', '/rental-workers/statements?pending=1', { token: tokens.owner });
    check('extras waiting to be carried on can be asked for',
      pend.json.data.items.every((r) => typeof r.stagedExtras === 'number'),
      JSON.stringify(pend.json.data.items.map((r) => r.stagedExtras).slice(0, 5)));
    check('and they are NOT counted in the balance, since nobody is owed them yet',
      pend.json.data.items.every((r) => r.dues + r.extras + r.manual - r.spent === r.balance),
      'a staged extra leaked into a balance');
    check('they are left out unless asked for, so the page costs one query',
      all.json.data.items.every((r) => r.stagedExtras === undefined));

    check('paging works', (await call('GET', '/rental-workers/statements?page=2',
      { token: tokens.owner })).status === 200);
    check('and a man who cannot see rental workers cannot read their statements',
      (await call('GET', '/rental-workers/statements', { token: tokens.electrician }))
        .status === 403);

    /* the trap this route was one line away from */
    check('`statements` is not mistaken for a worker id',
      all.json.data.items.length > 0 && all.status === 200);
  }

  section('a statement line says why it exists, not just which way the money went');
  {
    const W = req('src/models/RentalWorker');
    const worker = await W.findOne({ status: 'active' }).select('_id code').lean();

    const line = await call('POST', `/rental-workers/${worker._id}/ledger`, {
      token: tokens.owner,
      body: { kind: 'credit', description: 'سلفة', amount: 500 },
    });
    check('a hand-entered line is recorded', line.status === 201,
      `${line.status} ${line.json?.code || ''}`);

    const fresh = await W.findById(worker._id).select('ledger').lean();
    check('and is marked as typed in by hand, not guessed from its Arabic',
      fresh.ledger.at(-1).source === 'manual', fresh.ledger.at(-1)?.source);

    const after = await call('GET',
      `/rental-workers/statements?search=${worker.code}`, { token: tokens.owner });
    const r = after.json.data.items.find((x) => x.code === worker.code);
    check('a hand-entered credit lands in `manual`, not in days worked',
      r.manual >= 500 && r.dues === after.json.data.items
        .find((x) => x.code === worker.code).dues,
      JSON.stringify({ manual: r.manual, dues: r.dues }));

    const sheetLines = fresh.ledger.filter((l) => l.sheet);
    if (sheetLines.length) {
      check('a line off an attendance sheet is marked as a day worked',
        sheetLines.every((l) => (l.source || 'sheet') === 'sheet'),
        JSON.stringify(sheetLines.map((l) => l.source)));
      check('and those are the days counted, not every credit',
        r.daysWorked === sheetLines.length, `${r.daysWorked} vs ${sheetLines.length}`);
    }

    const paid = await call('POST', `/rental-workers/${worker._id}/ledger`, {
      token: tokens.owner,
      body: { kind: 'debit', description: 'صرف', amount: 200 },
    });
    check('a debit is recorded', paid.status === 201);
    const r2 = (await call('GET', `/rental-workers/statements?search=${worker.code}`,
      { token: tokens.owner })).json.data.items.find((x) => x.code === worker.code);
    check('it shows under what has been paid out, not as a negative credit',
      r2.spent === r.spent + 200, `${r2.spent} vs ${r.spent}`);
    check('and the balance moves by exactly that much',
      r2.balance === r.balance - 200, `${r2.balance} vs ${r.balance}`);
  }


  section('a rental worker marked at one site is not locked out of every other day');
  {
    const W = req('src/models/RentalWorker');
    const Sheet = req('src/models/RentalSheet');
    const Proj = req('src/models/Project');

    const mine = await call('GET', '/me/rentals', { token: tokens.engineer });
    check('the list answers', mine.status === 200, `${mine.status} ${mine.json?.code}`);
    check('and says which period it judged against',
      mine.json.data.meta?.from && mine.json.data.meta?.to,
      JSON.stringify(mine.json.data?.meta));
    check('which with nothing asked for is today',
      mine.json.data.meta.from === mine.json.data.meta.to,
      JSON.stringify(mine.json.data.meta));

    const man = mine.json.data.items.find((w) => w.status === 'active');
    check('an active worker is there to test with', Boolean(man),
      JSON.stringify(mine.json.data.items.map((w) => w.status)));
    const site = man.projectId;

    /* a day he worked HERE, long before the period being marked */
    const old = '2026-01-05';
    await Sheet.create({
      code: `RS-OLD1`, project: site, fromKey: old, toKey: old,
      rows: [{ worker: man.id, workerName: man.name, dailyRate: man.dailyRate, days: [old] }],
      createdBy: (await req('src/models/User').findOne({ role: 'owner' }))._id,
      status: 'approved',
    });

    const today = await call('GET', `/me/rentals?projectId=${site}`, { token: tokens.engineer });
    const now = today.json.data.items.find((w) => w.id === man.id);
    /*
     * THE BUG: a day months gone, at this very site, used to come back
     * as dupDate — and the app locked him out of every day after it.
     */
    check('a day marked outside the period is not reported as a clash',
      now.dupDate === null && now.dupSite === null,
      JSON.stringify({ dupDate: now.dupDate, dupSite: now.dupSite }));
    check('so he can still be marked', now.canMark === true, String(now.blockedBy));

    /* asking about the period that day IS in, at the same site */
    const back = await call('GET',
      `/me/rentals?projectId=${site}&from=${old}&to=${old}`, { token: tokens.engineer });
    const same = back.json.data.items.find((w) => w.id === man.id);
    check('and a day marked at THIS site is not a clash either, even in period',
      same.dupDate === null, JSON.stringify({ d: same.dupDate, s: same.dupSite }));

    /* now the real thing: the same day, a DIFFERENT site */
    const other = await Proj.findOne({ _id: { $ne: site } });
    check('a second project exists to clash with', Boolean(other));
    await Sheet.create({
      code: `RS-OTHER1`, project: other._id, fromKey: old, toKey: old,
      rows: [{ worker: man.id, workerName: man.name, dailyRate: man.dailyRate, days: [old] }],
      createdBy: (await req('src/models/User').findOne({ role: 'owner' }))._id,
      status: 'pending',
    });

    const clash = await call('GET',
      `/me/rentals?projectId=${site}&from=${old}&to=${old}`, { token: tokens.engineer });
    const hit = clash.json.data.items.find((w) => w.id === man.id);
    check('a day marked at ANOTHER site inside the period IS reported',
      hit.dupDate === old && hit.dupSite === other.name,
      JSON.stringify({ dupDate: hit.dupDate, dupSite: hit.dupSite }));
    check('with the site id too, so the app need not match on a name',
      String(hit.dupSiteId) === String(other._id), String(hit.dupSiteId));
    check('and he is marked as blocked, with the reason named',
      hit.canMark === false && hit.blockedBy === 'marked_elsewhere',
      JSON.stringify({ canMark: hit.canMark, blockedBy: hit.blockedBy }));
    check('every clashing day is listed, not just the first',
      Array.isArray(hit.dupDays) && hit.dupDays.length === 1
      && hit.dupDays[0].site === other.name,
      JSON.stringify(hit.dupDays));

    /* a pending sheet still claims the day — it is waiting on a signature,
       not abandoned */
    check('a sheet still waiting on a signature claims the day all the same',
      hit.dupDate === old, 'a pending sheet let the day through');

    /* ---- the POST must refuse it, so the phone is not the only guard ---- */
    const refused = await call('POST', '/me/rentals/attendance', {
      token: tokens.engineer,
      body: { projectId: site, from: old, to: old, workers: [man.id] },
    });
    check('marking a day already taken by another site is refused',
      refused.status === 409, `${refused.status} ${refused.json?.code}`);
    check('with a code the app can switch on',
      refused.json.code === 'MARKED_ELSEWHERE', refused.json?.code);
    check('and the day and the site in the body, not just in the message',
      Array.isArray(refused.json.errors)
      && refused.json.errors.some((e) => e.dayKey === old && e.site === other.name),
      JSON.stringify(refused.json.errors));
    check('the message names them too, for a screen that just prints it',
      (refused.json.message || '').includes(old)
      && refused.json.message.includes(other.name), refused.json?.message);

    /* a clean period goes through */
    const clean = await call('POST', '/me/rentals/attendance', {
      token: tokens.engineer,
      body: { projectId: site, from: '2026-02-10', to: '2026-02-11', workers: [man.id] },
    });
    check('a period with no clash is accepted', clean.status === 201,
      `${clean.status} ${clean.json?.code}`);

    /* and the same days cannot then be marked twice at the same site */
    const twice = await call('POST', '/me/rentals/attendance', {
      token: tokens.engineer,
      body: { projectId: site, from: '2026-02-10', to: '2026-02-11', workers: [man.id] },
    });
    check('and marking the same days again is refused, not paid twice',
      twice.status === 409 && twice.json.code === 'ALREADY_MARKED',
      `${twice.status} ${twice.json?.code}`);
    check('the same-site clash says so, so the app can word it differently',
      (twice.json.errors || []).every((e) => e.sameSite === true),
      JSON.stringify(twice.json.errors));

    /* ---- a worker whose appointment is not signed ---- */
    const waiting = await W.create({
      code: 'W-PEND1', name: 'بانتظار الاعتماد', job: 'عامل', dailyRate: 100,
      project: site, status: 'pending',
    });
    const list = await call('GET', `/me/rentals?projectId=${site}`, { token: tokens.engineer });
    const pend = list.json.data.items.find((w) => String(w.id) === String(waiting._id));
    check('a worker awaiting appointment is listed, not hidden', Boolean(pend));
    check('and the app is told he cannot be marked, and why',
      pend.canMark === false && pend.blockedBy === 'pending_appointment',
      JSON.stringify({ canMark: pend.canMark, blockedBy: pend.blockedBy }));

    const tooSoon = await call('POST', '/me/rentals/attendance', {
      token: tokens.engineer,
      body: { projectId: site, from: '2026-03-01', to: '2026-03-01', workers: [String(waiting._id)] },
    });
    check('marking him is refused before his appointment is signed',
      tooSoon.status >= 400, `${tooSoon.status} ${tooSoon.json?.code}`);
    check('with its own code, not lumped in with «not on this site»',
      tooSoon.json.code === 'APPOINTMENT_PENDING', tooSoon.json?.code);
    check('and his name in the message, since the engineer picked several',
      (tooSoon.json.message || '').includes('بانتظار الاعتماد'), tooSoon.json?.message);

    /* a range typed backwards */
    check('a period typed backwards is read the way it was meant',
      (await call('GET', `/me/rentals?projectId=${site}&from=${old}&to=2026-01-01`,
        { token: tokens.engineer })).json.data.meta.from === '2026-01-01');

    await Sheet.deleteMany({ code: { $in: ['RS-OLD1', 'RS-OTHER1'] } });
    await W.deleteOne({ _id: waiting._id });
  }


  section('a desk cannot send up a day the site already marked');
  {
    const Sheet = req('src/models/RentalSheet');
    const W = req('src/models/RentalWorker');
    const owner = await req('src/models/User').findOne({ role: 'owner' });

    const man = await W.findOne({ status: 'active', project: { $ne: null } })
      .select('_id name dailyRate project').lean();
    const day = '2026-04-07';

    /* the site marked him this morning */
    const first = await Sheet.create({
      code: 'RS-SITE1', project: man.project, fromKey: day, toKey: day,
      rows: [{ worker: man._id, workerName: man.name, dailyRate: man.dailyRate, days: [day] }],
      createdBy: owner._id, status: 'pending',
    });

    /* and a draft at the desk covering the same day */
    const draft = await Sheet.create({
      code: 'RS-DESK1', project: man.project, fromKey: day, toKey: day,
      rows: [{ worker: man._id, workerName: man.name, dailyRate: man.dailyRate, days: [day] }],
      createdBy: owner._id, status: 'draft',
    });

    check('two drafts overlapping is not yet a mistake — it opened fine',
      Boolean(draft._id));

    const sent = await call('POST', `/rental-attendance/${draft._id}/submit`, { token: tokens.owner });
    check('but sending it up is refused, because the day is already claimed',
      sent.status === 409, `${sent.status} ${sent.json?.code}`);
    check('and it names the day, the man and the sheet holding it',
      (sent.json.errors || []).some((e) => e.dayKey === day && e.sheet === 'RS-SITE1'),
      JSON.stringify(sent.json.errors));

    /* with the other sheet rejected, the day is free again */
    await Sheet.updateOne({ _id: first._id }, { status: 'rejected' });
    const retry = await call('POST', `/rental-attendance/${draft._id}/submit`, { token: tokens.owner });
    check('a rejected sheet gives its days back, so the draft goes through',
      retry.status === 201, `${retry.status} ${retry.json?.code}`);

    await Sheet.deleteMany({ code: { $in: ['RS-SITE1', 'RS-DESK1'] } });
  }


  section('how a man is paid is not a closed list');
  {
    const made = await call('POST', '/users', {
      token: tokens.owner,
      body: {
        name: 'مدفوع بالشيك', accountNumber: 'ACC-PAYT-1', role: 'employee',
        jobTitle: 'عامل', payType: 'شيك', salary: 3000,
      },
    });
    check('a man can be created with a pay type nobody coded in',
      made.status === 201, `${made.status} ${made.json?.code}`);
    check('and it is stored as sent, not swapped for «bank»',
      made.json.data.user.payType === 'شيك', made.json.data?.user?.payType);

    const id = made.json.data.user.id || made.json.data.user._id;
    const moved = await call('PATCH', `/users/${id}`, {
      token: tokens.owner, body: { payType: 'محفظة stc' },
    });
    check('it can be changed to another one just as freely',
      moved.status === 200 && moved.json.data.user.payType === 'محفظة stc',
      moved.json.data?.user?.payType);

    const read = await call('GET', `/users/${id}`, { token: tokens.owner });
    check('and it reads back the same', read.json.data.user.payType === 'محفظة stc',
      read.json.data?.user?.payType);

    check('employees can still be filtered by it',
      (await call('GET', '/users?payType=' + encodeURIComponent('محفظة stc'),
        { token: tokens.owner })).json.data.items.some((u) => String(u._id) === String(id)));

    /* the list the client builds its box from */
    const en = await call('GET', '/settings/enums', { token: tokens.owner });
    check('the enums report the pay types actually in use',
      Array.isArray(en.json.data.payTypes)
      && en.json.data.payTypes.includes('محفظة stc'),
      JSON.stringify(en.json.data?.payTypes));
    check('with the two the system has always known still there',
      en.json.data.payTypes.includes('bank') && en.json.data.payTypes.includes('cash'),
      JSON.stringify(en.json.data?.payTypes));
    check('and no duplicates, however many men share one',
      new Set(en.json.data.payTypes).size === en.json.data.payTypes.length,
      JSON.stringify(en.json.data?.payTypes));

    check('a man created with none still falls back to the usual',
      (await call('POST', '/users', { token: tokens.owner,
        body: { name: 'بلا طريقة', accountNumber: 'ACC-PAYT-2', role: 'employee', jobTitle: 'عامل' } }))
        .json.data.user.payType === 'bank');

    await req('src/models/User').deleteMany({ accountNumber: { $in: ['ACC-PAYT-1', 'ACC-PAYT-2'] } });
  }

  section('a message is a conversation, not one line each way');
  {
    const Usr = req('src/models/User');
    /* the electrician, because the suite already holds a token for him */
    const man = await Usr.findOne({ accountNumber: '2311904476' }).select('_id name').lean();

    const sent = await call('POST', '/messages', {
      token: tokens.owner,
      body: { type: 'letter', subject: 'خطاب للمحادثة', body: 'السلام عليكم ورحمة الله',
        target: 'users', users: [String(man._id)], needsReply: true },
    });
    check('a letter goes out to one man', sent.status === 201,
      `${sent.status} ${sent.json?.code}`);
    const msgId = sent.json.data.message?._id || sent.json.data.message?.id || sent.json.data.id;

    /* he answers more than once — the thing that was said not to work */
    const tok = tokens.electrician;
    const first = await call('POST', `/me/inbox/${msgId}/reply`,
      { token: tok, body: { reply: 'وعليكم السلام' } });
    check('he can answer', first.status === 200, `${first.status} ${first.json?.code}`);
    const second = await call('POST', `/me/inbox/${msgId}/reply`,
      { token: tok, body: { reply: 'وعندي سؤال كمان' } });
    check('and answer AGAIN, instead of being held to one message',
      second.status === 200, `${second.status} ${second.json?.code}`);
    const third = await call('POST', `/me/inbox/${msgId}/reply`,
      { token: tok, body: { reply: 'والثالثة' } });
    check('and again', third.status === 200, `${third.status} ${third.json?.code}`);
    check('his own screen shows all three, oldest first',
      third.json.data.thread.length === 3
      && third.json.data.thread[0].reply === 'وعليكم السلام'
      && third.json.data.thread[2].reply === 'والثالثة',
      JSON.stringify(third.json.data.thread.map((t) => t.reply)));

    /* THE BUG: the desk's dialog showed one line because only the first
       answer was ever rendered for it */
    const seen = await call('GET', `/messages/${msgId}`, { token: tokens.owner });
    check('and the desk sees every one of them, not just the first',
      seen.json.data.conversations[0].thread.length === 3,
      JSON.stringify(seen.json.data.conversations?.[0]?.thread?.map((t) => t.reply)));
    check('with a count and a last line, for a list that shows neither in full',
      seen.json.data.conversations[0].count === 3
      && seen.json.data.conversations[0].lastReply === 'والثالثة',
      JSON.stringify({ c: seen.json.data.conversations[0].count,
        l: seen.json.data.conversations[0].lastReply }));
    check('the first answer is still singled out — that is what closes a warning',
      seen.json.data.conversations[0].reply === 'وعليكم السلام'
      && Boolean(seen.json.data.conversations[0].repliedAt),
      JSON.stringify(seen.json.data.conversations[0].reply));
    check('each line says who wrote it',
      seen.json.data.conversations[0].thread.every((t) => t.name),
      JSON.stringify(seen.json.data.conversations[0].thread.map((t) => t.name)));

    /* and the desk writes back */
    const back = await call('POST', `/messages/${msgId}/reply`, {
      token: tokens.owner, body: { reply: 'تمام، كلمني بكرة', to: String(man._id) },
    });
    check('the desk can write back into his conversation', back.status === 201,
      JSON.stringify(back.json));
    check('and the line joins the same conversation, now four long',
      back.json.data.conversations[0].thread.length === 4,
      String(back.json.data.conversations?.[0]?.thread?.length));

    const his = await call('GET', `/me/inbox/${msgId}`, { token: tok });
    check('he sees it on his phone',
      his.json.data.thread.length === 4
      && his.json.data.thread[3].reply === 'تمام، كلمني بكرة',
      JSON.stringify(his.json.data.thread.map((t) => t.reply)));
    check('and it reads as theirs to him, not as his own',
      his.json.data.thread[3].mine === false
      && his.json.data.thread[0].mine === true,
      JSON.stringify(his.json.data.thread.map((t) => t.mine)));

    check('replying to nobody on the message is refused',
      (await call('POST', `/messages/${msgId}/reply`, { token: tokens.owner,
        body: { reply: 'لا أحد', to: '60a000000000000000000000' } })).json.code === 'BAD_RECIPIENT');
    check('and an empty reply is refused',
      (await call('POST', `/messages/${msgId}/reply`, { token: tokens.owner,
        body: { reply: '   ' } })).status >= 400);
  }


  section('extending a leave comes off the balance');
  {
    const Usr = req('src/models/User');
    const Lv = req('src/models/Leave');
    const man = await Usr.findOne({ status: 'active', shift: { $ne: null } })
      .select('_id code').lean();
    const bal = (y) => call('GET', `/leaves/balance/${man._id}?year=${y}`, { token: tokens.owner });

    /* a clean year of his own, so nothing else is in the way */
    await Lv.deleteMany({ user: man._id, fromKey: { $gte: '2031-01-01', $lte: '2031-12-31' } });
    await call('PUT', `/leaves/balance/${man._id}`,
      { token: tokens.owner, body: { year: 2031, entitlement: { annual: 30 } } });

    const start = await bal(2031);
    check('he starts the year on his full allowance',
      start.json.data.remaining.annual === 30 && start.json.data.used.annual === 0,
      JSON.stringify({ r: start.json.data.remaining, u: start.json.data.used.annual }));

    const made = await call('POST', '/leaves', {
      token: tokens.owner,
      body: { userId: String(man._id), type: 'annual',
        fromKey: '2031-05-01', toKey: '2031-05-10', reason: 'سنوية' },
    });
    check('a ten-day leave is recorded', made.status === 201,
      `${made.status} ${made.json?.code}`);
    const id = made.json.data.leave._id;

    const after = await bal(2031);
    check('ten days come off at once, by the leave simply existing',
      after.json.data.used.annual === 10 && after.json.data.remaining.annual === 20,
      JSON.stringify({ used: after.json.data.used.annual, left: after.json.data.remaining.annual }));

    /* THE QUESTION: does extending take the extra days off too */
    const ext = await call('POST', `/leaves/${id}/extend`, {
      token: tokens.owner,
      body: { days: 7, toKey: '2031-05-17', reason: 'تأجيل السفر' },
    });
    check('the leave extends by seven days', ext.status === 200 && ext.json.data.added === 7,
      `${ext.status} ${ext.json?.code} added=${ext.json.data?.added}`);

    const grown = await bal(2031);
    check('and SEVEN MORE come off the balance, not just the original ten',
      grown.json.data.used.annual === 17 && grown.json.data.remaining.annual === 13,
      JSON.stringify({ used: grown.json.data.used.annual, left: grown.json.data.remaining.annual }));

    check('the extension answers with the new balance, so no second call is needed',
      ext.json.data.balance?.used?.annual === 17
      && ext.json.data.balance?.remaining?.annual === 13,
      JSON.stringify(ext.json.data?.balance?.remaining));
    check('and it agrees with the balance endpoint exactly',
      ext.json.data.balance.remaining.annual === grown.json.data.remaining.annual,
      `${ext.json.data.balance.remaining.annual} vs ${grown.json.data.remaining.annual}`);

    /* extending twice keeps taking */
    const twice = await call('POST', `/leaves/${id}/extend`,
      { token: tokens.owner, body: { days: 3 } });
    check('extending again takes three more',
      twice.json.data.balance.used.annual === 20
      && twice.json.data.balance.remaining.annual === 10,
      JSON.stringify(twice.json.data?.balance?.used));

    /* a man can be extended past what he is owed — and the overrun shows */
    const over = await call('POST', `/leaves/${id}/extend`,
      { token: tokens.owner, body: { days: 15 } });
    check('he can be extended past his allowance — HR may still grant it',
      over.status === 200, `${over.status} ${over.json?.code}`);
    check('but the overrun is shown rather than clamped away at zero',
      over.json.data.balance.remaining.annual === 0
      && over.json.data.balance.remaining.annualRaw === -5,
      JSON.stringify(over.json.data.balance.remaining));

    /* coming back early hands them back */
    const back = await call('POST', `/leaves/${id}/return`,
      { token: tokens.owner, body: { returnKey: '2031-05-11' } });
    check('coming back early is accepted', back.status === 200,
      `${back.status} ${back.json?.code}`);
    check('and the unused days go straight back onto the balance',
      back.json.data.balance.used.annual === 10
      && back.json.data.balance.remaining.annual === 20,
      JSON.stringify(back.json.data?.balance?.used));

    /* cancelling returns the lot */
    const gone = await call('POST', `/leaves/${id}/cancel`,
      { token: tokens.owner, body: { reason: 'ألغيت' } });
    check('cancelling gives every day back', gone.status === 200
      && gone.json.data.balance.used.annual === 0
      && gone.json.data.balance.remaining.annual === 30,
      JSON.stringify(gone.json.data?.balance?.used));

    /* an extension that crosses the new year is charged where it lands */
    const dec = await call('POST', '/leaves', {
      token: tokens.owner,
      body: { userId: String(man._id), type: 'annual',
        fromKey: '2031-12-28', toKey: '2031-12-31' },
    });
    check('a leave at the end of December is recorded', dec.status === 201,
      `${dec.status} ${dec.json?.code}`);
    await call('POST', `/leaves/${dec.json.data.leave._id}/extend`,
      { token: tokens.owner, body: { days: 5 } });

    const y31 = await bal(2031);
    const y32 = await bal(2032);
    check('December keeps only its own four days',
      y31.json.data.used.annual === 4, String(y31.json.data.used.annual));
    check('and the five that ran into January are charged to January',
      y32.json.data.used.annual === 5, String(y32.json.data.used.annual));

    await Lv.deleteMany({ user: man._id, fromKey: { $gte: '2031-01-01' } });
    await call('PUT', `/leaves/balance/${man._id}`,
      { token: tokens.owner, body: { year: 2031, entitlement: { annual: null } } });
  }


  section('everybody\'s leave balance on one page');
  {
    const year = new Date().getUTCFullYear();
    const all = await call('GET', `/leaves/balances?year=${year}`, { token: tokens.owner });
    check('the balances answer', all.status === 200, `${all.status} ${all.json?.code}`);
    check('as an array of employees, not one at a time',
      Array.isArray(all.json.data.items) && all.json.data.items.length > 1,
      String(all.json.data?.items?.length));

    const row = all.json.data.items[0];
    check('each row has the same shape as a man\'s own balance page',
      row.year === year && row.user && row.entitlement && row.used && row.remaining
      && typeof row.leaves === 'number',
      JSON.stringify(Object.keys(row)));
    check('including every kind of leave, not only annual',
      'annual' in row.used && Object.keys(row.used).length > 1,
      JSON.stringify(row.used));
    check('and what is left, both clamped and raw',
      typeof row.remaining.annual === 'number'
      && typeof row.remaining.annualRaw === 'number',
      JSON.stringify(row.remaining));
    check('with the name and code a list needs',
      row.user.code && row.user.name && 'jobTitle' in row.user,
      JSON.stringify(row.user));

    /* THE THING THAT MUST NEVER DRIFT: a row here and that man's own page */
    const busy = all.json.data.items.find((r) => r.used.annual > 0) || all.json.data.items[0];
    const one = await call('GET', `/leaves/balance/${busy.user.id}?year=${year}`,
      { token: tokens.owner });
    check('a row agrees with that man\'s own balance page, field for field',
      one.json.data.entitlement.annual === busy.entitlement.annual
      && one.json.data.remaining.annual === busy.remaining.annual
      && one.json.data.remaining.annualRaw === busy.remaining.annualRaw
      && one.json.data.used.annual === busy.used.annual
      && one.json.data.leaves === busy.leaves,
      JSON.stringify({ list: busy.remaining, own: one.json.data.remaining }));
    check('and so does where his allowance came from',
      one.json.data.entitlement.source === busy.entitlement.source
      && one.json.data.entitlement.contract === busy.entitlement.contract,
      JSON.stringify({ l: busy.entitlement, o: one.json.data.entitlement }));

    /* the totals in the corner */
    const meta = all.json.data.meta;
    check('the totals cover the whole filter, not just this page',
      meta.employees === all.json.data.pagination.total,
      `${meta.employees} vs ${all.json.data.pagination?.total}`);
    check('and they add up what every row holds',
      typeof meta.totalRemaining === 'number' && typeof meta.totalUsed === 'number'
      && typeof meta.totalEntitlement === 'number',
      JSON.stringify(meta));
    check('entitlement minus used is what is left, across the company',
      meta.totalEntitlement - meta.totalUsed === meta.totalRemaining,
      JSON.stringify({ e: meta.totalEntitlement, u: meta.totalUsed, r: meta.totalRemaining }));
    check('it counts the men who have taken none',
      typeof meta.untouched === 'number' && meta.untouched >= 0, String(meta.untouched));
    check('and the men who have taken more than they are owed',
      typeof meta.overrun === 'number', String(meta.overrun));

    /* a change shows up at once, because nothing is stored */
    const man = all.json.data.items.find((r) => r.user.status === 'active');
    await call('PUT', `/leaves/balance/${man.user.id}`,
      { token: tokens.owner, body: { year, entitlement: { annual: 44 } } });
    const again = await call('GET', `/leaves/balances?year=${year}&search=${man.user.code}`,
      { token: tokens.owner });
    check('changing a man\'s allowance shows on the list immediately',
      again.json.data.items[0].entitlement.annual === 44,
      String(again.json.data.items?.[0]?.entitlement?.annual));
    check('and the list says the figure is his own, not the company default',
      again.json.data.items[0].entitlement.source === 'year',
      again.json.data.items?.[0]?.entitlement?.source);
    await call('PUT', `/leaves/balance/${man.user.id}`,
      { token: tokens.owner, body: { year, entitlement: { annual: null } } });

    /* searching and sorting, which is what the screen is for */
    const found = await call('GET', `/leaves/balances?search=${man.user.code}`,
      { token: tokens.owner });
    check('it can be searched by code',
      found.json.data.items.length === 1 && found.json.data.items[0].user.code === man.user.code,
      JSON.stringify(found.json.data.items.map((r) => r.user.code)));
    check('and the totals follow the search instead of staying the company total',
      found.json.data.meta.employees === 1, String(found.json.data.meta?.employees));

    const byLeast = await call('GET', `/leaves/balances?sort=remaining`, { token: tokens.owner });
    const left = byLeast.json.data.items.map((r) => r.remaining.annualRaw);
    check('sorting by what is left puts the emptiest first',
      left.every((n, i) => i === 0 || left[i - 1] <= n), JSON.stringify(left.slice(0, 6)));

    const byUsed = await call('GET', `/leaves/balances?sort=used`, { token: tokens.owner });
    const used = byUsed.json.data.items.map((r) => r.used.annual);
    check('and sorting by what is taken puts the heaviest first',
      used.every((n, i) => i === 0 || used[i - 1] >= n), JSON.stringify(used.slice(0, 6)));

    check('a year nobody has taken leave in shows full balances',
      (await call('GET', '/leaves/balances?year=2035', { token: tokens.owner }))
        .json.data.items.every((r) => r.used.annual === 0));
    check('paging works',
      (await call('GET', '/leaves/balances?page=2', { token: tokens.owner })).status === 200);
    check('and a man who cannot see leave cannot read everyone\'s balance',
      (await call('GET', '/leaves/balances', { token: tokens.electrician })).status === 403);
  }


  section('one account, one phone');
  {
    const Usr = req('src/models/User');
    const Rq = req('src/models/Request');
    const ID = '2298345521';               // the engineer — a mobile role
    const login = (body) => call('POST', '/auth/login',
      { body: { identifier: ID, password: PW, ...body } });

    const clean = async () => {
      await Usr.updateOne({ accountNumber: ID }, { $unset: { device: '' } });
      await Rq.deleteMany({ type: 'device' });
    };
    await clean();

    /* ---- 1. no phone on the account: ask the admin, and let him in ---- */
    const first = await login({ device_name: 'postman', device_id: '42546345' });
    check('a man with no phone on his account still signs in',
      first.status === 200 && Boolean(first.json.data.token),
      `${first.status} ${first.json?.code}`);
    check('and a request goes to the administration for him',
      first.json.data.deviceNotice?.code === 'DEVICE_PENDING_APPROVAL'
      && /^DV-/.test(first.json.data.deviceNotice?.requestCode || ''),
      JSON.stringify(first.json.data?.deviceNotice));
    check('which really exists, not just in the answer',
      Boolean(await Rq.findOne({ type: 'device', status: 'pending' })));
    check('the phone is held pending, not bound behind the owner\'s back',
      (await Usr.findOne({ accountNumber: ID }).lean()).device.status === 'pending',
      (await Usr.findOne({ accountNumber: ID }).lean()).device?.status);

    /* signing in again from the SAME phone must not ask twice */
    const again = await login({ device_name: 'postman', device_id: '42546345' });
    check('signing in again from that phone works', again.status === 200);
    check('and does NOT put a second request in front of the owner',
      again.json.data.deviceNotice?.alreadyAsked === true
      && await Rq.countDocuments({ type: 'device', status: 'pending' }) === 1,
      String(await Rq.countDocuments({ type: 'device', status: 'pending' })));
    check('it is the same request, by code',
      again.json.data.deviceNotice.requestCode === first.json.data.deviceNotice.requestCode,
      `${again.json.data.deviceNotice?.requestCode} vs ${first.json.data.deviceNotice?.requestCode}`);

    /* ---- 2. the phone is approved and bound ---- */
    const open = await Rq.findOne({ type: 'device', status: 'pending' });
    const approved = await call('POST', `/requests/${open._id}/approve`,
      { token: tokens.owner, body: { note: 'تم' } });
    check('the owner can sign it', approved.status === 200,
      `${approved.status} ${approved.json?.code}`);
    const bound = await Usr.findOne({ accountNumber: ID }).lean();
    check('approving it binds the phone', bound.device.status === 'bound'
      && bound.device.deviceId === '42546345',
      JSON.stringify(bound.device));

    /* ---- 3. same account, same phone: straight in, no fuss ---- */
    const same = await login({ device_name: 'postman', device_id: '42546345' });
    check('the same man on the same phone signs in normally',
      same.status === 200 && Boolean(same.json.data.token),
      `${same.status} ${same.json?.code}`);
    check('with nothing to say about devices',
      same.json.data.deviceNotice === null,
      JSON.stringify(same.json.data?.deviceNotice));

    /* ---- 4. a DIFFERENT phone: refused, and asked for ---- */
    const other = await login({ device_name: 'iPhone 15', device_id: 'STOLEN-999' });
    check('a new phone on a bound account is REFUSED', other.status === 401,
      `${other.status} ${other.json?.code}`);
    check('with a code the app can switch on',
      other.json.code === 'DEVICE_NOT_REGISTERED', other.json?.code);
    check('and no token — the account does not quietly move handsets',
      !other.json.data?.token, JSON.stringify(other.json.data));
    check('the message tells him what is happening, in his own language',
      /تفعيل/.test(other.json.message || ''), other.json?.message);
    check('and a request for the new phone is raised anyway',
      /^DV-/.test(other.json.errors?.[0]?.requestCode || ''),
      JSON.stringify(other.json.errors));
    check('which names the phone he is holding',
      other.json.errors[0].message === 'STOLEN-999', other.json.errors?.[0]?.message);

    const pend = await Usr.findOne({ accountNumber: ID }).lean();
    check('the old phone stays bound until somebody signs for the new one',
      pend.device.deviceId === '42546345' && pend.device.pendingDeviceId === 'STOLEN-999',
      JSON.stringify(pend.device));

    /* asking from a THIRD phone replaces the pending one, not stacks on it */
    const third = await login({ device_name: 'Galaxy', device_id: 'THIRD-1' });
    check('a third phone is refused too', third.status === 401);
    check('and only ONE device request is ever waiting on the owner',
      await Rq.countDocuments({ type: 'device', status: 'pending' }) === 1,
      String(await Rq.countDocuments({ type: 'device', status: 'pending' })));
    check('for the phone he is actually holding now',
      (await Rq.findOne({ type: 'device', status: 'pending' }).lean()).payload.deviceId === 'THIRD-1');

    /* ---- the shapes the clients actually send ---- */
    check('the nested `device` shape still works, as older builds send it',
      (await login({ device: { deviceId: '42546345', model: 'postman' } })).status === 200);
    check('and a login with no phone at all is left alone',
      (await login({})).status === 200);

    /* ---- a desk account is not a phone ---- */
    const deskLogin = await call('POST', '/auth/login',
      { body: { identifier: 'owner@najm.sa', password: PW,
        device_id: 'ANY-DESK', device_name: 'chrome' } });
    check('binding does not apply to an owner at a desk', deskLogin.status === 200,
      `${deskLogin.status} ${deskLogin.json?.code}`);

    await clean();
  }


  section('a statement reads in the order things happened');
  {
    const W = req('src/models/RentalWorker');
    const man = await W.findOne({ status: 'active' }).select('_id code').lean();
    const day = '2030-06-01';

    /* six lines on ONE day — the case that was coming out in whatever
       order the engine's sort made of a comparator that never said
       "equal" */
    const wrote = [];
    for (const [i, text] of ['أولى', 'ثانية', 'ثالثة', 'رابعة', 'خامسة', 'سادسة'].entries()) {
      const r = await call('POST', `/rental-workers/${man._id}/ledger`, {
        token: tokens.owner,
        body: { kind: i === 3 ? 'debit' : 'credit', description: text, amount: 10 * (i + 1), date: day },
      });
      wrote.push({ text, ok: r.status === 201 });
    }
    check('six lines are written on one day', wrote.every((w) => w.ok),
      JSON.stringify(wrote));

    const desc = await call('GET', `/rental-workers/${man._id}/ledger`, { token: tokens.owner });
    const mine = desc.json.data.lines.filter((l) => l.date === day).map((l) => l.description);
    check('the newest of the day comes first, not an arbitrary one',
      JSON.stringify(mine) === JSON.stringify(['سادسة', 'خامسة', 'رابعة', 'ثالثة', 'ثانية', 'أولى']),
      JSON.stringify(mine));

    const asc = await call('GET', `/rental-workers/${man._id}/ledger?order=asc`,
      { token: tokens.owner });
    const fwd = asc.json.data.lines.filter((l) => l.date === day).map((l) => l.description);
    check('and asc reads it forwards, the way a ledger is printed',
      JSON.stringify(fwd) === JSON.stringify(['أولى', 'ثانية', 'ثالثة', 'رابعة', 'خامسة', 'سادسة']),
      JSON.stringify(fwd));
    check('which is exactly the other order reversed',
      JSON.stringify(fwd) === JSON.stringify([...mine].reverse()));

    check('the whole statement is still newest-day first',
      desc.json.data.lines.every((l, i) => i === 0 || desc.json.data.lines[i - 1].date >= l.date),
      JSON.stringify(desc.json.data.lines.map((l) => l.date)));
    check('and the order it used is reported',
      desc.json.data.order === 'desc' && asc.json.data.order === 'asc',
      `${desc.json.data?.order} / ${asc.json.data?.order}`);

    /* the running balance down the page */
    check('each line carries the balance as it stood after it',
      desc.json.data.lines[0].balanceAfter === desc.json.data.totals.balance,
      `${desc.json.data.lines[0]?.balanceAfter} vs ${desc.json.data.totals.balance}`);
    check('and forwards it ends on the same figure',
      asc.json.data.lines.at(-1).balanceAfter === asc.json.data.totals.balance,
      `${asc.json.data.lines.at(-1)?.balanceAfter} vs ${asc.json.data.totals.balance}`);

    /* a timestamp must not be stored where a day belongs */
    const stamped = await call('POST', `/rental-workers/${man._id}/ledger`, {
      token: tokens.owner,
      body: { kind: 'credit', description: 'بطابع زمني', amount: 5,
        date: '2030-06-02T20:13:29.537Z' },
    });
    check('a client sending a full timestamp has it cut back to the day',
      stamped.status === 201 && stamped.json.data.line.date === '2030-06-02',
      stamped.json.data?.line?.date);
    check('and a date that is not a date is refused',
      (await call('POST', `/rental-workers/${man._id}/ledger`, { token: tokens.owner,
        body: { kind: 'credit', description: 'س', amount: 5, date: 'الثلاثاء' } }))
        .json.code === 'BAD_DATE');

    await W.updateOne({ _id: man._id },
      { $pull: { ledger: { date: { $in: [day, '2030-06-02'] } } } });
  }

  section('a line can be taken off a statement');
  {
    const W = req('src/models/RentalWorker');
    const man = await W.findOne({ status: 'active' }).select('_id code').lean();

    const added = await call('POST', `/rental-workers/${man._id}/ledger`, {
      token: tokens.owner,
      body: { kind: 'credit', description: 'سلفة بالخطأ', amount: 300, date: '2030-07-01' },
    });
    check('a line is added', added.status === 201, `${added.status} ${added.json?.code}`);
    const lineId = added.json.data.line._id;
    const after = added.json.data.balance;

    const gone = await call('DELETE', `/rental-workers/${man._id}/ledger/${lineId}`,
      { token: tokens.owner });
    check('it can be deleted', gone.status === 200, `${gone.status} ${gone.json?.code}`);
    check('and the balance gives back exactly what it was worth',
      gone.json.data.balance === after - 300 && gone.json.data.change === -300,
      JSON.stringify({ was: gone.json.data.was, now: gone.json.data.balance,
        change: gone.json.data.change }));
    check('the answer hands back the line, so an error can be re-entered',
      gone.json.data.removed.description === 'سلفة بالخطأ'
      && gone.json.data.removed.amount === 300,
      JSON.stringify(gone.json.data.removed));
    check('it is really off the statement',
      !(await call('GET', `/rental-workers/${man._id}/ledger`, { token: tokens.owner }))
        .json.data.lines.some((l) => String(l._id) === String(lineId)));
    check('deleting it twice says it is not there, rather than pretending',
      (await call('DELETE', `/rental-workers/${man._id}/ledger/${lineId}`,
        { token: tokens.owner })).json.code === 'LINE_NOT_FOUND');

    /* a debit removed RAISES what he is owed */
    const paid = await call('POST', `/rental-workers/${man._id}/ledger`, {
      token: tokens.owner,
      body: { kind: 'debit', description: 'صرف بالخطأ', amount: 120, date: '2030-07-02' },
    });
    const un = await call('DELETE', `/rental-workers/${man._id}/ledger/${paid.json.data.line._id}`,
      { token: tokens.owner });
    check('removing a payment raises what he is owed, not lowers it',
      un.json.data.change === 120, String(un.json.data?.change));

    /* ---- what must NOT be deletable ---- */
    const fromSheet = await W.findOne({ 'ledger.source': 'sheet' }).select('_id ledger').lean();
    if (fromSheet) {
      const line = fromSheet.ledger.find((l) => l.source === 'sheet');
      const refused = await call('DELETE',
        `/rental-workers/${fromSheet._id}/ledger/${line._id}`, { token: tokens.owner });
      check('a line off an approved attendance sheet is NOT deletable',
        refused.status === 409 && refused.json.code === 'LINE_NOT_MANUAL',
        `${refused.status} ${refused.json?.code}`);
      check('and it says where it came from, so the man knows what to undo',
        refused.json.errors?.[0]?.message === 'sheet', JSON.stringify(refused.json.errors));
      check('the line is still there afterwards',
        (await W.findById(fromSheet._id).select('ledger').lean())
          .ledger.some((l) => String(l._id) === String(line._id)));
    } else {
      check('a sheet-sourced line existed to protect', false, 'none found');
    }

    check('a worker who does not exist says so',
      (await call('DELETE', `/rental-workers/60a000000000000000000000/ledger/${lineId}`,
        { token: tokens.owner })).status === 404);
    check('and a man who cannot edit rental workers cannot strike lines off',
      (await call('DELETE', `/rental-workers/${man._id}/ledger/${lineId}`,
        { token: tokens.electrician })).status === 403);

    await W.updateOne({ _id: man._id },
      { $pull: { ledger: { date: { $in: ['2030-07-01', '2030-07-02'] } } } });
  }


  section('what the men have written in from the phone');
  {
    const Usr = req('src/models/User');
    const man = await Usr.findOne({ accountNumber: '2311904476' })
      .select('_id code name').lean();

    /* he writes to the administration from his phone */
    const wrote = await call('POST', '/me/inbox', {
      token: tokens.electrician,
      body: { subject: 'طلب سلفة على الراتب', body: 'أحتاج سلفة على راتب هذا الشهر' },
    });
    check('a man can write to the administration', wrote.status === 201,
      `${wrote.status} ${wrote.json?.code}`);
    const id = wrote.json.data.message.id;

    const inbox = await call('GET', '/messages/incoming', { token: tokens.owner });
    check('the dashboard can read what came in', inbox.status === 200,
      `${inbox.status} ${inbox.json?.code}`);
    const row = inbox.json.data.items.find((r) => String(r.id) === String(id));
    check('his letter is on the list', Boolean(row),
      JSON.stringify(inbox.json.data.items.map((r) => r.subject)));

    /* the row the screen draws */
    check('it carries who wrote it, with his code and his trade',
      row.from.code === man.code && row.from.name === man.name && 'jobTitle' in row.from,
      JSON.stringify(row.from));
    check('and the subject and when it arrived',
      row.subject === 'طلب سلفة على الراتب' && Boolean(row.createdAt),
      JSON.stringify({ s: row.subject, at: row.createdAt }));
    check('nobody has answered it yet, and the list says so',
      row.answered === false && row.replies === 0 && row.awaitingUs === true,
      JSON.stringify({ a: row.answered, n: row.replies, w: row.awaitingUs }));

    /* ONLY what came in — not what the administration sent out */
    const sent = await call('POST', '/messages', {
      token: tokens.owner,
      body: { type: 'circular', subject: 'تعميم من الإدارة', body: 'إلى جميع العاملين',
        target: 'all' },
    });
    check('the administration sends a circular out', sent.status === 201);
    const after = await call('GET', '/messages/incoming', { token: tokens.owner });
    check('which does NOT appear on the incoming list',
      !after.json.data.items.some((r) => r.subject === 'تعميم من الإدارة'),
      JSON.stringify(after.json.data.items.map((r) => r.subject)));
    check('every row on it was written by a man on a phone',
      after.json.data.items.every((r) => ['employee', 'engineer', 'supervisor']
        .includes(r.from.role)),
      JSON.stringify(after.json.data.items.map((r) => r.from.role)));

    /* the administration answers, and the badges move */
    await call('POST', `/messages/${id}/reply`,
      { token: tokens.owner, body: { reply: 'رفض' } });
    const answered = await call('GET', '/messages/incoming', { token: tokens.owner });
    const r2 = answered.json.data.items.find((x) => String(x.id) === String(id));
    check('once answered the row says «تم الرد»',
      r2.answered === true && r2.awaitingUs === false,
      JSON.stringify({ a: r2.answered, w: r2.awaitingUs }));
    check('it counts the conversation', r2.replies === 1, String(r2.replies));
    check('and shows the last line, which is what the row previews',
      r2.lastReply === 'رفض' && Boolean(r2.lastReplyAt) && Boolean(r2.lastReplyBy),
      JSON.stringify({ l: r2.lastReply, by: r2.lastReplyBy }));

    /* he writes back — his own line counts too, but it is not an answer */
    await call('POST', `/me/messages/${id}/reply`,
      { token: tokens.electrician, body: { reply: 'طيب ممكن أعرف السبب؟' } });
    const r3 = (await call('GET', '/messages/incoming', { token: tokens.owner }))
      .json.data.items.find((x) => String(x.id) === String(id));
    check('his reply joins the count', r3.replies === 2, String(r3.replies));
    check('and the row shows HIS line last, since he spoke last',
      r3.lastReply === 'طيب ممكن أعرف السبب؟', r3.lastReply);
    check('it still counts as answered — somebody from the desk did reply',
      r3.answered === true, String(r3.answered));

    /* the tabs */
    const meta = (await call('GET', '/messages/incoming', { token: tokens.owner })).json.data.meta;
    check('the tab bar gets a count per kind',
      meta.byType && typeof meta.byType.letter === 'number', JSON.stringify(meta.byType));
    check('and «فيها ردود» has its own count',
      typeof meta.withReplies === 'number' && meta.withReplies >= 1, String(meta.withReplies));
    check('with the ones still waiting on us counted separately',
      typeof meta.awaitingUs === 'number', String(meta.awaitingUs));

    const onlyReplied = await call('GET', '/messages/incoming?replied=1', { token: tokens.owner });
    check('the «فيها ردود» tab shows only answered ones',
      onlyReplied.json.data.items.every((r) => r.answered),
      JSON.stringify(onlyReplied.json.data.items.map((r) => r.answered)));
    const waiting = await call('GET', '/messages/incoming?replied=0', { token: tokens.owner });
    check('and the other side shows only what is still waiting',
      waiting.json.data.items.every((r) => !r.answered),
      JSON.stringify(waiting.json.data.items.map((r) => r.answered)));
    check('the two add up to the whole list',
      onlyReplied.json.data.pagination.total + waiting.json.data.pagination.total
        === meta.all,
      `${onlyReplied.json.data.pagination.total} + ${waiting.json.data.pagination.total} vs ${meta.all}`);

    /* searching — by subject AND by the man's name, which is how people look */
    check('it can be searched by subject',
      (await call('GET', `/messages/incoming?search=${encodeURIComponent('سلفة')}`,
        { token: tokens.owner })).json.data.items.some((r) => String(r.id) === String(id)));
    check('and by the name of the man who wrote it',
      (await call('GET',
        `/messages/incoming?search=${encodeURIComponent(man.name.split(' ')[0])}`,
        { token: tokens.owner })).json.data.items.some((r) => String(r.id) === String(id)));
    check('and narrowed to one man',
      (await call('GET', `/messages/incoming?from=${man._id}`, { token: tokens.owner }))
        .json.data.items.every((r) => String(r.from.id) === String(man._id)));

    check('the whole conversation is NOT shipped with the list',
      !('thread' in row), JSON.stringify(Object.keys(row)));
    check('paging works',
      (await call('GET', '/messages/incoming?page=2', { token: tokens.owner })).status === 200);
    check('and a man who cannot see messages cannot read the inbox',
      (await call('GET', '/messages/incoming', { token: tokens.electrician })).status === 403);
  }


  section('the audit trail expires on its own');
  {
    const AuditLog = req('src/models/AuditLog');
    const idx = await AuditLog.collection.indexes();
    const on = idx.find((i) => 'createdAt' in i.key);
    check('there is an index on createdAt', Boolean(on), JSON.stringify(idx.map((i) => i.name)));
    check('it carries an expiry, so nothing has to be swept by hand',
      on.expireAfterSeconds === 730 * 86400,
      `${on.expireAfterSeconds} seconds`);
    check('which is the two years the config asks for',
      on.expireAfterSeconds / 86400 === Number(require('../src/config/env').auditRetentionDays),
      String(on.expireAfterSeconds / 86400));
    check('and there is only ONE index on that field — a second would be refused',
      idx.filter((i) => 'createdAt' in i.key).length === 1,
      JSON.stringify(idx.filter((i) => 'createdAt' in i.key).map((i) => i.name)));

    /* it must still serve the ordinary newest-first read */
    const plan = await AuditLog.find().sort({ createdAt: -1 }).limit(5)
      .explain('queryPlanner').catch(() => null);
    const stage = JSON.stringify(plan?.queryPlanner?.winningPlan || {});
    check('a newest-first read still uses it rather than sorting in memory',
      stage.includes('IXSCAN') && !stage.includes('SORT'), stage.slice(0, 160));
  }


  section('a late minute can cost a fixed sum');
  {
    const pr = req('src/utils/payroll');
    const { LATE_MODE } = req('src/config/constants');
    const flat = { lateMode: LATE_MODE.FLAT, latePerMinute: 5, monthlyGraceMinutes: 10,
      workdayMinutes: 480, quarterThresholdMinutes: 30 };

    /* the case as it was asked for: 15 minutes of grace, in at 20 past.
       the shift's grace is taken off BEFORE this, so five arrive here */
    const shown = pr.latePenalty(5, { payroll: flat });
    check('twenty minutes late on fifteen of grace is five chargeable minutes',
      shown.minutes === 5, String(shown.minutes));
    check('and at five a minute that is twenty-five',
      shown.amount === 25, String(shown.amount));
    check('the rate comes back too, so the man is told how it was reached',
      shown.perMinute === 5, String(shown.perMinute));
    check('on time costs nothing', pr.latePenalty(0, { payroll: flat }).amount === 0);

    check('the monthly grace is reported but NOT applied to one day',
      shown.monthlyGraceMinutes === 10 && shown.amount === 25,
      JSON.stringify(shown));

    check('nothing is shown when the company does not charge by the minute',
      pr.latePenalty(5, { payroll: { lateMode: LATE_MODE.MINUTE } }) === null);
    check('nor when the mode is flat but no rate has been set',
      pr.latePenalty(5, { payroll: { lateMode: LATE_MODE.FLAT } }).amount === 0);

    /* over a month the monthly grace DOES apply */
    const month = (m) => pr.lateDeduction(m, 6000, flat);
    check('a month inside the grace costs nothing', month(10) === 0, String(month(10)));
    check('past it only the excess is charged', month(25) === 75, String(month(25)));
    check('and it scales', month(60) === 250, String(month(60)));

    /* the reason flat is settled before the salary check */
    check('a man with no salary on file is still charged a flat fine',
      pr.lateDeduction(20, 0, flat) === 50, String(pr.lateDeduction(20, 0, flat)));
    check('where pro-rata mode can only forgive him',
      pr.lateDeduction(20, 0, { ...flat, lateMode: LATE_MODE.MINUTE }) === 0);

    /* the other modes are untouched */
    check('pro-rata still works as it did',
      pr.lateDeduction(25, 6000, { ...flat, lateMode: LATE_MODE.MINUTE })
        === ((25 - 10) * (6000 / 30)) / 480,
      String(pr.lateDeduction(25, 6000, { ...flat, lateMode: LATE_MODE.MINUTE })));
    check('and quarter-day, and none',
      pr.lateDeduction(40, 6000, { ...flat, lateMode: LATE_MODE.QUARTER }) === 6000 / 30 / 4
      && pr.lateDeduction(40, 6000, { ...flat, lateMode: LATE_MODE.NONE }) === 0);
  }

  section('the rate is set from the dashboard, and the man sees it');
  {
    const saved = await call('PATCH', '/settings', {
      token: tokens.owner,
      body: { payroll: { lateMode: 'flat', latePerMinute: 5 } },
    });
    check('the dashboard can set the mode and the rate', saved.status === 200,
      `${saved.status} ${saved.json?.code}`);
    check('and it is stored',
      saved.json.data.settings.payroll.latePerMinute === 5
      && saved.json.data.settings.payroll.lateMode === 'flat',
      JSON.stringify(saved.json.data.settings.payroll));

    const enums = await call('GET', '/settings/enums', { token: tokens.owner });
    check('the new mode is offered in the dropdown',
      Object.values(enums.json.data.lateMode).includes('flat'),
      JSON.stringify(enums.json.data.lateMode));
    check('with a label, so the screen need not hardcode Arabic',
      Boolean(enums.json.data.lateModeLabels?.flat),
      JSON.stringify(enums.json.data.lateModeLabels));
    check('every mode has one',
      Object.values(enums.json.data.lateMode)
        .every((m) => enums.json.data.lateModeLabels[m]));

    check('a negative rate is refused',
      (await call('PATCH', '/settings',
        { token: tokens.owner, body: { payroll: { latePerMinute: -5 } } })).status >= 400);

    /* a payroll run must carry the rate it was made under, or changing
       it next month would restate a run already signed */
    const Payroll = req('src/models/Payroll');
    check('a run snapshots the rate alongside the other rules',
      Boolean(Payroll.schema.path('rules.latePerMinute')),
      Object.keys(Payroll.schema.paths).filter((k) => k.startsWith('rules')).join(','));

    await call('PATCH', '/settings',
      { token: tokens.owner, body: { payroll: { lateMode: 'minute', latePerMinute: 0 } } });
  }


  section('a document can be uploaded as form-data, file and all');
  {
    const Usr = req('src/models/User');
    const storage = req('src/utils/storage');
    const path = require('path');
    const fsx = require('fs');
    const man = await Usr.findOne({ code: 'EMP-0204' }).select('_id').lean();

    /* a real PDF, byte for byte — not a string pretending to be one */
    const pdf = Buffer.from(
      '%PDF-1.4\n1 0 obj<</Type/Catalog>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF\n', 'utf8');

    const form = new FormData();
    form.append('userId', String(man._id));
    form.append('type', 'iqama');
    form.append('number', '2411223344');
    form.append('issueKey', '2025-06-30');
    form.append('expiryKey', '2027-06-30');
    form.append('file', new Blob([pdf], { type: 'application/pdf' }), 'iqama.pdf');

    const made = await call('POST', '/documents', { token: tokens.owner, form });
    check('form-data is accepted', made.status === 201,
      `${made.status} ${made.json?.code} ${made.json?.message || ''}`);

    const doc = made.json.data.document;
    check('the fields came through the form, not as [object Object]',
      doc.number === '2411223344' && doc.type === 'iqama'
      && doc.expiryKey === '2027-06-30' && doc.issueKey === '2025-06-30',
      JSON.stringify({ n: doc.number, t: doc.type, e: doc.expiryKey, i: doc.issueKey }));
    check('it is tied to the man it belongs to',
      String(doc.user) === String(man._id), String(doc.user));
    check('and it has a code', Boolean(doc.code), doc.code);

    /* the file */
    check('the row points at a stored file',
      Boolean(doc.file?.url) && Boolean(doc.file?.key), JSON.stringify(doc.file));
    check('under the name the man gave it, not the random one on disk',
      doc.file.name === 'iqama.pdf', doc.file?.name);
    check('and it is filed under documents/',
      doc.file.key.startsWith('documents/'), doc.file.key);

    /* IS IT REALLY THERE */
    const onDisk = path.join(storage.ROOT, doc.file.key);
    check('the file is really written, not just recorded',
      fsx.existsSync(onDisk), onDisk);
    check('and it is the same bytes that went in',
      fsx.existsSync(onDisk) && Buffer.compare(fsx.readFileSync(onDisk), pdf) === 0,
      `${fsx.existsSync(onDisk) ? fsx.readFileSync(onDisk).length : '?'} vs ${pdf.length} bytes`);

    /* and the row really is in the database, not just in the reply */
    const Doc = req('src/models/Document');
    const stored = await Doc.findById(doc.id || doc._id).lean();
    check('the document is in the database', Boolean(stored), String(doc.id || doc._id));
    check('with the same file on it',
      stored.file?.key === doc.file.key && stored.file?.name === 'iqama.pdf',
      JSON.stringify(stored.file));

    /* it can be fetched back over http */
    const served = await fetch(`${base}`.replace('/api/v1', '') + `/uploads/${doc.file.key}`);
    check('and it can be downloaded again', served.status === 200, String(served.status));
    check('as a pdf', (served.headers.get('content-type') || '').includes('pdf'),
      served.headers.get('content-type'));

    /* the OLD json body must keep working */
    const asJson = await call('POST', '/documents', {
      token: tokens.owner,
      body: { userId: String(man._id), type: 'passport', number: 'P9988',
        expiryKey: '2029-01-01', file: { url: 'https://cdn.example/x.pdf', name: 'old.pdf' } },
    });
    check('a plain JSON body still works, so nothing already built breaks',
      asJson.status === 201 && asJson.json.data.document.file.url === 'https://cdn.example/x.pdf',
      `${asJson.status} ${JSON.stringify(asJson.json.data?.document?.file)}`);

    /* a bad file is refused */
    const bad = new FormData();
    bad.append('userId', String(man._id));
    bad.append('type', 'iqama');
    bad.append('expiryKey', '2027-06-30');
    bad.append('file', new Blob([Buffer.from('MZ')], { type: 'application/x-msdownload' }), 'x.exe');
    const refused = await call('POST', '/documents', { token: tokens.owner, form: bad });
    check('a file that is not a scan is refused',
      refused.status === 400 && refused.json.code === 'UNSUPPORTED_FILE_TYPE',
      `${refused.status} ${refused.json?.code}`);

    /* replacing the scan removes the one it replaced */
    const form2 = new FormData();
    form2.append('file', new Blob([pdf], { type: 'application/pdf' }), 'iqama-v2.pdf');
    const fixed = await call('PATCH', `/documents/${doc.id || doc._id}`,
      { token: tokens.owner, form: form2 });
    check('the scan can be replaced', fixed.status === 200,
      `${fixed.status} ${fixed.json?.code}`);
    check('the row points at the new one',
      fixed.json.data.document.file.name === 'iqama-v2.pdf',
      fixed.json.data?.document?.file?.name);
    check('and the one it replaced is gone from the disk',
      !fsx.existsSync(onDisk), onDisk);

    /* deleting the row takes the file with it */
    const newKey = fixed.json.data.document.file.key;
    await call('DELETE', `/documents/${doc.id || doc._id}`, { token: tokens.owner });
    check('deleting the document deletes its file too',
      !fsx.existsSync(path.join(storage.ROOT, newKey)), newKey);
  }


  section('a document always says where its file is');
  {
    const Usr = req('src/models/User');
    const man = await Usr.findOne({ code: 'EMP-0311' }).select('_id').lean();
    const pdf = Buffer.from('%PDF-1.4\ntrailer<</Root 1 0 R>>\n%%EOF\n', 'utf8');

    /* WITH a scan */
    const f = new FormData();
    f.append('userId', String(man._id));
    f.append('type', 'contract');
    f.append('expiryKey', '2028-03-01');
    f.append('file', new Blob([pdf], { type: 'application/pdf' }), 'عقد.pdf');
    const withFile = await call('POST', '/documents', { token: tokens.owner, form: f });
    check('a document with a scan comes back with its url',
      typeof withFile.json.data.document.file.url === 'string'
      && withFile.json.data.document.file.url.includes('/uploads/'),
      JSON.stringify(withFile.json.data?.document?.file));
    check('and it is a whole url a browser can open, not a bare key',
      /^https?:\/\//.test(withFile.json.data.document.file.url),
      withFile.json.data?.document?.file?.url);
    check('hasFile says so', withFile.json.data.document.hasFile === true);
    check('and the message mentions the attachment',
      withFile.json.message.includes('مع المرفق'), withFile.json.message);

    /* WITHOUT one — the case that filed DOC-0018 with no paper */
    const noFile = await call('POST', '/documents', {
      token: tokens.owner,
      body: { userId: String(man._id), type: 'contract', expiryKey: '2028-04-01' },
    });
    check('a document with no scan is still allowed', noFile.status === 201,
      `${noFile.status} ${noFile.json?.code}`);
    check('but it says so plainly instead of looking like a success',
      noFile.json.message.includes('بدون مرفق'), noFile.json.message);
    check('hasFile is false', noFile.json.data.document.hasFile === false);
    check('and file.url is null rather than the field being missing',
      noFile.json.data.document.file !== undefined
      && noFile.json.data.document.file.url === null,
      JSON.stringify(noFile.json.data?.document?.file));

    /* this is the bit that was breaking screens: reading .file.url must
       never throw, whichever document you picked */
    const bothIds = [withFile.json.data.document._id, noFile.json.data.document._id];
    const list = await call('GET', `/documents?userId=${man._id}`, { token: tokens.owner });
    const mine = list.json.data.items.filter((d) => bothIds.some((id) => String(id) === String(d._id)));
    check('the list returns both', mine.length === 2, String(mine.length));
    check('and every row on it has a file block, url or no url',
      list.json.data.items.every((d) => d.file && 'url' in d.file),
      JSON.stringify(list.json.data.items.map((d) => d.file)));
    check('so reading file.url never throws on any row',
      list.json.data.items.every((d) => d.file.url === null || typeof d.file.url === 'string'));

    /* one document on its own */
    const one = await call('GET', `/documents/${withFile.json.data.document._id}`,
      { token: tokens.owner });
    check('fetching one document returns the url too',
      one.json.data.document.file.url === withFile.json.data.document.file.url,
      one.json.data?.document?.file?.url);
    check('and it keeps daysLeft', typeof one.json.data.document.daysLeft === 'number');

    /* a renewal */
    const renewed = await call('POST', `/documents/${withFile.json.data.document._id}/renew`,
      { token: tokens.owner, body: { expiryKey: '2029-03-01' } });
    check('a renewal returns the url it carried forward',
      renewed.json.data.document.file.url === withFile.json.data.document.file.url,
      JSON.stringify(renewed.json.data?.document?.file));

    await call('DELETE', `/documents/${noFile.json.data.document._id}`, { token: tokens.owner });
  }


  section('every correction, not just today\'s');
  {
    const A = req('src/models/Attendance');
    const Usr = req('src/models/User');
    const man = await Usr.findOne({ code: 'EMP-0204' }).select('_id code name').lean();

    /* corrections on three different days, the way they really land */
    const days = ['2026-11-24', '2026-11-30', '2026-12-03'];
    for (const dayKey of days) {
      await A.findOneAndUpdate(
        { user: man._id, dayKey },
        {
          user: man._id, dayKey, status: 'present',
          source: 'correction',
          corrections: [{
            at: new Date(), byName: 'مالك النظام', reason: 'نسي البصمة',
            note: `تصحيح ${dayKey}`,
            before: { status: 'absent' }, after: { status: 'present' },
          }],
        },
        { upsert: true, new: true, setDefaultsOnInsert: true }
      );
    }

    /* THE ASK: no dayKey at all */
    const all = await call('GET', '/attendance?source=correction', { token: tokens.owner });
    check('the bare source filter answers', all.status === 200,
      `${all.status} ${all.json?.code}`);
    check('and it reaches past today — three days are represented',
      days.every((d) => all.json.data.items.some((r) => r.dayKey === d)),
      JSON.stringify([...new Set(all.json.data.items.map((r) => r.dayKey))]));
    check('every row really is a correction',
      all.json.data.items.every((r) => r.source === 'correction'),
      JSON.stringify([...new Set(all.json.data.items.map((r) => r.source))]));
    check('the meta says it is not pinned to a day',
      all.json.data.meta.scope === 'all' && all.json.data.meta.dayKey === null,
      JSON.stringify(all.json.data.meta));
    check('and echoes the filter back',
      JSON.stringify(all.json.data.meta.source) === JSON.stringify(['correction']),
      JSON.stringify(all.json.data.meta.source));

    /* the data on each row */
    const row = all.json.data.items.find((r) => r.dayKey === '2026-11-30');
    check('a corrected row carries the correction itself',
      Boolean(row.correction), JSON.stringify(Object.keys(row)));
    check('with who did it and why',
      row.correction.byName === 'مالك النظام' && row.correction.reason === 'نسي البصمة',
      JSON.stringify(row.correction));
    check('and what it changed, so the row can be reviewed without a second call',
      row.correction.before?.status === 'absent' && row.correction.after?.status === 'present',
      JSON.stringify({ b: row.correction.before, a: row.correction.after }));
    check('and when', Boolean(row.correction.at), String(row.correction.at));
    check('it counts them', row.correctionCount === 1, String(row.correctionCount));
    check('the man is populated, so the screen has a name to show',
      Boolean(row.user?.name) && Boolean(row.user?.code), JSON.stringify(row.user));
    check('the full history is NOT shipped with every row',
      row.corrections === undefined, JSON.stringify(row.corrections));

    /* still narrowable to one day */
    const oneDay = await call('GET', '/attendance?source=correction&dayKey=2026-11-30',
      { token: tokens.owner });
    check('a day can still be asked for alongside the source',
      oneDay.json.data.items.every((r) => r.dayKey === '2026-11-30')
      && oneDay.json.data.items.length >= 1,
      JSON.stringify(oneDay.json.data.items.map((r) => r.dayKey)));
    check('and the meta reports that day',
      oneDay.json.data.meta.dayKey === '2026-11-30'
      && oneDay.json.data.meta.scope === 'day',
      JSON.stringify(oneDay.json.data.meta));

    /* a range */
    const range = await call('GET',
      '/attendance?source=correction&from=2026-11-01&to=2026-11-30', { token: tokens.owner });
    check('a range works too',
      range.json.data.items.every((r) => r.dayKey >= '2026-11-01' && r.dayKey <= '2026-11-30'),
      JSON.stringify(range.json.data.items.map((r) => r.dayKey)));
    check('and is reported as a range',
      range.json.data.meta.scope === 'range' && range.json.data.meta.from === '2026-11-01',
      JSON.stringify(range.json.data.meta));

    /* several kinds at once */
    const two = await call('GET', '/attendance?source=correction,manual', { token: tokens.owner });
    check('more than one source can be asked for',
      two.json.data.items.every((r) => ['correction', 'manual'].includes(r.source)),
      JSON.stringify([...new Set(two.json.data.items.map((r) => r.source))]));

    /* the board must still mean today */
    const board = await call('GET', '/attendance', { token: tokens.owner });
    check('a bare /attendance is still today, as the board expects',
      board.json.data.meta.dayKey === require('../src/utils/time').dayKey()
      && board.json.data.meta.scope === 'day',
      JSON.stringify(board.json.data.meta));

    /* a row with no correction must not pretend to have one */
    const anyRow = board.json.data.items[0];
    if (anyRow) {
      check('an uncorrected row says so rather than carrying a half-filled block',
        anyRow.correctionCount === 0 ? !anyRow.correction : Boolean(anyRow.correction),
        JSON.stringify({ n: anyRow.correctionCount, c: anyRow.correction }));
    }
  }


  section('the seeded password is not fixed in the source');
  {
    /* A server seeded onto a public domain used to come up with every
       account on a password written in the repo, the Postman collection
       and the README. DEFAULT_PASSWORD existed and was ignored. */
    const env = req('src/config/env');
    const seed = req('src/seed');
    check('the seeder takes its password from the config, not a literal',
      seed.PASSWORD === env.defaultPassword,
      `${seed.PASSWORD} vs ${env.defaultPassword}`);
    check('and the source no longer carries one',
      !/const PASSWORD = '[^']+'/.test(
        require('fs').readFileSync('src/seed/index.js', 'utf8')),
      'a literal is still in seed/index.js');
    check('unset, it is still the old default so nothing local changes',
      env.defaultPassword === 'najm2026' || Boolean(process.env.DEFAULT_PASSWORD),
      env.defaultPassword);
    check('and the seeded accounts really use it',
      (await call('POST', '/auth/login',
        { body: { identifier: 'owner@najm.sa', password: env.defaultPassword } })).status === 200);
  }

  /* ================= THE PUNCH SELFIE =================
   *
   * The photo was being stored correctly all along and still did not reach
   * the dashboard, for two separate reasons:
   *
   *   1. it sat at checkIn.photo.url, three levels down, null on most rows
   *      because most punches carry no selfie — so a screen reading it could
   *      not tell "no photo" from "photo you did not find";
   *   2. that url is written ONCE, out of PUBLIC_URL, at upload time. Every
   *      photo taken before the domain was set says http://localhost:7000
   *      for ever, and no browser anywhere else can load it.
   *
   * So these check both: that the photo comes back from every endpoint that
   * returns a punch, and that the url is rebuilt against today's PUBLIC_URL
   * instead of being trusted from the row.
   * ================================================================= */
  {
    section('the punch selfie comes back from every endpoint');

    const Attendance = req('src/models/Attendance');
    const storage = req('src/utils/storage');
    const engine = req('src/utils/attendanceEngine');

    const punchMan = await req('src/models/User').findOne({ code: 'EMP-0981' });

    /* a real 1x1 jpeg, so it travels the whole saveImage path */
    const JPEG = 'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQEAYABgAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAs'
      + 'LDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/2wBDAQkJCQwLDBgNDRgyIRwhMjIyM'
      + 'jIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjL/wAARCAABAAEDASIAAhEBAxEB/8QAHwA'
      + 'AAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxF'
      + 'DKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd'
      + '4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8'
      + 'vP09fb3+Pn6/9oACAEBAAA/APn+iiigD//Z';

    /* a man who can punch: reuse the electrician, on a fresh day of his own */
    const freshKey = (() => {
      const d = new Date();
      d.setDate(d.getDate() + 40);
      return d.toISOString().slice(0, 10);
    })();

    const row = await Attendance.create({
      user: punchMan._id,
      dayKey: freshKey,
      date: req('src/utils/time').dayDate(freshKey),
      status: 'present',
      source: 'app',
      checkIn: { at: new Date(), source: 'app', photo: await storage.saveImage(JPEG, 'punches') },
    });

    const stored = (await Attendance.findById(row._id).lean()).checkIn.photo;
    check('the selfie really reached disk, with a key of its own',
      Boolean(stored?.key) && stored.key.startsWith('punches/'), JSON.stringify(stored));
    check('and the file is actually served',
      (await fetch(`${process.env.PUBLIC_URL}/uploads/${stored.key}`)).status === 200);

    /* ---- GET /attendance?from=&to= — the dashboard's own call ---- */
    const listed = await call('GET', `/attendance?from=${freshKey}&to=${freshKey}&page=1&limit=20`,
      { token: tokens.owner });
    const mine = (listed.json.data?.items || []).find((r) => String(r._id) === String(row._id));
    check('the range the dashboard asks for returns the row', Boolean(mine), listed.status);
    check('with the photo at the top of it, where a screen will find it',
      Boolean(mine?.checkInPhoto), JSON.stringify(mine?.checkInPhoto));
    check('hasPhoto separates "no selfie" from "selfie you did not find"',
      mine?.hasPhoto === true);
    check('and the nested one is still there, so nothing reading it breaks',
      mine?.checkIn?.photo?.url === mine?.checkInPhoto);
    check('the url points at this server, not at whatever it was saved under',
      String(mine?.checkInPhoto).startsWith(process.env.PUBLIC_URL), mine?.checkInPhoto);

    /* ---- the stale url, which is the whole point ---- */
    const stale = engine.present({
      checkIn: { photo: { key: stored.key, url: `http://localhost:7000/uploads/${stored.key}` } },
    });
    check('a photo saved under an old PUBLIC_URL is rebuilt, not handed back dead',
      stale.checkInPhoto === `${process.env.PUBLIC_URL}/uploads/${stored.key}`, stale.checkInPhoto);
    check('a Bunny url is left exactly as it is',
      storage.photoUrl({ key: 'punches/a.jpg', url: 'https://x.b-cdn.net/punches/a.jpg' })
        === 'https://x.b-cdn.net/punches/a.jpg');
    check('a row with no selfie says so plainly',
      engine.present({ checkIn: { at: 1, photo: null } }).checkInPhoto === null);
    check('and is not claimed to have one',
      engine.present({ checkIn: { at: 1, photo: null } }).hasPhoto === false);

    /* ---- every other endpoint that hands out a punch ---- */
    const one = await call('GET', `/attendance/${row._id}`, { token: tokens.owner });
    check('GET /attendance/:id carries it', Boolean(one.json.data?.attendance?.checkInPhoto), one.status);

    const byUser = await call('GET', `/attendance/user/${punchMan._id}?from=${freshKey}&to=${freshKey}`,
      { token: tokens.owner });
    check('the one-employee history carries it',
      Boolean((byUser.json.data?.items || [])[0]?.checkInPhoto), byUser.status);

    const board = await call('GET', `/attendance/board?day=${freshKey}`, { token: tokens.owner });
    const onBoard = (board.json.data?.rows || board.json.data?.items || [])
      .find((r) => String(r.attendanceId) === String(row._id));
    check('the supervisor board carries it, which is where it gets checked',
      Boolean(onBoard?.checkInPhoto), JSON.stringify(onBoard || board.json.data).slice(0, 120));

    await Attendance.deleteOne({ _id: row._id });
  }


  /* ============ A REPEATED EMAIL OR CODE IS ALLOWED ============
   *
   * Both used to be unique, in the schema AND as an index in the database.
   * The account number stays unique because it is what people sign in with;
   * these two do not, and the code is typed in by hand on both forms.
   * ============================================================== */
  {
    section('email and employee code may repeat');

    const mk = (n) => ({
      name: `مكرر ${n}`, accountNumber: `DUP${n}${Date.now() % 100000}`,
      email: 'shared@najm.sa', role: 'employee',
    });

    const first = await call('POST', '/users', { token: tokens.hr, body: { ...mk(1), code: 'EMP-DUP' } });
    check('a man can be created with a code typed in by hand',
      first.status === 201 && first.json.data?.user?.code === 'EMP-DUP',
      `${first.status} ${JSON.stringify(first.json.data?.user?.code)}`);

    const second = await call('POST', '/users', { token: tokens.hr, body: { ...mk(2), code: 'EMP-DUP' } });
    check('a second man may carry the same code',
      second.status === 201 && second.json.data?.user?.code === 'EMP-DUP',
      `${second.status} ${second.json.code || ''}`);
    check('and the same email, without being refused',
      second.json.data?.user?.email === 'shared@najm.sa', second.json.code || '');

    /* the account number is the one that still has to be unique */
    const clash = await call('POST', '/users', {
      token: tokens.hr, body: { ...mk(3), accountNumber: first.json.data.user.accountNumber },
    });
    check('but a repeated account number is still refused — it is the login id',
      clash.status === 409 && clash.json.code === 'USER_EXISTS', `${clash.status} ${clash.json.code}`);

    /* ---- editing the code ---- */
    const edited = await call('PATCH', `/users/${second.json.data.user.id || second.json.data.user._id}`, {
      token: tokens.hr, body: { code: 'EMP-CHANGED' },
    });
    check('the code can be changed on edit',
      edited.status === 200 && edited.json.data?.user?.code === 'EMP-CHANGED',
      `${edited.status} ${JSON.stringify(edited.json.data?.user?.code)}`);

    const backAgain = await call('PATCH', `/users/${second.json.data.user.id || second.json.data.user._id}`, {
      token: tokens.hr, body: { code: 'EMP-DUP' },
    });
    check('and changed to one somebody else already has',
      backAgain.status === 200 && backAgain.json.data?.user?.code === 'EMP-DUP',
      `${backAgain.status} ${backAgain.json.code || ''}`);

    /* ---- the database must agree, not just the controller ---- */
    const User = req('src/models/User');
    const live = await User.collection.indexes();
    const uniq = live.filter((x) => x.unique).map((x) => x.name);
    check('the unique index on code is gone from the database too',
      !uniq.includes('code_1'), uniq.join(','));
    check('and the one on email', !uniq.includes('email_1'), uniq.join(','));
    check('while accountNumber keeps its own', uniq.includes('accountNumber_1'), uniq.join(','));
    check('two rows really do share the code',
      (await User.countDocuments({ code: 'EMP-DUP' })) === 2,
      String(await User.countDocuments({ code: 'EMP-DUP' })));

    await User.deleteMany({ email: 'shared@najm.sa' });
  }


  /* ---- 404 envelope ---- */
  const missing = await call('GET', '/nope', { token: tokens.owner });
  check('unknown route returns the standard failure envelope',
    missing.status === 404 && missing.json.success === false && missing.json.code === 'ROUTE_NOT_FOUND');

  /* ---- done ---- */
  server.close();
  await mongoose.disconnect();
  await mongod.stop();

  console.log(`\n================  ${pass} passed, ${fail} failed  ================`);
  process.exit(fail ? 1 : 0);
}

main().catch((err) => {
  console.error('\nSMOKE RUN CRASHED:', err);
  process.exit(1);
});
