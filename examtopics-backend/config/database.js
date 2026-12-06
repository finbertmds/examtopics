const { logFailure } = require('../utils/requestFailure');
const mongoose = require('mongoose');
// Lambda configuration comes only from the function environment and the
// runtime secret, never from a bundled .env file.
if (!process.env.AWS_LAMBDA_FUNCTION_NAME) require('dotenv').config();

let connecting = null;
let listenersAttached = false;

function attachListeners() {
  if (listenersAttached) return;
  listenersAttached = true;
  mongoose.connection.on('error', () => logFailure('database.connection_error'));
  mongoose.connection.on('disconnected', () => {
    console.log('MongoDB disconnected');
  });
}

// Returns one shared connection promise per process. A Lambda environment reuses
// it across invocations; the driver reconnects an established pool by itself.
// A failed attempt is forgotten so the next request tries again, and the error
// carries no URI or driver detail. Callers decide whether to exit.
function connectDB(options = {}) {
  if (connecting) return connecting;

  const mongoURI = process.env.MONGO_URI;
  if (!mongoURI) {
    logFailure('database.connection_failed');
    return Promise.reject(new Error('Database connection failed'));
  }

  attachListeners();
  connecting = mongoose.connect(mongoURI, options)
    .then(() => {
      console.log('MongoDB connected');
      return mongoose.connection;
    })
    .catch(async () => {
      connecting = null;
      logFailure('database.connection_failed');
      await mongoose.disconnect().catch(() => {});
      throw new Error('Database connection failed');
    });
  return connecting;
}

module.exports = connectDB;
