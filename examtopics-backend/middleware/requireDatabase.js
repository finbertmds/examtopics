const { logFailure } = require('../utils/requestFailure');

// Lambda only: waits for the shared MongoDB connection before a route runs, and
// answers 503 instead of letting Mongoose buffer queries until a timeout.
// Liveness skips MongoDB; readiness connects first and reports its own status.
function requireDatabase(connect) {
  return function databaseGate(req, res, next) {
    if (req.path === '/health/readiness' || req.path === '/health/readiness/') {
      return connect().then(() => next(), () => next());
    }
    if (req.path === '/health' || req.path.startsWith('/health/')) return next();
    return connect().then(() => next(), () => {
      logFailure('database.unavailable', res.locals?.requestId);
      return res.status(503).json({
        success: false,
        error: 'Service temporarily unavailable',
        requestId: res.locals?.requestId,
      });
    });
  };
}

module.exports = requireDatabase;
