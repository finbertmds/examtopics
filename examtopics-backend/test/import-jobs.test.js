const test = require('node:test');
const assert = require('node:assert/strict');
const { createHash, randomUUID } = require('node:crypto');
const ImportJob = require('../models/ImportJob');
const Exam = require('../models/Exam');
const examService = require('../services/examService');
const sessions = require('../services/authSessionService');
const { createImportJobService } = require('../services/importJobService');
const { handler: workerHandler } = require('../bulkWorker');

const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');

function fakeStorage({ configured = true } = {}) {
  const storage = {
    objects: new Map(),
    enqueued: [],
    failEnqueue: false,
    isConfigured: () => configured,
    async createUpload(key, size) { return { url: 'https://bucket.example.test/', fields: { key, size: String(size) } }; },
    async headUpload(key) {
      const bytes = storage.objects.get(key);
      return bytes ? { size: bytes.length, versionId: 'v1' } : null;
    },
    async readUpload(key, versionId, maxBytes) {
      const bytes = storage.objects.get(key);
      if (bytes.length > maxBytes) return { tooLarge: true };
      return { bytes, sha256: sha(bytes) };
    },
    async enqueue(jobId) {
      if (storage.failEnqueue) throw new Error('synthetic-queue-outage');
      storage.enqueued.push(jobId);
    },
  };
  return storage;
}

// In-memory ImportJob collection supporting the filters the service uses.
function jobStore(t) {
  const jobs = new Map();
  const matches = (job, filter) => Object.entries(filter).every(([key, expected]) => {
    if (key === '$or') return expected.some((clause) => matches(job, clause));
    if (expected && typeof expected === 'object' && '$lt' in expected) return job[key] && job[key] < expected.$lt;
    return job[key] === expected;
  });
  const apply = (job, update) => {
    Object.assign(job, update.$set ?? {});
    for (const key of Object.keys(update.$unset ?? {})) delete job[key];
    for (const [key, by] of Object.entries(update.$inc ?? {})) job[key] = (job[key] ?? 0) + by;
  };
  const writes = [];
  t.mock.method(ImportJob, 'create', async (doc) => {
    const job = { attempts: 0, ...doc };
    jobs.set(doc._id, job);
    return { ...job };
  });
  t.mock.method(ImportJob, 'findOne', async (filter) => {
    const job = [...jobs.values()].find((candidate) => matches(candidate, filter));
    return job ? { ...job } : null;
  });
  t.mock.method(ImportJob, 'findById', async (id) => (jobs.has(id) ? { ...jobs.get(id) } : null));
  t.mock.method(ImportJob, 'countDocuments', async ({ userId }) => [...jobs.values()]
    .filter((job) => job.userId === userId && ['awaiting_upload', 'queued', 'running'].includes(job.status)).length);
  t.mock.method(ImportJob, 'findOneAndUpdate', async (filter, update) => {
    const job = [...jobs.values()].find((candidate) => matches(candidate, filter));
    if (!job) return null;
    apply(job, update);
    return { ...job };
  });
  t.mock.method(ImportJob, 'updateOne', async (filter, update, options) => {
    const job = [...jobs.values()].find((candidate) => matches(candidate, filter));
    writes.push({ filter, update, session: options?.session });
    if (!job) return { matchedCount: 0 };
    apply(job, update);
    return { matchedCount: 1 };
  });
  return { jobs, writes };
}

const payload = Buffer.from(JSON.stringify({
  code: 'bulk-exam', name: 'Bulk', description: 'Bulk exam', questions: [{ question_number: 1, question_text: 'Q', answers: { A: 'a' } }],
}));

async function queuedJob(t, { body = payload, mode = 'create', code, storage = fakeStorage() } = {}) {
  const store = jobStore(t);
  const service = createImportJobService({ storage });
  t.mock.method(sessions, 'findActive', async () => ({ userId: 'user-1' }));
  const created = await service.createJob({ userId: 'user-1', sessionId: 'session-1', mode, code, size: body.length, sha256: sha(body) });
  assert.equal(created.job.status, 'awaiting_upload');
  storage.objects.set(`imports/${created.job.jobId}.json`, body);
  const finalized = await service.finalizeJob(created.job.jobId, 'user-1');
  assert.equal(finalized.job.status, 'queued');
  return { service, storage, store, jobId: created.job.jobId };
}

// Simulates examService's transaction: the finalizer runs with the write and
// an error aborts both.
function domainWrites(t) {
  const committed = [];
  t.mock.method(examService, 'createExamWithQuestions', async (examData, questions, userId, { finalize }) => {
    const exam = { code: examData.code, questionCount: questions.length, createdBy: userId };
    const session = { id: 'tx' };
    await finalize(session, exam);
    committed.push(exam);
    return exam;
  });
  return committed;
}

test('job creation validates mode, size, checksum and early ownership', async (t) => {
  jobStore(t);
  const service = createImportJobService({ storage: fakeStorage() });
  const base = { userId: 'user-1', sessionId: 's', mode: 'create', size: 10, sha256: 'a'.repeat(64) };
  assert.equal((await service.createJob({ ...base, mode: 'merge' })).error, 'Invalid');
  assert.equal((await service.createJob({ ...base, size: 25 * 1024 * 1024 + 1 })).error, 'TooLarge');
  assert.equal((await service.createJob({ ...base, size: '10' })).error, 'TooLarge');
  assert.equal((await service.createJob({ ...base, sha256: 'A'.repeat(64) })).error, 'Invalid');
  assert.equal((await service.createJob({ ...base, code: 'chosen-by-client' })).error, 'Invalid');
  t.mock.method(Exam, 'findOne', async () => ({ createdBy: 'someone-else' }));
  assert.equal((await service.createJob({ ...base, mode: 'update', code: 'owned-by-other' })).error, 'Forbidden');
  assert.equal((await service.createJob({ ...base, mode: 'update', code: '$bad' })).error, 'Invalid');
  const created = await service.createJob({ ...base, size: 25 * 1024 * 1024 });
  assert.match(created.upload.fields.key, /^imports\/[0-9a-f-]{36}\.json$/);
});

test('bulk routes are unavailable without storage configuration', async (t) => {
  jobStore(t);
  const service = createImportJobService({ storage: fakeStorage({ configured: false }) });
  assert.equal((await service.createJob({ userId: 'u', sessionId: 's', mode: 'create', size: 10, sha256: 'a'.repeat(64) })).error, 'NotConfigured');
});

test('finalize pins the upload, queues once and is idempotent', async (t) => {
  const { service, storage, store, jobId } = await queuedJob(t);
  assert.equal(store.jobs.get(jobId).objectVersionId, 'v1');
  const again = await service.finalizeJob(jobId, 'user-1');
  assert.equal(again.job.status, 'queued');
  assert.deepEqual(storage.enqueued, [jobId]);
  assert.equal((await service.finalizeJob(jobId, 'other-user')).error, 'NotFound');
  assert.equal((await service.getJob(jobId, 'other-user')).error, 'NotFound');
});

test('finalize refuses a missing or resized upload and recovers from a queue outage', async (t) => {
  jobStore(t);
  const storage = fakeStorage();
  const service = createImportJobService({ storage });
  const created = await service.createJob({ userId: 'u', sessionId: 's', mode: 'create', size: payload.length, sha256: sha(payload) });
  const { jobId } = created.job;
  assert.equal((await service.finalizeJob(jobId, 'u')).error, 'NotUploaded');
  storage.objects.set(`imports/${jobId}.json`, Buffer.concat([payload, Buffer.from(' ')]));
  assert.equal((await service.finalizeJob(jobId, 'u')).error, 'UploadMismatch');
  storage.objects.set(`imports/${jobId}.json`, payload);
  storage.failEnqueue = true;
  await assert.rejects(service.finalizeJob(jobId, 'u'));
  assert.equal((await service.getJob(jobId, 'u')).job.status, 'awaiting_upload');
  storage.failEnqueue = false;
  assert.equal((await service.finalizeJob(jobId, 'u')).job.status, 'queued');
});

test('the worker completes the job in the same transaction as the domain write', async (t) => {
  const { service, store, jobId } = await queuedJob(t);
  const committed = domainWrites(t);
  assert.equal((await service.processJob(jobId)).outcome, 'completed');
  assert.equal(committed.length, 1);
  const completion = store.writes.find((write) => write.update.$set?.status === 'completed');
  assert.deepEqual(completion.session, { id: 'tx' });
  const status = (await service.getJob(jobId, 'user-1')).job;
  assert.equal(status.status, 'completed');
  assert.deepEqual(status.result, { examCode: 'bulk-exam', questionCount: 1 });
});

test('a redelivered message does not apply the import twice', async (t) => {
  const { service, jobId } = await queuedJob(t);
  const committed = domainWrites(t);
  await service.processJob(jobId);
  assert.equal((await service.processJob(jobId)).outcome, 'skipped');
  assert.equal(committed.length, 1);
});

test('a delivery while another holds a live claim is retried later, not dropped', async (t) => {
  const { service, store, jobId } = await queuedJob(t);
  Object.assign(store.jobs.get(jobId), { status: 'running', leaseUntil: new Date(Date.now() + 60_000), claimToken: 'other' });
  await assert.rejects(service.processJob(jobId));
  // An expired lease (crashed worker) is taken over.
  store.jobs.get(jobId).leaseUntil = new Date(Date.now() - 1);
  domainWrites(t);
  assert.equal((await service.processJob(jobId)).outcome, 'completed');
});

test('a worker that lost its claim aborts the domain write', async (t) => {
  const { service, store, jobId } = await queuedJob(t);
  t.mock.method(examService, 'createExamWithQuestions', async (examData, questions, userId, { finalize }) => {
    store.jobs.get(jobId).claimToken = 'taken-over';
    await finalize({ id: 'tx' }, { code: 'bulk-exam', questionCount: 1 });
    assert.fail('finalize must throw when the claim is lost');
  });
  await assert.rejects(service.processJob(jobId));
  assert.notEqual(store.jobs.get(jobId).status, 'completed');
});

test('permission is re-checked when the job runs', async (t) => {
  const { service, jobId } = await queuedJob(t);
  t.mock.method(sessions, 'findActive', async () => null);
  domainWrites(t);
  assert.equal((await service.processJob(jobId)).outcome, 'failed');
  const status = (await service.getJob(jobId, 'user-1')).job;
  assert.equal(status.errorCode, 'SESSION_REVOKED');
});

test('an update job reports lost ownership from the transactional owner check', async (t) => {
  t.mock.method(Exam, 'findOne', async () => ({ createdBy: 'user-1' }));
  const body = Buffer.from(JSON.stringify({ description: 'x', questions: [] }));
  const { service, jobId } = await queuedJob(t, { mode: 'update', code: 'owned', body });
  t.mock.method(examService, 'updateExamWithQuestions', async () => ({ error: 'Forbidden' }));
  assert.equal((await service.processJob(jobId)).outcome, 'failed');
  assert.equal((await service.getJob(jobId, 'user-1')).job.errorCode, 'FORBIDDEN');
});

test('a file changed after finalize, invalid JSON or an invalid exam fails without writing', async (t) => {
  for (const [body, replacement, code] of [
    [payload, Buffer.from(JSON.stringify({ name: 'swapped' }).padEnd(payload.length)), 'UPLOAD_MISMATCH'],
    [Buffer.from('{not json'), null, 'INVALID_JSON'],
    [Buffer.from(JSON.stringify({ name: 'No description' })), null, 'INVALID_PAYLOAD'],
  ]) {
    t.mock.restoreAll();
    const { service, storage, jobId } = await queuedJob(t, { body });
    if (replacement) storage.objects.set(`imports/${jobId}.json`, replacement);
    const committed = domainWrites(t);
    assert.equal((await service.processJob(jobId)).outcome, 'failed');
    assert.equal(committed.length, 0);
    const status = (await service.getJob(jobId, 'user-1')).job;
    assert.equal(status.errorCode, code);
    assert.doesNotMatch(status.error, /not json|swapped/);
  }
});

test('a duplicate exam code is a final failure', async (t) => {
  const { service, jobId } = await queuedJob(t);
  t.mock.method(examService, 'createExamWithQuestions', async () => {
    throw Object.assign(new Error('Duplicate exam code'), { code: 'DUPLICATE_EXAM_CODE' });
  });
  assert.equal((await service.processJob(jobId)).outcome, 'failed');
  assert.equal((await service.getJob(jobId, 'user-1')).job.errorCode, 'DUPLICATE_EXAM_CODE');
});

test('transient failures are retried, then reported as failed on the last attempt', async (t) => {
  const { service, store, jobId } = await queuedJob(t);
  t.mock.method(examService, 'createExamWithQuestions', async () => { throw new Error('synthetic-network-error'); });
  await assert.rejects(service.processJob(jobId));
  assert.equal(store.jobs.get(jobId).status, 'queued');
  await assert.rejects(service.processJob(jobId));
  assert.equal((await service.processJob(jobId)).outcome, 'failed');
  const status = (await service.getJob(jobId, 'user-1')).job;
  assert.equal(status.errorCode, 'IMPORT_FAILED');
  assert.doesNotMatch(JSON.stringify(status), /synthetic-network-error/);
});

test('the SQS worker reports only failed messages and drops malformed ones', async (t) => {
  process.env.MONGO_URI = 'mongodb://fixture.invalid/examtopics';
  const mongoose = require('mongoose');
  t.mock.method(mongoose, 'connect', async () => {});
  t.mock.method(console, 'error', () => {});
  const service = require('../services/importJobService');
  const good = randomUUID();
  const bad = randomUUID();
  t.mock.method(service, 'processJob', async (jobId) => {
    if (jobId === bad) throw new Error('retry');
    return { outcome: 'completed' };
  });
  const result = await workerHandler({
    Records: [
      { messageId: 'm1', body: JSON.stringify({ jobId: good }) },
      { messageId: 'm2', body: JSON.stringify({ jobId: bad }) },
      { messageId: 'm3', body: 'not json' },
    ],
  }, {});
  assert.deepEqual(result, { batchItemFailures: [{ itemIdentifier: 'm2' }] });
});

test('a user cannot hold more than two unfinished import jobs', async (t) => {
  const store = jobStore(t);
  const service = createImportJobService({ storage: fakeStorage() });
  const base = { userId: 'user-q', sessionId: 's', mode: 'create', size: 10, sha256: 'a'.repeat(64) };
  assert.ok((await service.createJob(base)).job);
  assert.ok((await service.createJob(base)).job);
  const before = store.jobs.size;
  assert.equal((await service.createJob(base)).error, 'TooManyJobs');
  assert.equal(store.jobs.size, before);
  assert.ok((await service.createJob({ ...base, userId: 'someone-else' })).job);
});

test('finalize queues a stale queued job again; the worker claim admits one delivery', async (t) => {
  let clock = Date.now();
  const store = jobStore(t);
  const storage = fakeStorage();
  const service = createImportJobService({ storage, now: () => clock });
  const created = await service.createJob({ userId: 'u', sessionId: 's', mode: 'create', size: payload.length, sha256: sha(payload) });
  const { jobId } = created.job;
  storage.objects.set(`imports/${jobId}.json`, payload);
  await service.finalizeJob(jobId, 'u');
  store.jobs.get(jobId).updatedAt = new Date(clock);
  await service.finalizeJob(jobId, 'u');
  assert.equal(storage.enqueued.length, 1, 'a fresh queued job is not queued twice');
  clock += 16 * 60_000;
  await service.finalizeJob(jobId, 'u');
  assert.equal(storage.enqueued.length, 2);
});

test('a failed enqueue rollback still answers and leaves the job recoverable', async (t) => {
  const store = jobStore(t);
  const storage = fakeStorage();
  const service = createImportJobService({ storage });
  const created = await service.createJob({ userId: 'u', sessionId: 's', mode: 'create', size: payload.length, sha256: sha(payload) });
  storage.objects.set(`imports/${created.job.jobId}.json`, payload);
  storage.failEnqueue = true;
  t.mock.method(ImportJob, 'updateOne', async () => { throw new Error('synthetic-db-outage'); });
  await assert.rejects(service.finalizeJob(created.job.jobId, 'u'), /synthetic-queue-outage/);
  assert.equal(store.jobs.get(created.job.jobId).status, 'queued');
});
