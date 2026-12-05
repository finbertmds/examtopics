import { afterEach, expect, test, vi } from 'vitest';
import { BULK_IMPORT_THRESHOLD_BYTES, downloadExamInParts, importIfLarge } from './examTransfer';
import { examApi } from './examApi';

type Route = (url: string, init: RequestInit) => { status: number; body?: unknown } | undefined;

function stubRoutes(route: Route) {
  const fetch = vi.fn(async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const reply = route(String(input), init) ?? { status: 404, body: { success: false, error: 'Endpoint not found' } };
    return new Response(reply.body === undefined ? null : JSON.stringify(reply.body), {
      status: reply.status,
      headers: { 'Content-Type': 'application/json' },
    });
  });
  vi.stubGlobal('fetch', fetch);
  return fetch;
}

afterEach(() => vi.unstubAllGlobals());

const noSleep = async () => {};
const largeBody = JSON.stringify({ name: 'N', questions: ['x'.repeat(BULK_IMPORT_THRESHOLD_BYTES)] });

test('small bodies keep the direct request', async () => {
  const fetch = stubRoutes(() => undefined);
  await expect(importIfLarge('create', JSON.stringify({ name: 'N' }), 'token')).resolves.toBeNull();
  expect(fetch).not.toHaveBeenCalled();
});

test('large bodies upload to storage without the bearer token and wait for the job', async () => {
  let polls = 0;
  const fetch = stubRoutes((url, init) => {
    if (url.endsWith('/api/import-jobs') && init.method === 'POST') {
      const request = JSON.parse(String(init.body));
      expect(request).toMatchObject({ mode: 'update', code: 'aws', size: new TextEncoder().encode(largeBody).length });
      expect(request.sha256).toMatch(/^[0-9a-f]{64}$/);
      return { status: 201, body: { success: true, jobId: 'job-1', status: 'awaiting_upload', upload: { url: 'https://bucket.example.test/', fields: { key: 'imports/job-1.json' } } } };
    }
    if (url === 'https://bucket.example.test/') return { status: 204 };
    if (url.endsWith('/api/import-jobs/job-1/finalize')) return { status: 202, body: { success: true, jobId: 'job-1', status: 'queued' } };
    if (url.endsWith('/api/import-jobs/job-1')) {
      polls += 1;
      return { status: 200, body: polls < 2
        ? { success: true, jobId: 'job-1', status: 'running' }
        : { success: true, jobId: 'job-1', status: 'completed', result: { examCode: 'aws', questionCount: 1 } } };
    }
    return undefined;
  });
  const job = await importIfLarge('update', largeBody, 'token', 'aws', noSleep);
  expect(job?.result).toEqual({ examCode: 'aws', questionCount: 1 });
  const storageCall = fetch.mock.calls.find(([url]) => String(url) === 'https://bucket.example.test/')!;
  expect(new Headers(storageCall[1]!.headers).get('Authorization')).toBeNull();
  expect(storageCall[1]!.credentials).toBe('omit');
  expect(storageCall[1]!.body).toBeInstanceOf(FormData);
});

test('a failed import job surfaces the server message', async () => {
  stubRoutes((url, init) => {
    if (url.endsWith('/api/import-jobs') && init.method === 'POST') {
      return { status: 201, body: { success: true, jobId: 'j', upload: { url: 'https://bucket.example.test/', fields: {} } } };
    }
    if (url === 'https://bucket.example.test/') return { status: 204 };
    if (url.endsWith('/finalize')) return { status: 202, body: { success: true, status: 'queued' } };
    if (url.endsWith('/api/import-jobs/j')) {
      return { status: 200, body: { success: true, status: 'failed', error: 'Exam code already exists. Please use a different code or name.' } };
    }
    return undefined;
  });
  await expect(importIfLarge('create', largeBody, 'token', undefined, noSleep)).rejects.toThrow('Exam code already exists');
});

test('a backend without bulk storage falls back to the direct request', async () => {
  stubRoutes((url) => (url.endsWith('/api/import-jobs')
    ? { status: 503, body: { success: false, error: 'Bulk import is not available on this server' } }
    : undefined));
  await expect(importIfLarge('create', largeBody, 'token', undefined, noSleep)).resolves.toBeNull();
});

test('createExam returns the imported exam after a bulk job', async () => {
  stubRoutes((url, init) => {
    if (url.endsWith('/api/import-jobs') && init.method === 'POST') {
      return { status: 201, body: { success: true, jobId: 'j', upload: { url: 'https://bucket.example.test/', fields: {} } } };
    }
    if (url === 'https://bucket.example.test/') return { status: 204 };
    if (url.endsWith('/finalize')) return { status: 202, body: { success: true, status: 'queued' } };
    if (url.endsWith('/api/import-jobs/j')) return { status: 200, body: { success: true, status: 'completed', result: { examCode: 'big', questionCount: 1 } } };
    if (url.endsWith('/api/exams/big')) return { status: 200, body: { success: true, exam: { code: 'big' } } };
    return undefined;
  });
  await expect(examApi.createExam(JSON.parse(largeBody), 'token')).resolves.toEqual({ success: true, exam: { code: 'big' } });
});

const questions = Array.from({ length: 5 }, (_, i) => ({ topic_number: 1, question_number: i + 1, answers: { A: 'a' } }));

test('export parts are joined into the same pretty-printed array as the single-request export', async () => {
  const fetch = stubRoutes((url, init) => {
    if (url.endsWith('/api/exams/a%20b/exports') && init.method === 'POST') {
      return { status: 201, body: { success: true, snapshot: 's.1', total: 5 } };
    }
    if (url.endsWith('/exports/s.1?start=0')) return { status: 200, body: { success: true, questions: questions.slice(0, 3), nextStart: 3 } };
    if (url.endsWith('/exports/s.1?start=3')) return { status: 200, body: { success: true, questions: questions.slice(3), nextStart: null } };
    return undefined;
  });
  const blob = await downloadExamInParts('a b', 'token');
  expect(await blob.text()).toBe(JSON.stringify(questions, null, 2));
  expect(fetch).toHaveBeenCalledTimes(3);
});

test('an exam changed during export restarts from a new snapshot instead of mixing revisions', async () => {
  let snapshots = 0;
  stubRoutes((url, init) => {
    if (url.endsWith('/exports') && init.method === 'POST') {
      snapshots += 1;
      return { status: 201, body: { success: true, snapshot: `s.${snapshots}`, total: 5 } };
    }
    if (url.endsWith('/exports/s.1?start=0')) return { status: 200, body: { success: true, questions: questions.slice(0, 3), nextStart: 3 } };
    if (url.endsWith('/exports/s.1?start=3')) return { status: 409, body: { success: false, error: 'Exam changed during export.' } };
    if (url.endsWith('/exports/s.2?start=0')) return { status: 200, body: { success: true, questions, nextStart: null } };
    return undefined;
  });
  const blob = await downloadExamInParts('aws', 'token');
  expect(JSON.parse(await blob.text())).toEqual(questions);
  expect(snapshots).toBe(2);
});

test('an export keeps failing on repeated changes and reports it', async () => {
  stubRoutes((url, init) => (url.endsWith('/exports') && init.method === 'POST'
    ? { status: 409, body: { success: false, error: 'changed' } }
    : undefined));
  await expect(downloadExamInParts('aws', 'token')).rejects.toThrow('Exam changed during export');
});

test('a 503 after the job was queued is an error, never a second direct import', async () => {
  for (const failing of ['/finalize', '/api/import-jobs/j']) {
    const fetch = stubRoutes((url, init) => {
      if (url.endsWith('/api/import-jobs') && init.method === 'POST') {
        return { status: 201, body: { success: true, jobId: 'j', upload: { url: 'https://bucket.example.test/', fields: {} } } };
      }
      if (url === 'https://bucket.example.test/') return { status: 204 };
      if (url.endsWith(failing)) return { status: 503, body: { success: false, error: 'Service temporarily unavailable' } };
      if (url.endsWith('/finalize')) return { status: 202, body: { success: true, status: 'queued' } };
      return undefined;
    });
    await expect(examApi.createExam(JSON.parse(largeBody), 'token')).rejects.toThrow('Service temporarily unavailable');
    expect(fetch.mock.calls.some(([url]) => /\/api\/exams$/.test(String(url)))).toBe(false);
  }
});
