const fs = require('fs');
const path = require('path');

/* ------------------------------------------------------------------
 * Every route this build serves, read off the route files themselves.
 *
 * It exists for one question nobody could answer from outside: "is the new
 * version actually deployed?" The /me routes authenticate before they match,
 * so a request for a path that does not exist is refused for the missing
 * token rather than reported as missing — which makes a stale deployment
 * look exactly like a correct one. This is read once at startup and served
 * from /health, so the answer takes a single call.
 * ------------------------------------------------------------------ */

const DIR = path.join(__dirname, '..', 'routes');

function build() {
  const index = fs.readFileSync(path.join(DIR, 'index.js'), 'utf8');
  const mounts = [...index.matchAll(/router\.use\('([^']+)',\s*require\('\.\/([^']+)'\)\)/g)];

  const routes = [];
  const groups = [];

  for (const [, mount, file] of mounts) {
    const name = file.replace(/\.js$/, '');
    let src;
    try {
      src = fs.readFileSync(path.join(DIR, `${name}.js`), 'utf8');
    } catch {
      continue;
    }
    let n = 0;
    for (const m of src.matchAll(/router\.(get|post|put|patch|delete)\(\s*'([^']*)'/g)) {
      routes.push(`${m[1].toUpperCase()} ${mount}${m[2] === '/' ? '' : m[2]}`);
      n += 1;
    }
    groups.push({ mount, routes: n });
  }

  /* the ones declared on the index router itself */
  for (const m of index.matchAll(/router\.(get|post|put|patch|delete)\(\s*'([^']*)'/g)) {
    routes.push(`${m[1].toUpperCase()} ${m[2]}`);
  }

  routes.sort();
  return { routes, groups, total: routes.length };
}

let cached = null;
/** Built once; the files cannot change under a running process. */
function table() {
  if (!cached) {
    try { cached = build(); } catch { cached = { routes: [], groups: [], total: 0 }; }
  }
  return cached;
}

/** Does this build serve `POST /me/messages/:id/reply`? */
function has(method, routePath) {
  const want = `${String(method).toUpperCase()} ${routePath}`;
  return table().routes.some((r) => {
    if (r === want) return true;
    const [m, p] = r.split(' ');
    return m === String(method).toUpperCase()
      && new RegExp(`^${p.replace(/:[^/]+/g, '[^/]+')}$`).test(routePath);
  });
}

module.exports = { table, has };
