import { useState } from 'react';

import { Dialog, Notice, Spinner, TextInput } from '../../components/ui';
import { accountProblem, type AccountRules } from './model';

// Replacing an app's password widens access, so it asks for the Suite Manager password too.
export function SetAppPasswordDialog({ appName, onClose, packageId, rules, signInName }: {
  appName: string;
  onClose: () => void;
  packageId: string;
  rules: AccountRules;
  signInName: string;
}) {
  const [password, setPassword] = useState('');
  const [ownerPassword, setOwnerPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [done, setDone] = useState(false);
  const problem = accountProblem(rules, { password, username: signInName });

  async function submit() {
    setBusy(true);
    setError('');
    try {
      const response = await fetch(`/suite-manager/api/apps/packages/${encodeURIComponent(packageId)}/account/reset`, {
        body: JSON.stringify({ ownerPassword, password }),
        headers: { 'Content-Type': 'application/json' },
        method: 'POST',
      });
      const body = await response.json().catch(() => ({})) as { error?: string };
      if (!response.ok) {
        setError(body.error || `Unable to set a new ${appName} password.`);
        return;
      }
      setPassword('');
      setOwnerPassword('');
      setDone(true);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : `Unable to set a new ${appName} password.`);
    } finally {
      setBusy(false);
    }
  }

  return <Dialog
    footer={<>
      <button className="mos-btn mos-btn-ghost" disabled={busy} onClick={onClose} type="button">{done ? 'Done' : 'Cancel'}</button>
      {done ? null : <button className="mos-btn mos-btn-primary" disabled={busy || Boolean(problem) || !ownerPassword} onClick={() => void submit()} type="button">{busy ? <><Spinner reason="network" />Setting</> : 'Set new password'}</button>}
    </>}
    onClose={() => { if (!busy) onClose(); }}
    status={busy ? `Setting the new ${appName} password.` : null}
    title={`New ${appName} password`}
  >
    <p>MOS cannot show your {appName} password, but it can set a new one{signInName ? ` for ${signInName}` : ''}.</p>
    {done ? <Notice title="New password set" variant="success"><p>Sign in to {appName} with it from now on.</p></Notice> : <>
      <TextInput
        autoComplete="new-password"
        disabled={busy}
        helperText={problem && password ? problem.message : `At least ${rules.minLength} characters. MOS keeps no copy.`}
        helperTone={problem && password ? 'error' : 'muted'}
        label={`New password for ${appName}`}
        onChange={(event) => setPassword(event.currentTarget.value)}
        type="password"
        value={password}
      />
      <TextInput
        autoComplete="current-password"
        disabled={busy}
        label="Your Suite Manager password"
        onChange={(event) => setOwnerPassword(event.currentTarget.value)}
        type="password"
        value={ownerPassword}
      />
    </>}
    {error ? <Notice title="Not changed" variant="error"><p>{error}</p></Notice> : null}
  </Dialog>;
}
