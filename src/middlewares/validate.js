const ApiError = require('../utils/ApiError');

/**
 * A tiny, dependency-free body checker. Controllers stay readable and every
 * bad request comes back in one shape the clients can render directly.
 *
 *   validate({
 *     identifier: { required: true },
 *     page:       { type: 'number', min: 1 },
 *     type:       { enum: ['annual', 'sick'] },
 *   })
 */
function check(value, rule, field, errors) {
  const missing = value === undefined || value === null || value === '';

  if (rule.required && missing) {
    errors.push({ field, message: `${field} is required` });
    return;
  }
  if (missing) return;

  if (rule.type === 'number') {
    const n = Number(value);
    if (Number.isNaN(n)) {
      errors.push({ field, message: `${field} must be a number` });
      return;
    }
    if (rule.min !== undefined && n < rule.min) {
      errors.push({ field, message: `${field} must be at least ${rule.min}` });
    }
    if (rule.max !== undefined && n > rule.max) {
      errors.push({ field, message: `${field} must be at most ${rule.max}` });
    }
  }

  if (rule.type === 'array' && !Array.isArray(value)) {
    errors.push({ field, message: `${field} must be an array` });
    return;
  }
  if (rule.type === 'array' && rule.min !== undefined && value.length < rule.min) {
    errors.push({ field, message: `${field} must hold at least ${rule.min} item(s)` });
  }

  if (rule.enum && !rule.enum.includes(value)) {
    errors.push({ field, message: `${field} must be one of: ${rule.enum.join(', ')}` });
  }

  if (rule.dayKey && !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    errors.push({ field, message: `${field} must look like YYYY-MM-DD` });
  }

  if (rule.minLength && String(value).length < rule.minLength) {
    errors.push({ field, message: `${field} must be at least ${rule.minLength} characters` });
  }
}

const validate = (schema, source = 'body') => (req, _res, next) => {
  const errors = [];
  const data = req[source] || {};
  for (const [field, rule] of Object.entries(schema)) check(data[field], rule, field, errors);
  if (errors.length) return next(ApiError.validation('Some fields are invalid', errors));
  return next();
};

module.exports = validate;
