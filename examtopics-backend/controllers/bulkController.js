const importJobs = require('../services/importJobService');
const { sendInternalError } = require('../utils/requestFailure');

const NOT_CONFIGURED = { success: false, error: 'Bulk import is not available on this server' };

class BulkController {
  async createImportJob(req, res) {
    try {
      const { mode, code, size, sha256 } = req.body ?? {};
      const result = await importJobs.createJob({
        userId: req.user.userId,
        sessionId: req.user.sid,
        mode,
        code,
        size,
        sha256,
      });
      if (result.error === 'NotConfigured') return res.status(503).json(NOT_CONFIGURED);
      if (result.error === 'Invalid') return res.status(400).json({ success: false, error: result.message });
      if (result.error === 'TooLarge') return res.status(413).json({ success: false, error: result.message });
      if (result.error === 'TooManyJobs') {
        return res.status(429).json({ success: false, error: 'Too many imports in progress. Wait for them to finish.' });
      }
      if (result.error === 'ExamNotFound') return res.status(404).json({ success: false, error: 'Exam not found' });
      if (result.error === 'Forbidden') return res.status(403).json({ success: false, error: 'Forbidden' });
      return res.status(201).json({ success: true, ...result.job, upload: result.upload });
    } catch {
      return sendInternalError(res, 'bulk.import_create_failed');
    }
  }

  async finalizeImportJob(req, res) {
    try {
      const result = await importJobs.finalizeJob(req.params.jobId, req.user.userId);
      if (result.error === 'NotConfigured') return res.status(503).json(NOT_CONFIGURED);
      if (result.error === 'NotFound') return res.status(404).json({ success: false, error: 'Import job not found' });
      if (result.error === 'NotUploaded') return res.status(409).json({ success: false, error: 'File has not been uploaded' });
      if (result.error === 'UploadMismatch') {
        return res.status(409).json({ success: false, error: 'Uploaded file does not match the declared size' });
      }
      return res.status(202).json({ success: true, ...result.job });
    } catch {
      return sendInternalError(res, 'bulk.import_finalize_failed');
    }
  }

  async getImportJob(req, res) {
    try {
      const result = await importJobs.getJob(req.params.jobId, req.user.userId);
      if (result.error) return res.status(404).json({ success: false, error: 'Import job not found' });
      return res.json({ success: true, ...result.job });
    } catch {
      return sendInternalError(res, 'bulk.import_status_failed');
    }
  }
}

module.exports = new BulkController();
