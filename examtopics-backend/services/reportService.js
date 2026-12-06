const Exam = require('../models/Exam');
const Question = require('../models/Question');
const QuestionReport = require('../models/QuestionReport');
const examService = require('./examService');

const MAX_OPEN_REPORTS_PER_USER = 50;
const MAX_REPORTS_PER_PAGE = 100;
const MAX_REPORT_PAGE = 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const RESOLVED_RETENTION_MS = 90 * DAY_MS;
// Open reports on abandoned or renumbered questions must not hold a reporter's
// quota forever.
const OPEN_RETENTION_MS = 180 * DAY_MS;
const STATUSES = ['open', 'resolved'];

// Owner routes look the exam up by code and owner together, so a caller who
// does not own it gets the same 404 whether or not the code exists.
const findOwnedExam = (code, ownerId) => (ownerId ? Exam.findOne({ code, createdBy: ownerId }) : null);

function boundedInteger(value, fallback, maximum) {
  if (value === undefined) return fallback;
  const number = typeof value === 'string' && /^[1-9]\d{0,6}$/.test(value) ? Number(value) : NaN;
  return Number.isSafeInteger(number) && number <= maximum ? number : null;
}

// Only the reporter's own reports are attributable in the owner view; other
// users stay anonymous to the exam owner.
const toOwnerView = (report, ownerId) => ({
  id: report._id.toString(),
  topicNumber: report.topicNumber,
  questionNumber: report.questionNumber,
  reason: report.reason,
  comment: report.comment || '',
  status: report.status,
  createdAt: report.createdAt,
  updatedAt: report.updatedAt,
  resolvedAt: report.resolvedAt ?? null,
  reportedByOwner: report.userId === String(ownerId),
});

class ReportService {
  // Open report count per exam, in one aggregation over the owner's exams.
  async countOpenReports(examIds) {
    if (examIds.length === 0) return new Map();
    const rows = await QuestionReport.aggregate([
      { $match: { examId: { $in: examIds }, status: 'open' } },
      { $group: { _id: '$examId', count: { $sum: 1 } } },
    ]);
    return new Map(rows.map((row) => [String(row._id), row.count]));
  }

  async submitReport({ code, topicNumber, questionNumber, reason, comment, userId }, now = Date.now()) {
    // Same visibility as reading the exam: nobody can report a private exam
    // they cannot see.
    const exam = await examService.getExamByCode(code, userId);
    if (!exam) return { error: 'NotFound' };
    const question = await Question.exists({ examId: exam._id, topic_number: topicNumber, question_number: questionNumber });
    if (!question) return { error: 'NotFound' };

    const key = { examId: exam._id, topicNumber, questionNumber, userId: String(userId), status: 'open' };
    const existing = await QuestionReport.exists(key);
    if (!existing) {
      const open = await QuestionReport.countDocuments({ userId: String(userId), status: 'open' });
      if (open >= MAX_OPEN_REPORTS_PER_USER) return { error: 'TooManyReports' };
    }

    const update = { $set: { reason, comment, expiresAt: new Date(now + OPEN_RETENTION_MS) } };
    const options = { upsert: true, returnDocument: 'after', setDefaultsOnInsert: true, runValidators: true };
    try {
      await QuestionReport.findOneAndUpdate(key, update, options);
    } catch (error) {
      // Two concurrent first reports race on the unique open-report index. The
      // retry updates the winner's document, or inserts again if the owner has
      // resolved it in the meantime, so the report is never silently dropped.
      if (error?.code !== 11000) throw error;
      await QuestionReport.findOneAndUpdate(key, update, options);
    }
    return { ok: true };
  }

  // Total open reports across every exam the user owns (header indicator).
  async countOpenReportsForOwner(ownerId) {
    const examIds = await Exam.distinct('_id', { createdBy: ownerId });
    if (examIds.length === 0) return 0;
    return QuestionReport.countDocuments({ examId: { $in: examIds }, status: 'open' });
  }

  async listReports(code, ownerId, query = {}) {
    const status = query.status === undefined ? 'open' : query.status;
    const page = boundedInteger(query.page, 1, MAX_REPORT_PAGE);
    const limit = boundedInteger(query.limit, 50, MAX_REPORTS_PER_PAGE);
    if (!STATUSES.includes(status) || page === null || limit === null) return { error: 'InvalidQuery' };

    const exam = await findOwnedExam(code, ownerId);
    if (!exam) return { error: 'ExamNotFound' };

    const filter = { examId: exam._id, status };
    const [reports, total] = await Promise.all([
      QuestionReport.find(filter).sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit).lean(),
      QuestionReport.countDocuments(filter),
    ]);
    return {
      reports: reports.map((report) => toOwnerView(report, ownerId)),
      pagination: { page, limit, total, totalPages: Math.ceil(total / limit) },
    };
  }

  async resolveReport(code, reportId, ownerId, now = Date.now()) {
    if (typeof reportId !== 'string' || !/^[0-9a-f]{24}$/i.test(reportId)) {
      return { error: 'ReportNotFound' };
    }
    const exam = await findOwnedExam(code, ownerId);
    if (!exam) return { error: 'ExamNotFound' };

    const report = await QuestionReport.findOneAndUpdate(
      { _id: reportId, examId: exam._id, status: 'open' },
      { $set: { status: 'resolved', resolvedAt: new Date(now), expiresAt: new Date(now + RESOLVED_RETENTION_MS) } },
      { returnDocument: 'after', lean: true },
    );
    if (!report) return { error: 'ReportNotFound' };
    return { report: toOwnerView(report, ownerId) };
  }
}

module.exports = new ReportService();
module.exports.MAX_OPEN_REPORTS_PER_USER = MAX_OPEN_REPORTS_PER_USER;
module.exports.RESOLVED_RETENTION_MS = RESOLVED_RETENTION_MS;
module.exports.OPEN_RETENTION_MS = OPEN_RETENTION_MS;
