const { Types } = require('mongoose');

/* ------------------------------------------------------------------
 * Free-text search, done the same way everywhere.
 *
 * Every list screen has a search box and they were each growing their
 * own filter, which is how one of them ended up matching nothing and two
 * of them ended up able to crash.
 *
 * Two things this fixes that a hand-rolled `new RegExp(req.query.search)`
 * gets wrong:
 *
 *   1. A bracket is a 500. Somebody typing "محمد (" or a bare "*" hands
 *      an invalid pattern straight to the regex engine, which throws, and
 *      the screen shows a server error for a typo. Here the term is
 *      escaped, so punctuation is searched FOR rather than executed.
 *
 *   2. The box is not always called `search`. Clients send `q` just as
 *      often, and a server that only reads one of them answers a real
 *      search with the unfiltered list — worse than an error, because it
 *      looks like it worked.
 * ------------------------------------------------------------------ */

/** Everything the regex engine would otherwise read as syntax. */
const SPECIAL = /[.*+?^${}()|[\]\\]/g;

/**
 * The term the caller typed, or null. Accepts the usual names for the
 * same box so no client has to guess which one this project chose.
 */
function term(query = {}) {
  const raw = query.search ?? query.q ?? query.query ?? query.keyword;
  if (raw === undefined || raw === null) return null;
  const trimmed = String(raw).trim();
  return trimmed ? trimmed : null;
}

/**
 * A case-insensitive, literal-text matcher for the term — safe to hand
 * to Mongo whatever the user typed.
 */
function rx(value) {
  return new RegExp(String(value).replace(SPECIAL, '\\$&'), 'i');
}

/**
 * `{ $or: [...] }` over the given fields, or null when nothing was
 * typed. Null rather than `{}` so a caller can tell "no search" from
 * "a search that matches everything".
 *
 *   const search = textFilter(req.query, ['name', 'code']);
 *   if (search) Object.assign(filter, search);
 */
function textFilter(query, fields) {
  const value = term(query);
  if (!value || !fields?.length) return null;
  const matcher = rx(value);
  return { $or: fields.map((field) => ({ [field]: matcher })) };
}


/* ------------------------------------------------------------------
 * An id from the query string, as Mongo will actually compare it.
 *
 * `Model.find({ project: '68f0…' })` works, because Mongoose reads the
 * schema and casts the string to an ObjectId for you. `Model.aggregate`
 * does NOT — a pipeline is sent as written, and a string never equals an
 * ObjectId, so the stage matches nothing.
 *
 * That is a silent wrong answer, not an error: the ROWS come back right
 * from find() and the COUNTS over them come back as zeros from the same
 * filter, and the screen shows a table of nine men above six tiles
 * reading 0. Anything that may reach an aggregate casts here first.
 *
 * An unparseable id matches nothing rather than throwing. `?projectId=x`
 * is a bad request, not a 500, and returning an empty page says so more
 * usefully than a stack trace.
 * ------------------------------------------------------------------ */
/*
 * An unparseable id becomes a filter that matches nothing, rather than a
 * sentinel each caller has to remember to handle. A symbol would be the
 * tidier type and the worse design: forget the guard at one call site and
 * it reaches Mongoose as a value it cannot cast, which is a 500.
 *
 * null is NOT the way to say "nothing" either — `{ project: null }` matches
 * every row that HAS no project, which on this data is most of them. The
 * empty $in matches nothing at all, in find() and in aggregate() alike.
 */
const MATCH_NONE = { $in: [] };

function toId(value) {
  if (value === undefined || value === null || value === '') return null;
  if (value instanceof Types.ObjectId) return value;
  const s = String(value);
  /* isValid() alone says yes to any 12-character string, so round-trip it:
     "abcdefghijkl" is "valid" and is not the id anybody typed */
  return Types.ObjectId.isValid(s) && String(new Types.ObjectId(s)) === s
    ? new Types.ObjectId(s)
    : MATCH_NONE;
}

module.exports = { term, rx, textFilter, toId, MATCH_NONE, SPECIAL };
