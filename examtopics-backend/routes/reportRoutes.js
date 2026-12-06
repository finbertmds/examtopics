const express = require('express');
const reportController = require('../controllers/reportController');
const { authenticateToken } = require('../services/authService');
const { createFixedWindowLimiter } = require('../services/rateLimitService');
const { logFailure } = require('../utils/requestFailure');

const WINDOW_MS = 60_000;
const USER_LIMIT = 5;
// Total across every API instance (Render, each Lambda environment).
const TOTAL_LIMIT = 30;

// Reports are stored in MongoDB and require a signed-in user. The limiter is
// keyed on the verified user ID and its counters live in MongoDB, so it holds
// on Render and when Lambda scales out (SEC-008).
function createReportRouter({ counter } = {}) {
  const consume = createFixedWindowLimiter({
    name: 'report',
    windowMs: WINDOW_MS,
    clientLimit: USER_LIMIT,
    totalLimit: TOTAL_LIMIT,
    ...(counter ? { counter } : {}),
  });

  async function limitReportAttempts(req, res, next) {
    let decision;
    try {
      decision = await consume(`user:${req.user.userId}`);
    } catch {
      // Fail closed: without the shared counter the limits cannot be enforced.
      logFailure('report.limiter_unavailable', res.locals?.requestId);
      return res.status(503).json({ success: false, error: 'Service temporarily unavailable' });
    }
    if (!decision.allowed) {
      res.setHeader('Retry-After', String(decision.retryAfterSeconds));
      return res.status(429).json({ success: false, error: 'Too many report attempts. Try again later.' });
    }
    return next();
  }

  const router = express.Router();
  router.post('/', authenticateToken, limitReportAttempts,
    express.json({ limit: '4kb', inflate: false }), reportController.submitReport);
  return router;
}

module.exports = createReportRouter();
module.exports.createReportRouter = createReportRouter;
