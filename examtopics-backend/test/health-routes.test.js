const test = require('node:test');
const assert = require('node:assert/strict');
const { randomBytes } = require('node:crypto');
const { IncomingMessage, ServerResponse } = require('node:http');

process.env.NODE_ENV = 'test';
process.env.GOOGLE_CLIENT_ID = 'oauth-test-client';
process.env.GOOGLE_CLIENT_SECRET = randomBytes(32).toString('hex');

const app = require('../index');
const database = require('../services/databaseService');

function get(url) {
  return new Promise((resolve, reject) => {
    const req = new IncomingMessage({});
    req.method = 'GET';
    req.url = url;
    const res = new ServerResponse(req);
    res.end = (payload) => resolve({ status: res.statusCode, body: JSON.parse(payload) });
    app.handle(req, res, reject);
  });
}

test('liveness avoids dependencies and readiness coalesces, bounds and caches the MongoDB probe', async (t) => {
  let mongoCalls = 0;
  let timedOut = false;
  t.mock.method(database, 'testConnection', ({ signal } = {}) => {
    mongoCalls += 1;
    if (mongoCalls > 1) return Promise.resolve(true);
    // The first probe hangs until the readiness timeout aborts it, as the
    // driver's ping does when its signal fires.
    return new Promise((resolve, reject) => {
      signal?.addEventListener('abort', () => {
        timedOut = true;
        reject(new Error('aborted'));
      });
    });
  });

  assert.equal((await get('/health')).status, 200);
  assert.equal(mongoCalls, 0);

  const unready = await Promise.all([get('/health/readiness'), get('/health/readiness')]);
  assert.deepEqual(unready.map((response) => response.status), [503, 503]);
  assert.deepEqual(unready[0].body.services, { mongodb: 'disconnected' });
  assert.equal(timedOut, true);
  assert.equal(mongoCalls, 1);
  assert.equal((await get('/health/readiness')).status, 503);
  assert.equal(mongoCalls, 1);

  const later = Date.now() + 31_000;
  t.mock.method(Date, 'now', () => later);
  const ready = await get('/health/readiness');
  assert.equal(ready.status, 200);
  // Only MongoDB is probed and reported; no Google Sheets dependency remains.
  assert.deepEqual(ready.body.services, { mongodb: 'connected' });
  assert.equal(mongoCalls, 2);
});
