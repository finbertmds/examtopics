const { sendInternalError } = require('../utils/requestFailure');
const reportService = require('../services/reportService');

const NOT_FOUND = { success: false, error: 'Exam or question not found' };

class ReportController {
  async submitReport(req, res) {
    const { topicNumber, questionNumber, examId, reason, comment = '' } = req.body ?? {};
    if (!Number.isSafeInteger(topicNumber) || topicNumber < 1 ||
        !Number.isSafeInteger(questionNumber) || questionNumber < 1 ||
        typeof examId !== 'string' || typeof reason !== 'string' ||
        (comment !== null && typeof comment !== 'string')) {
      return res.status(400).json({ success: false, error: 'Invalid report fields' });
    }

    const code = examId.trim();
    const summary = reason.trim();
    const notes = comment?.trim() ?? '';
    if (!code || code.length > 128 || code === '.' || code === '..' ||
        !summary || summary.length > 100 || notes.length > 1000) {
      return res.status(400).json({ success: false, error: 'Invalid report fields' });
    }

    let result;
    try {
      result = await reportService.submitReport({
        code,
        topicNumber,
        questionNumber,
        reason: summary,
        comment: notes,
        userId: req.user.userId,
      });
    } catch {
      return sendInternalError(res, 'report.write_failed', 'Failed to process report');
    }
    if (result.error === 'NotFound') return res.status(404).json(NOT_FOUND);
    if (result.error === 'TooManyReports') {
      return res.status(429).json({ success: false, error: 'Too many open reports. Wait until some are resolved.' });
    }

    return res.json({
      success: true,
      message: 'Report submitted successfully',
      timestamp: new Date().toISOString(),
    });
  }

  async getOpenReportSummary(req, res) {
    let openReportCount;
    try {
      openReportCount = await reportService.countOpenReportsForOwner(req.user.userId);
    } catch {
      return sendInternalError(res, 'report.summary_failed', 'Failed to load reports');
    }
    return res.json({ success: true, openReportCount });
  }

  async listReports(req, res) {
    let result;
    try {
      result = await reportService.listReports(req.params.code, req.user.userId, req.query);
    } catch {
      return sendInternalError(res, 'report.list_failed', 'Failed to load reports');
    }
    if (result.error === 'InvalidQuery') return res.status(400).json({ success: false, error: 'Invalid status, page or limit' });
    if (result.error === 'ExamNotFound') return res.status(404).json({ success: false, error: result.error });
    return res.json({ success: true, ...result });
  }

  async resolveReport(req, res) {
    if (req.body?.status !== 'resolved') {
      return res.status(400).json({ success: false, error: 'Only status "resolved" is supported' });
    }
    let result;
    try {
      result = await reportService.resolveReport(req.params.code, req.params.reportId, req.user.userId);
    } catch {
      return sendInternalError(res, 'report.resolve_failed', 'Failed to update report');
    }
    if (result.error === 'ExamNotFound' || result.error === 'ReportNotFound') {
      return res.status(404).json({ success: false, error: result.error });
    }
    return res.json({ success: true, report: result.report });
  }
}

module.exports = new ReportController();
