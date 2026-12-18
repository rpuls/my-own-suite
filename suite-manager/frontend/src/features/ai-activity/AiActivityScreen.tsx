import { useEffect, useMemo, useState } from 'react';

import { FilterChips, Icon, Notice, Spinner } from '../../components/ui';
import { aiActivity, aiRequest, type AiActivityEntry, type AiClient } from '../settings/ai/model';
import { AssistantAvatar } from './AssistantAvatar';
import { SourceIcon } from './SourceIcon';
import { plural, timelineOf, type TimelineRequest, type TimelineStep } from './timeline';

const AI_SETTINGS_PATH = '/suite-manager/settings#set-ai';
const DASHBOARD_HISTORY_PATH = '/suite-manager/customize#history';

function errorText(caught: unknown, fallback: string) {
  return caught instanceof Error ? caught.message : fallback;
}

function clock(at: string) {
  return new Date(at).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
}

function Step({ step }: { step: TimelineStep }) {
  const details = [step.count > 1 ? `${step.count} times` : null, step.detail].filter(Boolean).join(' · ');
  return <li className={`suite-ai-step suite-ai-step-${step.tone}`}>
    {step.tone === 'problem'
      ? <span aria-label="Refused" className="suite-ai-step-icon suite-ai-step-stop" role="img"><Icon name="shield" /></span>
      : step.sourceId ? <SourceIcon className="suite-ai-step-icon" id={step.sourceId} label={step.sourceName} size={22} /> : <span aria-label={step.sourceName} className="suite-ai-step-icon" role="img"><Icon name="apps" /></span>}
    <span className="suite-ai-step-text">{step.text}{details ? <span className="suite-ai-step-detail">{details}</span> : null}{step.undoable ? <> <a className="mos-link suite-ai-step-undo" href={DASHBOARD_HISTORY_PATH}>Undo</a></> : null}</span>
  </li>;
}

function Request({ client, request }: { client: AiClient | undefined; request: TimelineRequest }) {
  const notable = request.steps.some((step) => step.tone !== 'read');
  return <div className={`suite-ai-entry${request.clientRemoved ? ' is-removed' : ''}`}>
    <time className="suite-ai-entry-time" dateTime={request.at}>{clock(request.at)}</time>
    <AssistantAvatar assistant={client ?? { name: request.clientName }} />
    <article className="suite-ai-card">
      <header className="suite-ai-card-who">
        <span>{request.clientName}{request.clientRemoved ? <span className="suite-ai-card-removed"> · since removed</span> : null}</span>
        {notable && !request.clientRemoved ? <a className="suite-ai-card-notyou" href={AI_SETTINGS_PATH}>Not you?</a> : null}
      </header>
      <ul className="suite-ai-steps">{request.steps.map((step) => <Step key={step.key} step={step} />)}</ul>
    </article>
  </div>;
}

// An assistant's row in Settings links here with ?assistant=<its id>, already filtered to it.
function linkedAssistant() {
  return new URLSearchParams(window.location.search).get('assistant') ?? '';
}

// What the assistants did, actions close together on one card: which action ran and
// how it went, never what was read or written.
export function AiActivityScreen() {
  const [clients, setClients] = useState<AiClient[]>([]);
  const [clientId, setClientId] = useState(linkedAssistant);
  const [entries, setEntries] = useState<AiActivityEntry[] | null>(null);
  const [nextBefore, setNextBefore] = useState<number | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const days = useMemo(() => timelineOf(entries ?? []), [entries]);

  useEffect(() => {
    aiRequest('GET', '', 'Unable to load your assistants.').then((status) => setClients(status.clients), () => setClients([]));
  }, []);

  async function load(before: number | null) {
    setLoading(true);
    setError('');
    try {
      const page = await aiActivity({ before, clientId });
      setEntries((current) => (before ? [...(current ?? []), ...page.entries] : page.entries));
      setNextBefore(page.nextBefore);
    } catch (caught) {
      setError(errorText(caught, 'Unable to load AI activity.'));
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => { void load(null); }, [clientId]);

  return <section className="mos-shell mos-page">
    <div className="suite-ai-timeline">
      <div className="suite-hero">
        <h1>AI activity</h1>
        <p className="suite-lead mos-body-lg">What your AI assistants did with your apps. Actions close together share one card, and repeats are counted. MOS keeps which action it tried and whether it ran or was refused, never what was read or written, for up to 90 days.</p>
        <p className="suite-meta">What your apps send to an AI service is not listed here.</p>
      </div>
      {clients.length > 1 || clientId ? <FilterChips
        label="Show activity for"
        onChange={setClientId}
        options={[{ label: 'Every assistant', value: '' }, ...clients.map((client) => ({ label: client.name, lead: <AssistantAvatar assistant={client} />, value: client.id }))]}
        value={clientId}
      /> : null}
      {error ? <Notice title="Something went wrong" variant="error"><p>{error}</p></Notice> : null}
      {entries && !entries.length ? <p className="suite-meta">Nothing yet. When an assistant you connected uses your apps, it shows up here.</p> : null}
      {days.map((day) => <section aria-label={day.title} className="suite-ai-day" key={day.key}>
        <h2 className="suite-ai-day-head">
          <span>{day.title}</span>
          <span className="suite-ai-day-sum">{[plural(day.actions, 'action'), day.changes ? plural(day.changes, 'change') : null].filter(Boolean).join(' · ')}</span>
        </h2>
        {day.requests.map((request) => <Request client={clients.find((client) => client.id === request.clientId)} key={request.key} request={request} />)}
      </section>)}
      {nextBefore ? <div className="suite-ai-more">
        <button className="mos-btn mos-btn-ghost" disabled={loading} onClick={() => void load(nextBefore)} type="button">{loading ? <><Spinner />Loading</> : 'Show earlier'}</button>
      </div> : null}
    </div>
  </section>;
}
