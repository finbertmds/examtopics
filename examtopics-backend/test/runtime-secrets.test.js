const test = require('node:test');
const assert = require('node:assert/strict');
const { randomBytes } = require('node:crypto');

// Hermetic: the Secrets Manager client is mocked; no AWS call is made.
process.env.NODE_ENV = 'test';
process.env.FRONTEND_URL = 'https://stage.example.test';
delete process.env.TRUST_PROXY;
// Fixture values set before any require, so dotenv cannot load a local .env
// over them; the loader must replace them.
const BEFORE_LOAD = 'fixture-before-load';
for (const name of ['MONGO_URI', 'JWT_SECRET', 'SESSION_SECRET', 'GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET']) {
  process.env[name] = BEFORE_LOAD;
}

const { SecretsManagerClient } = require('@aws-sdk/client-secrets-manager');
const mongoose = require('mongoose');

mongoose.connect = async () => {};
mongoose.disconnect = async () => {};

const SECRET_ID = 'arn:aws:secretsmanager:ap-northeast-1:123456789012:secret:fixture-runtime';
const jwtSecret = randomBytes(32).toString('hex');
const secretValue = {
  MONGO_URI: 'mongodb://fixture.invalid/examtopics',
  JWT_SECRET: jwtSecret,
  SESSION_SECRET: randomBytes(32).toString('hex'),
  GOOGLE_CLIENT_ID: 'oauth-test-client',
  GOOGLE_CLIENT_SECRET: randomBytes(32).toString('hex'),
  NODE_ENV: 'development',
  FRONTEND_URL: 'https://evil.example.test',
};

let sendBehaviour = async () => ({ SecretString: JSON.stringify(secretValue) });
let sendCalls = 0;
SecretsManagerClient.prototype.send = async function send(command) {
  sendCalls += 1;
  return sendBehaviour(command);
};

const { loadRuntimeSecrets } = require('../config/runtimeSecrets');

function silence(t) {
  const lines = [];
  t.mock.method(console, 'error', (...args) => lines.push(args.join(' ')));
  t.mock.method(console, 'log', () => {});
  return lines;
}

const healthEvent = {
  version: '2.0',
  routeKey: '$default',
  rawPath: '/health',
  rawQueryString: '',
  headers: { host: 'api.stage.example.test' },
  requestContext: {
    http: { method: 'GET', path: '/health', protocol: 'HTTP/1.1', sourceIp: '198.51.100.10', userAgent: 'fixture' },
    requestId: 'fixture-request',
    stage: '$default',
  },
  isBase64Encoded: false,
};

test('without RUNTIME_SECRET_ID the loader makes no AWS call', async () => {
  delete process.env.RUNTIME_SECRET_ID;
  const before = sendCalls;
  await loadRuntimeSecrets();
  assert.equal(sendCalls, before);
});

test('the API answers 503 without detail until secrets load, then serves requests', async (t) => {
  const logs = silence(t);
  process.env.RUNTIME_SECRET_ID = SECRET_ID;
  sendBehaviour = async () => { throw new Error(`AccessDenied for ${SECRET_ID}`); };
  const { handler } = require('../lambda');

  const failed = await handler(healthEvent, {});
  assert.equal(failed.statusCode, 503);
  assert.equal(failed.headers['cache-control'], 'no-store');
  assert.doesNotMatch(JSON.stringify(failed), /AccessDenied|fixture-runtime|secretsmanager/);
  assert.doesNotMatch(logs.join('\n'), /AccessDenied|fixture-runtime|secretsmanager/);
  assert.ok(process.env.JWT_SECRET === BEFORE_LOAD, 'secrets must not change before a successful load');

  // Within the back-off window no further AWS call is made.
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  sendBehaviour = async () => ({ SecretString: JSON.stringify(secretValue) });
  const callsAfterFailure = sendCalls;
  assert.equal((await handler(healthEvent, {})).statusCode, 503);
  assert.equal((await handler(healthEvent, {})).statusCode, 503);
  assert.equal(sendCalls, callsAfterFailure);

  t.mock.timers.tick(30_000);
  const ok = await handler(healthEvent, {});
  assert.equal(ok.statusCode, 200);
  assert.ok(process.env.JWT_SECRET === jwtSecret, 'JWT_SECRET comes from the secret');
  assert.equal(process.env.MONGO_URI, secretValue.MONGO_URI);

  // Only secret names are copied: the secret cannot change the environment
  // mode or the trusted frontend origin.
  assert.equal(process.env.NODE_ENV, 'test');
  assert.equal(process.env.FRONTEND_URL, 'https://stage.example.test');

  // Loaded once per environment, not per request.
  const before = sendCalls;
  await handler(healthEvent, {});
  assert.equal(sendCalls, before);
});

test('a malformed or incomplete secret is rejected without exposing its content', async (t) => {
  const logs = silence(t);
  process.env.RUNTIME_SECRET_ID = SECRET_ID;
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  // A fresh module instance, so the cached successful load above is not reused.
  delete require.cache[require.resolve('../config/runtimeSecrets')];
  const fresh = require('../config/runtimeSecrets');
  const { MONGO_URI: _omitted, ...withoutMongo } = secretValue;
  const cases = [
    'not json secret-material',
    '["array"]',
    'null',
    undefined,
    // A required name missing or blank must not fall back to a value already in
    // the environment (for example one read from a stray .env file).
    JSON.stringify(withoutMongo),
    JSON.stringify({ ...secretValue, JWT_SECRET: '  ' }),
  ];
  process.env.MONGO_URI = 'mongodb://elsewhere.invalid/examtopics';
  for (const SecretString of cases) {
    sendBehaviour = async () => ({ SecretString });
    await assert.rejects(fresh.loadRuntimeSecrets(), { message: 'Runtime secrets unavailable' });
    t.mock.timers.tick(fresh.RETRY_AFTER_MS);
  }
  assert.equal(process.env.MONGO_URI, 'mongodb://elsewhere.invalid/examtopics');
  assert.doesNotMatch(logs.join('\n'), /secret-material/);
});

test('the bulk worker returns every message for retry when secrets are unavailable', async (t) => {
  silence(t);
  process.env.RUNTIME_SECRET_ID = SECRET_ID;
  delete require.cache[require.resolve('../config/runtimeSecrets')];
  delete require.cache[require.resolve('../bulkWorker')];
  sendBehaviour = async () => { throw new Error('throttled'); };
  const { handler } = require('../bulkWorker');
  const result = await handler({ Records: [{ messageId: 'm1', body: '{}' }, { messageId: 'm2', body: '{}' }] }, {});
  assert.deepEqual(result, { batchItemFailures: [{ itemIdentifier: 'm1' }, { itemIdentifier: 'm2' }] });
});
