const test = require('node:test');
const assert = require('node:assert/strict');
const { randomBytes } = require('node:crypto');

// Hermetic cold Lambda: no .env, Secrets Manager or real MongoDB connection.
require('dotenv').config = () => ({ parsed: {} });
process.env.NODE_ENV = 'test';
process.env.AWS_LAMBDA_FUNCTION_NAME = 'readiness-fixture';
process.env.GOOGLE_CLIENT_ID = 'oauth-test-client';
process.env.GOOGLE_CLIENT_SECRET = randomBytes(32).toString('hex');
process.env.MONGO_URI = 'mongodb://fixture.invalid/examtopics';
delete process.env.RUNTIME_SECRET_ID;

const mongoose = require('mongoose');
const database = require('../services/databaseService');
let connected = false;
let unavailable = false;
let connectCalls = 0;
mongoose.connect = async () => {
  connectCalls += 1;
  if (unavailable) throw new Error('private-driver-detail');
  connected = true;
};
mongoose.disconnect = async () => {};
const { handler } = require('../lambda');

function invoke(path) {
  return handler({
    version: '2.0', routeKey: '$default', rawPath: path, rawQueryString: '',
    headers: { host: 'api.stage.example.test' },
    requestContext: { http: { method: 'GET', path, sourceIp: '198.51.100.10' } },
    isBase64Encoded: false,
  }, {});
}

test('cold Lambda readiness connects without business traffic and retries after a DB outage', async (t) => {
  t.mock.method(console, 'error', () => {});
  t.mock.method(database, 'testConnection', async () => connected);

  assert.equal((await invoke('/health')).statusCode, 200);
  assert.equal(connectCalls, 0);

  unavailable = true;
  const failed = await invoke('/health/readiness');
  assert.equal(connectCalls, 1);
  assert.equal(failed.statusCode, 503);
  assert.deepEqual(JSON.parse(failed.body).services, { mongodb: 'disconnected' });
  assert.doesNotMatch(failed.body, /private-driver-detail/);

  unavailable = false;
  // Let the existing negative readiness cache expire without waiting in real time.
  const later = Date.now() + 31_000;
  t.mock.method(Date, 'now', () => later);
  const ready = await invoke('/health/readiness');
  assert.equal(connectCalls, 2);
  assert.equal(ready.statusCode, 200);
  assert.deepEqual(JSON.parse(ready.body).services, { mongodb: 'connected' });
  assert.equal(ready.headers['cache-control'], 'no-store');
  assert.equal((await invoke('/health/readiness/')).statusCode, 200);
  assert.equal(connectCalls, 2);
});
