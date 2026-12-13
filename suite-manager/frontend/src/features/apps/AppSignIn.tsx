import { useEffect, useState } from 'react';

import { Notice, Rows, RowSwitch } from '../../components/ui';

type SignInStatus = { available: boolean; enabled: boolean; external: boolean };

function describe(appName: string, status: SignInStatus): string {
  if (status.enabled) return `${appName} offers "Sign in with My Own Suite". Your ${appName} password still works, for its phone and TV apps.`;
  if (status.external) return `${appName} comes from a source MOS has not reviewed. Turning this on lets it learn your name and email address when you sign in.`;
  return `Sign in to ${appName} with your My Own Suite account instead of a separate password.`;
}

// Renders nothing for an app whose package cannot sign the owner in.
export function AppSignIn({ appName, busy, packageId }: { appName: string; busy: boolean; packageId: string }) {
  const [status, setStatus] = useState<SignInStatus | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const endpoint = `/suite-manager/api/apps/packages/${encodeURIComponent(packageId)}/sign-in`;

  useEffect(() => {
    let current = true;
    fetch(endpoint)
      .then((response) => (response.ok ? response.json() as Promise<SignInStatus> : null))
      .then((body) => { if (current) setStatus(body); })
      .catch(() => { if (current) setStatus(null); });
    return () => { current = false; };
  }, [endpoint]);

  if (!status?.available) return null;

  async function change(enabled: boolean): Promise<void> {
    setSaving(true);
    setError('');
    const response = await fetch(endpoint, {
      body: JSON.stringify({ enabled }),
      headers: { 'Content-Type': 'application/json' },
      method: 'POST',
    }).catch(() => null);
    const body = response ? await response.json().catch(() => ({})) as Partial<SignInStatus> & { error?: string } : {};
    setSaving(false);
    if (response?.ok && typeof body.enabled === 'boolean') {
      setStatus({ available: true, enabled: body.enabled, external: Boolean(body.external) });
      return;
    }
    setError(body.error || `${appName} could not be changed. Try again.`);
  }

  return <div className="suite-app-config-group">
    <Rows>
      <RowSwitch
        checked={status.enabled}
        description={saving ? `Restarting ${appName}…` : describe(appName, status)}
        disabled={busy || saving}
        label="Sign in with My Own Suite"
        onChange={(event) => void change(event.currentTarget.checked)}
      />
    </Rows>
    {error ? <Notice title="Not changed" variant="error">{error}</Notice> : null}
  </div>;
}
