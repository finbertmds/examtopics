const { createHmac } = require('node:crypto');
const getAuthSecret = require('../utils/authSecrets');
const RateLimitCounter = require('../models/RateLimitCounter');

const CLEANUP_GRACE_MS = 5 * 60_000;

// Atomically increments one counter and returns the new count. Concurrent
// upserts of a new key can race on the unique _id; the loser retries once and
// then increments the existing document.
async function increment(key, expiresAt) {
  const update = { $inc: { count: 1 }, $setOnInsert: { expiresAt } };
  const options = { upsert: true, returnDocument: 'after', lean: true };
  try {
    return (await RateLimitCounter.findOneAndUpdate({ _id: key }, update, options)).count;
  } catch (error) {
    if (error?.code !== 11000) throw error;
    return (await RateLimitCounter.findOneAndUpdate({ _id: key }, update, options)).count;
  }
}

// Client addresses are stored only as an HMAC under a key derived from
// SESSION_SECRET, so stored keys cannot be reversed by hashing every IPv4 address.
const digestKey = createHmac('sha256', getAuthSecret('SESSION_SECRET')).update('examtopics-rate-limit-key').digest();
const clientKey = (value) => createHmac('sha256', digestKey).update(String(value)).digest('base64url').slice(0, 32);

// Fixed-window limiter with a per-client limit and a total limit across all
// instances. Returns { allowed, retryAfterSeconds }.
function createFixedWindowLimiter({ name, windowMs, clientLimit, totalLimit, counter = { increment } }) {
  return async function consume(client, now = Date.now()) {
    const window = Math.floor(now / windowMs);
    const windowEndsAt = (window + 1) * windowMs;
    const expiresAt = new Date(windowEndsAt + CLEANUP_GRACE_MS);
    const retryAfterSeconds = Math.max(1, Math.ceil((windowEndsAt - now) / 1000));

    const clientCount = await counter.increment(`${name}:client:${clientKey(client)}:${window}`, expiresAt);
    if (clientCount > clientLimit) return { allowed: false, retryAfterSeconds };
    const totalCount = await counter.increment(`${name}:total:${window}`, expiresAt);
    if (totalCount > totalLimit) return { allowed: false, retryAfterSeconds };
    return { allowed: true, retryAfterSeconds };
  };
}

module.exports = { createFixedWindowLimiter, increment };
