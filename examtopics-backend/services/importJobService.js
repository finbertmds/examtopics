const { randomUUID } = require('node:crypto');
const ImportJob = require('../models/ImportJob');
const Exam = require('../models/Exam');
const examService = require('./examService');
const sessions = require('./authSessionService');
const defaultStorage = require('./bulkStorage');
const { EXAM_CODE_PATTERN, validateCreatePayload, validateUpdatePayload } = require('../utils/examPayload');

// Same byte cap as POST/PUT /api/exams (express.json limit 25mb).
const MAX_IMPORT_BYTES = 25 * 1024 * 1024;
const UPLOAD_EXPIRES_SECONDS = 15 * 60;
const JOB_RETENTION_MS = 7 * 24 * 60 * 60_000;
// Longer than the worker's Lambda timeout, so a live claim is never taken over.
const LEASE_MS = 5 * 60_000;
const MAX_ATTEMPTS = 3;
// Unfinished jobs per user: bounds storage, queue and worker use by one account.
const MAX_ACTIVE_JOBS_PER_USER = 2;
// A queued job whose message may have been lost (enqueue rollback failed, or
// the message reached the DLQ) is queued again by a later finalize.
const REQUEUE_AFTER_MS = 15 * 60_000;
const SHA256_PATTERN = /^[0-9a-f]{64}$/;
const JOB_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

// Failures the user can act on. Anything else is retried, then reported as IMPORT_FAILED.
const FAILURE_MESSAGES = {
  SESSION_REVOKED: 'Your session ended before the import ran. Sign in and import again.',
  UPLOAD_MISMATCH: 'The uploaded file does not match the declared size or checksum.',
  INVALID_JSON: 'The uploaded file is not valid JSON.',
  INVALID_PAYLOAD: 'The uploaded exam is invalid.',
  DUPLICATE_EXAM_CODE: 'Exam code already exists. Please use a different code or name.',
  EXAM_NOT_FOUND: 'Exam not found.',
  FORBIDDEN: 'You no longer own this exam.',
  IMPORT_FAILED: 'The import failed. Try again later.',
};

class JobFailure extends Error {
  constructor(code, detail) {
    super(code);
    this.code = code;
    this.detail = detail;
  }
}

const isJobId = (value) => typeof value === 'string' && JOB_ID_PATTERN.test(value);

function publicJob(job) {
  const body = { jobId: job._id, mode: job.mode, status: job.status };
  if (job.examCode) body.examCode = job.examCode;
  if (job.status === 'completed' && job.result) body.result = job.result;
  if (job.status === 'failed') {
    body.errorCode = job.errorCode;
    body.error = job.errorDetail || FAILURE_MESSAGES[job.errorCode] || FAILURE_MESSAGES.IMPORT_FAILED;
  }
  return body;
}

function createImportJobService({ storage = defaultStorage, now = () => Date.now() } = {}) {
  async function createJob({ userId, sessionId, mode, code, size, sha256 }) {
    if (!storage.isConfigured()) return { error: 'NotConfigured' };
    if (mode !== 'create' && mode !== 'update') return { error: 'Invalid', message: 'mode must be create or update' };
    if (!Number.isSafeInteger(size) || size < 2 || size > MAX_IMPORT_BYTES) {
      return { error: 'TooLarge', message: 'size must be between 2 bytes and 25 MB' };
    }
    if (typeof sha256 !== 'string' || !SHA256_PATTERN.test(sha256)) {
      return { error: 'Invalid', message: 'sha256 must be 64 lowercase hex characters' };
    }
    if (mode === 'update') {
      if (typeof code !== 'string' || !EXAM_CODE_PATTERN.test(code)) return { error: 'Invalid', message: 'Valid exam code required' };
      // Early feedback only; the worker checks ownership again inside its transaction.
      const exam = await Exam.findOne({ code }, { createdBy: 1 });
      if (!exam) return { error: 'ExamNotFound' };
      if (exam.createdBy?.toString() !== String(userId)) return { error: 'Forbidden' };
    } else if (code !== undefined) {
      return { error: 'Invalid', message: 'code is taken from the uploaded file for create' };
    }

    const active = await ImportJob.countDocuments({
      userId: String(userId),
      $or: [
        // An upload that was never finalized stops counting once its URL expires.
        { status: 'awaiting_upload', createdAt: { $gt: new Date(now() - UPLOAD_EXPIRES_SECONDS * 1000) } },
        { status: { $in: ['queued', 'running'] }, createdAt: { $gt: new Date(now() - 24 * 60 * 60_000) } },
      ],
    });
    if (active >= MAX_ACTIVE_JOBS_PER_USER) return { error: 'TooManyJobs' };

    const jobId = randomUUID();
    const objectKey = `imports/${jobId}.json`;
    const job = await ImportJob.create({
      _id: jobId,
      userId: String(userId),
      sessionId,
      mode,
      ...(mode === 'update' ? { examCode: code } : {}),
      objectKey,
      size,
      sha256,
      status: 'awaiting_upload',
      expiresAt: new Date(now() + JOB_RETENTION_MS),
    });
    const upload = await storage.createUpload(objectKey, size, UPLOAD_EXPIRES_SECONDS);
    return { job: publicJob(job), upload: { url: upload.url, fields: upload.fields } };
  }

  async function findOwnJob(jobId, userId) {
    if (!isJobId(jobId)) return null;
    return ImportJob.findOne({ _id: jobId, userId: String(userId) });
  }

  async function getJob(jobId, userId) {
    const job = await findOwnJob(jobId, userId);
    return job ? { job: publicJob(job) } : { error: 'NotFound' };
  }

  // Pins the uploaded object and queues the job once. Repeating finalize after
  // that returns the current status without queueing again.
  async function finalizeJob(jobId, userId) {
    if (!storage.isConfigured()) return { error: 'NotConfigured' };
    const job = await findOwnJob(jobId, userId);
    if (!job) return { error: 'NotFound' };
    if (job.status === 'queued' && job.updatedAt && now() - new Date(job.updatedAt).getTime() > REQUEUE_AFTER_MS) {
      // Duplicate messages are harmless: the worker claim admits one of them.
      const touched = await ImportJob.findOneAndUpdate(
        { _id: job._id, status: 'queued', updatedAt: job.updatedAt },
        { $set: { updatedAt: new Date(now()) } },
        { returnDocument: 'after', timestamps: false }
      );
      if (touched) await storage.enqueue(job._id);
      return { job: publicJob(touched || job) };
    }
    if (job.status !== 'awaiting_upload') return { job: publicJob(job) };

    const head = await storage.headUpload(job.objectKey);
    if (!head) return { error: 'NotUploaded' };
    if (head.size !== job.size) return { error: 'UploadMismatch' };

    const queued = await ImportJob.findOneAndUpdate(
      { _id: job._id, status: 'awaiting_upload' },
      { $set: { status: 'queued', ...(head.versionId ? { objectVersionId: head.versionId } : {}) } },
      { returnDocument: 'after' }
    );
    if (!queued) return { job: publicJob(await ImportJob.findById(job._id)) };

    try {
      await storage.enqueue(job._id);
    } catch (error) {
      // Not queued: let the client finalize again. If this rollback also fails,
      // the job stays queued and a finalize after REQUEUE_AFTER_MS queues it again.
      await ImportJob.updateOne({ _id: job._id, status: 'queued', attempts: 0 }, {
        $set: { status: 'awaiting_upload' },
        $unset: { objectVersionId: 1 },
      }).catch(() => {});
      throw error;
    }
    return { job: publicJob(queued) };
  }

  async function fail(job, claimToken, code, detail) {
    await ImportJob.updateOne({ _id: job._id, status: 'running', claimToken }, {
      $set: { status: 'failed', errorCode: code, ...(detail ? { errorDetail: detail } : {}) },
      $unset: { claimToken: 1, leaseUntil: 1 },
    });
  }

  async function loadPayload(job) {
    const object = await storage.readUpload(job.objectKey, job.objectVersionId, MAX_IMPORT_BYTES);
    if (object.tooLarge || object.bytes.length !== job.size || object.sha256 !== job.sha256) {
      throw new JobFailure('UPLOAD_MISMATCH');
    }
    try {
      return JSON.parse(object.bytes.toString('utf8'));
    } catch {
      throw new JobFailure('INVALID_JSON');
    }
  }

  async function applyImport(job, claimToken) {
    // Permission is checked now, not taken from the moment the job was created.
    const session = await sessions.findActive(job.sessionId, now());
    if (!session || String(session.userId) !== job.userId) throw new JobFailure('SESSION_REVOKED');

    const body = await loadPayload(job);
    let markedComplete = false;
    const finalize = async (dbSession, exam) => {
      const result = await ImportJob.updateOne({ _id: job._id, status: 'running', claimToken }, {
        $set: { status: 'completed', result: { examCode: exam.code, questionCount: exam.questionCount } },
        $unset: { claimToken: 1, leaseUntil: 1 },
      }, { session: dbSession });
      // Another worker took over the claim: abort so the domain write is not applied twice.
      if (result.matchedCount !== 1) throw new Error('Import job claim lost');
      markedComplete = true;
    };

    if (job.mode === 'create') {
      const payload = validateCreatePayload(body);
      if (payload.error) throw new JobFailure('INVALID_PAYLOAD', payload.error);
      try {
        await examService.createExamWithQuestions(payload.examData, payload.questions, job.userId, { finalize });
      } catch (error) {
        if (error.code === 'DUPLICATE_EXAM_CODE' || (error.code === 11000 && error.keyPattern?.code)) {
          throw new JobFailure('DUPLICATE_EXAM_CODE');
        }
        if (error.name === 'ValidationError' || error.name === 'CastError') throw new JobFailure('INVALID_PAYLOAD');
        throw error;
      }
    } else {
      const payload = validateUpdatePayload(body);
      if (payload.error) throw new JobFailure('INVALID_PAYLOAD', payload.error);
      let result;
      try {
        result = await examService.updateExamWithQuestions(job.examCode, payload.updateData, payload.questions,
          job.userId, { finalize });
      } catch (error) {
        if (error.name === 'ValidationError' || error.name === 'CastError') throw new JobFailure('INVALID_PAYLOAD');
        throw error;
      }
      if (result?.error === 'ExamNotFound') throw new JobFailure('EXAM_NOT_FOUND');
      if (result?.error === 'Forbidden') throw new JobFailure('FORBIDDEN');
    }
    if (!markedComplete) throw new Error('Import finished without recording completion');
  }

  // Processes one queue message. Returns normally when the message can be
  // deleted; throws when SQS should deliver it again.
  async function processJob(jobId) {
    if (!isJobId(jobId)) return { outcome: 'ignored' };
    const claimToken = randomUUID();
    const at = now();
    const job = await ImportJob.findOneAndUpdate(
      {
        _id: jobId,
        $or: [
          { status: 'queued' },
          { status: 'running', leaseUntil: { $lt: new Date(at) } },
        ],
      },
      { $set: { status: 'running', claimToken, leaseUntil: new Date(at + LEASE_MS) }, $inc: { attempts: 1 } },
      { returnDocument: 'after' }
    );
    if (!job) {
      const current = await ImportJob.findById(jobId, { status: 1 });
      // Another delivery holds a live claim: retry later in case it dies.
      if (current?.status === 'running') throw new Error('Import job is being processed');
      return { outcome: 'skipped' };
    }
    if (job.attempts > MAX_ATTEMPTS) {
      await fail(job, claimToken, 'IMPORT_FAILED');
      return { outcome: 'failed' };
    }

    try {
      await applyImport(job, claimToken);
      return { outcome: 'completed' };
    } catch (error) {
      if (error instanceof JobFailure) {
        await fail(job, claimToken, error.code, error.detail);
        return { outcome: 'failed' };
      }
      // Unknown outcome (network, timeout, transaction error). The transaction
      // either committed together with `completed`, or not at all; release the
      // claim so the redelivered message decides from the stored status.
      if (job.attempts >= MAX_ATTEMPTS) {
        // Last attempt: report failure instead of leaving the job for the DLQ.
        await fail(job, claimToken, 'IMPORT_FAILED').catch(() => {});
        return { outcome: 'failed' };
      }
      await ImportJob.updateOne({ _id: job._id, status: 'running', claimToken }, {
        $set: { status: 'queued' },
        $unset: { claimToken: 1, leaseUntil: 1 },
      }).catch(() => {});
      throw new Error('Import attempt failed');
    }
  }

  return { createJob, getJob, finalizeJob, processJob, MAX_IMPORT_BYTES };
}

module.exports = createImportJobService();
module.exports.createImportJobService = createImportJobService;
module.exports.FAILURE_MESSAGES = FAILURE_MESSAGES;
