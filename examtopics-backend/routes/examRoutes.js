const express = require('express');
const router = express.Router();
const examController = require('../controllers/examController');
const reportController = require('../controllers/reportController');
const { authenticateToken, getUserFromToken } = require('../services/authService');
const importBody = express.json({ limit: '25mb', inflate: false });
const questionBody = express.json({ limit: '256kb', inflate: false });
const ownershipBody = express.json({ limit: '4kb', inflate: false });

// Note: In an ideal world, create/update/delete endpoints should be 
// protected by an Admin middleware, but for now we protect using authenticateToken

// Public endpoints (or protected, based on requirements, let's keep GET public/open)
router.get('/exams', getUserFromToken, examController.getAllExams);
router.get('/exams/metadata/info', getUserFromToken, examController.getMetadata);
router.get('/exams/me/created', authenticateToken, examController.getMyExams);
router.get('/exams/me/report-summary', authenticateToken, reportController.getOpenReportSummary);
router.get('/exams/:code/export', authenticateToken, examController.exportExam);
router.post('/exams/:code/exports', authenticateToken, examController.createExportSnapshot);
router.get('/exams/:code/exports/:snapshot', authenticateToken, examController.getExportPart);
router.get('/exams/:code', getUserFromToken, examController.getExamByCode);
router.get('/questions/:code/:questionNumber', getUserFromToken, examController.getQuestionByExamAndNumber);
router.get('/questions/:code', getUserFromToken, examController.getQuestionsByExamCode);

// Admin-level endpoints (protected by user token)
router.post('/exams', authenticateToken, importBody, examController.createExam);
router.put('/exams/:code', authenticateToken, importBody, examController.updateExam);
router.put('/exams/:code/owner', authenticateToken, ownershipBody, examController.transferExamOwnership);
router.put('/exams/:code/questions/:questionNumber', authenticateToken, questionBody, examController.updateQuestion);
router.delete('/exams/:code', authenticateToken, examController.deleteExam);

// Question reports for the exam owner.
router.get('/exams/:code/reports', authenticateToken, reportController.listReports);
router.put('/exams/:code/reports/:reportId', authenticateToken, ownershipBody, reportController.resolveReport);

module.exports = router;
