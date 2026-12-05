const express = require('express');
const reportController = require('../controllers/reportController');
const { getUserFromToken } = require('../services/authService');
const { createFixedWindowLimiter } = require('../services/rateLimitService');
const { logFailure } = require('../utils/requestFailure');

const WINDOW_MS = 60_000;
const CLIENT_LIMIT = 5;
// Total across every API instance (Render, each Lambda environment).
const TOTAL_LIMIT = 30;

// The counters live in MongoDB so the limits hold when the API scales out.
// Tests pass their own counter to isolate router instances (QA-006).
function createReportRouter({ counter } = {}) {
  const consume = createFixedWindowLimiter({
    name: 'report',
    windowMs: WINDOW_MS,
    clientLimit: CLIENT_LIMIT,
    totalLimit: TOTAL_LIMIT,
    ...(counter ? { counter } : {}),
  });

  async function limitReportAttempts(req, res, next) {
    let decision;
    try {
      // req.ip is the socket peer unless TRUST_PROXY sets a hop count (SEC-022).
      // On Lambda it is API Gateway's requestContext.http.sourceIp.
      decision = await consume(req.ip);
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
  router.post('/', limitReportAttempts, express.json({ limit: '4kb', inflate: false }),
    getUserFromToken, reportController.submitReport);
  return router;
}

module.exports = createReportRouter();
module.exports.createReportRouter = createReportRouter;
