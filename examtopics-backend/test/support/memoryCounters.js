const RateLimitCounter = require('../../models/RateLimitCounter');

// In-memory stand-in for the shared MongoDB counters used by rate limiters.
function createMemoryCounter() {
  const counts = new Map();
  return {
    counts,
    async increment(key) {
      const count = (counts.get(key) ?? 0) + 1;
      counts.set(key, count);
      return count;
    },
  };
}

// Replaces RateLimitCounter.findOneAndUpdate for app-level tests.
function mockRateLimitCounters(t) {
  const counter = createMemoryCounter();
  t.mock.method(RateLimitCounter, 'findOneAndUpdate', async ({ _id }) => ({ _id, count: await counter.increment(_id) }));
  return counter;
}

module.exports = { createMemoryCounter, mockRateLimitCounters };
