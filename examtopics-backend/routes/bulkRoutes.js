const express = require('express');
const router = express.Router();
const bulkController = require('../controllers/bulkController');
const { authenticateToken } = require('../services/authService');

const jobBody = express.json({ limit: '4kb', inflate: false });

// Large imports: the file goes straight to private S3 storage, then a queued
// worker applies it with the same validation and transaction as POST/PUT /api/exams.
router.post('/import-jobs', authenticateToken, jobBody, bulkController.createImportJob);
router.post('/import-jobs/:jobId/finalize', authenticateToken, bulkController.finalizeImportJob);
router.get('/import-jobs/:jobId', authenticateToken, bulkController.getImportJob);

module.exports = router;
