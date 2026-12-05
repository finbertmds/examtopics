// Large exam imports and exports that fit the serverless backend's limits.
//
// - Imports above BULK_IMPORT_THRESHOLD_BYTES upload the JSON body to private
//   storage through a presigned POST and wait for the queued import job. A
//   backend without bulk storage (503) still accepts the direct request.
// - Exports are read in parts of one consistent snapshot and joined into the
//   same pretty-printed JSON array as GET /api/exams/:code/export.

import { apiRequest } from '../utils/apiClient';

// Lambda accepts at most 6 MB per buffered request, including the event envelope.
export const BULK_IMPORT_THRESHOLD_BYTES = 4 * 1024 * 1024;
const MAX_IMPORT_BYTES = 25 * 1024 * 1024;
const POLL_INTERVAL_MS = 2000;
const POLL_TIMEOUT_MS = 10 * 60 * 1000;
const EXPORT_ATTEMPTS = 3;

type Sleep = (ms: number) => Promise<void>;
const defaultSleep: Sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

interface ImportJobStatus {
  jobId: string;
  status: 'awaiting_upload' | 'queued' | 'running' | 'completed' | 'failed';
  result?: { examCode: string; questionCount: number };
  error?: string;
}

class BulkUnavailableError extends Error {}

async function readJson(response: Response): Promise<any> {
  return response.json().catch(() => ({}));
}

async function apiJson(path: string, token: string, init: RequestInit = {}, fallback = 'Request failed'): Promise<any> {
  const response = await apiRequest(`/api${path}`, { ...init, token });
  const data = await readJson(response);
  // Only starting a job may fall back to the direct request: once a job exists,
  // a 503 (e.g. database briefly unavailable) must not send the import twice.
  if (response.status === 503 && path === '/import-jobs' && init.method === 'POST') throw new BulkUnavailableError();
  if (!response.ok || data?.success === false) throw new Error(data?.error || data?.message || fallback);
  return data;
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', bytes as BufferSource);
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

async function uploadToStorage(upload: { url: string; fields: Record<string, string> }, bytes: Uint8Array) {
  // Storage URL comes from the backend; it must never receive the bearer token.
  if (!/^https:\/\//.test(upload.url)) throw new Error('Invalid upload URL');
  const form = new FormData();
  for (const [name, value] of Object.entries(upload.fields)) form.append(name, value);
  form.append('file', new Blob([bytes as BlobPart], { type: 'application/json' }));
  const response = await fetch(upload.url, { method: 'POST', body: form, credentials: 'omit' });
  if (!response.ok) throw new Error('Failed to upload exam file');
}

async function waitForJob(jobId: string, token: string, sleep: Sleep): Promise<ImportJobStatus> {
  const deadline = Date.now() + POLL_TIMEOUT_MS;
  for (;;) {
    const job: ImportJobStatus = await apiJson(`/import-jobs/${encodeURIComponent(jobId)}`, token, {}, 'Failed to read import status');
    if (job.status === 'completed') return job;
    if (job.status === 'failed') throw new Error(job.error || 'The import failed');
    if (Date.now() > deadline) throw new Error('The import is still running. Check the exam list later.');
    await sleep(POLL_INTERVAL_MS);
  }
}

async function bulkImport(mode: 'create' | 'update', body: string, token: string, code: string | undefined, sleep: Sleep) {
  const bytes = new TextEncoder().encode(body);
  if (bytes.length > MAX_IMPORT_BYTES) throw new Error('Request body too large');
  const created = await apiJson('/import-jobs', token, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ mode, ...(code ? { code } : {}), size: bytes.length, sha256: await sha256Hex(bytes) }),
  }, 'Failed to start import');
  await uploadToStorage(created.upload, bytes);
  await apiJson(`/import-jobs/${encodeURIComponent(created.jobId)}/finalize`, token, { method: 'POST' }, 'Failed to start import');
  return waitForJob(created.jobId, token, sleep);
}

// Sends a create/update body directly when it is small or when the backend has
// no bulk storage; otherwise runs a bulk import job. Returns the completed
// job, or null when the caller should send the direct request.
export async function importIfLarge(
  mode: 'create' | 'update',
  body: string,
  token: string,
  code?: string,
  sleep: Sleep = defaultSleep,
): Promise<ImportJobStatus | null> {
  if (new TextEncoder().encode(body).length <= BULK_IMPORT_THRESHOLD_BYTES) return null;
  try {
    return await bulkImport(mode, body, token, code, sleep);
  } catch (error) {
    if (error instanceof BulkUnavailableError) return null;
    throw error;
  }
}

async function exportOnce(code: string, token: string): Promise<unknown[] | 'changed'> {
  const path = `/exams/${encodeURIComponent(code)}/exports`;
  const started = await apiRequest(`/api${path}`, { method: 'POST', token });
  const snapshotBody = await readJson(started);
  if (started.status === 409) return 'changed';
  if (!started.ok) throw new Error(snapshotBody.error || 'Failed to download exam');

  const questions: unknown[] = [];
  let start: number | null = 0;
  while (start !== null) {
    const response = await apiRequest(`/api${path}/${encodeURIComponent(snapshotBody.snapshot)}?start=${start}`, { token });
    const part = await readJson(response);
    if (response.status === 409) return 'changed';
    if (!response.ok || !Array.isArray(part.questions)) throw new Error(part.error || 'Failed to download exam');
    questions.push(...part.questions);
    const next: unknown = part.nextStart;
    if (next !== null && (typeof next !== 'number' || next <= start)) throw new Error('Invalid export part');
    start = next as number | null;
  }
  if (questions.length !== snapshotBody.total) return 'changed';
  return questions;
}

// Never mixes revisions: if the exam changes during the download, the parts
// read so far are discarded and a new snapshot is started.
export async function downloadExamInParts(code: string, token: string): Promise<Blob> {
  for (let attempt = 0; attempt < EXPORT_ATTEMPTS; attempt++) {
    const result = await exportOnce(code, token);
    if (result !== 'changed') {
      return new Blob([JSON.stringify(result, null, 2)], { type: 'application/json; charset=utf-8' });
    }
  }
  throw new Error('Exam changed during export. Try again.');
}
