import { useState, type FormEvent } from 'react';

import { Checkbox, Dialog, Notice, Segmented, Spinner, TextInput, useTechnicalControls } from '../../../components/ui';
import type { AiClient, AiTerminal, TerminalDuration } from './model';

const DURATION_LABELS: Record<TerminalDuration, string> = { '1h': '1 hour', '24h': '24 hours', '7d': '7 days' };

function untilText(expiresAt: string) {
  return new Date(expiresAt).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
}

export function hasTerminalAccess(terminal: AiTerminal | null, client: AiClient) {
  return terminal?.grant?.clientId === client.id;
}

// A whole section rather than an AdvancedPanel, because it is a control and not a fact. An open grant
// shows whatever the mode, so the owner can always see it and end it.
export function TerminalAccessSection({ busy, client, onEnd, onStart, terminal }: { busy: boolean; client: AiClient; onEnd: () => void; onStart: () => void; terminal: AiTerminal | null }) {
  const { enabled: developerMode } = useTechnicalControls();
  if (!terminal || client.route === 'app') return null;
  if (hasTerminalAccess(terminal, client)) {
    return <Notice title={`${client.name} can run commands on this server`} variant="warning">
      <p>As root, until {untilText(terminal.grant!.expiresAt)}. It then ends by itself, and a restart of the server ends it too. AI activity shows when it runs commands, but not the commands themselves.</p>
      <p><button className="mos-btn mos-btn-secondary" disabled={busy} onClick={onEnd} type="button">End terminal access</button></p>
    </Notice>;
  }
  if (!developerMode) return null;
  const otherHasIt = Boolean(terminal.grant);
  return <div className="suite-ai-limits">
    <p>{otherHasIt
      ? `Another assistant has terminal access right now. End it there to give it to ${client.name}.`
      : `Let ${client.name} run commands on this server for a while, for example to look into a problem together.`}</p>
    <span className="suite-ai-limits-actions">
      <button className="mos-btn mos-btn-secondary" disabled={busy || otherHasIt || !client.enabled} onClick={onStart} type="button">Allow terminal access…</button>
    </span>
  </div>;
}

export function TerminalAccessDialog({ busy, client, durations, error, onClose, onGrant }: {
  busy: boolean;
  client: AiClient;
  durations: TerminalDuration[];
  error: string;
  onClose: () => void;
  onGrant: (duration: TerminalDuration, ownerPassword: string) => void;
}) {
  const [duration, setDuration] = useState<TerminalDuration>(durations[0] ?? '1h');
  const [understood, setUnderstood] = useState(false);
  const [ownerPassword, setOwnerPassword] = useState('');
  const ready = understood && Boolean(ownerPassword) && !busy;
  const submit = (event: FormEvent) => { event.preventDefault(); if (ready) onGrant(duration, ownerPassword); };
  return <Dialog
    footer={<>
      <button className="mos-btn mos-btn-secondary" disabled={busy} onClick={onClose} type="button">Cancel</button>
      <button className="mos-btn mos-btn-danger" disabled={!ready} form="suite-ai-terminal" type="submit">{busy ? <><Spinner />Allowing</> : `Allow for ${DURATION_LABELS[duration]}`}</button>
    </>}
    onClose={() => { if (!busy) onClose(); }}
    title={`Let ${client.name} run commands on this server?`}
  >
    <form className="suite-settings-form" id="suite-ai-terminal" onSubmit={submit}>
      <p>{client.name} gets full control of this server. It can read every app&apos;s data and secrets, change or delete anything, and install software. Give it to an assistant you are working with right now.</p>
      <p>Anything that steers {client.name} while this is on can use it too, such as instructions hidden in a note or document it reads.</p>
      <p className="suite-field-label">How long</p>
      <Segmented label="How long" onChange={setDuration} options={durations.map((value) => ({ label: DURATION_LABELS[value], value }))} value={duration} />
      <Checkbox checked={understood} onChange={(event) => setUnderstood(event.currentTarget.checked)}>I understand that {client.name} can do anything on this server until the access ends.</Checkbox>
      <TextInput autoComplete="current-password" helperText="This is the widest access MOS gives, so it checks it is you." label="Your Suite Manager password" onChange={(event) => setOwnerPassword(event.target.value)} type="password" value={ownerPassword} />
      {error ? <Notice title="Terminal access was not given" variant="error"><p>{error}</p></Notice> : null}
    </form>
  </Dialog>;
}
