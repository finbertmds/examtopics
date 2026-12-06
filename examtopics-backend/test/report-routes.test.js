const test = require('node:test');
const assert = require('node:assert/strict');
const { randomBytes } = require('node:crypto');
const { IncomingMessage, ServerResponse } = require('node:http');
const { PassThrough } = require('node:stream');
const { inspect } = require('node:util');
const mongoose = require('mongoose');

process.env.NODE_ENV = 'test';
process.env.FRONTEND_URL = 'https://stage.example.test';
process.env.GOOGLE_CLIENT_ID = 'oauth-test-client';
process.env.GOOGLE_CLIENT_SECRET = randomBytes(32).toString('hex');

const app = require('../index');
const { generateToken } = require('../services/authService');
const AuthSession = require('../models/AuthSession');
const Exam = require('../models/Exam');
const Question = require('../models/Question');
const QuestionReport = require('../models/QuestionReport');
const examService = require('../services/examService');
const reportService = require('../services/reportService');
const { mockRateLimitCounters } = require('./support/memoryCounters');

const owner = { _id: 'owner-user', email: 'owner@example.test', name: 'Owner' };
const reporter = { _id: 'reporter-user', email: 'reporter@example.test', name: 'Reporter' };
const examObjectId = new mongoose.Types.ObjectId();
const exam = { _id: examObjectId, code: 'saa-c03', createdBy: owner._id, isPublished: true };
const otherExam = { _id: new mongoose.Types.ObjectId(), code: 'other-exam', createdBy: owner._id, isPublished: true };

function bearer(t, user) {
  const session = { _id: randomBytes(32).toString('base64url'), userId: user._id, expiresAt: new Date(Date.now() + 60_000) };
  sessions.set(session._id, session);
  return generateToken(user, session);
}
const sessions = new Map();

function request({ method = 'GET', url, token, body }) {
  return new Promise((resolve, reject) => {
    const socket = new PassThrough();
    socket.remoteAddress = '192.0.2.10';
    const req = new IncomingMessage(socket);
    req.method = method;
    req.url = url;
    req.headers = { origin: 'https://stage.example.test' };
    if (token) req.headers.authorization = `Bearer ${token}`;
    if (body !== undefined) {
      req.headers['content-type'] = 'application/json';
      req.headers['content-length'] = String(Buffer.byteLength(body));
      req.push(body);
      req.push(null);
      req.complete = true;
    }
    const res = new ServerResponse(req);
    res.end = (payload) => resolve({ status: res.statusCode, body: payload ? JSON.parse(payload) : null, headers: res.getHeaders() });
    app.handle(req, res, reject);
  });
}

const matches = (doc, filter) => Object.entries(filter).every(([key, value]) => String(doc[key]) === String(value));

// In-memory QuestionReport collection with the open-report uniqueness rule.
function reportStore(t) {
  const docs = [];
  t.mock.method(QuestionReport, 'exists', async (filter) => (docs.some((d) => matches(d, filter)) ? { _id: 'x' } : null));
  t.mock.method(QuestionReport, 'countDocuments', async (filter) => docs.filter((d) => matches(d, filter)).length);
  t.mock.method(QuestionReport, 'findOneAndUpdate', async (filter, update, options = {}) => {
    let doc = docs.find((d) => matches(d, filter));
    if (!doc && !options.upsert) return null;
    if (!doc) {
      doc = { ...filter, _id: new mongoose.Types.ObjectId(), comment: '', createdAt: new Date(), updatedAt: new Date() };
      docs.push(doc);
    }
    Object.assign(doc, update.$set, { updatedAt: new Date() });
    return { ...doc };
  });
  t.mock.method(QuestionReport, 'find', (filter) => {
    let result = docs.filter((d) => matches(d, filter));
    const chain = {
      sort: () => chain,
      skip: (n) => { result = result.slice(n); return chain; },
      limit: (n) => { result = result.slice(0, n); return chain; },
      lean: async () => result.map((d) => ({ ...d })),
    };
    return chain;
  });
  return docs;
}

function fixtures(t, { visible = true, questionExists = true } = {}) {
  sessions.clear();
  t.mock.method(AuthSession, 'findOne', async ({ _id }) => sessions.get(_id) ?? null);
  t.mock.method(examService, 'getExamByCode', async (code) => (visible && code === exam.code ? exam : null));
  t.mock.method(Exam, 'findOne', async ({ code, createdBy }) => (
    [exam, otherExam].find((e) => e.code === code && (createdBy === undefined || String(createdBy) === String(e.createdBy))) ?? null
  ));
  mockRateLimitCounters(t);
  t.mock.method(Question, 'exists', async (filter) => (
    questionExists && String(filter.examId) === String(examObjectId) && filter.topic_number === 1 && filter.question_number === 2
      ? { _id: 'q' } : null
  ));
  return reportStore(t);
}

const report = (extra = {}) => JSON.stringify({ examId: 'saa-c03', topicNumber: 1, questionNumber: 2, reason: 'Wrong answer', comment: 'B is correct', ...extra });

test('submitting a report requires a signed-in user', async (t) => {
  const docs = fixtures(t);
  const response = await request({ method: 'POST', url: '/report', body: report() });
  assert.equal(response.status, 401);
  assert.equal(docs.length, 0);
});

test('invalid fields are rejected before any lookup', async (t) => {
  const docs = fixtures(t);
  for (const body of [
    report({ topicNumber: 0 }),
    report({ questionNumber: '2' }),
    report({ examId: '..' }),
    report({ reason: '' }),
    report({ reason: 'r'.repeat(101) }),
    report({ comment: 'c'.repeat(1001) }),
  ]) {
    // A fresh user per request keeps the per-user limiter out of the way.
    const token = bearer(t, { ...reporter, _id: `validation-${randomBytes(4).toString('hex')}` });
    assert.equal((await request({ method: 'POST', url: '/report', token, body })).status, 400);
  }
  assert.equal(docs.length, 0);
});

test('an exam the reporter cannot see or a missing question answers 404', async (t) => {
  let docs = fixtures(t, { visible: false });
  const token = bearer(t, reporter);
  assert.equal((await request({ method: 'POST', url: '/report', token, body: report() })).status, 404);
  t.mock.restoreAll();
  docs = fixtures(t, { questionExists: false });
  const again = bearer(t, reporter);
  assert.equal((await request({ method: 'POST', url: '/report', token: again, body: report() })).status, 404);
  assert.equal(docs.length, 0);
});

test('a repeated report updates the open one instead of adding another', async (t) => {
  const docs = fixtures(t);
  const token = bearer(t, reporter);
  const first = await request({ method: 'POST', url: '/report', token, body: report() });
  assert.equal(first.status, 200);
  assert.equal(first.body.success, true);
  assert.equal((await request({ method: 'POST', url: '/report', token, body: report({ reason: 'Typo' }) })).status, 200);
  assert.equal(docs.length, 1);
  assert.equal(docs[0].reason, 'Typo');
  assert.equal(docs[0].userId, reporter._id);
  assert.equal(String(docs[0].examId), String(examObjectId));
  // Open reports expire too, so stale ones cannot hold the quota forever.
  assert.ok(docs[0].expiresAt.getTime() > Date.now() + reportService.OPEN_RETENTION_MS - 60_000);
});

test('report attempts are limited per user, before the body is parsed', async (t) => {
  const docs = fixtures(t);
  const token = bearer(t, reporter);
  for (let i = 0; i < 5; i += 1) {
    assert.equal((await request({ method: 'POST', url: '/report', token, body: report({ reason: `r${i}` }) })).status, 200);
  }
  const limited = await request({ method: 'POST', url: '/report', token, body: report() });
  assert.equal(limited.status, 429);
  assert.match(String(limited.headers['retry-after']), /^\d+$/);
  // Another user keeps their own allowance.
  assert.equal((await request({ method: 'POST', url: '/report', token: bearer(t, owner), body: report() })).status, 200);
  assert.equal(docs.length, 2);
});

test('the report limiter fails closed when its counter is unavailable', async (t) => {
  const docs = fixtures(t);
  t.mock.method(console, 'error', () => {});
  const RateLimitCounter = require('../models/RateLimitCounter');
  t.mock.method(RateLimitCounter, 'findOneAndUpdate', async () => { throw new Error('synthetic-outage'); });
  const response = await request({ method: 'POST', url: '/report', token: bearer(t, reporter), body: report() });
  assert.equal(response.status, 503);
  assert.equal(docs.length, 0);
});

test('a user cannot hold more open reports than the cap', async (t) => {
  const docs = fixtures(t);
  for (let i = 0; i < reportService.MAX_OPEN_REPORTS_PER_USER; i += 1) {
    docs.push({ _id: new mongoose.Types.ObjectId(), examId: examObjectId, topicNumber: 9, questionNumber: i + 100, userId: reporter._id, status: 'open' });
  }
  const token = bearer(t, reporter);
  const limited = await request({ method: 'POST', url: '/report', token, body: report() });
  assert.equal(limited.status, 429);
  assert.equal(docs.length, reportService.MAX_OPEN_REPORTS_PER_USER);
});

test('only the exam owner lists reports, and other reporters stay anonymous', async (t) => {
  const docs = fixtures(t);
  await request({ method: 'POST', url: '/report', token: bearer(t, reporter), body: report() });
  await request({ method: 'POST', url: '/report', token: bearer(t, owner), body: report({ reason: 'Own note' }) });
  assert.equal(docs.length, 2);

  assert.equal((await request({ url: '/api/exams/saa-c03/reports' })).status, 401);
  // A non-owner gets the same 404 as for a missing code, so private exam codes
  // cannot be probed.
  const notOwner = await request({ url: '/api/exams/saa-c03/reports', token: bearer(t, reporter) });
  const missing = await request({ url: '/api/exams/missing/reports', token: bearer(t, owner) });
  assert.equal(notOwner.status, 404);
  assert.deepEqual(notOwner.body, missing.body);
  for (const query of ['status=open&status=resolved', 'page=1&page=2', 'page=0', 'limit=abc']) {
    assert.equal((await request({ url: `/api/exams/saa-c03/reports?${query}`, token: bearer(t, owner) })).status, 400, query);
  }
  // Express 5's simple query parser keeps bracket keys literal: no operator
  // object reaches the filter, and status falls back to "open".
  const bracket = await request({ url: '/api/exams/saa-c03/reports?status[$ne]=x', token: bearer(t, owner) });
  assert.equal(bracket.status, 200);
  assert.equal((await request({ url: '/api/exams/saa-c03/reports?status=all', token: bearer(t, owner) })).status, 400);
  assert.equal((await request({ url: '/api/exams/saa-c03/reports?limit=101', token: bearer(t, owner) })).status, 400);

  const listed = await request({ url: '/api/exams/saa-c03/reports', token: bearer(t, owner) });
  assert.equal(listed.status, 200);
  assert.equal(listed.headers['cache-control'], 'no-store');
  assert.equal(listed.body.reports.length, 2);
  assert.deepEqual(listed.body.pagination, { page: 1, limit: 50, total: 2, totalPages: 1 });
  assert.deepEqual(listed.body.reports.map((r) => r.reportedByOwner).sort(), [false, true]);
  const serialized = JSON.stringify(listed.body);
  assert.doesNotMatch(serialized, /reporter-user|reporter@example\.test|userId|email/);
});

test('the owner resolves an open report, which then expires after the retention period', async (t) => {
  const docs = fixtures(t);
  await request({ method: 'POST', url: '/report', token: bearer(t, reporter), body: report() });
  const id = docs[0]._id.toString();
  const url = `/api/exams/saa-c03/reports/${id}`;
  const resolved = JSON.stringify({ status: 'resolved' });

  assert.equal((await request({ method: 'PUT', url, token: bearer(t, reporter), body: resolved })).status, 404);
  // A report of one exam cannot be resolved through another exam's URL.
  assert.equal((await request({ method: 'PUT', url: `/api/exams/other-exam/reports/${id}`, token: bearer(t, owner), body: resolved })).status, 404);
  assert.equal(docs[0].status, 'open');
  assert.equal((await request({ method: 'PUT', url, token: bearer(t, owner), body: JSON.stringify({ status: 'open' }) })).status, 400);
  assert.equal((await request({ method: 'PUT', url: '/api/exams/saa-c03/reports/not-an-id', token: bearer(t, owner), body: resolved })).status, 404);

  const before = Date.now();
  const done = await request({ method: 'PUT', url, token: bearer(t, owner), body: resolved });
  assert.equal(done.status, 200);
  assert.equal(done.body.report.status, 'resolved');
  assert.equal(docs[0].status, 'resolved');
  assert.ok(docs[0].expiresAt.getTime() >= before + reportService.RESOLVED_RETENTION_MS);
  // Already resolved: nothing left to update.
  assert.equal((await request({ method: 'PUT', url, token: bearer(t, owner), body: resolved })).status, 404);

  const open = await request({ url: '/api/exams/saa-c03/reports', token: bearer(t, owner) });
  assert.equal(open.body.reports.length, 0);
  const closed = await request({ url: '/api/exams/saa-c03/reports?status=resolved', token: bearer(t, owner) });
  assert.equal(closed.body.reports.length, 1);
});

test('a storage failure is redacted', async (t) => {
  fixtures(t);
  const logs = [];
  t.mock.method(console, 'error', (...args) => logs.push(args));
  t.mock.method(QuestionReport, 'findOneAndUpdate', async () => { throw new Error('synthetic-private-driver-detail'); });
  const response = await request({ method: 'POST', url: '/report', token: bearer(t, reporter), body: report({ comment: 'private-report-text' }) });
  assert.equal(response.status, 500);
  assert.doesNotMatch(inspect([response.body, logs]), /synthetic-private-driver-detail|private-report-text/);
  assert.deepEqual(logs.map(([entry]) => JSON.parse(entry).event), ['report.write_failed']);
});

test('deleting an exam deletes its reports in the same transaction', async (t) => {
  const session = { id: 'fixture-session' };
  const calls = [];
  t.mock.method(Exam, 'findOne', async () => exam);
  t.mock.method(Exam.db, 'transaction', async (work) => work(session));
  t.mock.method(Exam, 'findOneAndDelete', async (_filter, options) => { calls.push(['exam', options.session]); return exam; });
  t.mock.method(Question, 'deleteMany', async (_filter, options) => { calls.push(['questions', options.session]); });
  t.mock.method(QuestionReport, 'deleteMany', async (filter, options) => {
    calls.push(['reports', options.session, String(filter.examId)]);
  });
  const result = await examService.deleteExam('saa-c03', owner._id);
  assert.equal(result.exam, exam);
  assert.deepEqual(calls, [['exam', session], ['questions', session], ['reports', session, String(examObjectId)]]);
});

test('my exams carry the number of open reports per exam', async (t) => {
  fixtures(t);
  const ownExams = [
    { _id: examObjectId, code: 'saa-c03', createdBy: owner._id, toJSON() { return { _id: examObjectId, code: 'saa-c03' }; } },
    { _id: otherExam._id, code: 'other-exam', createdBy: owner._id },
  ];
  t.mock.method(examService, 'getMyExams', async (userId) => (userId === owner._id ? ownExams : []));
  let pipeline;
  t.mock.method(QuestionReport, 'aggregate', async (stages) => {
    pipeline = stages;
    return [{ _id: examObjectId, count: 3 }];
  });

  assert.equal((await request({ url: '/api/exams/me/created' })).status, 401);
  const response = await request({ url: '/api/exams/me/created', token: bearer(t, owner) });
  assert.equal(response.status, 200);
  assert.deepEqual(response.body.exams.map((e) => [e.code, e.openReportCount]), [['saa-c03', 3], ['other-exam', 0]]);
  // Counts only open reports, and only for the caller's own exams.
  assert.equal(pipeline[0].$match.status, 'open');
  assert.deepEqual(pipeline[0].$match.examId.$in.map(String), [String(examObjectId), String(otherExam._id)]);

  // No exams: no aggregation at all.
  t.mock.method(QuestionReport, 'aggregate', async () => assert.fail('No query without exams'));
  const empty = await request({ url: '/api/exams/me/created', token: bearer(t, reporter) });
  assert.deepEqual(empty.body.exams, []);
});

test('the report summary counts open reports across the caller\'s own exams only', async (t) => {
  fixtures(t);
  let distinctFilter;
  t.mock.method(Exam, 'distinct', async (field, filter) => {
    distinctFilter = filter;
    return filter.createdBy === owner._id ? [examObjectId, otherExam._id] : [];
  });
  const counted = [];
  t.mock.method(QuestionReport, 'countDocuments', async (filter) => {
    counted.push(filter);
    return 4;
  });

  assert.equal((await request({ url: '/api/exams/me/report-summary' })).status, 401);
  const summary = await request({ url: '/api/exams/me/report-summary', token: bearer(t, owner) });
  assert.equal(summary.status, 200);
  assert.equal(summary.headers['cache-control'], 'no-store');
  assert.deepEqual(summary.body, { success: true, openReportCount: 4 });
  assert.equal(distinctFilter.createdBy, owner._id);
  assert.equal(counted[0].status, 'open');
  assert.deepEqual(counted[0].examId.$in.map(String), [String(examObjectId), String(otherExam._id)]);

  // A user without exams gets zero without a report query.
  const none = await request({ url: '/api/exams/me/report-summary', token: bearer(t, reporter) });
  assert.deepEqual(none.body, { success: true, openReportCount: 0 });
  assert.equal(counted.length, 1);

  t.mock.method(console, 'error', () => {});
  t.mock.method(Exam, 'distinct', async () => { throw new Error('synthetic-private-driver-detail'); });
  const failed = await request({ url: '/api/exams/me/report-summary', token: bearer(t, owner) });
  assert.equal(failed.status, 500);
  assert.doesNotMatch(JSON.stringify(failed.body), /synthetic-private/);
});
