import { useEffect, useState } from 'react';
import { examApi } from '../services/examApi';

const REPORTS_CHANGED = 'examtopics:reports-changed';

// Bumped on every change notice; an in-flight request for the same token and
// generation is shared, so remounts (and StrictMode) do not send duplicates.
let generation = 0;
let inFlight: { key: string; promise: Promise<number> } | null = null;

function loadCount(token: string): Promise<number> {
  const key = `${generation}:${token}`;
  if (inFlight?.key === key) return inFlight.promise;
  const promise = examApi.getOpenReportCount(token).finally(() => {
    if (inFlight?.promise === promise) inFlight = null;
  });
  inFlight = { key, promise };
  return promise;
}

// Call after reports change (for example when an owner resolves some) so every
// open-report indicator reloads its count.
export const notifyReportsChanged = () => {
  generation += 1;
  window.dispatchEvent(new Event(REPORTS_CHANGED));
};

// Open reports across the signed-in user's own exams. Zero when signed out or
// when the count cannot be loaded: the indicator is a hint, not a blocker.
export const useOpenReportCount = (token: string | null) => {
  const [count, setCount] = useState(0);
  const [version, setVersion] = useState(generation);

  useEffect(() => {
    const reload = () => setVersion(generation);
    window.addEventListener(REPORTS_CHANGED, reload);
    return () => window.removeEventListener(REPORTS_CHANGED, reload);
  }, []);

  useEffect(() => {
    if (!token) {
      setCount(0);
      return undefined;
    }
    let active = true;
    loadCount(token)
      .then((value) => { if (active) setCount(value); })
      .catch(() => { if (active) setCount(0); });
    return () => { active = false; };
  }, [token, version]);

  return count;
};
