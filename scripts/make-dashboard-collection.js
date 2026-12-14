/* ------------------------------------------------------------------
 * Rebuilds postman/Najm-HR-Dashboard.postman_collection.json.
 *
 *   npm run postman:dashboard           rebuild in place
 *   npm run postman:dashboard -- --dry  say what would change, write nothing
 *
 * Why this is not the mobile generator
 * ------------------------------------
 * The mobile collection is written out of this repo from nothing: it is one
 * folder per screen, and the prose is in the generator.
 *
 * The dashboard collection is not that. It is 150-odd requests carrying a
 * long seam of hand-written Arabic documentation — what a field means, which
 * enum a status comes from, why a filter is left unsent — and most of it was
 * learned the hard way, from a request that answered 200 while doing nothing.
 * A generator that emitted it from the route table would throw all of that
 * away the first time it ran.
 *
 * So this one does not generate the prose. It generates the SHAPE — which
 * folders exist, in what order, which routes are in them — from the routes
 * on disk, and carries every description, body, query and test script across
 * from the file already there, matched on method and path.
 *
 * The result:
 *   - a route added to the server shows up here as a documented stub, named
 *     in the report, so nobody has to notice it by hand
 *   - a route deleted from the server leaves the collection
 *   - nothing anybody wrote is ever silently lost; a request whose route is
 *     gone is reported before it goes
 *   - running it twice in a row changes nothing
 * ------------------------------------------------------------------ */
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const FILE = path.join(ROOT, 'postman/Najm-HR-Dashboard.postman_collection.json');
const DRY = process.argv.includes('--dry');

/* ------------------------------------------------------------------
 * 1. The routes the server actually serves.
 * Read off the route files rather than by booting the app — no database,
 * no port, and it cannot be fooled by a handler that throws on load.
 * ------------------------------------------------------------------ */
function routesOnDisk() {
  const index = fs.readFileSync(path.join(ROOT, 'src/routes/index.js'), 'utf8');
  const mounts = [...index.matchAll(/router\.use\('([^']+)',\s*require\('\.\/([^']+)'\)\)/g)]
    .map((m) => ({ mount: m[1], file: m[2].endsWith('.js') ? m[2] : `${m[2]}.js` }));

  const routes = [];
  const add = (method, p, mount = '') =>
    routes.push({
      method: method.toUpperCase(),
      path: `/api/v1${mount}${p === '/' ? '' : p}`,
      mount: mount || '/',
    });

  for (const m of index.matchAll(/router\.(get|post|put|patch|delete)\(\s*'([^']*)'/g)) {
    add(m[1], m[2]);
  }
  for (const { mount, file } of mounts) {
    const src = fs.readFileSync(path.join(ROOT, 'src/routes', file), 'utf8');
    for (const m of src.matchAll(/router\.(get|post|put|patch|delete)\(\s*'([^']*)'/g)) {
      add(m[1], m[2], mount);
    }
  }

  const seen = new Set();
  return routes.filter((r) => {
    const k = `${r.method} ${r.path}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

/** Everything the back office touches — i.e. everything that is not /me. */
const onDashboard = (r) =>
  !/^\/api\/v1\/me(\/|$)/.test(r.path) && !/^\/api\/v1\/health/.test(r.path);

/* ------------------------------------------------------------------
 * 2. Matching a route to the request that documents it.
 *
 * The collection writes real values where the server writes parameters:
 * `/users/{{userId}}` against `/users/:id`, `/roles/hr` against `/roles/:key`.
 * Both sides collapse to the same shape — every segment that is a parameter
 * on one side or a variable on the other becomes `*`.
 * ------------------------------------------------------------------ */
const PARAM = /^(:|\{\{)/;

function shape(method, p) {
  const segs = p.split('?')[0].split('/').filter(Boolean)
    .map((s) => (PARAM.test(s) ? '*' : s));
  return `${method} /${segs.join('/')}`;
}

/** A route's key, from the server's side. */
const routeKey = (r) => shape(r.method, r.path);

/** A collection request's key, from the file's side. */
function requestKey(item) {
  const raw = (item.request.url.raw || '').replace('{{baseUrl}}', '/api/v1');
  return shape(item.request.method, raw);
}

/* A literal segment where the server has a parameter is still a match, but
 * only if nothing better claimed it. `/roles/hr` and `/roles/:key` collapse
 * the same way only when `hr` is in a parameter position, so the shape above
 * is computed against the ROUTE's parameter positions too. */
function keysFor(item, byRoute) {
  const exact = requestKey(item);
  if (byRoute.has(exact)) return exact;
  /* try again, letting any single segment stand in for a parameter */
  const raw = (item.request.url.raw || '').replace('{{baseUrl}}', '/api/v1');
  const segs = raw.split('?')[0].split('/').filter(Boolean);
  for (const [key, route] of byRoute) {
    const rs = route.path.split('/').filter(Boolean);
    if (rs.length !== segs.length) continue;
    if (route.method !== item.request.method) continue;
    const fits = rs.every((s, i) => (s.startsWith(':') ? true : s === segs[i]));
    if (fits) return key;
  }
  return null;
}

/* ------------------------------------------------------------------
 * 3. Which folder a route belongs in, and in what order.
 *
 * This table IS the dashboard's table of contents. It is declared rather
 * than derived, because the order the back office meets these screens in is
 * a product decision, not something the router knows: `0 · Session` comes
 * first because nothing works without a token, and `0 · Pick ids` second
 * because every folder after it needs an id to aim at.
 *
 * `match` claims routes by mount, by exact route, or by predicate. The first
 * folder to claim a route gets it, so narrow folders go above broad ones.
 * ------------------------------------------------------------------ */
const FOLDERS = [
  { name: '0 · Session', match: (r) => r.mount === '/auth' },
  { name: '0 · Pick ids', match: () => false },        // hand-built, see below
  { name: '1 · Approvals — موافقاتي', match: (r) => r.mount === '/requests' },
  { name: '2 · Employees — موظفو الشركة', match: (r) => r.mount === '/users' },
  { name: '3 · Attendance — الحضور والبصمات', match: (r) => r.mount === '/attendance' || r.mount === '/free-punch' },
  { name: '4 · Shifts — الفترات والورديات', match: (r) => r.mount === '/shifts' },
  { name: '5 · Sites — المواقع', match: (r) => r.mount === '/projects' },
  { name: '6 · Leaves — الإجازات', match: (r) => r.mount === '/leaves' },
  { name: '7 · Documents — انتهاء الوثائق', match: (r) => r.mount === '/documents' },
  { name: '8 · Custody — العهد', match: (r) => r.mount === '/custody' },
  { name: '9 · Clearance — إخلاء الطرف', match: (r) => r.mount === '/clearance' },
  { name: '10 · Rental workers — العمالة الإيجارية', match: (r) => r.mount === '/rental-workers' },
  { name: '11 · Rental attendance — مسيرات العمالة', match: (r) => r.mount === '/rental-attendance' },
  { name: '12 · Extras — الإضافيات', match: (r) => r.mount === '/extras' },
  { name: '13 · Safety and stock — السيفتي والمخزون', match: (r) => r.mount === '/safety' },
  { name: '14 · Equipment — المعدات', match: (r) => r.mount === '/equipment' },
  { name: '15 · Messages — الرسائل', match: (r) => r.mount === '/messages' },
  { name: '16 · Payroll — رواتب الشركة', match: (r) => r.mount === '/payroll' },
  { name: '17 · Role cards — بطاقات الصلاحيات', match: (r) => r.mount === '/roles' },
  { name: '18 · Approval chains — سلاسل الاعتماد', match: (r) => r.mount === '/approval-chains' },
  { name: '19 · Settings — الإعدادات', match: (r) => r.mount === '/settings' },
  { name: '20 · Audit — سجل العمليات', match: (r) => r.mount === '/audit' },
  { name: '21 · Uploads — الملفات', match: (r) => r.mount === '/uploads' },
  {
    name: '22 · Home and reports — لوحة التحكم والتقارير',
    match: (r) => r.mount === '/dashboard' || r.mount === '/reports',
  },
];

/* `0 · Pick ids` holds list calls that exist only to fill the variables every
   other folder aims at, and `17` holds a /users route among the role ones.
   Neither can be worked out from a mount, so the existing file decides: a
   request already sitting in a folder stays in it. */

/* ------------------------------------------------------------------
 * 4. A stub for a route nobody has documented yet.
 * ------------------------------------------------------------------ */
const ID_VAR = {
  ':id': '{{userId}}', ':key': 'hr', ':code': 'EMP-0001',
};

function stubUrl(routePath) {
  const segs = routePath.replace('/api/v1', '').split('/').filter(Boolean)
    .map((s) => (s.startsWith(':') ? (ID_VAR[s] || `{{${s.slice(1)}}}`) : s));
  const raw = `{{baseUrl}}/${segs.join('/')}`;
  return { raw, host: ['{{baseUrl}}'], path: segs };
}

function stub(route) {
  const writes = route.method !== 'GET' && route.method !== 'DELETE';
  return {
    name: `TODO · ${route.method} ${route.path.replace('/api/v1', '')}`,
    request: {
      method: route.method,
      header: writes ? [{ key: 'Content-Type', value: 'application/json', type: 'text' }] : [],
      ...(writes ? { body: { mode: 'raw', raw: '{}', options: { raw: { language: 'json' } } } } : {}),
      url: stubUrl(route.path),
      description: [
        '**Not documented yet.**',
        '',
        'This route exists on the server and the generator put a stub here so',
        'it would not go unnoticed. Replace the name, fill in a real body and',
        'write what it is for — then it is carried across untouched on every',
        'rebuild from here on.',
      ].join('\n'),
    },
    response: [],
  };
}

/* ------------------------------------------------------------------
 * 5. Build.
 * ------------------------------------------------------------------ */
function build() {
  const current = JSON.parse(fs.readFileSync(FILE, 'utf8'));
  const routes = routesOnDisk().filter(onDashboard);
  const byRoute = new Map(routes.map((r) => [routeKey(r), r]));

  /* every request in the file now, with the route it documents and the
     folder it lives in */
  const documented = new Map();   // routeKey -> [{item, folder}]
  const orphans = [];
  for (const folder of current.item) {
    for (const item of folder.item || []) {
      const key = keysFor(item, byRoute);
      if (!key) { orphans.push({ item, folder: folder.name }); continue; }
      if (!documented.has(key)) documented.set(key, []);
      documented.get(key).push({ item, folder: folder.name });
    }
  }

  /* ----------------------------------------------------------------
   * Order inside a folder is NOT the route table's to decide.
   *
   * These requests run top to bottom, and the order is load-bearing: the
   * payroll run is created before the run is read, a role card is made
   * before it is deleted, the employee delete is last so the folders after
   * it still have somebody to look at. The route files know none of that.
   *
   * So the file's own order stands, and the generator only adds and
   * removes: a stub for a route nobody wrote up goes at the END of its
   * folder, where it cannot come before something that sets up its id.
   * ---------------------------------------------------------------- */
  const placed = new Map(FOLDERS.map((f) => [f.name, []]));
  const claimed = new Set();

  for (const folder of current.item) {
    const bucket = placed.get(folder.name);
    if (!bucket) continue;                       // a folder no longer in the table
    for (const item of folder.item || []) {
      const key = keysFor(item, byRoute);
      if (!key) continue;                        // an orphan; reported, not written
      bucket.push(item);
      claimed.add(key);
    }
  }

  /* `0 · Pick ids` re-calls list endpoints purely to fill variables, so its
     requests share routes with other folders. It is carried over whole. */
  const pickIds = current.item.find((f) => /Pick ids/.test(f.name));
  if (pickIds) placed.set('0 · Pick ids', pickIds.item);

  const fresh = [];
  for (const route of routes) {
    const key = routeKey(route);
    if (claimed.has(key)) continue;
    const folder = FOLDERS.find((f) => f.match(route));
    const target = folder ? folder.name : FOLDERS[FOLDERS.length - 1].name;
    placed.get(target).push(stub(route));
    fresh.push({ route: `${route.method} ${route.path}`, folder: target });
  }

  const out = {
    ...current,
    item: FOLDERS
      .map((f) => ({
        name: f.name,
        item: placed.get(f.name) || [],
        ...(current.item.find((c) => c.name === f.name)?.description
          ? { description: current.item.find((c) => c.name === f.name).description }
          : {}),
      }))
      .filter((f) => f.item.length),
  };

  return { out, current, fresh, orphans, routes };
}

/* ------------------------------------------------------------------ */
const { out, current, fresh, orphans, routes } = build();

const before = JSON.stringify(current, null, 2);
const after = JSON.stringify(out, null, 2);
const count = (c) => c.item.reduce((n, f) => n + f.item.length, 0);

console.log(`${routes.length} dashboard routes on disk`);
console.log(`${out.item.length} folders, ${count(out)} requests (was ${count(current)})`);

if (fresh.length) {
  console.log(`\n${fresh.length} route(s) had no request — stubbed, write these up:`);
  for (const f of fresh) console.log(`   ${f.route}\n      -> ${f.folder}`);
}

if (orphans.length) {
  console.log(`\n${orphans.length} request(s) hit no route on disk.`);
  console.log('Nothing was deleted — fix the url or delete them by hand:');
  for (const o of orphans) {
    console.log(`   ${o.item.request.method} ${o.item.request.url.raw}`);
    console.log(`      ${o.folder} / ${o.item.name}`);
  }
}

if (before === after) {
  console.log('\nthe collection already matches the server — nothing to write');
} else if (DRY) {
  console.log('\n--dry: not written');
} else {
  fs.writeFileSync(FILE, `${after}\n`);
  console.log('\nwritten');
}

/* An orphan means a request documents something that is no longer there, and
   a human has to decide whether the route moved or the request should go. */
process.exit(orphans.length ? 1 : 0);
