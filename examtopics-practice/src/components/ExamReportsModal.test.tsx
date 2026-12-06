import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { LanguageProvider } from '../contexts/LanguageContext';
import ExamReportsModal, { ReportCountBadge } from './ExamReportsModal';
import { examApi } from '../services/examApi';

afterEach(() => {
  localStorage.clear();
  vi.unstubAllGlobals();
});

const openReport = {
  id: 'aaaaaaaaaaaaaaaaaaaaaaaa',
  topicNumber: 1,
  questionNumber: 2,
  reason: 'Incorrect answer',
  comment: '<img src=x onerror=alert(1)> B is correct',
  status: 'open',
  createdAt: '2026-12-06T00:00:00.000Z',
  updatedAt: '2026-12-06T00:00:00.000Z',
  resolvedAt: null,
  reportedByOwner: false,
};

function stubReports(pages: Record<string, unknown[]>) {
  const calls: { method: string; path: string; status: string | null; body?: string }[] = [];
  const fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    calls.push({ method: init?.method ?? 'GET', path: url.pathname, status: url.searchParams.get('status'), body: init?.body as string | undefined });
    if (init?.method === 'PUT') {
      pages.open = [];
      return Response.json({ success: true, report: { ...openReport, status: 'resolved' } });
    }
    const reports = pages[url.searchParams.get('status') ?? 'open'] ?? [];
    return Response.json({ success: true, reports, pagination: { page: 1, limit: 50, total: reports.length, totalPages: reports.length ? 1 : 0 } });
  });
  vi.stubGlobal('fetch', fetch);
  return calls;
}

it('lists open reports as text and resolves one', async () => {
  const calls = stubReports({ open: [openReport], resolved: [] });
  render(<LanguageProvider><ExamReportsModal examCode="saa-c03" token="owner-token" onClose={() => {}} onEditQuestion={() => {}} /></LanguageProvider>);

  expect(await screen.findByText(/Incorrect answer/)).toBeInTheDocument();
  // Report text is rendered as text, never as HTML.
  expect(screen.getByText('<img src=x onerror=alert(1)> B is correct')).toBeInTheDocument();
  expect(document.querySelector('img')).toBeNull();
  expect(calls[0]).toMatchObject({ method: 'GET', path: '/api/exams/saa-c03/reports', status: 'open' });

  fireEvent.click(screen.getByRole('button', { name: 'Mark resolved' }));
  await waitFor(() => expect(calls.some((call) => call.method === 'PUT')).toBe(true));
  const put = calls.find((call) => call.method === 'PUT')!;
  expect(put.path).toBe('/api/exams/saa-c03/reports/aaaaaaaaaaaaaaaaaaaaaaaa');
  expect(JSON.parse(put.body!)).toEqual({ status: 'resolved' });
  expect(await screen.findByText('No reports.')).toBeInTheDocument();
});

it('shows an empty state and switches to resolved reports', async () => {
  const calls = stubReports({ open: [], resolved: [] });
  render(<LanguageProvider><ExamReportsModal examCode="saa-c03" token="owner-token" onClose={() => {}} onEditQuestion={() => {}} /></LanguageProvider>);
  expect(await screen.findByText('No reports.')).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Resolved' }));
  await waitFor(() => expect(calls.some((call) => call.status === 'resolved')).toBe(true));
});

it('renders nothing without an exam', () => {
  const { container } = render(<LanguageProvider><ExamReportsModal examCode={null} token="owner-token" onClose={() => {}} onEditQuestion={() => {}} /></LanguageProvider>);
  expect(container).toBeEmptyDOMElement();
});

it('shows the open report count in a fixed-width slot', () => {
  // At zero the badge keeps its width as an empty, hidden slot so the action
  // buttons stay aligned across rows.
  const { rerender } = render(<ReportCountBadge count={0} label="open reports" />);
  const empty = screen.getByTestId('report-count-empty');
  expect(empty).toBeEmptyDOMElement();
  expect(empty).toHaveAttribute('aria-hidden', 'true');
  expect(empty).toHaveClass('w-8');
  rerender(<ReportCountBadge label="open reports" />);
  expect(screen.getByTestId('report-count-empty')).toHaveClass('w-8');
  rerender(<ReportCountBadge count={3} label="open reports" />);
  expect(screen.getByLabelText('3 open reports')).toHaveTextContent('3');
  expect(screen.getByLabelText('3 open reports')).toHaveClass('w-8');
  rerender(<ReportCountBadge count={150} label="open reports" />);
  expect(screen.getByLabelText('150 open reports')).toHaveTextContent('99+');
});

it('keeps the open report count from the owner exam list', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ success: true, exams: [{ code: 'saa-c03', openReportCount: 2 }] })));
  await expect(examApi.getMyExams('owner-token')).resolves.toEqual([{ code: 'saa-c03', openReportCount: 2 }]);
});

it('links each report to its question and opens the question editor', async () => {
  stubReports({ open: [openReport], resolved: [] });
  const onEditQuestion = vi.fn();
  render(<LanguageProvider><ExamReportsModal examCode="a b" token="owner-token" onClose={() => {}} onEditQuestion={onEditQuestion} /></LanguageProvider>);

  const link = await screen.findByRole('link', { name: 'Topic 1, Question 2' });
  expect(link).toHaveAttribute('href', '/exam/a%20b?topicNumber=1&questionNumber=2');
  expect(link).toHaveAttribute('target', '_blank');
  expect(link.getAttribute('rel')).toContain('noopener');

  fireEvent.click(screen.getByRole('button', { name: 'Edit Question' }));
  expect(onEditQuestion).toHaveBeenCalledWith(1, 2);
});
