const test = require('node:test');
const assert = require('node:assert/strict');
const Exam = require('../models/Exam');
const Question = require('../models/Question');
const service = require('../services/examService');

// Bulk import jobs record completion inside the domain transaction, so the
// finalizer must run in a transaction even when an import has no questions.
test('create with a finalizer runs the exam write and finalizer in one transaction', async (t) => {
  t.mock.method(Exam, 'findOne', async () => null);
  t.mock.method(Exam.prototype, 'save', async function save() { return this; });
  const session = { id: 'tx' };
  let transactions = 0;
  t.mock.method(Exam.db, 'transaction', async (fn) => { transactions += 1; return fn(session); });
  let finalizedWith;
  await service.createExamWithQuestions({ code: 'bulk', name: 'n', description: 'd' }, null, 'owner', {
    finalize: async (dbSession, exam) => { finalizedWith = { dbSession, code: exam.code }; },
  });
  assert.equal(transactions, 1);
  assert.deepEqual(finalizedWith, { dbSession: session, code: 'bulk' });
});

test('a finalizer error aborts the import write', async (t) => {
  t.mock.method(Exam, 'findOne', async () => ({ _id: 'exam-id', createdBy: 'owner' }));
  t.mock.method(Exam, 'updateOne', async () => ({ matchedCount: 1 }));
  t.mock.method(Question, 'deleteMany', async () => ({}));
  t.mock.method(Question, 'insertMany', async (batch) => batch);
  t.mock.method(Exam, 'findOneAndUpdate', async () => ({ code: 'bulk', questionCount: 1 }));
  t.mock.method(Exam.db, 'transaction', async (fn) => fn({ id: 'tx' }));
  await assert.rejects(service.updateExamWithQuestions('bulk', {}, [{ question_number: 1, question_text: 'q', answers: {} }], 'owner', {
    finalize: async () => { throw new Error('Import job claim lost'); },
  }), /claim lost/);
});

test('an update finalizer is not called when ownership was lost', async (t) => {
  t.mock.method(Exam, 'findOne', async () => ({ _id: 'exam-id', createdBy: 'owner' }));
  t.mock.method(Exam, 'findOneAndUpdate', async () => null);
  t.mock.method(Exam.db, 'transaction', async (fn) => fn({ id: 'tx' }));
  const result = await service.updateExamWithQuestions('bulk', { description: 'x' }, null, 'owner', {
    finalize: async () => assert.fail('must not finalize a forbidden update'),
  });
  assert.deepEqual(result, { error: 'Forbidden' });
});
