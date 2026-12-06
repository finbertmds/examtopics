import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { LanguageProvider } from '../contexts/LanguageContext';
import { notifyReportsChanged } from '../hooks/useOpenReportCount';
import UserMenu from './UserMenu';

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

function stubSummary(counts: number[]) {
  const fetch = vi.fn(async (input: RequestInfo | URL) => {
    expect(new URL(String(input)).pathname).toBe('/api/exams/me/report-summary');
    return Response.json({ success: true, openReportCount: counts.shift() ?? 0 });
  });
  vi.stubGlobal('fetch', fetch);
  return fetch;
}

const renderMenu = () => render(<LanguageProvider><MemoryRouter><UserMenu /></MemoryRouter></LanguageProvider>);

it('shows the open report count next to the Manage Exams item only', async () => {
  const fetch = stubSummary([3, 0]);
  renderMenu();

  await waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
  const init = (fetch.mock.calls[0] as unknown[])[1] as RequestInit | undefined;
  expect(new Headers(init?.headers).get('Authorization')).toBe('Bearer owner-token');
  // Nothing extra on the avatar button.
  const menuButton = screen.getByRole('button', { name: 'User menu' });
  expect(menuButton).not.toHaveTextContent('3');

  fireEvent.click(menuButton);
  const item = await screen.findByRole('button', { name: /Manage Exams/ });
  await waitFor(() => expect(item).toHaveTextContent('3'));
  expect(screen.getByLabelText('3 open reports')).toBeInTheDocument();

  // Resolving reports elsewhere reloads the count; at zero no badge is shown.
  act(() => notifyReportsChanged());
  await waitFor(() => expect(screen.queryByLabelText(/open reports/)).not.toBeInTheDocument());
  expect(fetch).toHaveBeenCalledTimes(2);
});

it('shows no count when it cannot be loaded', async () => {
  const fetch = vi.fn(async () => new Response(null, { status: 500 }));
  vi.stubGlobal('fetch', fetch);
  renderMenu();
  await waitFor(() => expect(fetch).toHaveBeenCalled());
  fireEvent.click(screen.getByRole('button', { name: 'User menu' }));
  expect(screen.getByRole('button', { name: /Manage Exams/ })).toBeInTheDocument();
  expect(screen.queryByLabelText(/open reports/)).not.toBeInTheDocument();
});
