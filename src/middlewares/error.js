const env = require('../config/env');
const ApiError = require('../utils/ApiError');

/** Anything that reaches here becomes the standard failure envelope. */
function errorHandler(err, req, res, _next) { // eslint-disable-line no-unused-vars
  let error = err;

  // mongoose: bad ObjectId
  if (err.name === 'CastError') {
    error = ApiError.badRequest(`Invalid ${err.path}: ${err.value}`, 'INVALID_ID');
  }

  // mongoose: schema validation
  if (err.name === 'ValidationError') {
    error = ApiError.validation(
      'Some fields are invalid',
      Object.values(err.errors).map((e) => ({ field: e.path, message: e.message }))
    );
  }

  // mongo: unique index
  if (err.code === 11000) {
    const field = Object.keys(err.keyValue || {})[0] || 'value';
    error = ApiError.conflict(`${field} is already in use`, 'DUPLICATE_KEY');
  }

  // jwt
  if (err.name === 'JsonWebTokenError') {
    error = ApiError.unauthorized('Invalid token', 'INVALID_TOKEN');
  }
  if (err.name === 'TokenExpiredError') {
    error = ApiError.unauthorized('Session expired, please sign in again', 'TOKEN_EXPIRED');
  }

  // multer
  if (err.code === 'LIMIT_FILE_SIZE') {
    error = ApiError.badRequest('File is larger than 8 MB', 'FILE_TOO_LARGE');
  }

  if (!error.isApiError) {
    console.error('[error]', err);
    error = new ApiError(500, 'Something went wrong', 'SERVER_ERROR');
  }

  const body = {
    success: false,
    message: error.message,
    code: error.code,
  };
  if (error.errors) body.errors = error.errors;
  if (env.nodeEnv !== 'production' && error.status === 500) body.stack = err.stack;

  return res.status(error.status).json(body);
}

module.exports = errorHandler;
