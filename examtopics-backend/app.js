const { randomUUID } = require('node:crypto');
const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
// Lambda configuration comes only from the function environment and the
// runtime secret, never from a bundled .env file.
if (!process.env.AWS_LAMBDA_FUNCTION_NAME) require('dotenv').config();

const { passport } = require('./services/authService');
const errorHandler = require('./middleware/errorHandler');
const getCorsOrigins = require('./utils/corsOrigins');
const parseTrustProxy = require('./utils/trustProxy');

// Builds the Express app without listening or connecting to MongoDB, so the same
// app serves the long-running server (index.js) and the Lambda handler (lambda.js).
// `beforeRoutes` runs after request ID, security headers and CORS, so its own
// responses (for example 503 while MongoDB is unavailable) still carry them.
function createApp({ beforeRoutes } = {}) {
  const app = express();

  const trustProxy = parseTrustProxy(process.env.TRUST_PROXY);
  if (trustProxy) app.set('trust proxy', trustProxy);

  app.use((req, res, next) => {
    const requestId = randomUUID();
    res.locals.requestId = requestId;
    res.setHeader('X-Request-Id', requestId);
    // Every API response is dynamic or user-specific: a new request after a
    // successful write must reach the server, never a browser or shared cache.
    res.setHeader('Cache-Control', 'no-store');
    next();
  });

  app.use(helmet());
  app.use(cors({
    origin: getCorsOrigins(),
    methods: ['GET', 'POST', 'PUT', 'DELETE'],
    allowedHeaders: ['Content-Type', 'Authorization', 'X-ExamTopics-Session'],
    exposedHeaders: ['X-Request-Id'],
    credentials: true,
    // Let browsers reuse a preflight for 10 minutes. Without it every
    // authenticated request costs a second OPTIONS call, which alone exhausts
    // the staging HTTP API burst limit on page load (gateway 429 without CORS).
    maxAge: 600
  }));
  if (beforeRoutes) app.use(beforeRoutes);
  // Initialize passport
  app.use(passport.initialize());

  // Domain Routes
  const authRoutes = require('./routes/authRoutes');
  const progressRoutes = require('./routes/progressRoutes');
  const reportRoutes = require('./routes/reportRoutes');
  const examRoutes = require('./routes/examRoutes');
  const bulkRoutes = require('./routes/bulkRoutes');
  const healthRoutes = require('./routes/healthRoutes');

  app.use('/auth', authRoutes);
  app.use('/progress', progressRoutes);
  app.use('/report', reportRoutes);
  app.use('/api', examRoutes);
  app.use('/api', bulkRoutes);
  app.use('/health', healthRoutes);

  // 404 handler
  app.use( (req, res) => {
    res.status(404).json({
      success: false,
      error: 'Endpoint not found'
    });
  });

  app.use(errorHandler);
  return app;
}

module.exports = createApp;
