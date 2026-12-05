const { createHash } = require('node:crypto');

// S3 and SQS access for bulk imports. Clients are created lazily so the API
// starts without AWS configuration (Render, local development, tests); bulk
// routes then answer 503 instead.

let s3;
let sqs;

function config() {
  return {
    bucket: process.env.BULK_BUCKET || '',
    queueUrl: process.env.BULK_QUEUE_URL || '',
    region: process.env.AWS_REGION || process.env.AWS_DEFAULT_REGION || '',
  };
}

function isConfigured() {
  const { bucket, queueUrl, region } = config();
  return Boolean(bucket && queueUrl && region);
}

function s3Client() {
  if (!s3) {
    const { S3Client } = require('@aws-sdk/client-s3');
    s3 = new S3Client({ region: config().region });
  }
  return s3;
}

function sqsClient() {
  if (!sqs) {
    const { SQSClient } = require('@aws-sdk/client-sqs');
    sqs = new SQSClient({ region: config().region });
  }
  return sqs;
}

// Presigned POST: S3 itself rejects any upload whose length differs from the
// declared size or whose key or content type differ from the job's.
async function createUpload(key, size, expiresSeconds) {
  const { createPresignedPost } = require('@aws-sdk/s3-presigned-post');
  return createPresignedPost(s3Client(), {
    Bucket: config().bucket,
    Key: key,
    Conditions: [
      ['content-length-range', size, size],
      ['eq', '$Content-Type', 'application/json'],
    ],
    Fields: { 'Content-Type': 'application/json' },
    Expires: expiresSeconds,
  });
}

async function headUpload(key) {
  const { HeadObjectCommand } = require('@aws-sdk/client-s3');
  try {
    const head = await s3Client().send(new HeadObjectCommand({ Bucket: config().bucket, Key: key }));
    return { size: head.ContentLength, versionId: head.VersionId };
  } catch (error) {
    if (error?.name === 'NotFound' || error?.$metadata?.httpStatusCode === 404) return null;
    throw error;
  }
}

// Reads one pinned object version, refusing more than maxBytes, and returns
// its bytes with their SHA-256 (hex).
async function readUpload(key, versionId, maxBytes) {
  const { GetObjectCommand } = require('@aws-sdk/client-s3');
  const object = await s3Client().send(new GetObjectCommand({
    Bucket: config().bucket,
    Key: key,
    ...(versionId ? { VersionId: versionId } : {}),
  }));
  const chunks = [];
  let total = 0;
  for await (const chunk of object.Body) {
    total += chunk.length;
    if (total > maxBytes) {
      object.Body.destroy?.();
      return { tooLarge: true };
    }
    chunks.push(chunk);
  }
  const bytes = Buffer.concat(chunks, total);
  return { bytes, sha256: createHash('sha256').update(bytes).digest('hex') };
}

async function enqueue(jobId) {
  const { SendMessageCommand } = require('@aws-sdk/client-sqs');
  await sqsClient().send(new SendMessageCommand({
    QueueUrl: config().queueUrl,
    MessageBody: JSON.stringify({ jobId }),
  }));
}

module.exports = { isConfigured, createUpload, headUpload, readUpload, enqueue };
