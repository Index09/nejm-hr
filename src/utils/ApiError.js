/**
 * Every failure in the app is thrown as an ApiError so the error middleware
 * can turn it into the standard envelope without guessing.
 */
class ApiError extends Error {
  constructor(status, message, code = null, errors = null) {
    super(message);
    this.status = status;
    this.code = code || ApiError.defaultCode(status);
    this.errors = errors;
    this.isApiError = true;
    Error.captureStackTrace(this, this.constructor);
  }

  static defaultCode(status) {
    return (
      {
        400: 'BAD_REQUEST',
        401: 'UNAUTHORIZED',
        403: 'FORBIDDEN',
        404: 'NOT_FOUND',
        409: 'CONFLICT',
        422: 'VALIDATION_ERROR',
      }[status] || 'SERVER_ERROR'
    );
  }

  static badRequest(message, code, errors) {
    return new ApiError(400, message, code, errors);
  }
  static unauthorized(message = 'Authentication required', code) {
    return new ApiError(401, message, code);
  }
  static forbidden(message = 'You do not have permission to do this', code) {
    return new ApiError(403, message, code);
  }
  static notFound(message = 'Resource not found', code) {
    return new ApiError(404, message, code);
  }
  static conflict(message, code) {
    return new ApiError(409, message, code);
  }
  static validation(message, errors) {
    return new ApiError(422, message, 'VALIDATION_ERROR', errors);
  }
}

module.exports = ApiError;
