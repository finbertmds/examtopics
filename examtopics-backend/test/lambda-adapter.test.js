const test = require('node:test');
const assert = require('node:assert/strict');
const { randomBytes } = require('node:crypto');

// Hermetic fixtures: no .env, no network, MongoDB connect is mocked.
process.env.NODE_ENV = 'test';
process.env.FRONTEND_URL = 'https://stage.example.test';
process.env.GOOGLE_CLIENT_ID = 'oauth-test-client';
process.env.GOOGLE_CLIENT_SECRET = randomBytes(32).toString('hex');
process.env.MONGO_URI = 'mongodb://fixture.invalid/examtopics';
delete process.env.TRUST_PROXY;

const mongoose = require('mongoose');
const Exam = require('../models/Exam');
const AuthSession = require('../models/AuthSession');

let connectBehaviour = async () => {};
let connectCalls = 0;
mongoose.connect = async (...args) => {
  connectCalls += 1;
  return connectBehaviour(...args);
};
mongoose.disconnect = async () => {};

const { handler, normaliseCookies } = require('../lambda');

const ORIGIN = 'https://stage.example.test';

// API Gateway HTTP API payload format 2.0.
function event({ method = 'GET', path, query = '', headers = {}, cookies, body, base64 = false, sourceIp = '198.51.100.10' }) {
  return {
    version: '2.0',
    routeKey: '$default',
    rawPath: path,
    rawQueryString: query,
    ...(cookies ? { cookies } : {}),
    headers: { host: 'api.stage.example.test', ...headers },
    requestContext: {
      http: { method, path, protocol: 'HTTP/1.1', sourceIp, userAgent: 'fixture' },
      requestId: 'fixture-request',
      stage: '$default',
    },
    ...(body !== undefined ? { body: base64 ? Buffer.from(body).toString('base64') : body, isBase64Encoded: base64 } : { isBase64Encoded: false }),
  };
}

const invoke = (options) => handler(event(options), {});

test('liveness is served without a database connection and is never cached', async (t) => {
  connectBehaviour = async () => { throw new Error('synthetic-outage'); };
  t.mock.method(console, 'error', () => {});
  const before = connectCalls;
  const response = await invoke({ path: '/health' });
  assert.equal(response.statusCode, 200);
  assert.equal(response.headers['cache-control'], 'no-store');
  assert.match(response.headers['x-request-id'], /^[0-9a-f-]{36}$/);
  assert.equal(connectCalls, before);

  const head = await invoke({ method: 'HEAD', path: '/health' });
  assert.equal(head.statusCode, 200);
  assert.equal(head.body, '');
});

test('a database outage answers 503 with CORS and request ID, and the next request reconnects', async (t) => {
  const errors = [];
  t.mock.method(console, 'error', (...args) => errors.push(args));
  connectBehaviour = async () => { throw new Error('synthetic-private-driver-detail mongodb://user:pass@host'); };
  const failed = await invoke({ path: '/api/exams', headers: { origin: ORIGIN } });
  assert.equal(failed.statusCode, 503);
  assert.equal(failed.headers['access-control-allow-origin'], ORIGIN);
  assert.equal(failed.headers['cache-control'], 'no-store');
  assert.equal(JSON.parse(failed.body).requestId, failed.headers['x-request-id']);
  assert.doesNotMatch(JSON.stringify(errors) + failed.body, /synthetic-private|user:pass/);

  connectBehaviour = async () => {};
  t.mock.method(Exam, 'find', () => ({ sort: async () => [] }));
  const before = connectCalls;
  const ok = await invoke({ path: '/api/exams', headers: { origin: ORIGIN } });
  assert.equal(ok.statusCode, 200);
  assert.equal(connectCalls, before + 1);
  // The established connection promise is reused by later invocations.
  await invoke({ path: '/api/exams' });
  assert.equal(connectCalls, before + 1);
});

test('CORS preflight allows only the configured frontend origin', async () => {
  connectBehaviour = async () => {};
  const allowed = await invoke({
    method: 'OPTIONS',
    path: '/auth/session',
    headers: { origin: ORIGIN, 'access-control-request-method': 'POST', 'access-control-request-headers': 'x-examtopics-session' },
  });
  assert.equal(allowed.statusCode, 204);
  assert.equal(allowed.headers['access-control-allow-origin'], ORIGIN);
  assert.equal(allowed.headers['access-control-allow-credentials'], 'true');
  // Cached preflights keep page loads within the gateway burst limit.
  assert.equal(allowed.headers['access-control-max-age'], '600');

  const denied = await invoke({
    method: 'OPTIONS',
    path: '/auth/session',
    headers: { origin: 'https://attacker.example.test', 'access-control-request-method': 'POST' },
  });
  assert.equal(denied.headers['access-control-allow-origin'], undefined);
});

test('session requests keep the Origin and header gate behind the adapter', async () => {
  const response = await invoke({ method: 'POST', path: '/auth/session', headers: { origin: 'https://attacker.example.test', 'x-examtopics-session': '1' } });
  assert.equal(response.statusCode, 403);
});

test('a cleared session cookie is returned through HTTP API cookies with its attributes', async (t) => {
  const value = randomBytes(32).toString('base64url');
  t.mock.method(AuthSession, 'deleteOne', async () => ({ deletedCount: 1 }));
  const response = await invoke({
    method: 'POST',
    path: '/auth/logout',
    headers: { origin: ORIGIN, 'x-examtopics-session': '1' },
    cookies: [`__Host-examtopics-session=${value}`],
  });
  assert.equal(response.statusCode, 200);
  assert.equal(response.headers['set-cookie'], undefined);
  assert.equal(response.cookies.length, 1);
  const [cookie] = response.cookies;
  assert.match(cookie, /^__Host-examtopics-session=;/);
  for (const attribute of [/HttpOnly/, /Secure/, /SameSite=None/, /Partitioned/, /Path=\//]) assert.match(cookie, attribute);
});

test('Google sign-in redirects with a signed state cookie', async () => {
  const challenge = randomBytes(32).toString('base64url');
  const response = await invoke({ path: '/auth/google', query: `challenge=${challenge}` });
  assert.equal(response.statusCode, 302);
  assert.match(response.headers.location, /^https:\/\/accounts\.google\.com\//);
  assert.equal(response.cookies.length, 1);
  assert.match(response.cookies[0], /HttpOnly/);
});

test('several Set-Cookie headers all reach HTTP API cookies', () => {
  const single = normaliseCookies({ statusCode: 200, headers: { 'set-cookie': 'a=1; HttpOnly' }, cookies: [] });
  assert.deepEqual(single.cookies, ['a=1; HttpOnly']);
  assert.equal(single.headers['set-cookie'], undefined);
  const several = normaliseCookies({ statusCode: 200, headers: {}, cookies: ['a=1', 'b=2'] });
  assert.deepEqual(several.cookies, ['a=1', 'b=2']);
});

test('a base64-encoded body from API Gateway is decoded before parsing', async () => {
  const headers = { 'content-type': 'application/json', origin: ORIGIN, 'x-examtopics-session': '1' };
  const encoded = await invoke({ method: 'POST', path: '/auth/exchange', body: JSON.stringify({ code: 1 }), base64: true, headers });
  // Parsed as JSON (field validation answers), not rejected as malformed input.
  assert.equal(encoded.statusCode, 400);
  assert.equal(JSON.parse(encoded.body).error, 'Valid login code and verifier required');
});

test('parser limits, malformed bodies, duplicate query values and unknown routes keep their contracts', async (t) => {
  t.mock.method(Exam, 'findOne', async () => assert.fail('Invalid pagination must not query MongoDB'));
  const headers = { 'content-type': 'application/json', origin: ORIGIN, 'x-examtopics-session': '1' };
  const tooLarge = await invoke({ method: 'POST', path: '/auth/exchange', headers, body: JSON.stringify({ code: 'a'.repeat(5000) }) });
  assert.equal(tooLarge.statusCode, 413);
  const malformed = await invoke({ method: 'POST', path: '/auth/exchange', headers, body: '{"broken"' });
  assert.equal(malformed.statusCode, 400);
  const unauthenticated = await invoke({ method: 'POST', path: '/report', headers: { 'content-type': 'application/json' }, body: '{}' });
  assert.equal(unauthenticated.statusCode, 401);
  const duplicate = await invoke({ path: '/api/questions/fixture-exam', query: 'limit=2&limit=3' });
  assert.equal(duplicate.statusCode, 400);
  const missing = await invoke({ path: '/does-not-exist' });
  assert.equal(missing.statusCode, 404);
  assert.equal(JSON.parse(missing.body).error, 'Endpoint not found');
});
