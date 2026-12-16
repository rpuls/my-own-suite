// The step list Suite Manager shows while a long operation runs: an app install or
// update, or the apps a suite address move rebuilds one at a time. Named stages
// that can fail one by one say what a spinning button cannot.

import { useEffect, useRef, useState } from 'react';

import { Notice, Spinner, type SpinnerReason } from './ui';

export type ProgressStep = {
  detail: string;
  id: string;
  label: string;
  reason?: SpinnerReason;
  seconds?: number;
  status: 'complete' | 'failed' | 'pending' | 'running' | 'skipped';
};

export function setStep<T extends ProgressStep>(steps: T[], id: T['id'], status: ProgressStep['status']): T[] {
  return steps.map((step) => (step.id === id ? { ...step, status } : step));
}

// Shown once a step has run long enough to make someone wonder whether it still runs.
function elapsed(step: ProgressStep) {
  if (step.status !== 'running' || step.seconds === undefined || step.seconds < 10) return '';
  const minutes = Math.floor(step.seconds / 60);
  return minutes ? `${minutes} min ${String(step.seconds % 60).padStart(2, '0')} s` : `${step.seconds} s`;
}

// Every step is seen running for at least this long, however fast the work behind it was.
const STEP_SHOWN_MS = 1000;

const finished = (step: ProgressStep) => step.status === 'complete' || step.status === 'failed' || step.status === 'skipped';

function leadingFinished(steps: ProgressStep[]) {
  const next = steps.findIndex((step) => !finished(step));
  return next === -1 ? steps.length : next;
}

// The steps as the owner sees them: outcomes are revealed one step at a time, so a step that
// finished between two looks at the server still runs on screen before the next one starts.
// A list that is already finished when it first appears is shown as it is, not replayed.
function usePacedSteps(steps: ProgressStep[]) {
  const done = leadingFinished(steps);
  const [revealed, setRevealed] = useState(done);
  const shown = Math.min(revealed, done);
  const runningAt = shown < steps.length && (shown < done ? steps[shown]!.status !== 'skipped' : steps[shown]!.status === 'running') ? shown : -1;
  const runningSince = useRef({ index: -1, at: 0 });
  // The last outcome stays in view for a step's length before the list counts as done.
  const [finishing, setFinishing] = useState(false);

  useEffect(() => {
    if (runningSince.current.index !== runningAt) runningSince.current = { index: runningAt, at: Date.now() };
    if (revealed !== shown) setRevealed(shown);
    if (shown === done) return undefined;
    const wait = runningAt === shown ? runningSince.current.at + STEP_SHOWN_MS - Date.now() : 0;
    const timer = window.setTimeout(() => {
      setRevealed(shown + 1);
      if (shown + 1 === done) setFinishing(true);
    }, Math.max(0, wait));
    return () => window.clearTimeout(timer);
  }, [done, revealed, runningAt, shown]);

  useEffect(() => {
    if (!finishing) return undefined;
    const timer = window.setTimeout(() => setFinishing(false), STEP_SHOWN_MS);
    return () => window.clearTimeout(timer);
  }, [finishing]);

  const paced = steps.map((step, index): ProgressStep => {
    if (index < shown) return step;
    if (index === shown && shown < done) return { ...step, status: step.status === 'skipped' ? 'skipped' : 'running' };
    return index > shown && index <= done ? { ...step, status: 'pending' } : step;
  });
  return { behind: shown < done, finishing, paced };
}

// onActive says whether the list still has something to show: a step running, or outcomes not yet
// revealed. A screen that hides the list when its job ends keeps it until this turns false.
export function ProgressSteps({ error, errorTitle, onActive, steps }: { error: string; errorTitle: string; onActive?: (active: boolean) => void; steps: ProgressStep[] }) {
  const { behind, finishing, paced } = usePacedSteps(steps);
  const active = behind || finishing || steps.some((step) => step.status === 'running');
  const reportActive = useRef(onActive);
  reportActive.current = onActive;
  useEffect(() => { reportActive.current?.(active); }, [active]);
  useEffect(() => () => reportActive.current?.(false), []);
  if (!steps.length) return null;
  return <div className="suite-app-install-progress" role="status" aria-live="polite">
    <ol>
      {paced.map((step) => <li className={`is-${step.status}`} key={step.id}>
        {step.status === 'running' ? <Spinner reason={step.reason} /> : <span className="suite-app-step-dot" aria-hidden="true" />}
        <span>
          {/* Hidden from the live region, which would otherwise announce every tick. */}
          <strong>{step.label}{elapsed(step) ? <span aria-hidden="true" className="suite-app-step-elapsed"> · {elapsed(step)}</span> : null}</strong>
          <small>{step.detail}</small>
        </span>
      </li>)}
    </ol>
    {error && !behind ? <Notice title={errorTitle} variant="error"><p>{error}</p></Notice> : null}
  </div>;
}
