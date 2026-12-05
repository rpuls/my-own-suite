import { useEffect, useMemo, useState } from 'react';

import { AdvancedPanel, Notice, Panel, PanelBand, PanelHead, PanelItem, PanelList } from '../../components/ui';
import { requiredSetupMissing } from './AppConfigDialog';
import { setStep } from '../../components/ProgressSteps';
import type { Owner } from '../setup/types';
import { jsonResponse, postJson } from '../../lib/api';
import { appSourceLabel } from '../../lib/app-sources';
import type { AppSource } from '../../lib/app-sources';
import { APP_SOURCES_SETTINGS_PATH, openAppSourcesSettings } from '../../lib/navigation';
import { AppRow } from './AppCard';
import { AppDetail } from './AppDetail';
import { ExternalAppDetail, ExternalAppRow } from './ExternalApp';
import { useStorage, useStorageChanges } from '../storage/model';
import { catalogFacts, categoryLabel, hasHomepageContribution, installJobError, installJobSteps, isCompanionApp, primaryCategory, repoUrlFromQuery, withMinimumInstallStep } from './model';
import type { AppPackageSummary, CatalogStatus, ExternalCard, ExternalResolveResponse, ExternalSourceCoordinates, InstallStep } from './types';

export function AppsScreen({ owner }: { owner: Owner }) {
  const [packages, setPackages] = useState<AppPackageSummary[]>([]);
  const [catalogStatus, setCatalogStatus] = useState<CatalogStatus | null>(null);
  const [sources, setSources] = useState<AppSource[]>([]);
  const [connectingId, setConnectingId] = useState('');
  const [error, setError] = useState('');
  const [installError, setInstallError] = useState('');
  const [installSteps, setInstallSteps] = useState<InstallStep[]>([]);
  const [installingId, setInstallingId] = useState('');
  const [guideUpdatingId, setGuideUpdatingId] = useState('');
  const [loading, setLoading] = useState(true);
  const [query, setQuery] = useState('');
  const [selectedId, setSelectedId] = useState('');
  const [externalResolved, setExternalResolved] = useState<ExternalResolveResponse | null>(null);
  const [externalLoading, setExternalLoading] = useState(false);
  const [externalError, setExternalError] = useState('');
  // Which of a source's packages the owner has opened, by namespaced id — a
  // repository may publish several.
  const [externalOpenId, setExternalOpenId] = useState('');
  const [externalInstalling, setExternalInstalling] = useState(false);
  const [externalInstallError, setExternalInstallError] = useState('');
  const [externalAdding, setExternalAdding] = useState(false);
  const [externalAddError, setExternalAddError] = useState('');
  // One reading of storage for every card, so a paused app says so in the list too.
  const { storage } = useStorage();
  // A drive plugged in while an app is open can lift its storage requirement.
  useStorageChanges(() => void load({ silent: true }));

  // Silent loads run in the background: they never flash the loading state and
  // never replace a working catalog view with a transient fetch error. A silent
  // success still clears an earlier error, so a page that failed to load once
  // recovers on its own.
  async function load({ silent = false } = {}) {
    if (!silent) {
      setLoading(true);
      setError('');
    }
    try {
      const result = await jsonResponse<{ catalog: CatalogStatus; packages: AppPackageSummary[]; sources: AppSource[] }>(
        await fetch('/suite-manager/api/apps/packages'),
        'Unable to load app packages.',
      );
      setPackages(result.packages);
      setCatalogStatus(result.catalog);
      setSources(result.sources);
      setError('');
    } catch (caught) {
      if (!silent) setError(caught instanceof Error ? caught.message : 'Unable to load app packages.');
    } finally {
      if (!silent) setLoading(false);
    }
  }

  // Fetches the current app list from GitHub in the background and folds it in.
  async function refreshCatalog() {
    try {
      const response = await fetch('/suite-manager/api/apps/catalog/refresh', { method: 'POST' });
      const body = await response.json().catch(() => ({})) as { code?: string; error?: string; status?: CatalogStatus };
      if (body.status) setCatalogStatus(body.status);
      if (!response.ok) throw new Error(`${body.code || 'CATALOG_FETCH_FAILED'}: ${body.error || 'app catalog refresh failed'}`);
      console.debug('[apps] app catalog checked:', body.status?.fetchedAt, body.status?.revision);
      await load({ silent: true });
    } catch (caught) {
      console.warn('[apps] could not refresh the app catalog:', caught instanceof Error ? caught.message : caught);
    }
  }

  useEffect(() => {
    void (async () => {
      await load();
      await refreshCatalog();
    })();
    const timer = window.setInterval(() => {
      if (!document.hidden) void load({ silent: true });
    }, 60_000);
    return () => window.clearInterval(timer);
  }, []);

  const jobRunning = packages.some((app) => app.installJob?.status === 'running' || app.updateJob?.status === 'running');
  useEffect(() => {
    if (!jobRunning) return undefined;
    const timer = window.setTimeout(() => void load({ silent: true }), 1500);
    return () => window.clearTimeout(timer);
  }, [jobRunning, packages]);

  // The catalog and advisory feed are a convenience on top of the signed catalog
  // the release already ships, so a stale or failed fetch goes to the console
  // rather than interrupting normal users with a banner.
  useEffect(() => {
    if (!catalogStatus) return;
    if (catalogStatus.freshness === 'stale' || catalogStatus.error) {
      console.warn('[apps] official catalog refresh is not fresh:', {
        error: catalogStatus.error?.code || null,
        fetchedAt: catalogStatus.fetchedAt,
        freshness: catalogStatus.freshness,
        message: catalogStatus.error?.message || null,
        revision: catalogStatus.revision,
      });
    }
    if (catalogStatus.advisories && (catalogStatus.advisories.freshness !== 'fresh' || catalogStatus.advisories.error)) {
      console.warn('[apps] privacy advisories are not fresh:', catalogStatus.advisories.error?.code || catalogStatus.advisories.freshness, catalogStatus.advisories.error?.message || '');
    }
  }, [catalogStatus]);

  const externalUrl = useMemo(() => repoUrlFromQuery(query), [query]);

  // Paste-a-URL flow: when the search box holds a repository URL, resolve it into
  // an unverified external preview card. Debounced, cancel-safe, and never
  // persists anything; clearing the URL removes the card entirely.
  useEffect(() => {
    if (!externalUrl) {
      setExternalResolved(null);
      setExternalError('');
      setExternalLoading(false);
      setExternalOpenId('');
      return undefined;
    }
    let cancelled = false;
    setExternalLoading(true);
    setExternalError('');
    const handle = window.setTimeout(() => {
      void (async () => {
        try {
          const result = await postJson<ExternalResolveResponse>('/suite-manager/api/apps/sources/resolve', { url: externalUrl }, 'That URL does not point to a valid MOS app package.');
          if (!cancelled) setExternalResolved(result);
        } catch (caught) {
          if (!cancelled) {
            setExternalResolved(null);
            setExternalError(caught instanceof Error ? caught.message : 'That URL does not point to a valid MOS app package.');
          }
        } finally {
          if (!cancelled) setExternalLoading(false);
        }
      })();
    }, 450);
    return () => { cancelled = true; window.clearTimeout(handle); };
  }, [externalUrl]);

  const selected = packages.find((app) => app.id === selectedId) || null;
  const externalOpenCard = externalResolved?.packages.find((card) => card.id === externalOpenId) || null;

  // Register the pasted repository as an added source. Nothing is installed: the
  // source's apps join the catalog list, and the owner installs from there whenever
  // they like. Managing and removing added sources lives in Settings.
  async function addExternalSource({ ref, repository }: ExternalSourceCoordinates) {
    setExternalAdding(true);
    setExternalAddError('');
    try {
      await postJson<{ source: unknown }>('/suite-manager/api/apps/sources', { ref, repository }, 'Unable to add that app source.');
      // Clearing the query drops the preview and shows the ordinary catalog, which
      // now includes this source's apps.
      setQuery('');
      await load();
    } catch (caught) {
      setExternalAddError(caught instanceof Error ? caught.message : 'Unable to add that app source.');
    } finally {
      setExternalAdding(false);
    }
  }

  const filtered = useMemo(() => {
    const normalizedQuery = query.trim().toLowerCase();
    return packages.filter((app) => {
      if (!normalizedQuery) return true;
      const haystack = [
        app.name,
        app.summary,
        Array.isArray(app.category) ? app.category.join(' ') : app.category,
        categoryLabel(primaryCategory(app)),
        app.homepage?.description || '',
        app.catalog.description,
        app.catalog.privacy.summary,
        app.catalog.resourceHint.label,
        // Owners search for what they are leaving behind ("dropbox", "lastpass")
        // more readily than for an app they have never heard of.
        ...app.catalog.replaces,
        ...app.catalog.tags,
        ...app.catalog.features.flatMap((feature) => [feature.title, feature.body]),
      ].join(' ').toLowerCase();
      return haystack.includes(normalizedQuery);
    });
  }, [packages, query]);

  // Installing a pasted repository is the only point where an external package
  // is persisted. The backend re-resolves and re-validates the URL, so what is
  // installed is whatever passes the gate right now rather than the previewed
  // card. Once it is installed it is an ordinary app instance under its
  // namespaced id, so the normal install flow finishes runtime and Homepage.
  async function performExternalInstall(card: ExternalCard, source: ExternalSourceCoordinates, config: Record<string, string> = {}) {
    if (!card.validation.valid || card.packageErrors.length) return;
    setExternalInstalling(true);
    setExternalInstallError('');
    try {
      // Naming the package is what makes a repository publishing several of them
      // installable: the backend refuses to choose on the owner's behalf.
      const installed = await postJson<{ packageId: string }>(
        '/suite-manager/api/apps/sources/install',
        { config, packageId: card.id, url: source.repository },
        `Unable to install ${card.name}.`,
      );
      const refreshed = await jsonResponse<{ catalog: CatalogStatus; packages: AppPackageSummary[] }>(
        await fetch('/suite-manager/api/apps/packages'),
        'Unable to load app packages.',
      );
      setPackages(refreshed.packages);
      setCatalogStatus(refreshed.catalog);
      const app = refreshed.packages.find((item) => item.id === installed.packageId);
      setExternalOpenId('');
      setQuery('');
      // Forward the collected setup values: the package is installed by now, but
      // performInstall still needs them to pass its required-field check before
      // it applies the runtime. Without them it returns silently and the app
      // never starts.
      if (app) await performInstall(app, { config });
    } catch (caught) {
      setExternalInstallError(caught instanceof Error ? caught.message : `Unable to install ${card.name}.`);
    } finally {
      setExternalInstalling(false);
    }
  }

  async function performInstall(app: AppPackageSummary, options: { account?: { password: string }; config?: Record<string, string>; drive?: string | null; showOnHomepage?: boolean } = {}) {
    const setupConfig = options.config || {};
    // Resuming an install asks for nothing: its settings were stored the first time.
    const canInstall = app.validation.valid && !app.packageErrors?.length && (Boolean(app.instance) || !requiredSetupMissing(app, setupConfig));
    if (!canInstall) return;
    const showOnHomepage = hasHomepageContribution(app) && options.showOnHomepage !== false;
    setSelectedId(app.id);
    setInstallingId(app.id);
    setInstallError('');
    setInstallSteps([]);
    try {
      // An app offered by one of the owner's added sources is not in the reviewed
      // catalog, so it is first fetched through the external gate. After that it
      // is an ordinary instance under its namespaced id and installs like any other.
      const external = app.installStatus !== 'installed' && app.external && app.source ? app.source : null;
      if (external) {
        await postJson('/suite-manager/api/apps/sources/install', { config: setupConfig, packageId: app.id, url: external.repository }, `Unable to prepare ${app.name}.`);
      }
      await postJson(`/suite-manager/api/apps/packages/${encodeURIComponent(app.id)}/install-job`, { ...(options.account ? { account: options.account } : {}), config: setupConfig, drive: options.drive || null, showOnHomepage }, `Unable to install ${app.name}.`);
    } catch (caught) {
      setInstallError(caught instanceof Error ? caught.message : `Unable to install ${app.name}.`);
    } finally {
      await load({ silent: true });
      setInstallingId('');
    }
  }

  async function performLifecycle(app: AppPackageSummary, action: 'enable' | 'restart' | 'stop' | 'uninstall') {
    if (!app.instance || installingId) return;
    const labels = { enable: 'Start', restart: 'Restart', stop: 'Stop', uninstall: 'Uninstall' };
    setSelectedId(app.id);
    setInstallingId(app.id);
    setInstallError('');
    setInstallSteps([
      { detail: `${labels[action]} ${app.name}.`, id: 'runtime', label: labels[action], status: 'running' },
    ]);
    try {
      await withMinimumInstallStep(async () =>
        jsonResponse<{ instance: AppPackageSummary['instance'] }>(
          await fetch(`/suite-manager/api/apps/packages/${encodeURIComponent(app.id)}/${action}`, { method: 'POST' }),
          `Unable to ${labels[action].toLowerCase()} ${app.name}.`,
        ),
      );
      setInstallSteps((steps) => setStep(steps, 'runtime', 'complete'));
      await load();
    } catch (caught) {
      setInstallError(caught instanceof Error ? caught.message : `Unable to ${labels[action].toLowerCase()} ${app.name}.`);
      setInstallSteps((steps) => setStep(steps, 'runtime', 'failed'));
      await load();
    } finally {
      setInstallingId('');
    }
  }

  async function connectPackages(connection: NonNullable<AppPackageSummary['compatibility']>['connections'][number]) {
    if (connectingId || installingId) return;
    const operationId = `${connection.consumerPackageId}:${connection.provider.id}:${connection.slotId}:${connection.capabilityId}`;
    setSelectedId(connection.consumerPackageId);
    setConnectingId(operationId);
    setInstallError('');
    setInstallSteps([
      { detail: `Connecting ${connection.provider.name}.`, id: 'runtime', label: 'Connecting apps', status: 'running' },
    ]);
    try {
      await withMinimumInstallStep(async () =>
        postJson<{ instance: AppPackageSummary['instance'] }>('/suite-manager/api/apps/integrations/connect', {
          consumerPackageId: connection.consumerPackageId,
          providerCapabilityId: connection.capabilityId,
          providerPackageId: connection.provider.id,
          slotId: connection.slotId,
        }, 'Unable to connect these apps.'),
      );
      setInstallSteps((steps) => setStep(steps, 'runtime', 'complete'));
      await load();
    } catch (caught) {
      setInstallError(caught instanceof Error ? caught.message : 'Unable to connect these apps.');
      setInstallSteps((steps) => setStep(steps, 'runtime', 'failed'));
      await load();
    } finally {
      setConnectingId('');
    }
  }

  async function revokeStorage(id: string) {
    if (connectingId || installingId) return;
    setConnectingId(`${selectedId}:revoke:${id}`);
    setInstallError('');
    setInstallSteps([{id: 'runtime', label: 'Stopping sharing', detail: 'Stopping this app and removing its file access.', status: 'running'}]);
    try {
      await postJson('/suite-manager/api/storage/shared/revoke', {id}, 'Unable to stop sharing files.');
      setInstallSteps(steps => setStep(steps, 'runtime', 'complete'));
      await load();
    } catch (caught) {
      setInstallError(caught instanceof Error ? caught.message : 'Unable to stop sharing files.');
      setInstallSteps(steps => setStep(steps, 'runtime', 'failed'));
    } finally { setConnectingId(''); }
  }

  async function updateGuideStatus(app: AppPackageSummary, status: 'viewed' | 'completed' | 'skipped') {
    if (!app.instance || guideUpdatingId) return;
    setGuideUpdatingId(app.id);
    try {
      await postJson<{ instance: AppPackageSummary['instance'] }>(`/suite-manager/api/apps/packages/${encodeURIComponent(app.id)}/guide`, { status }, `Unable to update ${app.name} setup guide.`);
      await load();
    } catch (caught) {
      setInstallError(caught instanceof Error ? caught.message : `Unable to update ${app.name} setup guide.`);
      await load();
    } finally {
      setGuideUpdatingId('');
    }
  }

  // Where a card sits says where it came from, installed or not: the MOS catalog
  // first, then one section per source in alphabetical order.
  const catalogApps = filtered.filter((app) => !app.source);
  const standaloneApps = catalogApps.filter((app) => !isCompanionApp(app));
  const companionApps = catalogApps.filter(isCompanionApp);
  const sourceSections = groupBySource(filtered.filter((app) => app.source), sources);
  const openApp = (target: AppPackageSummary) => { setSelectedId(target.id); setInstallError(''); setInstallSteps([]); };
  const appRow = (app: AppPackageSummary) => <PanelItem flush key={app.id}><AppRow app={app} onOpen={openApp} open={selectedId === app.id} storage={storage} /></PanelItem>;

  return <section className="mos-shell mos-page">
    <div className="suite-app-simple-header">
      <h1>Apps</h1>
    </div>

    <div className="suite-app-search">
      <input aria-label="Search apps" onChange={(event) => setQuery(event.target.value)} placeholder="Search by name or need, or paste a GitHub link to add a source" value={query} />
    </div>

    {error ? <Notice title="Apps unavailable" variant="error"><p>{error}</p></Notice> : null}
    {loading && !externalUrl ? <p className="suite-meta">Loading app catalog...</p> : null}

    {/* site/src/components/InstallOnMos.astro animates this paste → results → Add this source flow for
        the public community apps page; change its labels and steps with this section so the two never drift. */}
    {externalUrl ? <div className="suite-app-catalog-sections">
      <section className="suite-app-catalog-section">
        <div className="suite-app-section-heading">
          <h2>{externalResolved && externalResolved.packages.length > 1
            ? `${externalResolved.packages.length} apps from ${appSourceLabel(externalResolved.source.repository)}`
            : 'External package'}</h2>
          {/* Adding is what makes a catalog browsable later without pasting the URL
              again. It is offered only once the repository has actually resolved,
              and only while it is not already added. */}
          {externalResolved && !externalResolved.added ? <button className="mos-btn mos-btn-secondary" disabled={externalAdding} onClick={() => void addExternalSource(externalResolved.source)} type="button">
            {externalAdding ? 'Adding...' : 'Add this source'}
          </button> : null}
        </div>
        {externalLoading ? <p className="suite-meta">Checking that repository for MOS app packages...</p> : null}
        {externalError && !externalLoading ? <Notice title="No app package found at that URL" variant="warning"><p>{externalError}</p></Notice> : null}
        {externalAddError ? <Notice title="This source could not be added" variant="warning"><p>{externalAddError}</p></Notice> : null}
        {externalResolved?.added ? <p className="suite-meta">You have already added this source, so its apps are listed under Sources you added.</p> : null}
        {externalResolved && !externalLoading ? <Panel><PanelList>
          {externalResolved.packages.map((card) => <PanelItem flush key={card.id}><ExternalAppRow card={card} onOpen={() => setExternalOpenId(card.id)} open={externalOpenId === card.id} /></PanelItem>)}
        </PanelList></Panel> : null}
        {!externalLoading && !externalError && !externalResolved ? <p className="suite-meta">Paste a public GitHub repository that publishes MOS app packages in a <code>.mos</code> folder at its root &mdash; one app, or a catalog of them.</p> : null}
      </section>
    </div> : null}

    {!externalUrl && !loading && !error && filtered.length === 0 ? <div className="suite-app-empty">
      <h2>No apps match that search</h2>
      <p>Try the app name or the thing you want to solve, like passwords, PDFs, files, photos, security, or office documents.</p>
    </div> : null}

    {!externalUrl && !loading && !error && filtered.length ? <div className="suite-app-catalog-sections">
      {catalogApps.length ? <section className="suite-app-catalog-section">
        <div className="suite-app-section-heading"><h2>MOS catalog</h2></div>
        <p className="suite-meta">Reviewed by MOS. Every app here has a published privacy assessment.</p>
        <Panel>
          {standaloneApps.length ? <PanelList>{standaloneApps.map(appRow)}</PanelList> : null}
          {companionApps.length ? <>
            <PanelBand layout="row" note="Services your other apps use." title="Companion apps" />
            <PanelList>{companionApps.map(appRow)}</PanelList>
          </> : null}
        </Panel>
      </section> : null}
      {sourceSections.length ? <section className="suite-app-catalog-section">
        <div className="suite-app-section-heading"><h2>Sources you added</h2></div>
        <p className="suite-meta">MOS has not reviewed the apps from these sources. <a className="mos-link" href={APP_SOURCES_SETTINGS_PATH} onClick={openAppSourcesSettings}>Manage sources</a></p>
        {sourceSections.map((section) => <Panel key={section.key}>
          <PanelHead heading="h3" title={section.title}>
            {section.added ? null : <p className="suite-meta">You removed this source. The apps you installed from it stay.</p>}
          </PanelHead>
          <PanelList>{section.apps.map(appRow)}</PanelList>
        </Panel>)}
      </section> : null}
    </div> : null}

    {catalogStatus && !externalUrl ? <AdvancedPanel facts={catalogFacts(catalogStatus, { packages, sources })} reveal="technical-mode" summary="App catalog">
      {catalogStatus.error
        ? <p>Apps still update from the packages this MOS version shipped with, so nothing here is broken — but app versions published since are not known to this server.</p>
        : <p>This list is the published catalog folded together with the app packages this MOS version shipped with; whichever offers the newer version of an app wins.</p>}
    </AdvancedPanel> : null}

    {externalOpenCard && externalResolved ? <ExternalAppDetail
      card={externalOpenCard}
      installError={externalInstallError}
      installing={externalInstalling}
      onClose={() => setExternalOpenId('')}
      onInstall={(card, config) => { void performExternalInstall(card, externalResolved.source, config); }}
      owner={owner}
      source={externalResolved.source}
    /> : null}

    {selected ? <AppDetail app={selected} connectingId={connectingId} guideUpdating={guideUpdatingId === selected.id} installing={installingId === selected.id || connectingId.startsWith(`${selected.id}:`) || selected.installJob?.status === 'running'} installError={installError || installJobError(selected)} installSteps={installJobSteps(selected).length ? installJobSteps(selected) : installingId === selected.id || connectingId.startsWith(`${selected.id}:`) || installError ? installSteps : []} onClose={() => { setSelectedId(''); setInstallError(''); setInstallSteps([]); }} onConnect={(connection) => void connectPackages(connection)} onRevokeStorage={(id) => void revokeStorage(id)} onGuideStatus={(target, status) => void updateGuideStatus(target, status)} onInstall={(target, options) => void performInstall(target, options)} onLifecycle={(target, action) => void performLifecycle(target, action)} onSelect={(target) => { setSelectedId(target.id); setInstallError(''); setInstallSteps([]); }} onUpdated={() => load()} owner={owner} packages={packages} /> : null}
  </section>;
}

type SourceSection = { added: boolean; apps: AppPackageSummary[]; key: string; title: string };

// An installed app carries only the repository it came from, so sections are keyed
// by the repository's owner/name, which matches however the URL was spelled.
function groupBySource(apps: AppPackageSummary[], sources: AppSource[]): SourceSection[] {
  const keyOf = (repository: string) => appSourceLabel(repository).toLowerCase();
  const added = new Map(sources.filter((source) => source.status !== 'removed').map((source) => [keyOf(source.repository), source]));
  const sections = new Map<string, SourceSection>();
  for (const app of apps) {
    const repository = app.source!.repository;
    const key = keyOf(repository);
    const source = added.get(key);
    const section = sections.get(key)
      ?? { added: Boolean(source), apps: [], key, title: source?.publisher || app.source!.publisher || appSourceLabel(repository) };
    section.apps.push(app);
    sections.set(key, section);
  }
  return [...sections.values()].sort((a, b) => a.title.localeCompare(b.title, undefined, { sensitivity: 'base' }));
}
