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
  /* `errors` carries WHAT is needed to get past this — a login refused
     for an unrecognised phone answers with the request raised for it */
  static unauthorized(message = 'Authentication required', code, errors) {
    return new ApiError(401, message, code, errors);
  }
  static forbidden(message = 'You do not have permission to do this', code, errors) {
    return new ApiError(403, message, code, errors);
  }
  static notFound(message = 'Resource not found', code) {
    return new ApiError(404, message, code);
  }
  /* `errors` carries WHAT clashed — a rental sheet has to answer with
     the day and the site, not just "already marked" */
  static conflict(message, code, errors) {
    return new ApiError(409, message, code, errors);
  }
  static validation(message, errors) {
    return new ApiError(422, message, 'VALIDATION_ERROR', errors);
  }
}

module.exports = ApiError;
