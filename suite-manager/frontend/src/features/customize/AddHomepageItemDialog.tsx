import { useEffect, useMemo, useRef, useState } from 'react';
import { IconPicker, type IconOption } from '../../components/IconPicker';
import { Dialog, Notice, Select, Spinner, Stepper, TextArea, TextInput } from '../../components/ui';

type AddKind = 'link' | 'service';
type Preview = { publicUrl: string; upstream: string };

// The homepage agent refuses longer tile text.
const TILE_TEXT_LIMIT = 160;

function subdomainFromName(name: string) {
  return name.toLowerCase().trim().replace(/[^a-z0-9]+/gu, '-').replace(/^-|-$/gu, '').slice(0, 63);
}

function parseUpstream(value: string) {
  const url = new URL(value);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.pathname !== '/' || url.search || url.hash) throw new Error('Use only an HTTP or HTTPS address with a host and optional port.');
  return { host: url.hostname, port: Number(url.port || (url.protocol === 'https:' ? 443 : 80)), protocol: url.protocol.slice(0, -1) };
}

export function AddHomepageItemDialog({ groups, onAdd, onClose, previewHomeService, searchIcons }: {
  groups: string[];
  onAdd: (kind: AddKind, entry: Record<string, unknown>) => Promise<void>;
  onClose: () => void;
  previewHomeService: (input: { host: string; port: number; protocol: string; subdomain: string }) => Promise<Preview>;
  searchIcons: (query: string) => Promise<IconOption[]>;
}) {
  const [kind, setKind] = useState<AddKind | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [preview, setPreview] = useState<Preview | null>(null);
  const [routeError, setRouteError] = useState('');
  const [checking, setChecking] = useState(false);
  const [customSubdomain, setCustomSubdomain] = useState(false);
  const [form, setForm] = useState({ description: '', group: groups[0] || 'Home services', icon: '', name: '', subdomain: '', upstream: '', url: '' });
  const subdomain = customSubdomain ? form.subdomain : subdomainFromName(form.name);

  const parsedUpstream = useMemo(() => {
    try { return form.upstream ? parseUpstream(form.upstream) : null; } catch { return null; }
  }, [form.upstream]);
  // A home network app can only be added once MOS has accepted its route.
  const canSubmit = Boolean(kind && form.name && form.description && form.icon && form.group && (kind === 'link' ? form.url : preview));

  // Checked as it is typed, so a name an app already serves stops Add before it is pressed.
  const previewRef = useRef(previewHomeService);
  previewRef.current = previewHomeService;
  useEffect(() => {
    setPreview(null);
    setRouteError('');
    if (kind !== 'service' || !subdomain || !parsedUpstream) return undefined;
    let current = true;
    setChecking(true);
    const timer = window.setTimeout(() => {
      previewRef.current({ ...parsedUpstream, subdomain })
        .then((result) => { if (current) setPreview(result); })
        .catch((caught) => { if (current) setRouteError(caught instanceof Error ? caught.message : 'MOS could not check this address.'); })
        .finally(() => { if (current) setChecking(false); });
    }, 300);
    return () => { current = false; window.clearTimeout(timer); setChecking(false); };
  }, [kind, subdomain, parsedUpstream]);

  async function save() {
    if (!kind || !canSubmit) return;
    setBusy(true); setError('');
    try {
      if (kind === 'link') await onAdd(kind, { description: form.description, group: form.group, icon: form.icon, name: form.name, url: form.url });
      else {
        if (!parsedUpstream) throw new Error('Enter a valid home-network app address.');
        await onAdd(kind, { description: form.description, group: form.group, icon: form.icon, name: form.name, subdomain, ...parsedUpstream });
      }
    } catch (caught) { setError(caught instanceof Error ? caught.message : 'Unable to add this item.'); }
    finally { setBusy(false); }
  }

  return <Dialog title="Add to Homepage" onClose={onClose} footer={<><button className="mos-btn mos-btn-secondary" disabled={busy} onClick={kind ? () => { setKind(null); setError(''); } : onClose} type="button">{kind ? 'Back' : 'Cancel'}</button>{kind ? <button className="mos-btn mos-btn-primary" disabled={busy || !canSubmit} onClick={() => void save()} type="button">{busy ? <><Spinner reason={kind === 'service' ? 'network' : undefined} />Adding</> : 'Add'}</button> : null}</>}>
    <Stepper currentStepIndex={kind ? 1 : 0} steps={['Type', 'Details']} />
    {!kind ? <section className="suite-decision-step" aria-labelledby="add-homepage-question"><h3 id="add-homepage-question">What do you want to add?</h3><div className="suite-choice-grid" role="group" aria-label="Item type">
      <button className="suite-choice-card" onClick={() => { setKind('service'); setForm((current) => ({ ...current, group: groups.includes('Home services') ? 'Home services' : current.group })); }} type="button"><span><strong>Home network app</strong><small>Link an app already running on your LAN and give it a friendly MOS address.</small></span></button>
      <button className="suite-choice-card" onClick={() => setKind('link')} type="button"><span><strong>Website</strong><small>Add a normal dashboard link without proxying or managing it.</small></span></button>
    </div>
    </section> : null}
    {error ? <Notice title="Could not add this" variant="error"><p>{error}</p></Notice> : null}
    {kind === 'link' ? <div className="suite-form-grid">
      <TextInput autoFocus label="Name" maxLength={TILE_TEXT_LIMIT} placeholder="Firefox" value={form.name} onChange={(event) => setForm({ ...form, name: event.currentTarget.value })} />
      <TextInput label="Website address" placeholder="https://www.mozilla.org/" type="url" value={form.url} onChange={(event) => setForm({ ...form, url: event.currentTarget.value })} />
      <IconPicker label="Icon" search={searchIcons} value={form.icon} onChange={(icon) => setForm((current) => ({ ...current, icon }))} />
      <TextArea helperText="A short note shown under the name, on one line." label="Description" maxLength={TILE_TEXT_LIMIT} rows={3} value={form.description} onChange={(event) => setForm({ ...form, description: event.currentTarget.value.replace(/[\r\n]+/gu, ' ') })} />
      <Select label="Placement" value={form.group} onChange={(event) => setForm({ ...form, group: event.currentTarget.value })}>{groups.map((group) => <option key={group}>{group}</option>)}</Select>
    </div> : null}
    {kind === 'service' ? <><div className="suite-form-grid"><TextInput autoFocus helperText="Use the name you already use for this app." label="Name" maxLength={TILE_TEXT_LIMIT} placeholder="Home Assistant" value={form.name} onChange={(event) => setForm({ ...form, name: event.currentTarget.value })} /><TextInput helperText="The address you already use at home." label="App address" placeholder="http://192.168.1.20:8123" type="url" value={form.upstream} onChange={(event) => setForm({ ...form, upstream: event.currentTarget.value })} /></div>
      <div className={`suite-homepage-address-preview ${subdomain ? '' : 'is-empty'}`}><span className="suite-field-label">App URL</span>{customSubdomain ? <span className="suite-inline-url-editor"><input aria-label="URL subdomain" className="suite-inline-url-input" value={form.subdomain} onChange={(event) => setForm({ ...form, subdomain: event.currentTarget.value.toLowerCase().replace(/[^a-z0-9-]/gu, '') })} /><span>.your-home-domain</span></span> : <strong>{preview?.publicUrl || (subdomain ? `${subdomain}.your-home-domain` : 'Add a name to preview the URL')}</strong>}<button className="suite-subtle-button" onClick={() => { setCustomSubdomain((current) => !current); if (!customSubdomain) setForm({ ...form, subdomain }); }} type="button">{customSubdomain ? 'Use name' : 'Edit URL subdomain'}</button>
        {preview ? <p className="suite-meta suite-form-wide">MOS will route <strong>{preview.publicUrl}</strong> to <code>{preview.upstream}</code>.</p>
          : routeError ? <p className="suite-form-wide" role="alert">{routeError}</p>
            : checking ? <p className="suite-meta suite-storage-flow-working suite-form-wide"><Spinner reason="network" />Checking this address…</p>
              : form.upstream && !parsedUpstream ? <p className="suite-meta suite-form-wide">Enter the app address with http:// or https://, such as http://192.168.1.20:8123.</p> : null}</div>
      <div className="suite-form-grid"><IconPicker label="Icon" search={searchIcons} value={form.icon} onChange={(icon) => setForm((current) => ({ ...current, icon }))} /><TextArea helperText="A short note shown under the name, on one line." label="Description" maxLength={TILE_TEXT_LIMIT} rows={3} value={form.description} onChange={(event) => setForm({ ...form, description: event.currentTarget.value.replace(/[\r\n]+/gu, ' ') })} /><Select label="Placement" value={form.group} onChange={(event) => setForm({ ...form, group: event.currentTarget.value })}>{groups.map((group) => <option key={group}>{group}</option>)}</Select></div></> : null}
  </Dialog>;
}
