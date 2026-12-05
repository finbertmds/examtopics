const mongoose = require('mongoose');

// One bulk import (create or replace an exam from an uploaded JSON file).
// `completed` is written in the same transaction as the exam/questions, so a
// redelivered queue message can never apply the import twice.
const schema = new mongoose.Schema({
  _id: { type: String, required: true },
  userId: { type: String, required: true, index: true },
  sessionId: { type: String, required: true },
  mode: { type: String, enum: ['create', 'update'], required: true },
  examCode: { type: String },
  objectKey: { type: String, required: true },
  size: { type: Number, required: true },
  sha256: { type: String, required: true },
  objectVersionId: { type: String },
  status: {
    type: String,
    enum: ['awaiting_upload', 'queued', 'running', 'completed', 'failed'],
    required: true,
  },
  attempts: { type: Number, default: 0 },
  claimToken: { type: String },
  leaseUntil: { type: Date },
  result: {
    examCode: { type: String },
    questionCount: { type: Number },
  },
  errorCode: { type: String },
  // Fixed validation message from utils/examPayload; never raw errors or file content.
  errorDetail: { type: String },
  expiresAt: { type: Date, required: true, expires: 0 },
}, { timestamps: true, versionKey: false });

module.exports = mongoose.model('ImportJob', schema);
