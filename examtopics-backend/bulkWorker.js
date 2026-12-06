const connectDB = require('./config/database');
const { loadRuntimeSecrets } = require('./config/runtimeSecrets');
const { logFailure } = require('./utils/requestFailure');

const mongoOptions = {
  maxPoolSize: 2,
  minPoolSize: 0,
  maxIdleTimeMS: 60_000,
  serverSelectionTimeoutMS: 5_000,
};

function jobIdFrom(record) {
  try {
    const body = JSON.parse(record.body);
    return typeof body?.jobId === 'string' ? body.jobId : null;
  } catch {
    return null;
  }
}

// SQS event source with ReportBatchItemFailures: only failed messages return
// to the queue. Malformed messages are dropped; they carry no job to retry.
async function handler(event, context) {
  if (context) context.callbackWaitsForEmptyEventLoop = false;
  const batchItemFailures = [];
  let importJobs;
  try {
    // Secrets first: the job service requires auth modules that read them.
    await loadRuntimeSecrets();
    importJobs = require('./services/importJobService');
    await connectDB(mongoOptions);
  } catch {
    return { batchItemFailures: (event.Records ?? []).map((record) => ({ itemIdentifier: record.messageId })) };
  }

  for (const record of event.Records ?? []) {
    const jobId = jobIdFrom(record);
    if (!jobId) {
      logFailure('bulk.worker_message_invalid', record.messageId);
      continue;
    }
    try {
      await importJobs.processJob(jobId);
    } catch {
      logFailure('bulk.worker_attempt_failed', record.messageId);
      batchItemFailures.push({ itemIdentifier: record.messageId });
    }
  }
  return { batchItemFailures };
}

module.exports = { handler };
