import React, { useState } from 'react';
import { toast } from 'react-toastify';
import { useLanguage } from '../contexts/LanguageContext';
import { useExamReports } from '../hooks/useExamReports';
import { ExamReportStatus } from '../types';

interface ExamReportsModalProps {
  examCode: string | null;
  token: string | null;
  onClose: () => void;
  // Opens the owner's Edit Question popup for the reported question.
  onEditQuestion: (topicNumber: number, questionNumber: number) => void;
}

// Exam page URL that scrolls to one question (read by ExamPage).
const questionPath = (examCode: string, topicNumber: number, questionNumber: number) =>
  `/exam/${encodeURIComponent(examCode)}?${new URLSearchParams({
    topicNumber: String(topicNumber),
    questionNumber: String(questionNumber),
  })}`;

// Owner view of question reports. Report text is rendered as plain React text.
const ExamReportsModal: React.FC<ExamReportsModalProps> = ({ examCode, token, onClose, onEditQuestion }) => {
  const { t } = useLanguage();
  const { status, changeStatus, page, setPage, totalPages, reports, loading, error, resolve } = useExamReports(examCode, token);
  const [resolvingId, setResolvingId] = useState<string | null>(null);

  if (!examCode) return null;

  const handleResolve = async (reportId: string) => {
    setResolvingId(reportId);
    try {
      await resolve(reportId);
      toast.success(t('reportResolved'));
    } catch (err) {
      toast.error(err instanceof Error ? err.message : t('errorResolvingReport'));
    } finally {
      setResolvingId(null);
    }
  };

  return (
    <div className="fixed inset-0 bg-black bg-opacity-50 flex items-center justify-center z-50 p-4" role="dialog" aria-modal="true" aria-labelledby="exam-reports-title">
      <div className="bg-white dark:bg-gray-800 rounded-lg shadow-xl max-w-3xl w-full max-h-[90vh] flex flex-col">
        <div className="flex justify-between items-center p-4 border-b border-gray-200 dark:border-gray-700">
          <h3 id="exam-reports-title" className="text-lg font-semibold text-gray-900 dark:text-white">
            {t('questionReports')} — {examCode}
          </h3>
          <button type="button" onClick={onClose} className="text-gray-500 hover:text-gray-700 dark:text-gray-400" aria-label={t('close')}>
            ✕
          </button>
        </div>

        <div className="p-4 flex gap-2">
          {(['open', 'resolved'] as ExamReportStatus[]).map((value) => (
            <button
              key={value}
              type="button"
              onClick={() => changeStatus(value)}
              aria-pressed={status === value}
              className={`px-3 py-1 rounded text-sm ${status === value ? 'bg-blue-600 text-white' : 'bg-gray-100 dark:bg-gray-700 text-gray-700 dark:text-gray-200'}`}
            >
              {value === 'open' ? t('reportStatusOpen') : t('reportStatusResolved')}
            </button>
          ))}
        </div>

        <div className="px-4 pb-4 overflow-y-auto flex-1">
          {loading && <p className="text-gray-500 dark:text-gray-400">{t('loading')}</p>}
          {!loading && error && <p className="text-red-600 dark:text-red-400">{error}</p>}
          {!loading && !error && reports.length === 0 && (
            <p className="text-gray-500 dark:text-gray-400">{t('noReports')}</p>
          )}
          {!loading && !error && reports.length > 0 && (
            <ul className="divide-y divide-gray-200 dark:divide-gray-700">
              {reports.map((report) => (
                <li key={report.id} className="py-3 flex justify-between gap-4">
                  <div className="min-w-0">
                    <p className="text-sm font-medium text-gray-900 dark:text-white">
                      <a
                        href={questionPath(examCode, report.topicNumber, report.questionNumber)}
                        target="_blank"
                        rel="noopener noreferrer"
                        title={t('viewQuestionInExam')}
                        className="text-blue-600 hover:underline dark:text-blue-400"
                      >
                        {t('topic')} {report.topicNumber}, {t('question')} {report.questionNumber}
                      </a>
                      {' — '}{report.reason}
                    </p>
                    {report.comment && (
                      <p className="text-sm text-gray-700 dark:text-gray-300 whitespace-pre-wrap break-words">{report.comment}</p>
                    )}
                    <p className="text-xs text-gray-500 dark:text-gray-400">
                      {new Date(report.createdAt).toLocaleString()}
                      {report.reportedByOwner ? ` · ${t('reportedByYou')}` : ''}
                    </p>
                  </div>
                  <div className="flex shrink-0 flex-col items-stretch gap-2 self-start">
                    <button
                      type="button"
                      onClick={() => onEditQuestion(report.topicNumber, report.questionNumber)}
                      className="px-3 py-1 text-sm rounded bg-indigo-600 text-white hover:bg-indigo-700"
                    >
                      {t('editQuestion')}
                    </button>
                    {report.status === 'open' && (
                      <button
                        type="button"
                        onClick={() => handleResolve(report.id)}
                        disabled={resolvingId === report.id}
                        className="px-3 py-1 text-sm rounded bg-green-600 text-white hover:bg-green-700 disabled:opacity-50"
                      >
                        {t('markResolved')}
                      </button>
                    )}
                  </div>
                </li>
              ))}
            </ul>
          )}
        </div>

        {totalPages > 1 && (
          <div className="flex justify-between items-center p-4 border-t border-gray-200 dark:border-gray-700">
            <button type="button" onClick={() => setPage(page - 1)} disabled={page <= 1} className="px-3 py-1 text-sm rounded bg-gray-100 dark:bg-gray-700 disabled:opacity-50">
              {t('previousPage')}
            </button>
            <span className="text-sm text-gray-600 dark:text-gray-300">{page} / {totalPages}</span>
            <button type="button" onClick={() => setPage(page + 1)} disabled={page >= totalPages} className="px-3 py-1 text-sm rounded bg-gray-100 dark:bg-gray-700 disabled:opacity-50">
              {t('nextPage')}
            </button>
          </div>
        )}
      </div>
    </div>
  );
};

// Number of open reports next to the exam's Reports button. It always takes the
// same width (an empty slot at zero) so action buttons line up across rows.
export const ReportCountBadge: React.FC<{ count?: number; label: string }> = ({ count, label }) => {
  if (!count) return <span className="inline-block w-8" aria-hidden="true" data-testid="report-count-empty" />;
  return (
    <span
      className="inline-flex w-8 justify-center rounded-full bg-red-600 text-xs font-semibold leading-5 text-white"
      aria-label={`${count} ${label}`}
      title={`${count} ${label}`}
    >
      {count > 99 ? '99+' : count}
    </span>
  );
};

export default ExamReportsModal;
