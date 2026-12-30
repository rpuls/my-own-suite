import { useEffect, useState } from 'react';

import { Dialog, Icon, IconTile, Notice, Row, RowAction, RowTrailing, Rows, Spinner } from '../../../components/ui';
import { lowerFirst, whenWords } from '../../../lib/dates';
import { SourceTokenDialog } from './AiParts';
import { aiRequest, aiServiceRequest, connectSource, LEVEL_OPTIONS, levelOf, saveSourceAccess, type AiClient, type AiService, type AiServiceApp, type AiServicesStatus, type AiSource, type AiStatus } from './model';
import { placeWords } from './service-words';

const ASSISTANTS_PATH = '/suite-manager/settings#set-ai';
const SERVICES_PATH = '/suite-manager/settings#set-ai-services';

function errorText(caught: unknown, fallback: string) {
  return caught instanceof Error ? caught.message : fallback;
}

function levelWords(client: AiClient, sourceId: string) {
  const level = levelOf(client, sourceId);
  return LEVEL_OPTIONS.find((option) => option.value === level)?.label ?? level;
}

function SettingsLink({ children, href }: { children: string; href: string }) {
  return <a className="mos-link suite-settings-link" href={href}>{children}<Icon name="arrow-right" /></a>;
}

function RemoveTokenDialog({ allowed, busy, onClose, onRemove, source }: { allowed: AiClient[]; busy: boolean; onClose: () => void; onRemove: () => void; source: AiSource }) {
  const who = allowed.map((client) => client.name).join(', ');
  return <Dialog
    footer={<>
      <button className="mos-btn mos-btn-secondary" disabled={busy} onClick={onClose} type="button">Cancel</button>
      <button className="mos-btn mos-btn-danger" disabled={busy} onClick={onRemove} type="button">{busy ? <><Spinner reason="network" />Removing</> : 'Remove'}</button>
    </>}
    onClose={() => { if (!busy) onClose(); }}
    title={`Remove the ${source.name} token?`}
  >
    <p>{allowed.length ? `${who} can no longer use ${source.name} until you add a new token.` : `No assistant can use ${source.name} until you add a new token.`} To stop it working in {source.name} too, delete the token there as well.</p>
  </Dialog>;
}

function AssistantsRow({ allowed, source }: { allowed: AiClient[]; source: AiSource }) {
  const who = allowed.map((client) => `${client.name} · ${levelWords(client, source.id)}`).join(', ');
  return <Row help={who || 'None yet'} label={<><IconTile icon="chat-spark" />AI assistants that may use it</>}>
    <SettingsLink href={ASSISTANTS_PATH}>AI assistants</SettingsLink>
  </Row>;
}

function ServiceRow({ app, services }: { app: AiServiceApp; services: AiService[] }) {
  const service = services.find((candidate) => candidate.id === app.serviceId);
  const label = <><IconTile icon="chip-spark" />AI service it asks{app.reviewInvalidated ? <> <span className="mos-pill mos-pill-warning">Experimental</span></> : null}</>;
  if (!service) {
    return <Row help="None yet" label={label}><SettingsLink href={SERVICES_PATH}>Set one up under AI in your apps</SettingsLink></Row>;
  }
  return <Row help={`${service.name} · ${service.test.error ? 'Not working' : placeWords(service)}`} label={label}>
    <SettingsLink href={SERVICES_PATH}>AI in your apps</SettingsLink>
  </Row>;
}

// On an app's own page: the assistants that may use it, the AI service it asks, and the
// access token the app gave MOS. Both are still chosen under Settings.
export function AiAppAccess({ packageId }: { packageId: string }) {
  const [status, setStatus] = useState<AiStatus | null | undefined>(undefined);
  const [services, setServices] = useState<AiServicesStatus | null | undefined>(undefined);
  const [replacing, setReplacing] = useState(false);
  const [removing, setRemoving] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    aiRequest('GET', '', 'Unable to load AI assistants.').then(setStatus, () => setStatus(null));
    aiServiceRequest('GET', '', 'Unable to load AI in your apps.').then(setServices, () => setServices(null));
  }, [packageId]);

  if (status === undefined || services === undefined) return null;
  const source = status?.sources.find((candidate) => candidate.id === packageId);
  const serviceApp = services?.apps.find((candidate) => candidate.packageId === packageId);
  if (!source && !serviceApp) return null;
  const allowed = source && status ? status.clients.filter((client) => client.enabled && levelOf(client, source.id) !== 'off') : [];

  async function change(action: () => Promise<AiStatus>, fallback: string) {
    setBusy(true);
    setError('');
    try {
      setStatus(await action());
      setReplacing(false);
      setRemoving(false);
    } catch (caught) {
      setError(errorText(caught, fallback));
    } finally {
      setBusy(false);
    }
  }

  const tokenPath = source ? `/sources/${encodeURIComponent(source.id)}/token` : '';
  const savedAt = source?.token?.verifiedAt;
  const issued = Boolean(source?.token?.issued);
  const accessLabel = issued ? `${source?.name} key for AI tools` : `${source?.name} access token`;
  // Assistants keep their levels when an app drops MOS's token, so this is where it is asked for again.
  const accessLost = Boolean(source?.token && !source.token.configured && allowed.length);
  const removeToken = () => aiRequest('DELETE', tokenPath, 'The token could not be removed.');
  // Switching off narrows access, so an issued token goes at once; switching on asks for nothing.
  const replace = () => {
    setError('');
    if (issued && source) void change(() => connectSource(source), `MOS could not let assistants into ${source.name}.`);
    else setReplacing(true);
  };
  const remove = () => {
    setError('');
    if (issued) void change(removeToken, 'The token could not be removed.');
    else setRemoving(true);
  };
  return <section className="suite-app-detail-section">
    <h3>AI</h3>
    <Rows lead>
      {source ? <AssistantsRow allowed={allowed} source={source} /> : null}
      {source?.token?.configured ? <Row help={savedAt ? `${issued ? `Issued by ${source.name}` : 'Saved'} ${lowerFirst(whenWords(savedAt))}.` : 'Saved.'} label={accessLabel}>
        <RowTrailing>
          <RowAction disabled={busy} icon={issued ? 'refresh' : 'key'} label={issued ? `Issue a new ${source.name} key` : `Replace the ${source.name} token`} onClick={replace} />
          <RowAction danger disabled={busy} icon="x" label={issued ? `Switch AI tools off for ${source.name}` : `Remove the ${source.name} token`} onClick={remove} />
        </RowTrailing>
      </Row> : null}
      {source && accessLost ? <Row help={`${source.name} no longer lets MOS in, so no assistant can use it right now.`} label={accessLabel}>
        <RowTrailing>
          <RowAction disabled={busy} icon="key" label={issued ? `Let assistants into ${source.name} again` : `Add a ${source.name} token`} onClick={replace} />
        </RowTrailing>
      </Row> : null}
      {serviceApp && services ? <ServiceRow app={serviceApp} services={services.services} /> : null}
    </Rows>
    {error && !replacing ? <Notice title="Something went wrong" variant="error"><p>{error}</p></Notice> : null}
    {replacing && source ? <SourceTokenDialog busy={busy} error={error} onClose={() => setReplacing(false)} onSave={(secret) => void change(() => saveSourceAccess(source, secret), 'MOS could not connect to the app.')} source={source} /> : null}
    {removing && source ? <RemoveTokenDialog allowed={allowed} busy={busy} onClose={() => setRemoving(false)} onRemove={() => void change(removeToken, 'The token could not be removed.')} source={source} /> : null}
  </section>;
}
