import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { LanguageProvider } from '../contexts/LanguageContext';
import { ThemeProvider } from '../contexts/ThemeContext';
import ManageExamsPage from './ManageExamsPage';

vi.mock('../contexts/AuthContext', () => ({
  useAuth: () => ({
    user: { id: 'owner', name: 'Owner', email: 'owner@example.test' },
    token: 'owner-token',
    isAuthenticated: true,
    isLoading: false,
    notice: null,
    retryRestore: () => {},
    login: () => {},
    logout: () => {},
  }),
}));

afterEach(() => {
  localStorage.clear();
  vi.unstubAllGlobals();
});

const report = {
  id: 'aaaaaaaaaaaaaaaaaaaaaaaa',
  topicNumber: 1,
  questionNumber: 2,
  reason: 'Incorrect answer',
  comment: '',
  status: 'open',
  createdAt: '2026-12-06T00:00:00.000Z',
  updatedAt: '2026-12-06T00:00:00.000Z',
  resolvedAt: null,
  reportedByOwner: false,
};

it('opens the Edit Question popup from a report with that question already loaded', async () => {
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  const requests: string[] = [];
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    requests.push(`${url.pathname}${url.search}`);
    switch (url.pathname) {
      case '/api/exams/me/created':
        return Response.json({ success: true, exams: [{ code: 'saa-c03', name: 'SAA', openReportCount: 1, isPublished: true }] });
      case '/api/exams/metadata/info': return Response.json({ categories: [], tags: [] });
      case '/api/exams/me/report-summary': return Response.json({ success: true, openReportCount: 1 });
      case '/api/exams/saa-c03/reports':
        return Response.json({ success: true, reports: [report], pagination: { page: 1, limit: 50, total: 1, totalPages: 1 } });
      case '/api/questions/saa-c03/2':
        return Response.json({ success: true, question: { topic_number: 1, question_number: 2, question_text: 'Reported question text', answers: { A: 'x' } } });
      default: throw new Error(`Unexpected request: ${url.pathname}`);
    }
  }));

  render(<ThemeProvider><LanguageProvider><MemoryRouter><ManageExamsPage /></MemoryRouter></LanguageProvider></ThemeProvider>);

  fireEvent.click(await screen.findByRole('button', { name: /^Reports/ }));
  const reports = await screen.findByRole('dialog', { name: /Question reports/ });
  fireEvent.click(await within(reports).findByRole('button', { name: 'Edit Question' }));

  // The editor loads the reported question without another click.
  await waitFor(() => expect(screen.getByDisplayValue('Reported question text')).toBeInTheDocument());
  expect(requests).toContain('/api/questions/saa-c03/2?topicNumber=1');
  expect(screen.getByDisplayValue('saa-c03')).toBeInTheDocument();
  expect(screen.getByDisplayValue('1')).toBeInTheDocument();
  expect(screen.getByDisplayValue('2')).toBeInTheDocument();
});
