// Per-process cache of question pages, bounded by an estimate of serialized bytes.
//
// It holds only question content. Keys contain the exam ObjectId and its
// questionMutationVersion, which every question write increments in the same
// transaction as the data. Callers must read the current version from MongoDB
// (with the caller's visibility filter) on every request before using an entry,
// so access control, sessions and freshness never come from this cache.
// A miss, cold start or disabled cache simply reads MongoDB.

const DEFAULT_MAX_BYTES = 16 * 1024 * 1024;

function configuredMaxBytes() {
  const value = process.env.QUESTION_CACHE_MAX_BYTES;
  if (value === undefined || value === '') return DEFAULT_MAX_BYTES;
  return /^\d{1,10}$/.test(value) ? Number(value) : DEFAULT_MAX_BYTES;
}

function createQuestionCache({ maxBytes = configuredMaxBytes() } = {}) {
  const entries = new Map();
  let usedBytes = 0;

  function remove(key) {
    const entry = entries.get(key);
    if (!entry) return;
    entries.delete(key);
    usedBytes -= entry.bytes;
  }

  return {
    get(key) {
      const entry = entries.get(key);
      if (!entry) return undefined;
      // Map keeps insertion order: re-inserting marks the entry most recently used.
      entries.delete(key);
      entries.set(key, entry);
      return entry.value;
    },
    set(key, value) {
      let bytes;
      try {
        bytes = Buffer.byteLength(JSON.stringify(value));
      } catch {
        return false;
      }
      if (maxBytes <= 0 || bytes > maxBytes / 4) return false;
      remove(key);
      while (usedBytes + bytes > maxBytes && entries.size > 0) {
        remove(entries.keys().next().value);
      }
      entries.set(key, { value, bytes });
      usedBytes += bytes;
      return true;
    },
    clear() {
      entries.clear();
      usedBytes = 0;
    },
    stats() {
      return { entries: entries.size, bytes: usedBytes, maxBytes };
    },
  };
}

module.exports = createQuestionCache();
module.exports.createQuestionCache = createQuestionCache;
