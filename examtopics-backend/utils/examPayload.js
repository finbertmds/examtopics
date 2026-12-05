// Validation for exam create/update payloads, shared by the HTTP controller and
// the bulk import worker so both apply the same rules and messages.

/**
 * Normalize `questions` from request body.
 * Supports array or JSON string; rejects invalid shapes early for large payloads.
 */
function parseQuestionsPayload(questions) {
  if (questions === undefined || questions === null) {
    return { questions: null };
  }

  let parsed = questions;
  if (typeof questions === 'string') {
    try {
      parsed = JSON.parse(questions);
    } catch (e) {
      return { error: 'Invalid JSON format in questions array' };
    }
  }

  if (!Array.isArray(parsed)) {
    return { error: 'Questions must be an array' };
  }

  return { questions: parsed };
}

const EXAM_FIELDS = [
  'code',
  'name',
  'slug',
  'file',
  'description',
  'category',
  'difficulty',
  'estimatedTime',
  'tags',
  'isPublished',
];

function pickExamFields(body, { allowCode = false } = {}) {
  return EXAM_FIELDS.reduce((result, field) => {
    if ((allowCode || field !== 'code') && Object.prototype.hasOwnProperty.call(body, field)) {
      result[field] = body[field];
    }
    return result;
  }, {});
}

const EXAM_CODE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

function hasInvalidPublishValue(body) {
  return Object.prototype.hasOwnProperty.call(body, 'isPublished') &&
    typeof body.isPublished !== 'boolean';
}

const isPlainObject = (value) => typeof value === 'object' && value !== null && !Array.isArray(value);

function validateCreatePayload(body) {
  if (!isPlainObject(body)) return { error: 'Invalid request body' };
  const parsed = parseQuestionsPayload(body.questions);
  if (parsed.error) return { error: parsed.error };
  if (hasInvalidPublishValue(body)) return { error: 'isPublished must be a boolean' };

  const examData = pickExamFields(body, { allowCode: true });
  // SEC-026: the code is used in MongoDB filters and URL paths, so it must be a plain bounded slug.
  if (examData.code !== undefined && (typeof examData.code !== 'string' || !EXAM_CODE_PATTERN.test(examData.code))) {
    return { error: 'code must be 1-128 letters, digits, dots, underscores or hyphens, starting with a letter or digit' };
  }
  if (!examData.name || !examData.description) {
    return { error: 'Name and description are required' };
  }
  return { examData, questions: parsed.questions };
}

function validateUpdatePayload(body) {
  if (!isPlainObject(body)) return { error: 'Invalid request body' };
  if (hasInvalidPublishValue(body)) return { error: 'isPublished must be a boolean' };
  // Destructure questions out so updateData stays small; large arrays stay referenced once
  const updateData = pickExamFields(body);
  const parsed = parseQuestionsPayload(body.questions);
  if (parsed.error) return { error: parsed.error };
  return { updateData, questions: parsed.questions };
}

module.exports = {
  EXAM_CODE_PATTERN,
  parseQuestionsPayload,
  pickExamFields,
  hasInvalidPublishValue,
  validateCreatePayload,
  validateUpdatePayload,
};
