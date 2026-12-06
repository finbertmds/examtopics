import React, { useEffect, useRef, useState } from 'react';
import { toast } from 'react-toastify';
import { useNavigate } from 'react-router-dom';
import { useAuth } from '../contexts/AuthContext';
import { useLanguage } from '../contexts/LanguageContext';
import { useExams } from '../hooks/useExams';
import { examApi } from '../services/examApi';
import { Question } from '../types';
import UserMenu from './UserMenu';
import { ThemeToggle } from './ThemeToggle';
import { LanguageToggle } from './LanguageToggle';
import ConfirmModal from './ConfirmModal';
import ExamReportsModal, { ReportCountBadge } from './ExamReportsModal';
import { notifyReportsChanged } from '../hooks/useOpenReportCount';

const ManageExamsPage: React.FC = () => {
  const { token, isAuthenticated } = useAuth();
  const { t } = useLanguage();
  const navigate = useNavigate();
  const { exams, loading: loadingExams, refreshExams } = useExams({ fetchMyExamsOnly: true, token: token || null });
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [editingExamCode, setEditingExamCode] = useState<string | null>(null);
  const [selectedExamCode, setSelectedExamCode] = useState<string | null>(null);
  const [examToDelete, setExamToDelete] = useState<string | null>(null);
  const [examToTransfer, setExamToTransfer] = useState<string | null>(null);
  const [transferEmail, setTransferEmail] = useState('');
  const [isTransferring, setIsTransferring] = useState(false);
  const transferEmailInputRef = useRef<HTMLInputElement>(null);

  const [availableCategories, setAvailableCategories] = useState<string[]>([]);
  const [availableTags, setAvailableTags] = useState<string[]>([]);

  useEffect(() => {
    if (examToTransfer) {
      transferEmailInputRef.current?.focus();
    }
  }, [examToTransfer]);

  useEffect(() => {
    refreshExams();
    const loadMetadata = async () => {
      try {
        const metadata = await examApi.getMetadata(token);
        setAvailableCategories(metadata.categories);
        setAvailableTags(metadata.tags);
      } catch (error) {
        console.error('Failed to load metadata:', error);
      }
    };
    loadMetadata();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Form State
  const [formData, setFormData] = useState({
    code: '',
    name_en: '',
    name_vi: '',
    name_ja: '',
    desc_en: '',
    desc_vi: '',
    desc_ja: '',
    category: '',
    difficulty: 'Beginner',
    estimatedTime: 60,
    tags: '',
    isPublished: false,
  });
  const [file, setFile] = useState<File | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const [questionModalOpen, setQuestionModalOpen] = useState(false);
  const [reportsExamCode, setReportsExamCode] = useState<string | null>(null);
  const [topicNumberInput, setTopicNumberInput] = useState<string>('1');
  const [questionNumberInput, setQuestionNumberInput] = useState<string>('');
  const [selectedQuestionExamCode, setSelectedQuestionExamCode] = useState<string | null>(null);
  const [selectedQuestion, setSelectedQuestion] = useState<Question | null>(null);
  const [questionFormData, setQuestionFormData] = useState<any>({
    question_text: '',
    suggested_answer: '',
    answer: '',
    link: '',
    multiple_choice: false,
    answers: {},
    answer_images: [],
    question_images: [],
  });
  const [newAnswerKey, setNewAnswerKey] = useState('');
  const [newAnswerValue, setNewAnswerValue] = useState('');
  const [newAnswerImageUrl, setNewAnswerImageUrl] = useState('');
  const [newQuestionImageUrl, setNewQuestionImageUrl] = useState('');
  const [isQuestionLoading, setIsQuestionLoading] = useState(false);
  const [isQuestionSaving, setIsQuestionSaving] = useState(false);
  const [showAnswerHint, setShowAnswerHint] = useState(false);
  const [showAnswersHint, setShowAnswersHint] = useState(false);
  const [showAnswerFieldHint, setShowAnswerFieldHint] = useState(false);
  const hintButtonRefs = useRef<{ [key: string]: HTMLButtonElement | null }>({});
  const hintPopupRefs = useRef<{ [key: string]: HTMLDivElement | null }>({});
  const answerKeyHintItems = (t('answerKeyHintItems') || '').split('|');
  const answerHintItems = (t('answerHintItems') || '').split('|');

  useEffect(() => {
    const handleClickOutside = (event: MouseEvent) => {
      const target = event.target as Node;
      const isOutsideAllHints =
        !hintButtonRefs.current?.answer &&
        !hintButtonRefs.current?.answers &&
        !hintButtonRefs.current?.answerField &&
        !hintPopupRefs.current?.answer &&
        !hintPopupRefs.current?.answers &&
        !hintPopupRefs.current?.answerField;

      if (isOutsideAllHints) return;

      const clickedInsideAnswerHint =
        (hintButtonRefs.current && hintButtonRefs.current.answer && hintButtonRefs.current.answer.contains(target)) ||
        (hintPopupRefs.current && hintPopupRefs.current.answer && hintPopupRefs.current.answer.contains(target));

      const clickedInsideAnswersHint =
        (hintButtonRefs.current && hintButtonRefs.current.answers && hintButtonRefs.current.answers.contains(target)) ||
        (hintPopupRefs.current && hintPopupRefs.current.answers && hintPopupRefs.current.answers.contains(target));

      const clickedInsideAnswerFieldHint =
        (hintButtonRefs.current && hintButtonRefs.current.answerField && hintButtonRefs.current.answerField.contains(target)) ||
        (hintPopupRefs.current && hintPopupRefs.current.answerField && hintPopupRefs.current.answerField.contains(target));

      if (clickedInsideAnswerHint || clickedInsideAnswersHint || clickedInsideAnswerFieldHint) {
        return;
      }

      setShowAnswerHint(false);
      setShowAnswersHint(false);
      setShowAnswerFieldHint(false);
    };

    document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, []);

  if (!isAuthenticated) {
    return (
      <div className="min-h-screen bg-gray-100 dark:bg-gray-900 flex items-center justify-center">
        <div className="bg-white dark:bg-gray-800 p-8 rounded-lg shadow-md text-center">
          <h2 className="text-2xl font-bold text-gray-800 dark:text-white mb-4">{t('accessDenied')}</h2>
          <p className="text-gray-600 dark:text-gray-300">{t('mustLoginToManageExams')}</p>
        </div>
      </div>
    );
  }

  const handleInputChange = (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>) => {
    const { name, value } = e.target;
    const nextValue = e.target instanceof HTMLInputElement && e.target.type === 'checkbox'
      ? e.target.checked
      : value;
    setFormData(prev => ({ ...prev, [name]: nextValue }));
  };

  const handleFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    if (e.target.files && e.target.files[0]) {
      setFile(e.target.files[0]);
    }
  };

  const openQuestionModal = (exam: any) => {
    setSelectedQuestionExamCode(exam.code);
    setTopicNumberInput('');
    setQuestionNumberInput('');
    setSelectedQuestion(null);
    setQuestionFormData({ suggested_answer: '', answer: '' });
    setQuestionModalOpen(true);
  };

  // Opens the Edit Question popup with a reported question already loaded.
  const openQuestionEditor = (code: string, topicNumber: number, questionNumber: number) => {
    openQuestionModal({ code });
    setTopicNumberInput(String(topicNumber));
    setQuestionNumberInput(String(questionNumber));
    loadQuestionDetails({ code, topicNumber, questionNumber });
  };

  const closeQuestionModal = () => {
    setQuestionModalOpen(false);
    setSelectedQuestionExamCode(null);
    setTopicNumberInput('');
    setQuestionNumberInput('');
    setSelectedQuestion(null);
    setQuestionFormData({ suggested_answer: '', answer: '' });
    setIsQuestionLoading(false);
    setIsQuestionSaving(false);
  };

  const handleQuestionNumberChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    setQuestionNumberInput(e.target.value);
  };

  const handleQuestionFormChange = (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => {
    const target = e.target as HTMLInputElement;
    const { name, value, type, checked } = target;
    setQuestionFormData((prev: any) => ({
      ...prev,
      [name]: type === 'checkbox' ? checked : value,
    }));
  };

  const handleAnswerKeyChange = (oldKey: string, newKey: string) => {
    setQuestionFormData((prev: any) => {
      const answers = { ...prev.answers };
      if (!answers.hasOwnProperty(oldKey) || !newKey) return prev;
      const value = answers[oldKey];
      delete answers[oldKey];
      answers[newKey] = value;
      return { ...prev, answers };
    });
  };

  const handleAnswerValueChange = (key: string, value: string) => {
    setQuestionFormData((prev: any) => ({
      ...prev,
      answers: {
        ...prev.answers,
        [key]: value,
      },
    }));
  };

  const removeAnswer = (key: string) => {
    setQuestionFormData((prev: any) => {
      const answers = { ...prev.answers };
      delete answers[key];
      return { ...prev, answers };
    });
  };

  const addAnswer = () => {
    if (!newAnswerKey.trim() || !newAnswerValue.trim()) {
      toast.error(t('answerKeyAndValueRequired'));
      return;
    }
    setQuestionFormData((prev: any) => ({
      ...prev,
      answers: {
        ...prev.answers,
        [newAnswerKey.trim()]: newAnswerValue.trim(),
      },
    }));
    setNewAnswerKey('');
    setNewAnswerValue('');
  };

  const removeAnswerImage = (index: number) => {
    setQuestionFormData((prev: any) => ({
      ...prev,
      answer_images: prev.answer_images.filter((_: string, i: number) => i !== index),
    }));
  };

  const addAnswerImage = () => {
    if (!newAnswerImageUrl.trim()) {
      toast.error(t('provideValidAnswerImageUrl'));
      return;
    }
    setQuestionFormData((prev: any) => ({
      ...prev,
      answer_images: [...(prev.answer_images || []), newAnswerImageUrl.trim()],
    }));
    setNewAnswerImageUrl('');
  };

  const removeQuestionImage = (index: number) => {
    setQuestionFormData((prev: any) => ({
      ...prev,
      question_images: prev.question_images.filter((_: string, i: number) => i !== index),
    }));
  };

  const addQuestionImage = () => {
    if (!newQuestionImageUrl.trim()) {
      toast.error(t('provideValidQuestionImageUrl'));
      return;
    }
    setQuestionFormData((prev: any) => ({
      ...prev,
      question_images: [...(prev.question_images || []), newQuestionImageUrl.trim()],
    }));
    setNewQuestionImageUrl('');
  };

  // Without a target, loads the question typed into the popup's inputs.
  const loadQuestionDetails = async (target?: { code: string; topicNumber: number; questionNumber: number }) => {
    const examCode = target?.code ?? selectedQuestionExamCode;
    if (!examCode) return;
    const topicNumber = target?.topicNumber ?? Number(topicNumberInput);
    const questionNumber = target?.questionNumber ?? Number(questionNumberInput);
    if (!topicNumber || topicNumber <= 0 || !questionNumber || questionNumber <= 0) {
      toast.error(t('pleaseEnterValidQuestionNumber'));
      return;
    }

    setIsQuestionLoading(true);
    try {
      const question = await examApi.getQuestion(examCode, topicNumber, questionNumber, token);
      setSelectedQuestion(question);
      setQuestionFormData({
        question_text: question.question_text || '',
        suggested_answer: question.suggested_answer || '',
        answer: question.answer || '',
        link: question.link || '',
        multiple_choice: !!question.multiple_choice,
        answers: question.answers || {},
        answer_images: question.answer_images || [],
        question_images: question.question_images || [],
      });
      toast.success(t('questionDetailsLoaded'));
    } catch (error: any) {
      console.error('Failed to load question:', error);
      toast.error(error.message || t('failedToLoadQuestion'));
    } finally {
      setIsQuestionLoading(false);
    }
  };

  const saveQuestionDetails = async () => {
    if (!token || !selectedQuestionExamCode || !selectedQuestion) {
      toast.error(t('pleaseLoadQuestionBeforeSaving'));
      return;
    }

    const topicNumber = Number(topicNumberInput);
    const questionNumber = Number(questionNumberInput);
    if (!topicNumber || topicNumber <= 0 || !questionNumber || questionNumber <= 0) {
      toast.error(t('pleaseEnterValidQuestionNumber'));
      return;
    }

    setIsQuestionSaving(true);
    try {
      const updated = await examApi.updateQuestion(
        selectedQuestionExamCode,
        topicNumber,
        questionNumber,
        {
          question_text: questionFormData.question_text,
          answers: questionFormData.answers,
          link: questionFormData.link,
          multiple_choice: questionFormData.multiple_choice,
          answer_images: questionFormData.answer_images,
          question_images: questionFormData.question_images,
          suggested_answer: questionFormData.suggested_answer,
          answer: questionFormData.answer,
        },
        token
      );
      setSelectedQuestion(updated);
      toast.success(t('questionUpdatedSuccessfully'));
    } catch (error: any) {
      console.error('Failed to update question:', error);
      toast.error(error.message || t('failedToUpdateQuestion'));
    } finally {
      setIsQuestionSaving(false);
    }
  };

  const handleEditClick = (exam: any) => {
    setEditingExamCode(exam.code);
    setFormData({
      code: exam.code,
      name_en: typeof exam.name === 'string' ? exam.name : (exam.name?.en || ''),
      name_vi: typeof exam.name === 'string' ? '' : (exam.name?.vi || ''),
      name_ja: typeof exam.name === 'string' ? '' : (exam.name?.ja || ''),
      desc_en: typeof exam.description === 'string' ? exam.description : (exam.description?.en || ''),
      desc_vi: typeof exam.description === 'string' ? '' : (exam.description?.vi || ''),
      desc_ja: typeof exam.description === 'string' ? '' : (exam.description?.ja || ''),
      category: exam.category || '',
      difficulty: exam.difficulty || 'Beginner',
      estimatedTime: Number(exam.estimatedTime) || 60,
      tags: exam.tags ? exam.tags.join(', ') : '',
      isPublished: exam.isPublished !== false,
    });
    window.scrollTo({ top: 0, behavior: 'smooth' });
  };

  const cancelEdit = () => {
    setEditingExamCode(null);
    setFormData({
      code: '',
      name_en: '',
      name_vi: '',
      name_ja: '',
      desc_en: '',
      desc_vi: '',
      desc_ja: '',
      category: '',
      difficulty: 'Beginner',
      estimatedTime: 60,
      tags: '',
      isPublished: false,
    });
    setFile(null);
    if (fileInputRef.current) {
      fileInputRef.current.value = '';
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();

    if (!token) {
      toast.error(t('authenticationErrorPleaseLoginAgain'));
      return;
    }

    if (!formData.code || (!formData.name_en && !formData.name_vi && !formData.name_ja)) {
      toast.error(t('codeAndAtLeastOneNameRequired'));
      return;
    }

    setIsSubmitting(true);
    try {
      let questionsPayload: any[] = [];

      if (file) {
        const fileContent = await file.text();
        questionsPayload = JSON.parse(fileContent);
        if (!Array.isArray(questionsPayload)) {
          throw new Error('JSON file must contain an array of questions.');
        }
      }

      const payload = {
        code: formData.code,
        name: {
          en: formData.name_en || formData.name_vi || formData.name_ja,
          vi: formData.name_vi || formData.name_en || formData.name_ja,
          ja: formData.name_ja || formData.name_en || formData.name_vi,
        },
        description: {
          en: formData.desc_en || formData.desc_vi || formData.desc_ja,
          vi: formData.desc_vi || formData.desc_en || formData.desc_ja,
          ja: formData.desc_ja || formData.desc_en || formData.desc_vi,
        },
        category: formData.category,
        difficulty: formData.difficulty,
        estimatedTime: Number(formData.estimatedTime),
        tags: formData.tags.split(',').map(tag => tag.trim()).filter(Boolean),
        isPublished: formData.isPublished,
        questions: questionsPayload
      };

      let result;
      if (editingExamCode) {
        result = await examApi.updateExam(editingExamCode, payload, token);
      } else {
        result = await examApi.createExam(payload, token);
      }

      if (result.success !== false) { // Assuming updateExam might return bare object without success boolean wrapper if not aligned perfectly, so just check not explicitly false
        toast.success(editingExamCode ? t('examUpdatedSuccessfully') : t('examCreatedSuccessfully'));

        // Reset form
        cancelEdit();

        // Refresh list
        refreshExams();

        // Refresh metadata to get newly added categories/tags
        const metadata = await examApi.getMetadata(token);
        setAvailableCategories(metadata.categories);
        setAvailableTags(metadata.tags);
      } else {
        toast.error(result.message || t('failedToCreateExam'));
      }

    } catch (error: any) {
      console.error('Error creating exam:', error);
      toast.error(error.message || t('failedToCreateExam'));
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleDelete = (id: string) => {
    if (!token) return;
    setExamToDelete(id);
  };

  const confirmDeleteExam = async () => {
    if (!token || !examToDelete) return;

    try {
      await examApi.deleteExam(examToDelete, token);
      toast.success(t('examDeletedSuccessfully'));
      refreshExams();
    } catch (error: any) {
      console.error('Error deleting exam:', error);
      toast.error(t('failedToDeleteExam'));
    } finally {
      setExamToDelete(null);
    }
  };

  const handleDownloadExam = async (exam: any) => {
    if (!token) {
      toast.error(t('authenticationErrorPleaseLoginAgain'));
      return;
    }

    try {
      const blob = await examApi.downloadExam(exam.code, token);
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = `${String(exam.code).replace(/[^a-z0-9._-]/gi, '_')}.json`;
      document.body.appendChild(link);
      link.click();
      link.remove();
      URL.revokeObjectURL(url);
    } catch (error: any) {
      console.error('Failed to download exam:', error);
      toast.error(error.message || t('failedToDownloadExam'));
    }
  };

  const handleTransferExamOwnership = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!token || !examToTransfer) {
      toast.error(t('authenticationErrorPleaseLoginAgain'));
      return;
    }

    setIsTransferring(true);
    try {
      await examApi.transferExamOwnership(examToTransfer, transferEmail.trim(), token);
      toast.success(t('examOwnershipTransferred'));
      setExamToTransfer(null);
      setTransferEmail('');
      refreshExams();
    } catch (error: any) {
      console.error('Failed to transfer exam ownership:', error);
      const errorMessages: Record<string, string> = {
        ExamNotFound: 'examNotFound',
        Forbidden: 'ownershipTransferForbidden',
        UserNotFound: 'userNotFound',
        AlreadyOwner: 'alreadyExamOwner',
        InvalidEmail: 'invalidEmail',
      };
      toast.error(t(errorMessages[error.message] || 'failedToTransferExamOwnership'));
    } finally {
      setIsTransferring(false);
    }
  };

  const answerEntries = Object.entries(questionFormData.answers || {}) as [string, string][];

  return (
    <div className="min-h-screen bg-gray-100 dark:bg-gray-900 transition-colors">
      <div className="sticky top-0 z-50 border-b border-gray-200 bg-gray-100/95 py-4 backdrop-blur dark:border-gray-700 dark:bg-gray-900/95">
        <div className="container mx-auto px-4">
          <div className="flex items-center justify-between gap-3">
            <button
              type="button"
              onClick={() => navigate('/')}
              className="rounded-lg bg-white px-3 py-2 text-sm font-medium text-gray-700 transition-colors hover:bg-gray-50 dark:border-gray-600 dark:bg-gray-800 dark:text-gray-200 dark:hover:bg-gray-700"
            >
              ← Home
            </button>
            <h1 className="flex-1 min-w-0 truncate text-4xl font-bold text-gray-800 transition-colors dark:text-white">
              {t('manageExamsPageTitle')}
            </h1>
            <div className="flex flex-shrink-0 items-center gap-2">
              <UserMenu isExamManagementPage={true} />
              <LanguageToggle />
              <ThemeToggle />
            </div>
          </div>
        </div>
      </div>

      <div className="mx-auto max-w-8xl px-4 py-8">
        {/* Create Exam Form */}
        <div className="bg-white dark:bg-gray-800 rounded-lg shadow-md p-6 mb-8">
          <h2 className="text-xl font-bold text-gray-800 dark:text-white mb-4">
            {editingExamCode ? t('updateExam') : t('createNewExam')}
          </h2>
          <form onSubmit={handleSubmit} className="space-y-4">

            <div>
              <label className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">{t('examCodeUnique')}</label>
              <input
                type="text"
                name="code"
                value={formData.code}
                onChange={handleInputChange}
                disabled={!!editingExamCode}
                className="w-full px-3 py-2 border border-gray-300 dark:border-gray-600 rounded-lg focus:ring-blue-500 bg-white dark:bg-gray-700 text-gray-900 dark:text-white disabled:opacity-50"
                placeholder={t('examCodePlaceholder')}
                required
              />
            </div>

            <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
              <div>
                <label className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">{t('examNameEnglish')}</label>
                <input
                  type="text"
                  name="name_en"
                  value={formData.name_en}
                  onChange={handleInputChange}
                  className="w-full px-3 py-2 border border-gray-300 dark:border-gray-600 rounded-lg focus:ring-blue-500 bg-white dark:bg-gray-700 text-gray-900 dark:text-white"
                />
              </div>
              <div>
                <label className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">{t('examNameVietnamese')}</label>
                <input
                  type="text"
                  name="name_vi"
                  value={formData.name_vi}
                  onChange={handleInputChange}
                  className="w-full px-3 py-2 border border-gray-300 dark:border-gray-600 rounded-lg focus:ring-blue-500 bg-white dark:bg-gray-700 text-gray-900 dark:text-white"
                />
              </div>
              <div>
                <label className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">{t('examNameJapanese')}</label>
                <input
                  type="text"
                  name="name_ja"
                  value={formData.name_ja}
                  onChange={handleInputChange}
                  className="w-full px-3 py-2 border border-gray-300 dark:border-gray-600 rounded-lg focus:ring-blue-500 bg-white dark:bg-gray-700 text-gray-900 dark:text-white"
                />
              </div>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
              <div>
                <label className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">{t('descriptionEnglish')}</label>
                <textarea
                  name="desc_en"
                  value={formData.desc_en}
                  onChange={handleInputChange}
                  rows={2}
                  className="w-full px-3 py-2 border border-gray-300 dark:border-gray-600 rounded-lg focus:ring-blue-500 bg-white dark:bg-gray-700 text-gray-900 dark:text-white"
                />
              </div>
              <div>
                <label className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">{t('descriptionVietnamese')}</label>
                <textarea
                  name="desc_vi"
                  value={formData.desc_vi}
                  onChange={handleInputChange}
                  rows={2}
                  className="w-full px-3 py-2 border border-gray-300 dark:border-gray-600 rounded-lg focus:ring-blue-500 bg-white dark:bg-gray-700 text-gray-900 dark:text-white"
                />
              </div>
              <div>
                <label className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">{t('descriptionJapanese')}</label>
                <textarea
                  name="desc_ja"
                  value={formData.desc_ja}
                  onChange={handleInputChange}
                  rows={2}
                  className="w-full px-3 py-2 border border-gray-300 dark:border-gray-600 rounded-lg focus:ring-blue-500 bg-white dark:bg-gray-700 text-gray-900 dark:text-white"
                />
              </div>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
              <div>
                <label className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">{t('category')}</label>
                <input
                  type="text"
                  name="category"
                  list="category-options"
                  value={formData.category}
                  onChange={handleInputChange}
                  className="w-full px-3 py-2 border border-gray-300 dark:border-gray-600 rounded-lg focus:ring-blue-500 bg-white dark:bg-gray-700 text-gray-900 dark:text-white"
                />
                <datalist id="category-options">
                  {availableCategories.map(cat => <option key={cat} value={cat} />)}
                </datalist>
              </div>
              <div>
                <label className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">{t('difficulty')}</label>
                <select
                  name="difficulty"
                  value={formData.difficulty}
                  onChange={handleInputChange}
                  className="w-full px-3 py-2 border border-gray-300 dark:border-gray-600 rounded-lg focus:ring-blue-500 bg-white dark:bg-gray-700 text-gray-900 dark:text-white"
                >
                  <option value="Beginner">Beginner</option>
                  <option value="Intermediate">Intermediate</option>
                  <option value="Advanced">Advanced</option>
                </select>
              </div>
              <div>
                <label className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">{t('estimatedTimeMinutes')}</label>
                <input
                  type="number"
                  name="estimatedTime"
                  value={formData.estimatedTime}
                  onChange={handleInputChange}
                  className="w-full px-3 py-2 border border-gray-300 dark:border-gray-600 rounded-lg focus:ring-blue-500 bg-white dark:bg-gray-700 text-gray-900 dark:text-white"
                />
              </div>
            </div>

            <div>
              <label className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">{t('tagsCommaSeparated')}</label>
              <input
                type="text"
                name="tags"
                value={formData.tags}
                onChange={handleInputChange}
                className="w-full px-3 py-2 mb-2 border border-gray-300 dark:border-gray-600 rounded-lg focus:ring-blue-500 bg-white dark:bg-gray-700 text-gray-900 dark:text-white"
                placeholder={t('tagsPlaceholder')}
              />
              <div className="flex flex-wrap gap-1">
                {availableTags.map(tag => (
                  <button
                    key={tag}
                    type="button"
                    onClick={() => {
                      setFormData(prev => {
                        const newTags = prev.tags ? prev.tags.split(',').map(t => t.trim()).filter(t => t.toLowerCase() !== tag.toLowerCase()) : [];
                        return {
                          ...prev,
                          tags: newTags.length > 0 ? `${newTags.join(', ')}, ${tag}` : tag
                        };
                      });
                    }}
                    className="px-2 py-1 text-xs bg-gray-200 dark:bg-gray-700 rounded-md hover:bg-blue-200 dark:hover:bg-blue-800 text-gray-700 dark:text-gray-300 transition-colors"
                  >
                    +{tag}
                  </button>
                ))}
              </div>
            </div>

            <div>
              <label className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">{t('uploadQuestionsJson')}</label>
              <input
                type="file"
                accept=".json"
                ref={fileInputRef}
                onChange={handleFileChange}
                className="w-full px-3 py-2 border border-gray-300 dark:border-gray-600 rounded-lg focus:ring-blue-500 bg-white dark:bg-gray-700 text-gray-900 dark:text-white"
              />
              <p className="text-xs text-gray-500 mt-1">{t('uploadQuestionsJsonHint')}</p>
            </div>

            <label className="flex items-start gap-3 rounded-lg border border-gray-200 p-4 dark:border-gray-600">
              <input
                type="checkbox"
                name="isPublished"
                checked={formData.isPublished}
                onChange={handleInputChange}
                className="mt-1 h-4 w-4 rounded border-gray-300 text-blue-600 focus:ring-blue-500"
              />
              <span>
                <span className="block text-sm font-medium text-gray-800 dark:text-gray-200">
                  {t('publishExam')}
                </span>
                <span className="mt-1 block text-xs text-gray-500 dark:text-gray-400">
                  {t('publishExamDescription')}
                </span>
              </span>
            </label>

            <div className="flex gap-4">
              <button
                type="submit"
                disabled={isSubmitting}
                className={`flex-1 py-2 px-4 border border-transparent rounded-lg shadow-sm text-sm font-medium text-white 
                  ${isSubmitting ? 'bg-blue-400 cursor-not-allowed' : 'bg-blue-600 hover:bg-blue-700 transition-colors'}`}
              >
                {isSubmitting ? (editingExamCode ? t('updating') : t('creating')) : (editingExamCode ? t('updateExam') : t('createExam'))}
              </button>

              {editingExamCode && (
                <button
                  type="button"
                  onClick={cancelEdit}
                  disabled={isSubmitting}
                  className="flex-1 py-2 px-4 border border-gray-300 dark:border-gray-600 rounded-lg shadow-sm text-sm font-medium text-gray-700 dark:text-gray-300 bg-white dark:bg-gray-700 hover:bg-gray-50 dark:hover:bg-gray-600 transition-colors"
                >
                  {t('cancelEdit')}
                </button>
              )}
            </div>
          </form>
        </div>

        {/* My Exams List */}
        <div className="bg-white dark:bg-gray-800 rounded-lg shadow-md p-6">
          <h2 className="text-xl font-bold text-gray-800 dark:text-white mb-4">
            {t('myExams')}
            {!loadingExams && (
              <span className="ml-2 text-base font-normal text-gray-500 dark:text-gray-400">
                ({exams.length})
              </span>
            )}
          </h2>

          {loadingExams ? (
            <p className="text-gray-600 dark:text-gray-300">{t('loadingExams')}</p>
          ) : exams.length === 0 ? (
            <p className="text-gray-600 dark:text-gray-300">{t('noExamsFound')}</p>
          ) : (
            <div className="overflow-x-auto">
              <table className="min-w-full divide-y divide-gray-200 dark:divide-gray-700">
                <thead className="bg-gray-50 dark:bg-gray-800">
                  <tr>
                    <th className="px-6 py-3 text-left text-xs font-medium text-gray-500 dark:text-gray-400 uppercase tracking-wider">{t('code')}</th>
                    <th className="px-6 py-3 text-left text-xs font-medium text-gray-500 dark:text-gray-400 uppercase tracking-wider">{t('name')}</th>
                    <th className="px-6 py-3 text-left text-xs font-medium text-gray-500 dark:text-gray-400 uppercase tracking-wider">{t('category')}</th>
                    <th className="px-6 py-3 text-left text-xs font-medium text-gray-500 dark:text-gray-400 uppercase tracking-wider">{t('questions')}</th>
                    <th className="px-6 py-3 text-left text-xs font-medium text-gray-500 dark:text-gray-400 uppercase tracking-wider">{t('visibility')}</th>
                    <th className="px-6 py-3 text-right text-xs font-medium text-gray-500 dark:text-gray-400 uppercase tracking-wider">{t('actions')}</th>
                  </tr>
                </thead>
                <tbody className="bg-white dark:bg-gray-900 divide-y divide-gray-200 dark:divide-gray-700">
                  {exams.map((exam) => {
                    const nameStr = typeof exam.name === 'string' ? exam.name : ((exam.name as any)?.en || (exam.name as any)?.vi || t('untitled'));
                    return (
                      <tr
                        key={exam.code}
                        onClick={() => setSelectedExamCode(exam.code)}
                        className={`cursor-pointer ${
                          selectedExamCode === exam.code
                            ? 'bg-blue-100 dark:bg-blue-900/40'
                            : 'hover:bg-gray-50 dark:hover:bg-gray-800'
                        }`}
                      >
                        <td className="px-6 py-4 whitespace-nowrap text-sm font-medium text-gray-900 dark:text-white">
                          {exam.code}
                        </td>
                        <td className="px-6 py-4 whitespace-nowrap text-sm text-gray-500 dark:text-gray-400">
                          {nameStr}
                        </td>
                        <td className="px-6 py-4 whitespace-nowrap text-sm text-gray-500 dark:text-gray-400">
                          {exam.category}
                        </td>
                        <td className="px-6 py-4 whitespace-nowrap text-sm text-gray-500 dark:text-gray-400">
                          {exam.questionCount}
                        </td>
                        <td className="px-6 py-4 whitespace-nowrap text-sm">
                          <span className={`inline-flex rounded-full px-2 py-1 text-xs font-semibold ${
                            exam.isPublished !== false
                              ? 'bg-green-100 text-green-800 dark:bg-green-900/40 dark:text-green-300'
                              : 'bg-gray-100 text-gray-700 dark:bg-gray-700 dark:text-gray-300'
                          }`}>
                            {exam.isPublished !== false ? t('published') : t('private')}
                          </span>
                        </td>
                        <td className="px-6 py-4 whitespace-nowrap text-right text-sm font-medium">
                          {/* Fixed-width badge slot keeps every row's buttons in the same columns. */}
                          <div className="flex items-center justify-end gap-4">
                            <button
                              type="button"
                              onClick={() => handleEditClick(exam)}
                              className="text-blue-600 hover:text-blue-900 dark:text-blue-400 dark:hover:text-blue-300"
                            >
                              {t('edit')}
                            </button>
                            <button
                              type="button"
                              onClick={() => openQuestionModal(exam)}
                              className="text-indigo-600 hover:text-indigo-900 dark:text-indigo-400 dark:hover:text-indigo-300"
                            >
                              {t('editQuestion')}
                            </button>
                            <button
                              type="button"
                              onClick={() => handleDownloadExam(exam)}
                              className="text-green-600 hover:text-green-900 dark:text-green-400 dark:hover:text-green-300"
                            >
                              {t('downloadExam')}
                            </button>
                            <button
                              type="button"
                              onClick={() => setReportsExamCode(exam.code)}
                              className="inline-flex items-center gap-1 text-orange-600 hover:text-orange-900 dark:text-orange-400 dark:hover:text-orange-300"
                            >
                              {t('viewReports')}
                              <ReportCountBadge count={exam.openReportCount} label={t('openReports')} />
                            </button>
                            <button
                              type="button"
                              onClick={() => {
                                setExamToTransfer(exam.code);
                                setTransferEmail('');
                              }}
                              className="text-purple-600 hover:text-purple-900 dark:text-purple-400 dark:hover:text-purple-300"
                            >
                              {t('transferExamOwnership')}
                            </button>
                            <button
                              type="button"
                              onClick={() => handleDelete(exam.code)}
                              className="text-red-600 hover:text-red-900 dark:text-red-400 dark:hover:text-red-300"
                            >
                              {t('delete')}
                            </button>
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>

        <ConfirmModal
          isOpen={!!examToDelete}
          onClose={() => setExamToDelete(null)}
          onConfirm={confirmDeleteExam}
          title={t('delete')}
          message={t('confirmDeleteExam')}
          confirmText={t('delete')}
          cancelText={t('cancel')}
          confirmButtonColor="red"
        />

        {examToTransfer && (
          <div className="fixed inset-0 z-50 overflow-y-auto">
            <div className="flex min-h-screen items-center justify-center p-4">
              <button
                type="button"
                aria-label={t('cancel')}
                className="fixed inset-0 h-full w-full cursor-default bg-black bg-opacity-50"
                onClick={() => {
                  if (!isTransferring) setExamToTransfer(null);
                }}
              />
              <form
                onSubmit={handleTransferExamOwnership}
                className="relative w-full max-w-md rounded-lg bg-white p-6 shadow-xl dark:bg-gray-800"
              >
                <h3 className="mb-2 text-lg font-medium text-gray-900 dark:text-gray-100">
                  {t('transferExamOwnershipTitle')}
                </h3>
                <p className="mb-4 text-sm text-gray-600 dark:text-gray-300">
                  {t('transferExamOwnershipMessage')}
                </p>
                <label className="mb-5 block">
                  <span className="mb-1 block text-sm font-medium text-gray-700 dark:text-gray-200">
                    {t('newOwnerEmail')}
                  </span>
                  <input
                    ref={transferEmailInputRef}
                    type="email"
                    required
                    autoComplete="email"
                    value={transferEmail}
                    onChange={event => setTransferEmail(event.target.value)}
                    className="w-full rounded-lg border border-gray-300 bg-gray-50 px-3 py-2 text-gray-900 dark:border-gray-600 dark:bg-gray-900 dark:text-white"
                  />
                </label>
                <div className="flex justify-end gap-3">
                  <button
                    type="button"
                    disabled={isTransferring}
                    onClick={() => setExamToTransfer(null)}
                    className="rounded-md border border-gray-300 px-4 py-2 text-sm font-medium text-gray-700 hover:bg-gray-50 disabled:opacity-50 dark:border-gray-600 dark:text-gray-200 dark:hover:bg-gray-700"
                  >
                    {t('cancel')}
                  </button>
                  <button
                    type="submit"
                    disabled={isTransferring}
                    className="rounded-md bg-purple-600 px-4 py-2 text-sm font-medium text-white hover:bg-purple-700 disabled:cursor-not-allowed disabled:opacity-50"
                  >
                    {isTransferring ? t('transferring') : t('transfer')}
                  </button>
                </div>
              </form>
            </div>
          </div>
        )}

        <ExamReportsModal
          examCode={reportsExamCode}
          token={token}
          onEditQuestion={(topicNumber, questionNumber) => {
            if (reportsExamCode) openQuestionEditor(reportsExamCode, topicNumber, questionNumber);
          }}
          onClose={() => {
            setReportsExamCode(null);
            // Resolving reports changes the open counts in the list and header.
            refreshExams();
            notifyReportsChanged();
          }}
        />

        {questionModalOpen && (
          <div className="fixed inset-0 z-50 flex items-start justify-center overflow-y-auto bg-black/40 p-4">
            <div className="w-full max-w-6xl max-h-[90vh] overflow-hidden rounded-2xl bg-white dark:bg-gray-900 shadow-xl">
              <div className="flex items-center justify-between border-b border-gray-200 dark:border-gray-700 px-6 py-4">
                <h3 className="text-lg font-semibold text-gray-900 dark:text-white">{t('editQuestionModalTitle')}</h3>
                <button
                  type="button"
                  onClick={closeQuestionModal}
                  className="text-gray-500 hover:text-gray-700 dark:text-gray-300"
                >
                  {t('close')}
                </button>
              </div>
              <div className="space-y-4 overflow-y-auto px-6 py-5 max-h-[calc(90vh-5rem)]">
                <div className="grid gap-4 md:grid-cols-3">
                  <div>
                    <label className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">{t('examCode')}</label>
                    <input
                      type="text"
                      value={selectedQuestionExamCode || ''}
                      disabled
                      className="w-full px-3 py-2 border border-gray-300 dark:border-gray-600 rounded-lg bg-gray-100 dark:bg-gray-800 text-gray-900 dark:text-white"
                    />
                  </div>
                  <div>
                    <label className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">{t('topic')}</label>
                    <input
                      type="number"
                      min={1}
                      value={topicNumberInput}
                      onChange={e => setTopicNumberInput(e.target.value)}
                      className="w-full px-3 py-2 border border-gray-300 dark:border-gray-600 rounded-lg bg-white dark:bg-gray-700 text-gray-900 dark:text-white"
                    />
                  </div>
                  <div>
                    <label className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">{t('questionNumber')}</label>
                    <input
                      type="number"
                      min={1}
                      value={questionNumberInput}
                      onChange={handleQuestionNumberChange}
                      className="w-full px-3 py-2 border border-gray-300 dark:border-gray-600 rounded-lg bg-white dark:bg-gray-700 text-gray-900 dark:text-white"
                    />
                  </div>
                </div>

                <div className="flex flex-wrap gap-3">
                  <button
                    type="button"
                    onClick={() => loadQuestionDetails()}
                    disabled={isQuestionLoading || !questionNumberInput}
                    className={`px-4 py-2 rounded-lg text-sm font-medium text-white ${isQuestionLoading || !questionNumberInput ? 'bg-gray-400 cursor-not-allowed' : 'bg-indigo-600 hover:bg-indigo-700'} transition-colors`}
                  >
                    {isQuestionLoading ? t('loadingQuestion') : t('loadQuestion')}
                  </button>
                  <button
                    type="button"
                    onClick={closeQuestionModal}
                    className="px-4 py-2 rounded-lg border border-gray-300 dark:border-gray-600 text-sm font-medium text-gray-700 dark:text-gray-200 bg-white dark:bg-gray-800 hover:bg-gray-50 dark:hover:bg-gray-700 transition-colors"
                  >
                    {t('close')}
                  </button>
                </div>

                {selectedQuestion && (
                  <div className="space-y-4 rounded-xl border border-gray-200 dark:border-gray-700 bg-gray-50 dark:bg-gray-800 p-4">
                    <div>
                      <label className="block text-sm font-medium text-gray-700 dark:text-gray-200 mb-1">{t('questionText')}</label>
                      <textarea
                        name="question_text"
                        value={questionFormData.question_text}
                        onChange={handleQuestionFormChange}
                        rows={5}
                        className="w-full px-3 py-2 border border-gray-300 dark:border-gray-600 rounded-lg bg-white dark:bg-gray-700 text-gray-900 dark:text-white resize-y"
                      />
                    </div>

                    <div className="rounded-xl border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-900 p-4">
                      <div className="flex items-center justify-between mb-3">
                        <div>
                          <div className="flex items-center gap-2">
                            <p className="text-sm font-semibold text-gray-700 dark:text-gray-100">{t('answers')}</p>
                            <div className="relative">
                              <button
                                ref={(el) => {
                                  hintButtonRefs.current.answers = el;
                                }}
                                type="button"
                                tabIndex={-1}
                                onClick={() => setShowAnswersHint(prev => !prev)}
                                className="inline-flex h-5 w-5 items-center justify-center rounded-full bg-gray-200 text-xs font-semibold text-gray-600 hover:bg-gray-300 dark:bg-gray-700 dark:text-gray-300"
                                aria-label={t('helpTooltipLabel')}
                              >
                                ?
                              </button>
                              {showAnswersHint && (
                                <div
                                  ref={(el) => {
                                    hintPopupRefs.current.answers = el;
                                  }}
                                  className="absolute left-0 top-7 z-10 w-64 rounded-lg border border-gray-200 bg-white p-3 text-xs shadow-lg dark:border-gray-700 dark:bg-gray-800"
                                >
                                  <p className="font-semibold text-gray-800 dark:text-gray-100">{t('answerKeyHintTitle')}</p>
                                  <ul className="mt-1 space-y-1 text-gray-600 dark:text-gray-300">
                                    {answerKeyHintItems.map(item => (
                                      <li key={item}>• {item}</li>
                                    ))}
                                  </ul>
                                </div>
                              )}
                            </div>
                          </div>
                        </div>
                        <div className="grid gap-2 sm:grid-cols-[1fr_3fr]">
                          <input
                            type="text"
                            placeholder={t('key')}
                            value={newAnswerKey}
                            onChange={e => setNewAnswerKey(e.target.value)}
                            className="px-3 py-2 border border-gray-300 dark:border-gray-600 rounded-lg bg-gray-50 dark:bg-gray-800 text-gray-900 dark:text-white"
                          />
                          <input
                            type="text"
                            placeholder={t('value')}
                            value={newAnswerValue}
                            onChange={e => setNewAnswerValue(e.target.value)}
                            className="px-3 py-2 border border-gray-300 dark:border-gray-600 rounded-lg bg-gray-50 dark:bg-gray-800 text-gray-900 dark:text-white"
                          />
                        </div>
                      </div>
                      <button
                        type="button"
                        onClick={addAnswer}
                        className="mb-4 inline-flex items-center rounded-lg bg-indigo-600 px-4 py-2 text-sm font-medium text-white hover:bg-indigo-700"
                      >
                        {t('addAnswer')}
                      </button>
                      <div className="space-y-3">
                        {answerEntries.sort(([keyA], [keyB]) => keyA.localeCompare(keyB)).map(([key, value]) => (
                          <div key={key} className="grid gap-2 md:grid-cols-[120px_1fr_auto] items-start">
                            <input
                              type="text"
                              value={key}
                              onChange={e => handleAnswerKeyChange(key, e.target.value)}
                              className="w-full px-3 py-2 border border-gray-300 dark:border-gray-600 rounded-lg bg-gray-50 dark:bg-gray-800 text-gray-900 dark:text-white"
                            />
                            <textarea
                              rows={3}
                              value={value}
                              onChange={e => handleAnswerValueChange(key, e.target.value)}
                              className="w-full resize-y px-3 py-2 border border-gray-300 dark:border-gray-600 rounded-lg bg-gray-50 dark:bg-gray-800 text-gray-900 dark:text-white"
                            />
                            <button
                              type="button"
                              onClick={() => removeAnswer(key)}
                              className="inline-flex items-center justify-center rounded-lg border border-red-300 bg-red-50 px-3 py-2 text-sm font-medium text-red-700 hover:bg-red-100"
                            >
                              {t('remove')}
                            </button>
                          </div>
                        ))}
                      </div>
                    </div>

                    <div className="grid gap-4 md:grid-cols-2">
                      <div>
                        <div className="mb-1 flex items-center gap-2">
                          <label className="text-sm font-medium text-gray-700 dark:text-gray-300">{t('suggestedAnswer')}</label>
                          <div className="relative">
                            <button
                              ref={(el) => {
                                hintButtonRefs.current.answer = el;
                              }}
                              type="button"
                              tabIndex={-1}
                              onClick={() => setShowAnswerHint(prev => !prev)}
                              className="inline-flex h-5 w-5 items-center justify-center rounded-full bg-gray-200 text-xs font-semibold text-gray-600 hover:bg-gray-300 dark:bg-gray-700 dark:text-gray-300"
                              aria-label={t('helpTooltipLabel')}
                            >
                              ?
                            </button>
                            {showAnswerHint && (
                              <div
                                ref={(el) => {
                                  hintPopupRefs.current.answer = el;
                                }}
                                className="absolute left-0 top-7 z-10 w-64 rounded-lg border border-gray-200 bg-white p-3 text-xs shadow-lg dark:border-gray-700 dark:bg-gray-800"
                              >
                                <p className="font-semibold text-gray-800 dark:text-gray-100">{t('answerHintTitle')}</p>
                                <ul className="mt-1 space-y-1 text-gray-600 dark:text-gray-300">
                                  {answerHintItems.map(item => (
                                    <li key={item}>• {item}</li>
                                  ))}
                                </ul>
                              </div>
                            )}
                          </div>
                        </div>
                        <input
                          type="text"
                          name="suggested_answer"
                          value={questionFormData.suggested_answer}
                          onChange={handleQuestionFormChange}
                          className="w-full px-3 py-2 border border-gray-300 dark:border-gray-600 rounded-lg bg-white dark:bg-gray-700 text-gray-900 dark:text-white"
                        />
                      </div>
                      <div>
                        <div className="mb-1 flex items-center gap-2">
                          <label className="text-sm font-medium text-gray-700 dark:text-gray-300">{t('answer')}</label>
                          <div className="relative">
                            <button
                              ref={(el) => {
                                hintButtonRefs.current.answerField = el;
                              }}
                              type="button"
                              tabIndex={-1}
                              onClick={() => setShowAnswerFieldHint(prev => !prev)}
                              className="inline-flex h-5 w-5 items-center justify-center rounded-full bg-gray-200 text-xs font-semibold text-gray-600 hover:bg-gray-300 dark:bg-gray-700 dark:text-gray-300"
                              aria-label={t('helpTooltipLabel')}
                            >
                              ?
                            </button>
                            {showAnswerFieldHint && (
                              <div
                                ref={(el) => {
                                  hintPopupRefs.current.answerField = el;
                                }}
                                className="absolute left-0 top-7 z-10 w-64 rounded-lg border border-gray-200 bg-white p-3 text-xs shadow-lg dark:border-gray-700 dark:bg-gray-800"
                              >
                                <p className="font-semibold text-gray-800 dark:text-gray-100">{t('answerFieldHintTitle')}</p>
                                <ul className="mt-1 space-y-1 text-gray-600 dark:text-gray-300">
                                  {answerHintItems.map(item => (
                                    <li key={item}>• {item}</li>
                                  ))}
                                </ul>
                              </div>
                            )}
                          </div>
                        </div>
                        <input
                          type="text"
                          name="answer"
                          value={questionFormData.answer}
                          onChange={handleQuestionFormChange}
                          className="w-full px-3 py-2 border border-gray-300 dark:border-gray-600 rounded-lg bg-white dark:bg-gray-700 text-gray-900 dark:text-white"
                        />
                      </div>
                    </div>

                    <div className="grid gap-4 md:grid-cols-[4fr_1fr]">
                      <div>
                        <label className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">{t('link')}</label>
                        <input
                          type="text"
                          name="link"
                          value={questionFormData.link}
                          onChange={handleQuestionFormChange}
                          className="w-full px-3 py-2 border border-gray-300 dark:border-gray-600 rounded-lg bg-white dark:bg-gray-700 text-gray-900 dark:text-white"
                        />
                      </div>
                      <div className="flex items-center gap-3 pt-6">
                        <input
                          id="multiple_choice"
                          type="checkbox"
                          name="multiple_choice"
                          checked={questionFormData.multiple_choice}
                          onChange={handleQuestionFormChange}
                          className="h-4 w-4 rounded border-gray-300 text-indigo-600 focus:ring-indigo-500"
                        />
                        <label htmlFor="multiple_choice" className="text-sm font-medium text-gray-700 dark:text-gray-300">{t('multipleChoice')}</label>
                      </div>
                    </div>

                    <div className="rounded-xl border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-900 p-4">
                      <p className="text-sm font-semibold text-gray-700 dark:text-gray-100 mb-3">{t('questionImages')}</p>
                      <div className="grid gap-2 sm:grid-cols-[4fr_1fr] mb-3">
                        <input
                          type="text"
                          placeholder={t('newQuestionImageUrl')}
                          value={newQuestionImageUrl}
                          onChange={e => setNewQuestionImageUrl(e.target.value)}
                          className="w-full px-3 py-2 border border-gray-300 dark:border-gray-600 rounded-lg bg-gray-50 dark:bg-gray-800 text-gray-900 dark:text-white"
                        />
                        <button
                          type="button"
                          onClick={addQuestionImage}
                          className="rounded-lg bg-indigo-600 px-4 py-2 text-sm font-medium text-white hover:bg-indigo-700"
                        >
                          {t('addImage')}
                        </button>
                      </div>
                      <div className="space-y-2">
                        {(questionFormData.question_images || []).map((url: string, index: number) => (
                          <div key={`${url}-${index}`} className="flex items-center justify-between rounded-lg border border-gray-300 dark:border-gray-700 bg-gray-50 dark:bg-gray-800 px-3 py-2">
                            <span className="truncate text-sm text-gray-700 dark:text-gray-200">{url}</span>
                            <button
                              type="button"
                              onClick={() => removeQuestionImage(index)}
                              className="text-sm font-medium text-red-600 hover:text-red-800"
                            >
                              {t('delete')}
                            </button>
                          </div>
                        ))}
                      </div>
                    </div>

                    <div className="rounded-xl border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-900 p-4">
                      <p className="text-sm font-semibold text-gray-700 dark:text-gray-100 mb-3">{t('answerImages')}</p>
                      <div className="grid gap-2 sm:grid-cols-[4fr_1fr] mb-3">
                        <input
                          type="text"
                          placeholder={t('newAnswerImageUrl')}
                          value={newAnswerImageUrl}
                          onChange={e => setNewAnswerImageUrl(e.target.value)}
                          className="w-full px-3 py-2 border border-gray-300 dark:border-gray-600 rounded-lg bg-gray-50 dark:bg-gray-800 text-gray-900 dark:text-white"
                        />
                        <button
                          type="button"
                          onClick={addAnswerImage}
                          className="rounded-lg bg-indigo-600 px-4 py-2 text-sm font-medium text-white hover:bg-indigo-700"
                        >
                          {t('addImage')}
                        </button>
                      </div>
                      <div className="space-y-2">
                        {(questionFormData.answer_images || []).map((url: string, index: number) => (
                          <div key={`${url}-${index}`} className="flex items-center justify-between rounded-lg border border-gray-300 dark:border-gray-700 bg-gray-50 dark:bg-gray-800 px-3 py-2">
                            <span className="truncate text-sm text-gray-700 dark:text-gray-200">{url}</span>
                            <button
                              type="button"
                              onClick={() => removeAnswerImage(index)}
                              className="text-sm font-medium text-red-600 hover:text-red-800"
                            >
                              {t('delete')}
                            </button>
                          </div>
                        ))}
                      </div>
                    </div>

                    <div className="flex justify-end">
                      <button
                        type="button"
                        onClick={saveQuestionDetails}
                        disabled={isQuestionSaving}
                        className={`px-4 py-2 rounded-lg text-sm font-medium text-white ${isQuestionSaving ? 'bg-gray-400 cursor-not-allowed' : 'bg-green-600 hover:bg-green-700'} transition-colors`}
                      >
                        {isQuestionSaving ? t('saving') : t('save')}
                      </button>
                    </div>
                  </div>
                )}
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  );
};

export default ManageExamsPage;
