const test = require('node:test');
const assert = require('node:assert/strict');
const { Types } = require('mongoose');
const Exam = require('../models/Exam');
const Question = require('../models/Question');
const service = require('../services/examService');
const questionCache = require('../services/questionCache');
const { createQuestionCache } = require('../services/questionCache');

test('the cache evicts least recently used entries to stay within its byte budget', () => {
  const value = (n) => ({ data: [{ text: 'x'.repeat(60) }], total: n });
  const entryBytes = Buffer.byteLength(JSON.stringify(value(1)));
  const cache = createQuestionCache({ maxBytes: entryBytes * 4 });
  for (const key of ['a', 'b', 'c', 'd']) assert.equal(cache.set(key, value(1)), true);
  cache.get('a');
  assert.equal(cache.set('e', value(1)), true);
  assert.equal(cache.get('b'), undefined);
  assert.ok(cache.get('a'));
  assert.ok(cache.stats().bytes <= entryBytes * 4);
  assert.equal(cache.set('huge', { data: ['x'.repeat(200)] }), false, 'an entry above a quarter of the budget is not cached');
  assert.equal(createQuestionCache({ maxBytes: 0 }).set('a', value(1)), false, 'a zero budget disables the cache');
});

// One simulated MongoDB: an exam document with its version, and its questions.
function database(t) {
  const state = {
    exam: { _id: new Types.ObjectId(), code: 'fixture-exam', createdBy: 'owner', isPublished: false, questionMutationVersion: 1 },
    questions: [{ question_number: 1, topic_number: 1, question_text: 'v1' }],
    questionReads: 0,
    beforeConfirm: null,
  };
  let examReads = 0;
  t.mock.method(Exam, 'findOne', async (filter) => {
    examReads += 1;
    if (examReads % 2 === 0 && state.beforeConfirm) state.beforeConfirm();
    if (!state.exam) return null;
    if (filter.code && filter.code !== state.exam.code) return null;
    if (filter._id && filter._id.toString() !== state.exam._id.toString()) return null;
    const visible = filter.$or.some((clause) => (clause.isPublished === true && state.exam.isPublished) ||
      (clause.createdBy !== undefined && clause.createdBy === state.exam.createdBy));
    return visible ? { ...state.exam } : null;
  });
  t.mock.method(Question, 'find', () => ({
    sort() { return this; },
    skip() { return this; },
    limit() { return this; },
    then(resolve, reject) {
      state.questionReads += 1;
      return Promise.resolve(state.questions.map((question) => ({ ...question }))).then(resolve, reject);
    },
  }));
  t.mock.method(Question, 'countDocuments', async () => state.questions.length);
  return state;
}

test('a cached page is reused only while the committed version is unchanged', async (t) => {
  questionCache.clear();
  const db = database(t);
  const first = await service.getQuestionsByExamCode('fixture-exam', 1, 100, 'owner');
  const second = await service.getQuestionsByExamCode('fixture-exam', 1, 100, 'owner');
  assert.equal(db.questionReads, 1);
  assert.deepEqual(second.data, first.data);
  assert.equal(second.pagination.revision, `${db.exam._id}:1`);

  // A committed question write increments the version with the data.
  db.exam.questionMutationVersion = 2;
  db.questions = [{ question_number: 1, topic_number: 1, question_text: 'v2' }];
  const fresh = await service.getQuestionsByExamCode('fixture-exam', 1, 100, 'owner');
  assert.equal(db.questionReads, 2);
  assert.equal(fresh.data[0].question_text, 'v2');
  assert.equal(fresh.pagination.revision, `${db.exam._id}:2`);
});

test('the cache never grants access: visibility is checked on every request', async (t) => {
  questionCache.clear();
  const db = database(t);
  await service.getQuestionsByExamCode('fixture-exam', 1, 100, 'owner');
  assert.equal(await service.getQuestionsByExamCode('fixture-exam', 1, 100, 'someone-else'), null);
  assert.equal(await service.getQuestionsByExamCode('fixture-exam', 1, 100, undefined), null);

  // Ownership transfer or deletion takes effect on the next request despite a warm cache.
  db.exam.createdBy = 'new-owner';
  assert.equal(await service.getQuestionsByExamCode('fixture-exam', 1, 100, 'owner'), null);
  db.exam = null;
  assert.equal(await service.getQuestionsByExamCode('fixture-exam', 1, 100, 'new-owner'), null);
});

test('a recreated exam with the same code does not reuse the deleted exam\'s pages', async (t) => {
  questionCache.clear();
  const db = database(t);
  await service.getQuestionsByExamCode('fixture-exam', 1, 100, 'owner');
  db.exam = { ...db.exam, _id: new Types.ObjectId(), questionMutationVersion: undefined };
  db.questions = [{ question_number: 1, topic_number: 1, question_text: 'recreated' }];
  const result = await service.getQuestionsByExamCode('fixture-exam', 1, 100, 'owner');
  assert.equal(result.data[0].question_text, 'recreated');
});

test('a page read across a concurrent write is neither returned nor cached', async (t) => {
  questionCache.clear();
  const db = database(t);
  db.beforeConfirm = () => {
    db.exam.questionMutationVersion = 2;
    db.beforeConfirm = null;
  };
  await assert.rejects(service.getQuestionsByExamCode('fixture-exam', 1, 100, 'owner'), { code: 'QUESTION_PAGE_CHANGED' });
  assert.equal(questionCache.stats().entries, 0);
  // Version 1 stays uncached; the next read at version 2 goes to MongoDB.
  const reads = db.questionReads;
  await service.getQuestionsByExamCode('fixture-exam', 1, 100, 'owner');
  assert.equal(db.questionReads, reads + 1);
});

test('different pages and limits are cached separately', async (t) => {
  questionCache.clear();
  const db = database(t);
  await service.getQuestionsByExamCode('fixture-exam', 1, 100, 'owner');
  await service.getQuestionsByExamCode('fixture-exam', 1, 50, 'owner');
  await service.getQuestionsByExamCode('fixture-exam', 2, 50, 'owner');
  assert.equal(db.questionReads, 3);
});
