/**
 * Reads the reply language off the request and puts it on `req.lang`.
 *
 * `?lang=` wins over the `Accept-Language` header, because a screen that
 * offers a language switch should not have to rebuild its HTTP client. Arabic
 * stays the default: this company works in Arabic, and an unreadable English
 * string is worse than an Arabic one the reader already expects.
 */
const SUPPORTED = ['ar', 'en'];
const DEFAULT = 'ar';

module.exports = function language(req, _res, next) {
  const asked = String(req.query.lang || req.get('accept-language') || '')
    .split(',')[0]      // "en-GB;q=0.9" -> "en-GB"
    .split(';')[0]
    .split('-')[0]      // "en-GB" -> "en"
    .trim()
    .toLowerCase();

  req.lang = SUPPORTED.includes(asked) ? asked : DEFAULT;
  return next();
};

module.exports.SUPPORTED = SUPPORTED;
module.exports.DEFAULT = DEFAULT;
