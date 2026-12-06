const { logFailure } = require('../utils/requestFailure');

// Lambda only: secret configuration lives in one Secrets Manager secret (a JSON
// object) named by RUNTIME_SECRET_ID, never in function environment variables.
// Several modules read secrets when they are first required, so entry points
// must await this before requiring the app. Without RUNTIME_SECRET_ID (Render,
// local development, tests) it does nothing.

// All of them are required: a secret missing one is rejected instead of
// silently keeping a value from elsewhere.
const SECRET_NAMES = ['MONGO_URI', 'JWT_SECRET', 'SESSION_SECRET', 'GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET'];

// After a failure, callers get the same error without another AWS call for a
// while, so unauthenticated traffic cannot turn a missing or unreadable secret
// into a stream of billed Secrets Manager requests.
const RETRY_AFTER_MS = 30_000;

let loading = null;
let failedAt = null;

function defaultClient() {
  const { SecretsManagerClient } = require('@aws-sdk/client-secrets-manager');
  return new SecretsManagerClient({ region: process.env.AWS_REGION || process.env.AWS_DEFAULT_REGION });
}

// Only listed names are copied, so the secret cannot change NODE_ENV, origins
// or other non-secret settings. A failure is retried after RETRY_AFTER_MS, and
// the error carries no secret ID or AWS detail.
function loadRuntimeSecrets({ client } = {}) {
  const secretId = process.env.RUNTIME_SECRET_ID;
  if (!secretId) return Promise.resolve();
  if (loading) return loading;
  if (failedAt !== null && Date.now() - failedAt < RETRY_AFTER_MS) {
    return Promise.reject(new Error('Runtime secrets unavailable'));
  }

  loading = (async () => {
    const { GetSecretValueCommand } = require('@aws-sdk/client-secrets-manager');
    const result = await (client ?? defaultClient()).send(new GetSecretValueCommand({ SecretId: secretId }));
    const values = JSON.parse(result?.SecretString ?? '');
    if (!values || typeof values !== 'object' || Array.isArray(values)) throw new Error('invalid');
    if (!SECRET_NAMES.every((name) => typeof values[name] === 'string' && values[name].trim())) {
      throw new Error('incomplete');
    }
    for (const name of SECRET_NAMES) process.env[name] = values[name];
    failedAt = null;
  })().catch(() => {
    loading = null;
    failedAt = Date.now();
    logFailure('runtime.secrets_unavailable');
    throw new Error('Runtime secrets unavailable');
  });
  return loading;
}

module.exports = { loadRuntimeSecrets, SECRET_NAMES, RETRY_AFTER_MS };
