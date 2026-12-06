const mongoose = require('mongoose');

// A signed-in user's report about one question. Linked to the exam by ObjectId;
// deleted with the exam. A user has at most one open report per question
// (repeats update it). Resolved reports expire through `expiresAt`.
const schema = new mongoose.Schema({
  examId: { type: mongoose.Schema.Types.ObjectId, required: true, immutable: true },
  topicNumber: { type: Number, required: true, immutable: true },
  questionNumber: { type: Number, required: true, immutable: true },
  userId: { type: String, required: true, immutable: true },
  reason: { type: String, required: true, maxlength: 100 },
  comment: { type: String, default: '', maxlength: 1000 },
  status: { type: String, enum: ['open', 'resolved'], default: 'open', required: true },
  resolvedAt: { type: Date },
  expiresAt: { type: Date, expires: 0 },
}, { timestamps: true, versionKey: false });

schema.index(
  { examId: 1, topicNumber: 1, questionNumber: 1, userId: 1 },
  { unique: true, partialFilterExpression: { status: 'open' } },
);
schema.index({ examId: 1, status: 1, createdAt: -1 });
schema.index({ userId: 1, status: 1 });

module.exports = mongoose.model('QuestionReport', schema);
