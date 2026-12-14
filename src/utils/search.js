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

module.exports = { term, rx, textFilter, SPECIAL };
