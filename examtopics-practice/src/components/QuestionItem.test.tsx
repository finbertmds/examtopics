import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { LanguageProvider } from '../contexts/LanguageContext';
import { QuestionItem } from './QuestionItem';

const auth = vi.hoisted(() => ({ token: null as string | null }));
vi.mock('../contexts/AuthContext', () => ({
  useAuth: () => ({ token: auth.token, isAuthenticated: !!auth.token }),
}));

afterEach(() => {
  auth.token = null;
  localStorage.clear();
  vi.unstubAllGlobals();
});

function renderQuestion() {
  Element.prototype.scrollIntoView = vi.fn();
  return render(
    <LanguageProvider>
      <QuestionItem
        question={{
          topic_number: 1,
          question_number: 2,
          answers: { A: 'First', B: 'Second' },
          suggested_answer: 'A',
          multiple_choice: false,
          question_text: 'Which option?',
        }}
        onAnswer={() => {}}
        onToggleTraining={() => {}}
        isMarkedForTraining={false}
        showAnswer={false}
        showCorrect
        showIncorrect
        isCurrentQuestion={false}
        examId="saa-c03"
      />
    </LanguageProvider>,
  );
}

// Reports are stored per user in MongoDB, so only signed-in users can send one.
it('hides the report button when signed out', () => {
  const fetch = vi.fn();
  vi.stubGlobal('fetch', fetch);
  renderQuestion();
  expect(screen.getByTitle('Copy Question')).toBeInTheDocument();
  expect(screen.queryByTitle('Report Question')).not.toBeInTheDocument();
  expect(fetch).not.toHaveBeenCalled();
});

it('sends a signed-in report to the backend', async () => {
  auth.token = 'reporter-token';
  const fetch = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) =>
    Response.json({ success: true, message: 'Report submitted successfully' }));
  vi.stubGlobal('fetch', fetch);
  renderQuestion();

  fireEvent.click(screen.getByTitle('Report Question'));
  fireEvent.change(screen.getByRole('combobox'), { target: { value: 'Incorrect answer' } });
  fireEvent.change(screen.getByRole('textbox'), { target: { value: 'B is correct' } });
  fireEvent.click(screen.getByRole('button', { name: 'Submit Report' }));

  await waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
  const [url, init] = fetch.mock.calls[0];
  expect(new URL(String(url)).pathname).toBe('/report');
  expect(init?.method).toBe('POST');
  expect(new Headers(init?.headers).get('Authorization')).toBe('Bearer reporter-token');
  expect(JSON.parse(String(init?.body))).toEqual({
    topicNumber: 1, questionNumber: 2, examId: 'saa-c03', reason: 'Incorrect answer', comment: 'B is correct',
  });
  await waitFor(() => expect(screen.queryByRole('button', { name: 'Submit Report' })).not.toBeInTheDocument());
});
