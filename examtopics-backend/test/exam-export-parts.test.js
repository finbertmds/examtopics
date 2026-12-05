const test = require('node:test');
const assert = require('node:assert/strict');
const { Types } = require('mongoose');
const Exam = require('../models/Exam');
const Question = require('../models/Question');
const controller = require('../controllers/examController');

function fixture(t, count, textSize = 10) {
  const state = {
    exam: { _id: new Types.ObjectId(), code: 'fixture-exam', createdBy: 'owner', questionMutationVersion: 3 },
    questions: Array.from({ length: count }, (_, i) => ({
      topic_number: 1, question_number: i + 1, question_text: 'q'.repeat(textSize), answers: { A: 'a' },
    })),
    onSecondRead: null,
  };
  let reads = 0;
  t.mock.method(Exam, 'findOne', async () => {
    reads += 1;
    if (reads === 2 && state.onSecondRead) state.onSecondRead();
    return state.exam ? { ...state.exam } : null;
  });
  t.mock.method(Question, 'countDocuments', async () => state.questions.length);
  t.mock.method(Question, 'find', () => {
    let skip = 0;
    return {
      sort() { return this; },
      skip(value) { skip = value; return this; },
      limit(value) { return Promise.resolve(state.questions.slice(skip, skip + value)); },
    };
  });
  return state;
}

async function call(method, params, query = {}, userId = 'owner') {
  const response = {
    statusCode: 200,
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; },
  };
  await controller[method]({ params, query, user: userId ? { userId } : undefined }, response, (error) => { throw error; });
  return response;
}

const snapshotFor = (state) => `${state.exam._id}.${state.exam.questionMutationVersion}`;

test('an owner starts an export snapshot bound to the exam ObjectId and version', async (t) => {
  const state = fixture(t, 3);
  const result = await call('createExportSnapshot', { code: 'fixture-exam' });
  assert.equal(result.statusCode, 201);
  assert.equal(result.body.snapshot, snapshotFor(state));
  assert.equal(result.body.total, 3);
  assert.equal(result.body.filename, 'fixture-exam.json');
});

test('parts reproduce the existing export mapping and order across several requests', async (t) => {
  const state = fixture(t, 1203);
  const snapshot = snapshotFor(state);
  const collected = [];
  let start = '0';
  let parts = 0;
  while (start !== null) {
    t.mock.restoreAll();
    fixture(t, 1203).exam = state.exam;
    const result = await call('getExportPart', { code: 'fixture-exam', snapshot }, { start });
    assert.equal(result.statusCode, 200);
    collected.push(...result.body.questions);
    start = result.body.nextStart === null ? null : String(result.body.nextStart);
    parts += 1;
  }
  assert.equal(parts, 3);
  assert.equal(collected.length, 1203);
  assert.deepEqual(Object.keys(collected[0]), ['topic_number', 'question_number', 'title', 'answers', 'suggested_answer',
    'answer', 'link', 'multiple_choice', 'question_text', 'answer_images', 'question_images']);
  assert.deepEqual(collected.map((q) => q.question_number), Array.from({ length: 1203 }, (_, i) => i + 1));
});

test('a part stays under the response byte budget', async (t) => {
  const state = fixture(t, 20, 400_000);
  const result = await call('getExportPart', { code: 'fixture-exam', snapshot: snapshotFor(state) }, {});
  assert.equal(result.statusCode, 200);
  assert.ok(result.body.questions.length > 0 && result.body.questions.length < 20);
  assert.ok(Buffer.byteLength(JSON.stringify(result.body.questions, null, 2)) < 4.5 * 1024 * 1024);
  assert.equal(result.body.nextStart, result.body.questions.length);
});

test('a single question above the budget is refused rather than truncated', async (t) => {
  const state = fixture(t, 1, 3_000_000);
  const result = await call('getExportPart', { code: 'fixture-exam', snapshot: snapshotFor(state) }, {});
  assert.equal(result.statusCode, 422);
});

test('a question write, deletion, recreation or transfer invalidates the snapshot', async (t) => {
  let state = fixture(t, 5);
  const snapshot = snapshotFor(state);
  state.exam.questionMutationVersion = 4;
  assert.equal((await call('getExportPart', { code: 'fixture-exam', snapshot }, {})).statusCode, 409);

  t.mock.restoreAll();
  state = fixture(t, 5);
  const recreated = `${new Types.ObjectId()}.3`;
  assert.equal((await call('getExportPart', { code: 'fixture-exam', snapshot: recreated }, {})).statusCode, 409);

  t.mock.restoreAll();
  state = fixture(t, 5);
  state.exam.createdBy = 'new-owner';
  assert.equal((await call('getExportPart', { code: 'fixture-exam', snapshot: snapshotFor(state) }, {})).statusCode, 403);

  t.mock.restoreAll();
  state = fixture(t, 5);
  const before = snapshotFor(state);
  state.exam = null;
  assert.equal((await call('getExportPart', { code: 'fixture-exam', snapshot: before }, {})).statusCode, 404);
});

test('a write committed while a part is read is detected', async (t) => {
  const state = fixture(t, 5);
  const snapshot = snapshotFor(state);
  state.onSecondRead = () => { state.exam.questionMutationVersion = 4; };
  assert.equal((await call('getExportPart', { code: 'fixture-exam', snapshot }, {})).statusCode, 409);
});

test('malformed snapshots and offsets are rejected before querying', async (t) => {
  t.mock.method(Exam, 'findOne', async () => assert.fail('must not query'));
  for (const [snapshot, start] of [['x.1', undefined], [`${new Types.ObjectId()}.01`, undefined],
    [`${new Types.ObjectId()}.1`, '-1'], [`${new Types.ObjectId()}.1`, ['0', '1']], [`${new Types.ObjectId()}.1`, '1e3']]) {
    const result = await call('getExportPart', { code: 'fixture-exam', snapshot }, start === undefined ? {} : { start });
    assert.equal(result.statusCode, 400);
  }
});

test('only the owner can start an export', async (t) => {
  fixture(t, 1);
  assert.equal((await call('createExportSnapshot', { code: 'fixture-exam' }, {}, 'other')).statusCode, 403);
});
