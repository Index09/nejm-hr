/* ------------------------------------------------------------------
 * Builds postman/Najm-HR-Reports.postman_collection.json from the report
 * registry.
 *
 *   npm run postman:reports
 *
 * Reports are the one part of the API where the collection can honestly be
 * generated from nothing: every report is already declared in
 * `src/config/reports.js` with its key, its title, its columns and the
 * permission that guards it. There is no hand-written prose here to lose —
 * the description of a report IS its catalogue entry. So this writes the
 * whole file each time, and a report added to the registry appears in
 * Postman on the next run with its columns documented.
 *
 * The collection is deliberately separate from the dashboard one. It is
 * what you hand somebody who is building or checking the التقارير screen,
 * and it is short enough to run top to bottom in a few seconds.
 * ------------------------------------------------------------------ */
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const OUT = path.join(ROOT, 'postman/Najm-HR-Reports.postman_collection.json');
const { REPORTS, GROUPS } = require('../src/config/reports');

const url = (raw) => {
  const [p, q] = raw.split('?');
  const out = {
    raw,
    host: ['{{baseUrl}}'],
    path: p.replace('{{baseUrl}}/', '').split('/'),
  };
  if (q) {
    out.query = q.split('&').map((pair) => {
      const [key, value = ''] = pair.split('=');
      /* a trailing ! marks a filter that is DOCUMENTED but not sent: it
         shows in Postman greyed out, so a run from top to bottom is not
         quietly narrowed by a date somebody left in the box */
      const off = key.endsWith('!');
      return { key: off ? key.slice(0, -1) : key, value, ...(off ? { disabled: true } : {}) };
    });
    out.raw = p + (out.query.some((x) => !x.disabled)
      ? `?${out.query.filter((x) => !x.disabled).map((x) => `${x.key}=${x.value}`).join('&')}`
      : '');
  }
  return out;
};

const req = (name, raw, description, test) => ({
  name,
  request: { method: 'GET', header: [], url: url(raw), description },
  response: [],
  ...(test ? { event: [{ listen: 'test', script: { type: 'text/javascript', exec: test } }] } : {}),
});

/* ---------------- 0 · getting in ---------------- */
const session = {
  name: '0 · Session',
  description: 'Sign in first — every request below carries {{token}}.',
  item: [
    {
      name: 'Login (owner — sees every report)',
      request: {
        method: 'POST',
        header: [{ key: 'Content-Type', value: 'application/json', type: 'text' }],
        body: {
          mode: 'raw',
          raw: JSON.stringify({ identifier: 'owner@najm.sa', password: 'najm2026' }, null, 2),
          options: { raw: { language: 'json' } },
        },
        url: url('{{baseUrl}}/auth/login'),
        description: [
          'The owner holds `*`, so every report in the catalogue is offered.',
          '',
          'The reply also carries **`reports`** — the list of report keys this',
          'account may pull (`["*"]` for the owner). That is what the التقارير',
          'menu is drawn from; the server checks the same thing again when the',
          'report is actually asked for.',
        ].join('\n'),
        auth: { type: 'noauth' },
      },
      response: [],
      event: [{
        listen: 'test',
        script: {
          type: 'text/javascript',
          exec: [
            'const j = pm.response.json();',
            "try { pm.collectionVariables.set('token', j.data.token); } catch (e) {}",
            "console.log('reports this account may pull:', JSON.stringify(j.data.reports));",
          ],
        },
      }],
    },
    {
      name: 'Login (HR — a narrower catalogue)',
      request: {
        method: 'POST',
        header: [{ key: 'Content-Type', value: 'application/json', type: 'text' }],
        body: {
          mode: 'raw',
          raw: JSON.stringify({ identifier: '1122311000', password: 'najm2026' }, null, 2),
          options: { raw: { language: 'json' } },
        },
        url: url('{{baseUrl}}/auth/login'),
        description: [
          'ريم العنزي, HR. She holds the attendance and employee reports and',
          'none of the money ones.',
          '',
          'Her token is parked in `{{hrToken}}`, not `{{token}}`, so running',
          'this folder top to bottom does not leave the rest of the collection',
          'signed in as her. Use it on "Refused — a report HR may not pull".',
        ].join('\n'),
        auth: { type: 'noauth' },
      },
      response: [],
      event: [{
        listen: 'test',
        script: {
          type: 'text/javascript',
          exec: [
            'const j = pm.response.json();',
            "try { pm.collectionVariables.set('hrToken', j.data.token); } catch (e) {}",
          ],
        },
      }],
    },
    {
      name: 'Pick a site to filter by',
      request: {
        method: 'GET', header: [], url: url('{{baseUrl}}/projects?page=1'),
        description: 'Saves the first site into {{projectId}} for the filtered examples.',
      },
      response: [],
      event: [{
        listen: 'test',
        script: {
          type: 'text/javascript',
          exec: [
            'const j = pm.response.json();',
            "try { pm.collectionVariables.set('projectId', j.data.items[0]._id); } catch (e) {}",
          ],
        },
      }],
    },
  ],
};

/* ---------------- 1 · the catalogue ---------------- */
const catalogue = {
  name: '1 · The التقارير screen',
  item: [
    req(
      'The catalogue',
      '{{baseUrl}}/reports',
      [
        'Everything the screen needs to draw itself: six groups, each with the',
        'reports **this account may actually pull**. A report it may not hold',
        'is left out rather than shown and then refused — the menu and the',
        'gate agree, and the gate is the one that counts.',
        '',
        'Each card carries its `columns`, so the table can be drawn with its',
        'headers before any data is fetched.',
        '',
        '`all` is the whole catalogue regardless of permission — that is what',
        'the rules screen ticks boxes against when granting',
        '`reports:<key>:view` to a role.',
      ].join('\n'),
      [
        'const d = pm.response.json().data;',
        'pm.test("grouped", () => pm.expect(d.groups).to.be.an("array"));',
        'console.log("offered:", d.groups.reduce((n, g) => n + g.reports.length, 0),',
        '  "of", d.all.length);',
      ]
    ),
    req(
      'The catalogue, as HR sees it',
      '{{baseUrl}}/reports',
      [
        'The same call with a narrower account. Compare the group list with',
        'the one above: the money reports are simply absent.',
        '',
        'Set the Authorization header of this request to `{{hrToken}}` — it is',
        'already done below.',
      ].join('\n'),
      [
        'const d = pm.response.json().data;',
        'console.log("HR is offered:", d.groups.flatMap((g) => g.reports.map((r) => r.key)).join(", "));',
      ]
    ),
  ],
};
/* the second one runs as HR */
catalogue.item[1].request.auth = {
  type: 'bearer', bearer: [{ key: 'token', value: '{{hrToken}}', type: 'string' }],
};

/* ---------------- 2..n · one folder per group ---------------- */
const describe = (r) => [
  `**${r.title}**${r.titleEn ? ` — ${r.titleEn}` : ''}`,
  '',
  `Permission: \`reports:${r.key}:view\`. A role without it gets **403**`,
  '`REPORT_DENIED` from the server, not just a hidden menu item.',
  '',
  'Columns, in the order the rows come back:',
  '',
  ...r.columns.map((c, i) => `  ${i}. \`${c.key}\` — ${c.label}${c.kind ? ` (${c.kind})` : ''}`),
  '',
  r.totals?.length
    ? `\`totals\` sums: ${r.totals.map((t) => `\`${t}\``).join(', ')}.`
    : 'This report has no totals row.',
  '',
  'Filters: `from` and `to` are day keys (YYYY-MM-DD) and are **inclusive**;',
  '`projectId` narrows to one site. All three are optional — with none, the',
  'report answers for everything it knows. A backwards range is read the',
  'right way round; a date that is not a date is ignored.',
].join('\n');

const groupFolders = GROUPS.map((g, gi) => ({
  name: `${gi + 2} · ${g.title}`,
  item: REPORTS.filter((r) => r.group === g.key).map((r) =>
    req(
      r.title,
      `{{baseUrl}}/reports/${r.key}?from!=2026-11-01&to!=2026-12-31&projectId!={{projectId}}`,
      describe(r),
      [
        'const d = pm.response.json().data;',
        `pm.test("${r.key} answers", () => pm.response.to.have.status(200));`,
        'pm.test("rows match the columns it declared", () =>',
        '  pm.expect(d.rows.every((r) => r.length === d.columns.length)).to.be.true);',
        'console.log(d.key, "->", d.count, "row(s)", d.totals ? JSON.stringify(d.totals) : "");',
      ]
    )
  ),
})).filter((f) => f.item.length);

/* ---------------- last · the edges ---------------- */
const edges = {
  name: `${GROUPS.length + 2} · What goes wrong`,
  item: [
    req(
      'Filtered — one site, one month',
      '{{baseUrl}}/reports/attendance-daily?from=2026-12-01&to=2026-12-31&projectId={{projectId}}',
      [
        'The same report with all three filters actually sent, which is what',
        'the modal does when somebody picks dates and a site.',
        '',
        '`filters` comes back on the response so the screen can show what it',
        'actually asked for, rather than what it thinks it asked for.',
      ].join('\n'),
      [
        'const d = pm.response.json().data;',
        'pm.test("every row is inside the range", () =>',
        '  pm.expect(d.rows.every((r) => r[3] >= "2026-12-01" && r[3] <= "2026-12-31")).to.be.true);',
        'console.log("filters echoed:", JSON.stringify(d.filters));',
      ]
    ),
    req(
      'A range entered backwards',
      '{{baseUrl}}/reports/attendance-daily?from=2026-12-31&to=2026-12-01',
      [
        'Somebody picks the dates in the wrong boxes. The server reads the',
        'range the right way round instead of answering with an empty table',
        'that looks like "no data".',
      ].join('\n'),
      [
        'const d = pm.response.json().data;',
        'pm.test("read the right way round", () => pm.expect(d.filters.from).to.eql("2026-12-01"));',
      ]
    ),
    req(
      'A date that is not a date',
      '{{baseUrl}}/reports/attendance-daily?from=yesterday',
      'Ignored rather than thrown on — the report answers unfiltered and says so in `filters`.',
      [
        'pm.test("still 200", () => pm.response.to.have.status(200));',
        'pm.test("the junk filter was dropped", () =>',
        '  pm.expect(pm.response.json().data.filters.from).to.eql(null));',
      ]
    ),
    req(
      'A report that does not exist',
      '{{baseUrl}}/reports/no-such-report',
      [
        '**404 `REPORT_NOT_FOUND`**, not 403.',
        '',
        'The key is checked against the catalogue before the permission is,',
        'because answering 403 for a report that was never written tells the',
        'caller something that is not true.',
      ].join('\n'),
      ['pm.test("404", () => pm.response.to.have.status(404));']
    ),
  ],
};

const refused = req(
  'Refused — a report HR may not pull',
  '{{baseUrl}}/reports/extras',
  [
    '**403 `REPORT_DENIED`.**',
    '',
    'HR is not granted `reports:extras:view`. This is the whole point of the',
    'per-report key: hiding the card on the web page protects nothing, because',
    'a url can be typed. Run "Login (HR …)" first.',
  ].join('\n'),
  ['pm.test("403", () => pm.response.to.have.status(403));',
    'pm.test("and says why", () => pm.expect(pm.response.json().code).to.eql("REPORT_DENIED"));']
);
refused.request.auth = {
  type: 'bearer', bearer: [{ key: 'token', value: '{{hrToken}}', type: 'string' }],
};
edges.item.splice(3, 0, refused);

/* ---------------- write ---------------- */
const collection = {
  info: {
    _postman_id: '9f2c7a10-6d41-4e8b-9a33-0b7c5d2e41aa',
    name: 'Najm HR — Reports',
    description: [
      'The التقارير screen of the dashboard, and nothing else.',
      '',
      `${REPORTS.length} reports in ${GROUPS.length} groups. Every one answers the same shape —`,
      '`{ key, title, columns, rows, count, totals, filters }` — with rows of',
      'plain strings and numbers, so the same answer can be drawn in a table,',
      'printed, or written into a spreadsheet without the server knowing which.',
      '',
      '**Each report is its own permission.** A role holding',
      '`reports:attendance-daily:view` may pull that one and no other; the',
      'catalogue leaves out what you may not have, and the server checks again',
      'when you ask. `reports:*:view` is every report, `*` is everything.',
      '',
      'Generated from `src/config/reports.js` by `npm run postman:reports` —',
      'add a report there and it appears here with its columns documented.',
    ].join('\n'),
    schema: 'https://schema.getpostman.com/json/collection/v2.1.0/collection.json',
  },
  auth: { type: 'bearer', bearer: [{ key: 'token', value: '{{token}}', type: 'string' }] },
  event: [{
    listen: 'prerequest',
    script: { type: 'text/javascript', exec: [''] },
  }],
  item: [session, catalogue, ...groupFolders, edges],
  variable: [
    { key: 'baseUrl', value: 'http://localhost:7000/api/v1', type: 'string' },
    { key: 'token', value: '', type: 'string' },
    { key: 'hrToken', value: '', type: 'string' },
    { key: 'projectId', value: '', type: 'string' },
  ],
};

const count = collection.item.reduce((n, f) => n + f.item.length, 0);
fs.writeFileSync(OUT, `${JSON.stringify(collection, null, 2)}\n`);
console.log(`${path.relative(ROOT, OUT)}`);
console.log(`${collection.item.length} folders, ${count} requests, ${REPORTS.length} reports`);
