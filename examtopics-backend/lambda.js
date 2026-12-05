const serverless = require('serverless-http');
const connectDB = require('./config/database');
const createApp = require('./app');
const requireDatabase = require('./middleware/requireDatabase');

function positiveInteger(value, fallback) {
  return /^[1-9]\d{0,4}$/.test(value ?? '') ? Number(value) : fallback;
}

// Small pool per environment: Atlas M0 allows 500 connections in total, shared
// with Render, the bulk worker, warm environments and deployment overlap.
const mongoOptions = {
  maxPoolSize: positiveInteger(process.env.MONGO_MAX_POOL_SIZE, 2),
  minPoolSize: 0,
  maxIdleTimeMS: 60_000,
  serverSelectionTimeoutMS: positiveInteger(process.env.MONGO_SERVER_SELECTION_TIMEOUT_MS, 5_000),
  socketTimeoutMS: 25_000,
};

const connect = () => connectDB(mongoOptions);
const app = createApp({ beforeRoutes: requireDatabase(connect) });
// Responses are JSON or text; no API route returns binary content. The client
// source IP is taken from requestContext.http.sourceIp (set by API Gateway),
// so TRUST_PROXY must stay unset here.
const handle = serverless(app, { binary: false });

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
  const response = await handle(event, context);
  return normaliseCookies(response);
}

module.exports = { handler, normaliseCookies };
