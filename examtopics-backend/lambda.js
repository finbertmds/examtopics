const serverless = require('serverless-http');
const connectDB = require('./config/database');
const { loadRuntimeSecrets } = require('./config/runtimeSecrets');
const requireDatabase = require('./middleware/requireDatabase');

function positiveInteger(value, fallback) {
  return /^[1-9]\d{0,4}$/.test(value ?? '') ? Number(value) : fallback;
}

// Small pool per environment: Atlas M0 allows 500 connections per cluster,
// shared with the bulk worker, warm environments, deployment overlap and any
// other client of the same cluster.
const mongoOptions = {
  maxPoolSize: positiveInteger(process.env.MONGO_MAX_POOL_SIZE, 2),
  minPoolSize: 0,
  maxIdleTimeMS: 60_000,
  serverSelectionTimeoutMS: positiveInteger(process.env.MONGO_SERVER_SELECTION_TIMEOUT_MS, 5_000),
  socketTimeoutMS: 25_000,
};

const connect = () => connectDB(mongoOptions);

// The app is built on the first invocation, after secrets are loaded, because
// auth and session modules read them when required. A failed load is retried
// by the next invocation.
let ready = null;
function init() {
  if (!ready) {
    ready = loadRuntimeSecrets().then(() => {
      const createApp = require('./app');
      const app = createApp({ beforeRoutes: requireDatabase(connect) });
      // Responses are JSON or text; no API route returns binary content. The
      // client source IP is taken from requestContext.http.sourceIp (set by API
      // Gateway), so TRUST_PROXY must stay unset here.
      return serverless(app, { binary: false });
    });
    ready.catch(() => { ready = null; });
  }
  return ready;
}

const unavailable = {
  statusCode: 503,
  headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  cookies: [],
  body: JSON.stringify({ success: false, error: 'Service temporarily unavailable' }),
  isBase64Encoded: false,
};

// HTTP API v2 returns cookies only through `cookies`. serverless-http moves them
// there when Express sent several Set-Cookie headers, but leaves a single one in
// `headers`, so normalise both cases.
function normaliseCookies(response) {
  const headers = { ...response.headers };
  const cookies = [...(response.cookies ?? [])];
  for (const name of Object.keys(headers)) {
    if (name.toLowerCase() === 'set-cookie') {
      if (cookies.length === 0) cookies.push(headers[name]);
      delete headers[name];
    }
  }
  return { ...response, headers, cookies };
}

async function handler(event, context) {
  if (context) context.callbackWaitsForEmptyEventLoop = false;
  let handle;
  try {
    handle = await init();
  } catch {
    return { ...unavailable, headers: { ...unavailable.headers } };
  }
  const response = await handle(event, context);
  return normaliseCookies(response);
}

module.exports = { handler, normaliseCookies };
