const express = require('express');
const cors = require('cors');
const morgan = require('morgan');
const env = require('./config/env');
const routes = require('./routes');
const errorHandler = require('./middlewares/error');
const notFound = require('./middlewares/notFound');
const language = require('./middlewares/language');
const storage = require('./utils/storage');

const app = express();

/*
 * Behind nginx, every request would otherwise look as though it came
 * from the proxy — one address on every audit line and every rate
 * limit. Set TRUST_PROXY=1 when something IS in front; leaving it unset
 * is the safe default, since a trusted X-Forwarded-For with nothing in
 * front is a header the caller writes themselves.
 */
/* ------------------------------------------------------------------
 * Oversized request headers.
 *
 * A 431 is invisible from inside this app: Node refuses the request in
 * the HTTP parser, before Express is handed anything, so there is no
 * middleware to log it and no route to blame. The first anybody knows
 * is a client reporting that EVERY endpoint fails at once.
 *
 * Raising --max-http-header-size stops the refusals; it does not say
 * what grew. This does. Anything approaching the limit is logged with
 * the offending header NAMED and its size, so the next one is a line in
 * the log rather than a day of guessing.
 *
 * It only reads lengths — never the values, which carry the token and
 * the cookies.
 * ------------------------------------------------------------------ */
const HEADER_WARN_BYTES = Number(process.env.HEADER_WARN_BYTES || 8192);

function headerSizeWatch(req, res, next) {
  let total = 0;
  let worstName = null;
  let worstSize = 0;

  const raw = req.rawHeaders || [];
  for (let i = 0; i < raw.length; i += 2) {
    const size = Buffer.byteLength(raw[i] || '') + Buffer.byteLength(raw[i + 1] || '') + 4;
    total += size;
    if (size > worstSize) {
      worstSize = size;
      worstName = raw[i];
    }
  }

  if (total >= HEADER_WARN_BYTES) {
    /* count repeats too: a client that appends its token on every retry
       sends twenty Authorization headers, and each one looks reasonable */
    const counts = {};
    for (let i = 0; i < raw.length; i += 2) {
      const k = String(raw[i]).toLowerCase();
      counts[k] = (counts[k] || 0) + 1;
    }
    const repeated = Object.entries(counts)
      .filter(([, n]) => n > 1)
      .map(([k, n]) => `${k}×${n}`)
      .join(' ');

    console.warn(
      `[headers] ${req.method} ${req.originalUrl} — ${total} bytes in `
      + `${raw.length / 2} headers; biggest: ${worstName} (${worstSize} bytes)`
      + (repeated ? `; repeated: ${repeated}` : '')
    );
  }

  res.set('X-Header-Bytes', String(total));
  return next();
}


if (env.trustProxy) app.set('trust proxy', Number(env.trustProxy) || env.trustProxy);

/* before everything, so an oversized request is named even if it is refused
   further along */
app.use(headerSizeWatch);

app.use(cors());
app.use(express.json({ limit: '12mb' }));   // base64 selfies arrive in the body
app.use(express.urlencoded({ extended: true }));
if (env.nodeEnv !== 'test') app.use(morgan('dev'));

// Picks the reply language off the request; everything else reads req.lang.
app.use(language);

// Uploaded files, while BunnyCDN is not configured. With Bunny switched on
// nothing new is written here and the folder simply stops growing.
app.use('/uploads', express.static(storage.ROOT, { maxAge: '30d', fallthrough: true }));

app.get('/', (_req, res) =>
  res.json({ success: true, message: 'Najm HR API', data: { docs: '/api/v1/health' } })
);

app.use('/api/v1', routes);

app.use(notFound);
app.use(errorHandler);

module.exports = app;
