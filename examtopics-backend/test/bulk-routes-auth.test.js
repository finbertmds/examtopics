const test = require('node:test');
const assert = require('node:assert/strict');
const { randomBytes } = require('node:crypto');
const { IncomingMessage, ServerResponse } = require('node:http');
const { PassThrough } = require('node:stream');

process.env.NODE_ENV = 'test';
process.env.GOOGLE_CLIENT_ID = 'oauth-test-client';
process.env.GOOGLE_CLIENT_SECRET = randomBytes(32).toString('hex');

const app = require('../index');
const ImportJob = require('../models/ImportJob');
const Exam = require('../models/Exam');

function request(method, url, headers = {}) {
  return new Promise((resolve, reject) => {
    const socket = new PassThrough();
    socket.remoteAddress = '192.0.2.10';
    const req = new IncomingMessage(socket);
    req.method = method;
    req.url = url;
    req.headers = { 'content-length': '0', ...headers };
    req.push(null);
    req.complete = true;
    const res = new ServerResponse(req);
    res.end = (payload) => resolve({ status: res.statusCode, body: JSON.parse(payload) });
    app.handle(req, res, reject);
  });
}

test('bulk import and chunked export routes require a valid session token', async (t) => {
  t.mock.method(ImportJob, 'findOne', async () => assert.fail('must not read jobs without authentication'));
  t.mock.method(Exam, 'findOne', async () => assert.fail('must not read exams without authentication'));
  const jobId = '00000000-0000-4000-8000-000000000000';
  const routes = [
    ['POST', '/api/import-jobs'],
    ['POST', `/api/import-jobs/${jobId}/finalize`],
    ['GET', `/api/import-jobs/${jobId}`],
    ['POST', '/api/exams/fixture-exam/exports'],
    ['GET', '/api/exams/fixture-exam/exports/0123456789abcdef01234567.0'],
  ];
  for (const [method, url] of routes) {
    assert.equal((await request(method, url)).status, 401, `${method} ${url}`);
    assert.equal((await request(method, url, { authorization: 'Bearer forged.token.value' })).status, 403, `${method} ${url}`);
  }
});
