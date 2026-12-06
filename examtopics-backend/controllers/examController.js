const examService = require('../services/examService');
const reportService = require('../services/reportService');
const { validateCreatePayload, validateUpdatePayload } = require('../utils/examPayload');

const exportFilename = (code) => `${String(code).replace(/[^a-z0-9._-]/gi, '_')}.json`;

class ExamController {
  async getAllExams(req, res, next) {
    try {
      const exams = await examService.getAllExams(req.user?.userId);
      res.json({ success: true, count: exams.length, exams });
    } catch (error) {
      next(error);
    }
  }

  async getMetadata(req, res, next) {
    try {
      const categories = await examService.getCategories(req.user?.userId);
      const tags = await examService.getTags(req.user?.userId);
      res.json({ success: true, categories, tags });
    } catch (error) {
      next(error);
    }
  }

  async getMyExams(req, res, next) {
    try {
      const userId = req.user.userId;
      if (!userId) return res.status(401).json({ success: false, error: 'Unauthorized' });
      const exams = await examService.getMyExams(userId);
      const openReports = await reportService.countOpenReports(exams.map((exam) => exam._id));
      const withCounts = exams.map((exam) => ({
        ...(typeof exam.toJSON === 'function' ? exam.toJSON() : exam),
        openReportCount: openReports.get(String(exam._id)) ?? 0,
      }));
      res.json({ success: true, count: withCounts.length, exams: withCounts });
    } catch (error) {
      next(error);
    }
  }

  async getExamByCode(req, res, next) {
    try {
      const exam = await examService.getExamByCode(req.params.code, req.user?.userId);
      if (!exam) {
        return res.status(404).json({ success: false, error: 'Exam not found' });
      }
      res.json({ success: true, exam });
    } catch (error) {
      next(error);
    }
  }

  async exportExam(req, res, next) {
    try {
      const result = await examService.exportExamQuestions(req.params.code, req.user?.userId);
      if (result && result.error === 'ExamNotFound') {
        return res.status(404).json({ success: false, error: 'Exam not found' });
      }
      if (result && result.error === 'Forbidden') {
        return res.status(403).json({ success: false, error: 'Forbidden' });
      }

      const filename = exportFilename(req.params.code);
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
      res.send(JSON.stringify(result, null, 2));
    } catch (error) {
      next(error);
    }
  }

  async createExportSnapshot(req, res, next) {
    try {
      const result = await examService.createExportSnapshot(req.params.code, req.user?.userId);
      if (result.error === 'ExamNotFound') return res.status(404).json({ success: false, error: 'Exam not found' });
      if (result.error === 'Forbidden') return res.status(403).json({ success: false, error: 'Forbidden' });
      if (result.error === 'SnapshotChanged') {
        return res.status(409).json({ success: false, error: 'Exam changed during export. Start the export again.' });
      }
      res.status(201).json({
        success: true,
        snapshot: result.snapshot,
        total: result.total,
        filename: exportFilename(req.params.code),
      });
    } catch (error) {
      next(error);
    }
  }

  async getExportPart(req, res, next) {
    try {
      const result = await examService.getExportPart(
        req.params.code,
        req.params.snapshot,
        req.query.start,
        req.user?.userId
      );
      if (result.error === 'InvalidSnapshot') return res.status(400).json({ success: false, error: 'Invalid export part' });
      if (result.error === 'ExamNotFound') return res.status(404).json({ success: false, error: 'Exam not found' });
      if (result.error === 'Forbidden') return res.status(403).json({ success: false, error: 'Forbidden' });
      if (result.error === 'SnapshotChanged') {
        return res.status(409).json({ success: false, error: 'Exam changed during export. Start the export again.' });
      }
      if (result.error === 'PartTooLarge') {
        return res.status(422).json({ success: false, error: 'A question is too large to export' });
      }
      res.json({ success: true, ...result });
    } catch (error) {
      next(error);
    }
  }

  async getQuestionByExamAndNumber(req, res, next) {
    try {
      const questionNumber = parseInt(req.params.questionNumber, 10);
      const topicNumber = parseInt(req.query.topicNumber, 10);
      if (Number.isNaN(questionNumber) || Number.isNaN(topicNumber) || topicNumber < 1) {
        return res.status(400).json({ success: false, error: 'Valid topic and question numbers are required' });
      }

      const question = await examService.getQuestionByExamAndNumber(
        req.params.code,
        topicNumber,
        questionNumber,
        req.user?.userId
      );
      if (!question) {
        return res.status(404).json({ success: false, error: 'Question not found' });
      }
      res.json({ success: true, question });
    } catch (error) {
      next(error);
    }
  }

  async createExam(req, res, next) {
    try {
      // Expecting metadata in `req.body` and questions under `req.body.questions`
      // where `questions` is an array of question JSON objects
      const payload = validateCreatePayload(req.body);
      if (payload.error) {
        return res.status(400).json({ success: false, error: payload.error });
      }

      const userId = req.user ? req.user.userId : null;
      const exam = await examService.createExamWithQuestions(payload.examData, payload.questions, userId);
      res.status(201).json({ success: true, exam });
    } catch (error) {
      if (error.code === 'DUPLICATE_EXAM_CODE' || (error.code === 11000 && error.keyPattern && error.keyPattern.code)) {
        return res.status(409).json({ success: false, error: 'Exam code already exists. Please use a different code or name.' });
      }
      next(error);
    }
  }

  async updateExam(req, res, next) {
    try {
      const payload = validateUpdatePayload(req.body);
      if (payload.error) {
        return res.status(400).json({ success: false, error: payload.error });
      }

      const result = await examService.updateExamWithQuestions(
        req.params.code,
        payload.updateData,
        payload.questions,
        req.user?.userId
      );
      if (result?.error === 'ExamNotFound') {
        return res.status(404).json({ success: false, error: 'Exam not found' });
      }
      if (result?.error === 'Forbidden') {
        return res.status(403).json({ success: false, error: 'Forbidden' });
      }
      res.json({ success: true, exam: result });
    } catch (error) {
      next(error);
    }
  }

  async transferExamOwnership(req, res, next) {
    try {
      const email = req.body?.email;
      if (
        typeof email !== 'string' ||
        !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim())
      ) {
        return res.status(400).json({ success: false, error: 'InvalidEmail' });
      }

      const result = await examService.transferExamOwnership(
        req.params.code,
        req.user?.userId,
        email
      );
      if (result.error === 'ExamNotFound') {
        return res.status(404).json({ success: false, error: result.error });
      }
      if (result.error === 'UserNotFound') {
        return res.status(404).json({ success: false, error: result.error });
      }
      if (result.error === 'Forbidden') {
        return res.status(403).json({ success: false, error: result.error });
      }
      if (result.error === 'AlreadyOwner') {
        return res.status(400).json({ success: false, error: result.error });
      }

      res.json({ success: true, exam: result.exam });
    } catch (error) {
      next(error);
    }
  }

  async updateQuestion(req, res, next) {
    try {
      const questionNumber = parseInt(req.params.questionNumber, 10);
      const topicNumber = Number(req.body.topic_number);
      if (Number.isNaN(questionNumber) || !Number.isInteger(topicNumber) || topicNumber < 1) {
        return res.status(400).json({ success: false, error: 'Valid topic and question numbers are required' });
      }

      const {
        question_text,
        answers,
        link,
        multiple_choice,
        answer_images,
        question_images,
        suggested_answer,
        answer
      } = req.body;

      if (
        question_text === undefined &&
        answers === undefined &&
        link === undefined &&
        multiple_choice === undefined &&
        answer_images === undefined &&
        question_images === undefined &&
        suggested_answer === undefined &&
        answer === undefined
      ) {
        return res.status(400).json({ success: false, error: 'Provide at least one field to update' });
      }

      const userId = req.user?.userId;
      const result = await examService.updateExamQuestion(req.params.code, topicNumber, questionNumber, userId, {
        question_text,
        answers,
        link,
        multiple_choice,
        answer_images,
        question_images,
        suggested_answer,
        answer,
      });

      if (result && result.error) {
        if (result.error === 'ExamNotFound') {
          return res.status(404).json({ success: false, error: 'Exam not found' });
        }
        if (result.error === 'Forbidden') {
          return res.status(403).json({ success: false, error: 'Forbidden' });
        }
        if (result.error === 'NoUpdates') {
          return res.status(400).json({ success: false, error: 'Nothing to update' });
        }
        if (result.error === 'InvalidLink') {
          return res.status(400).json({ success: false, error: 'link must be an http(s) URL' });
        }
      }

      if (!result) {
        return res.status(404).json({ success: false, error: 'Question not found' });
      }

      res.json({ success: true, question: result });
    } catch (error) {
      next(error);
    }
  }

  async deleteExam(req, res, next) {
    try {
      const result = await examService.deleteExam(req.params.code, req.user?.userId);
      if (result?.error === 'ExamNotFound') {
        return res.status(404).json({ success: false, error: 'Exam not found' });
      }
      if (result?.error === 'Forbidden') {
        return res.status(403).json({ success: false, error: 'Forbidden' });
      }
      res.json({ success: true, message: 'Exam deleted successfully' });
    } catch (error) {
      next(error);
    }
  }

  async getQuestionsByExamCode(req, res, next) {
    try {
      const result = await examService.getQuestionsByExamCode(
        req.params.code,
        req.query.page,
        req.query.limit,
        req.user?.userId
      );
      if (!result) {
        return res.status(404).json({ success: false, error: 'Exam not found' });
      }
      res.json({ success: true, ...result });
    } catch (error) {
      if (error.code === 'INVALID_QUESTION_PAGINATION' || error.code === 'QUESTION_PAGE_CHANGED') {
        return res.status(error.status).json({ success: false, error: error.message });
      }
      next(error);
    }
  }
}

module.exports = new ExamController();
