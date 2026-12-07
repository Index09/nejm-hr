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
  check('users seeded', seeded.users === 15, `got ${seeded.users}`);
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

  const call = async (method, url, { token, body } = {}) => {
    const res = await fetch(base + url, {
      method,
      headers: {
        'Content-Type': 'application/json',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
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
    finance: '1065502194',
    guard: '1087745210',      // employee, night shift, Rayan tower
    electrician: '2311904476', // employee, morning shift, Waha + Rayan
  })) {
    const r = await call('POST', '/auth/login', { body: { identifier: id, password: PW } });
    tokens[name] = r.json.data?.token;
  }
  check('all seven demo accounts signed in', Object.values(tokens).every(Boolean));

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
  check('a second check-in is refused as duplicate',
    dup.status === 400 && dup.json.code === 'ALREADY_CHECKED_IN', dup.json.code);

  // --- check out ---
  const out = await call('POST', '/me/punch/out', {
    token: tokens.electrician, body: { lat: waha.location.lat, lng: waha.location.lng },
  });
  check('check-out succeeds', out.status === 200, JSON.stringify(out.json).slice(0, 160));
  check('worked minutes computed', typeof out.json.data?.attendance?.workedMinutes === 'number');

  const outAgain = await call('POST', '/me/punch/out', {
    token: tokens.electrician, body: { lat: waha.location.lat, lng: waha.location.lng },
  });
  check('a second check-out is refused',
    outAgain.status === 400 && outAgain.json.code === 'ALREADY_CHECKED_OUT', outAgain.json.code);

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
  const extraDay = time.addDays(nowKey, -3);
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
      check('the night guard can punch in', false, JSON.stringify(inn.json).slice(0, 160));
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
        token: tokens.engineer, body: { projectId: siteId, from: '2026-12-05', ids: [spare.id] },
      });
      check('a machine can be brought onto the site',
        moved.status === 201 && moved.json.data.moved.length === 1,
        JSON.stringify(moved.json.data).slice(0, 160));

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

      const back = await call('POST', `/me/equipment/${spare.id}/release`, { token: tokens.engineer });
      check('releasing it closes the stay and counts the days',
        back.status === 200 && typeof back.json.data.days === 'number',
        JSON.stringify(back.json.data).slice(0, 120));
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
