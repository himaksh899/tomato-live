'use strict';
class ApiError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}
const badRequest = (m, code = 'VALIDATION_ERROR') => new ApiError(400, code, m);
const unauthorized = (m = 'Missing or invalid token') => new ApiError(401, 'UNAUTHORIZED', m);
const forbidden = (m = 'Forbidden for this role') => new ApiError(403, 'FORBIDDEN', m);
const notFound = (m = 'Not found') => new ApiError(404, 'NOT_FOUND', m);
const conflict = (m, code = 'CONFLICT') => new ApiError(409, code, m);

function errorHandler(err, req, res, next) {
  if (err instanceof ApiError) {
    return res.status(err.status).json({ error: { code: err.code, message: err.message } });
  }
  // eslint-disable-next-line no-console
  console.error(err);
  return res.status(500).json({ error: { code: 'INTERNAL_ERROR', message: 'Internal server error' } });
}

function notFoundHandler(req, res) {
  res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Route not found' } });
}

module.exports = { ApiError, badRequest, unauthorized, forbidden, notFound, conflict, errorHandler, notFoundHandler };
