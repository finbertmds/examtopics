import { useCallback, useEffect, useState } from 'react';
import { examApi } from '../services/examApi';
import { ExamReport, ExamReportStatus } from '../types';

// Loads one page of question reports for an exam the signed-in user owns.
export const useExamReports = (examCode: string | null, token: string | null) => {
  const [status, setStatus] = useState<ExamReportStatus>('open');
  const [page, setPage] = useState(1);
  const [reports, setReports] = useState<ExamReport[]>([]);
  const [totalPages, setTotalPages] = useState(0);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [reloadKey, setReloadKey] = useState(0);

  useEffect(() => {
    setStatus('open');
    setPage(1);
  }, [examCode]);

  useEffect(() => {
    if (!examCode || !token) return undefined;
    let active = true;
    setLoading(true);
    setError(null);
    examApi.getExamReports(examCode, status, page, token)
      .then((result) => {
        if (!active) return;
        setReports(result.reports);
        setTotalPages(result.pagination?.totalPages ?? 0);
      })
      .catch((err: unknown) => {
        if (!active) return;
        setReports([]);
        setError(err instanceof Error ? err.message : 'Failed to load reports');
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => { active = false; };
  }, [examCode, token, status, page, reloadKey]);

  const changeStatus = useCallback((next: ExamReportStatus) => {
    setStatus(next);
    setPage(1);
  }, []);

  const resolve = useCallback(async (reportId: string) => {
    if (!examCode || !token) return;
    await examApi.resolveReport(examCode, reportId, token);
    setReloadKey((key) => key + 1);
  }, [examCode, token]);

  return { status, changeStatus, page, setPage, totalPages, reports, loading, error, resolve };
};
