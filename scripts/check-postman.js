/* ------------------------------------------------------------------
 * Do the Postman collections still match the server?
 *
 *   npm run postman:check            every collection
 *   npm run postman:check -- mobile  one of them
 *
 * Reads the route files on disk rather than booting the app, so it is fast
 * and needs no database. Three questions, all of which have been wrong at
 * least once:
 *
 *   1. does every request hit a route that exists?   (a renamed route)
 *   2. does every route a client needs get called?   (a new route nobody added)
 *   3. is the file importable at all?                (a body that is not JSON,
 *                                                     a {{var}} never declared)
 * ------------------------------------------------------------------ */
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');

const COLLECTIONS = {
  mobile: {
    file: 'postman/Najm-HR-Mobile.postman_collection.json',
    /* what a phone can reach */
    surface: (route) =>
      / \/api\/v1\/(me|auth|uploads)(\/|$)/.test(route)
      || route === 'GET /api/v1/settings/enums'
      || route === 'GET /api/v1/health',
  },
  dashboard: {
    file: 'postman/Najm-HR-Dashboard.postman_collection.json',
    /* everything the back office touches — i.e. everything that is not /me */
    surface: (route) => !/ \/api\/v1\/me(\/|$)/.test(route) && !/\/api\/v1\/health/.test(route),
  },
  reports: {
    file: 'postman/Najm-HR-Reports.postman_collection.json',
    /* only the التقارير screen. It signs in and picks a site as well, but
       those belong to the dashboard's surface, not this one — a collection
       is answerable for covering what it is ABOUT. */
    surface: (route) => / \/api\/v1\/reports(\/|$)/.test(route),
  },
};

/* ---------------- the routes the server actually serves ---------------- */
function routesOnDisk() {
  const index = fs.readFileSync(path.join(ROOT, 'src/routes/index.js'), 'utf8');
  const mounts = [...index.matchAll(/router\.use\('([^']+)',\s*require\('\.\/([^']+)'\)\)/g)]
    .map((m) => ({ mount: m[1], file: m[2].endsWith('.js') ? m[2] : `${m[2]}.js` }));

  const routes = [];
  /* the index router carries its own handlers before the mounts */
  for (const m of index.matchAll(/router\.(get|post|put|patch|delete)\(\s*'([^']*)'/g)) {
    routes.push(`${m[1].toUpperCase()} /api/v1${m[2] === '/' ? '' : m[2]}`);
  }
  for (const { mount, file } of mounts) {
    const src = fs.readFileSync(path.join(ROOT, 'src/routes', file), 'utf8');
    for (const m of src.matchAll(/router\.(get|post|put|patch|delete)\(\s*'([^']*)'/g)) {
      routes.push(`${m[1].toUpperCase()} /api/v1${mount}${m[2] === '/' ? '' : m[2]}`);
    }
  }
  return [...new Set(routes)];
}

/* ---------------- the requests a collection makes ---------------- */
function requestsIn(collection) {
  const out = [];
  const walk = (items, where) => {
    for (const item of items) {
      if (item.item) { walk(item.item, `${where}/${item.name}`); continue; }
      out.push({
        name: item.name,
        where,
        method: item.request.method,
        /* {{userId}} stands in for whatever :id matches */
        path: `/api/v1${item.request.url.raw
          .replace('{{baseUrl}}', '')
          .split('?')[0]
          .replace(/\{\{[^}]+\}\}/g, 'X')}`,
        item,
      });
    }
  };
  walk(collection.item, '');
  return out;
}

const asRegExp = (routePath) => new RegExp(`^${routePath.replace(/:[^/]+/g, '[^/]+')}$`);

/* ---------------- the import-time problems ---------------- */
function structureProblems(collection) {
  const problems = [];
  const seen = new Set();

  for (const { item, where, name } of requestsIn(collection)) {
    const at = `${where}/${name}`;
    if (!name) problems.push(`${where}: a request with no name`);
    if (!item.request?.method) problems.push(`${at}: no method`);
    if (!item.request?.url?.raw) problems.push(`${at}: no url`);
    if (item.request?.body?.mode === 'raw') {
      try { JSON.parse(item.request.body.raw); } catch (e) {
        problems.push(`${at}: body is not valid JSON — ${e.message}`);
      }
    }
    if (seen.has(at)) problems.push(`duplicate name: ${at}`);
    seen.add(at);
  }

  const declared = new Set((collection.variable || []).map((v) => v.key));
  const used = new Set();
  for (const m of JSON.stringify(collection).matchAll(/\{\{([a-zA-Z][a-zA-Z0-9_]*)\}\}/g)) {
    used.add(m[1]);
  }
  for (const v of used) if (!declared.has(v)) problems.push(`{{${v}}} is used but never declared`);
  for (const v of declared) if (!used.has(v)) problems.push(`{{${v}}} is declared but never used`);

  return problems;
}

/* ---------------- report ---------------- */
function checkOne(key, routes) {
  const { file, surface } = COLLECTIONS[key];
  const collection = JSON.parse(fs.readFileSync(path.join(ROOT, file), 'utf8'));
  const requests = requestsIn(collection);
  const mine = routes.filter((r) => surface(r));

  const dead = requests.filter(({ method, path: p }) =>
    !routes.some((route) => {
      const [m, rp] = route.split(' ');
      return m === method && asRegExp(rp).test(p);
    }));

  const uncovered = mine.filter((route) => {
    const [m, p] = route.split(' ');
    return !requests.some((r) => r.method === m && asRegExp(p).test(r.path));
  });

  const problems = structureProblems(collection);

  console.log(`\n=== ${collection.info.name} ===`);
  console.log(`  ${collection.item.length} folders, ${requests.length} requests`);
  console.log(`  surface: ${mine.length} routes`);
  console.log(`  calling a route that does not exist: ${dead.length}`);
  dead.forEach((r) => console.log(`     ${r.method} ${r.path}   (${r.where}/${r.name})`));
  console.log(`  routes it never calls: ${uncovered.length}`);
  uncovered.forEach((r) => console.log(`     ${r}`));
  console.log(`  import problems: ${problems.length}`);
  problems.forEach((p) => console.log(`     ${p}`));

  return dead.length + uncovered.length + problems.length;
}

const routes = routesOnDisk();
const wanted = process.argv.slice(2).filter((a) => COLLECTIONS[a]);
const keys = wanted.length ? wanted : Object.keys(COLLECTIONS);

console.log(`${routes.length} routes on disk`);
const bad = keys.reduce((n, key) => n + checkOne(key, routes), 0);
console.log(`\n${bad ? `${bad} thing(s) to fix` : 'every collection matches the server'}`);
process.exit(bad ? 1 : 0);
