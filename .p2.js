const fs = require('fs');
function load(p) {
  const raw = fs.readFileSync(p, 'utf8');
  return { p, lines: raw.split(/\r?\n/), eol: raw.includes('\r\n') ? '\r\n' : '\n' };
}
function save(f) { fs.writeFileSync(f.p, f.lines.join(f.eol)); }
function idx(f, test, from = 0) {
  for (let i = from; i < f.lines.length; i++) if (test(f.lines[i])) return i;
  throw new Error(`anchor not found in ${f.p}`);
}
/* replace exactly one line, failing loudly if the text is not what we expect */
function sub(f, find, replacement) {
  const hits = f.lines.reduce((a, l, i) => (l.includes(find) ? [...a, i] : a), []);
  if (hits.length !== 1) throw new Error(`${f.p}: ${hits.length} hits for ${find}`);
  f.lines[hits[0]] = f.lines[hits[0]].replace(find, replacement);
}
const done = [];

/* =================== attendance.controller =================== */
const A = load('src/controllers/attendance.controller.js');

/* list: the map already rebuilds each row — start it from the presented one */
sub(A, '  result.items = result.items.map((row) => {',
  '  result.items = result.items.map((raw) => {\n    const row = engine.present(raw);');
sub(A, '    const all = row.corrections || [];', '    const all = raw.corrections || [];');
done.push('list');

/* get */
sub(A, '  return ok(res, { attendance: record });', '  return ok(res, { attendance: engine.present(record) });');
done.push('get');

/* byUser */
sub(A, "  return paginated(res, result, 'OK', { stats: stats[0] || null });",
  "  result.items = engine.presentMany(result.items);\n\n  return paginated(res, result, 'OK', { stats: stats[0] || null });");
done.push('byUser');

/* manualEntry */
sub(A, "  return ok(res, { written: written.length, records: written }, 'Attendance recorded');",
  "  return ok(res, { written: written.length, records: engine.presentMany(written) }, 'Attendance recorded');");
done.push('manualEntry');

/* correct */
sub(A, "  return ok(res, { attendance: record }, 'Punch corrected');",
  "  return ok(res, { attendance: engine.present(record), movements }, 'Punch corrected');");
done.push('correct');

/* board — the supervisor's screen, where "did he really show up" gets asked */
sub(A, '      checkIn: record?.checkIn?.at || null,',
  '      checkIn: record?.checkIn?.at || null,\n'
  + '      checkInPhoto: storage.photoUrl(record?.checkIn?.photo),\n'
  + '      checkOutPhoto: storage.photoUrl(record?.checkOut?.photo),\n'
  + '      hasPhoto: Boolean(record?.checkIn?.photo || record?.checkOut?.photo),');
A.lines.splice(idx(A, (l) => l.includes("const time = require('../utils/time');")), 0,
  "const storage = require('../utils/storage');");
done.push('board');
save(A);

/* =================== me.controller =================== */
const M = load('src/controllers/me.controller.js');

/* punch — was reading the frozen url straight off the row */
sub(M, '        checkInPhoto: record.checkIn?.photo?.url || null,',
  '        checkInPhoto: storage.photoUrl(record.checkIn?.photo),');
sub(M, '        checkOutPhoto: record.checkOut?.photo?.url || null,',
  '        checkOutPhoto: storage.photoUrl(record.checkOut?.photo),');
done.push('punch');

/* status — the screen the man himself sees after punching */
sub(M, '      checkInAt: record?.checkIn?.at || null,\n',
  '      checkInAt: record?.checkIn?.at || null,\n');
const st = idx(M, (l) => l.includes("      checkOutAt: record?.checkOut?.at || null,"));
M.lines.splice(st + 1, 0,
  '      checkInPhoto: storage.photoUrl(record?.checkIn?.photo),',
  '      checkOutPhoto: storage.photoUrl(record?.checkOut?.photo),');
done.push('status');

/* week — each day of his own week */
const wk = idx(M, (l) => l.includes('      project: record?.project?.name || null,'));
M.lines.splice(wk + 1, 0,
  '      checkInPhoto: storage.photoUrl(record?.checkIn?.photo),',
  '      checkOutPhoto: storage.photoUrl(record?.checkOut?.photo),');
done.push('week');

/* team — the select was dropping the photo before it could be returned */
sub(M, "    .select('user status checkIn.at checkOut.at lateMinutes')",
  "    .select('user status checkIn.at checkIn.photo checkOut.at checkOut.photo lateMinutes')");
sub(M, '          lateMinutes: byUser[String(u._id)].lateMinutes,',
  '          lateMinutes: byUser[String(u._id)].lateMinutes,\n'
  + '          checkInPhoto: storage.photoUrl(byUser[String(u._id)].checkIn?.photo),\n'
  + '          checkOutPhoto: storage.photoUrl(byUser[String(u._id)].checkOut?.photo),');
done.push('team');
save(M);

console.log('wired:', done.join(', '));
