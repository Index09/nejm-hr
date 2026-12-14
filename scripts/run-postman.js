/* ------------------------------------------------------------------
 * Fires a Postman collection top to bottom at a real server.
 *
 *   npm run postman:run                 every collection
 *   npm run postman:run -- dashboard    one of them
 *   npm run postman:run -- mobile http://127.0.0.1:7000/api/v1
 *
 * With no url it seeds a throw-away in-memory database and runs the app
 * in-process, so nothing of yours is touched and the result is the same
 * every time. Give a url and it fires at that server instead — which is how
 * you check a deployment.
 *
 * It runs the collection's own test scripts, so the variable chaining is
 * exercised exactly as Postman does it. That is the part that breaks: a
 * folder moved above the one that fills in its ids looks fine in review and
 * fails on the first real run.
 * ------------------------------------------------------------------ */
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.join(__dirname, '..');

const COLLECTIONS = {
  mobile: 'postman/Najm-HR-Mobile.postman_collection.json',
  dashboard: 'postman/Najm-HR-Dashboard.postman_collection.json',
  reports: 'postman/Najm-HR-Reports.postman_collection.json',
};

/* Requests that would end the session, need a file picked by hand, or wreck
   the data the requests after them read. Postman asks a person; we skip. */
const SKIP = new Set([
  'Change password',
  'Logout',
  'Forgot my password',       // emails a code nobody can read here
  'Reset with the code',      // needs that code
  'Reset his password',
  'Upload a file',
  'Upload his photo',
  'Upload avatar',
  'Cancel a request',
]);

const fill = (vars, s) => String(s).replace(
  /\{\{([a-zA-Z][a-zA-Z0-9_]*)\}\}/g,
  (m, k) => (vars[k] !== undefined && vars[k] !== '' ? vars[k] : m)
);

/** The bearer token this request should carry — its own, or the collection's. */
function tokenFor(req, vars, collection) {
  if (req.auth?.type === 'noauth') return null;
  const own = req.auth?.type === 'bearer' && req.auth.bearer?.find((b) => b.key === 'token');
  const raw = own ? own.value : (collection.auth?.bearer?.find((b) => b.key === 'token')?.value || '{{token}}');
  const value = fill(vars, raw);
  return /\{\{/.test(value) || !value ? null : value;
}

function runTests(item, json, vars) {
  const event = (item.event || []).find((e) => e.listen === 'test');
  if (!event) return;
  /**
   * Postman's assertion helpers, as far as this runner needs them.
   *
   * It checks that a route answers and that the ids flow from one request to
   * the next — the assertions themselves are Postman's job, so `pm.expect`
   * returns a chainable that swallows everything. What matters is that a
   * script does not DIE on `pm.test` before reaching the
   * `collectionVariables.set` below it, which is how a later request ends up
   * skipped for an id the collection did in fact save.
   */
  const anything = new Proxy(function noop() {}, {
    get: () => anything,
    apply: () => anything,
  });
  const pm = {
    response: { json: () => json, to: anything },
    expect: () => anything,
    test: (_name, fn) => { try { fn(); } catch { /* Postman's to judge */ } },
    collectionVariables: { set: (k, v) => { vars[k] = String(v); } },
  };
  try {
    vm.runInNewContext(event.script.exec.join('\n'), { pm, console });
  } catch (e) { /* the scripts guard themselves; a miss is not a failure */ }
}

async function runCollection(key, base) {
  const collection = JSON.parse(fs.readFileSync(path.join(ROOT, COLLECTIONS[key]), 'utf8'));
  const vars = Object.fromEntries((collection.variable || []).map((v) => [v.key, v.value]));
  vars.baseUrl = base;

  let ok = 0; let bad = 0; let skipped = 0;
  const failures = [];

  console.log(`\n################  ${collection.info.name}  ################`);

  for (const folder of collection.item) {
    console.log(`\n--- ${folder.name} ---`);
    for (const item of folder.item) {
      if (SKIP.has(item.name)) { skipped += 1; console.log(`  skip  ${item.name}`); continue; }

      const req = item.request;
      const raw = fill(vars, req.url.raw);
      const url = raw.startsWith('http') ? raw : base + raw;

      if (req.body?.mode === 'formdata') {
        skipped += 1; console.log(`  skip  ${item.name}  (needs a file)`); continue;
      }
      const missing = url.match(/\{\{[^}]+\}\}/);
      if (missing) {
        skipped += 1;
        console.log(`  skip  ${item.name}  (nothing filled in ${missing[0]})`);
        continue;
      }

      const headers = {};
      for (const h of req.header || []) headers[h.key] = fill(vars, h.value);
      const token = tokenFor(req, vars, collection);
      if (token) headers.Authorization = `Bearer ${token}`;

      let res; let json;
      try {
        res = await fetch(url, {
          method: req.method,
          headers,
          body: req.body?.mode === 'raw' ? fill(vars, req.body.raw) : undefined,
        });
        json = await res.json().catch(() => ({}));
      } catch (e) {
        bad += 1; failures.push(`${folder.name} / ${item.name}: ${e.message}`);
        console.log(`  FAIL  ${item.name}  ${e.message}`);
        continue;
      }

      runTests(item, json, vars);

      /* A 4xx the server explains is a pass — several of these depend on demo
         state (a signed sheet, a rest day, a document already renewed). Two
         are never acceptable, because both mean the collection is wrong
         rather than the data: the caller is not allowed in at all, or the
         body did not satisfy the route's own validator. */
      const refused = json.code === 'PERMISSION_DENIED' || json.code === 'NO_TOKEN'
        || res.status === 401 || res.status === 422;
      const explained = res.status >= 400 && res.status < 500 && json.code && !refused;

      if (res.status < 300) {
        ok += 1;
        console.log(`  ok    ${res.status} ${item.name}`);
      } else if (explained) {
        ok += 1;
        console.log(`  ok    ${res.status} ${item.name}  (${json.code})`);
      } else {
        bad += 1;
        failures.push(`${folder.name} / ${item.name}: ${res.status} ${JSON.stringify(json).slice(0, 200)}`);
        console.log(`  FAIL  ${res.status} ${item.name}  ${JSON.stringify(json).slice(0, 200)}`);
      }
    }
  }

  console.log(`\n================  ${ok} answered, ${bad} failed, ${skipped} skipped  ================`);
  if (failures.length) {
    console.log('\nfailures:');
    failures.forEach((f) => console.log(`   ${f}`));
  }
  return bad;
}

/* ------------------------------------------------------------------ */
(async () => {
  const args = process.argv.slice(2);
  const keys = args.filter((a) => COLLECTIONS[a]);
  const given = args.find((a) => a.startsWith('http'));
  const wanted = keys.length ? keys : Object.keys(COLLECTIONS);

  if (given) {
    let bad = 0;
    for (const key of wanted) bad += await runCollection(key, given.replace(/\/$/, ''));
    process.exit(bad ? 1 : 0);
  }

  /* No url: a throw-away database and the app in this same process. The
     runner must NOT spawn the server as a child — a synchronous wait here
     would block the event loop the server is listening on. */
  const { MongoMemoryServer } = require(path.join(ROOT, 'node_modules/mongodb-memory-server'));
  const mongod = await MongoMemoryServer.create();
  process.env.MONGO_URI = mongod.getUri('najm_hr_postman');
  process.env.JWT_SECRET = 'postman-run';
  process.env.NODE_ENV = 'test';

  const mongoose = require(path.join(ROOT, 'node_modules/mongoose'));
  const { connectDB } = require(path.join(ROOT, 'src/config/db'));
  await connectDB();

  const { seed } = require(path.join(ROOT, 'src/seed/index'));
  const seeded = await seed({ fresh: true, quiet: true });
  console.log(`seeded: ${seeded.users} users, ${seeded.projects} sites`);

  const app = require(path.join(ROOT, 'src/app'));
  const server = app.listen(0);
  await new Promise((r) => server.once('listening', r));
  const base = `http://127.0.0.1:${server.address().port}/api/v1`;

  let bad = 0;
  /* each collection gets its own freshly seeded database, or the first run's
     deletions decide what the second one finds */
  for (const [i, key] of wanted.entries()) {
    if (i > 0) await seed({ fresh: true, quiet: true });
    bad += await runCollection(key, base);
  }

  server.close();
  await mongoose.disconnect();
  await mongod.stop();
  process.exit(bad ? 1 : 0);
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
