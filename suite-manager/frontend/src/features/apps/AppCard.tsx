import { DisclosureRow } from '../../components/ui';
import { pausedByDrive, type StorageEntry } from '../storage/model';
import { appIconSrc, initialsFor, statusFor, summaryFor } from './model';
import type { AppPackageSummary } from './types';

export function AppHealthIndicator({ app, paused = false }: { app: AppPackageSummary; paused?: boolean }) {
  const status = statusFor(app, { paused });
  return <span className={`suite-app-health-indicator ${status.className}`}>
    <span aria-hidden="true" className={`suite-app-health-led ${status.className}`} />
    {status.label}
  </span>;
}

export function AppIcon({ app, size = 'regular', solid = false }: { app: AppPackageSummary; size?: 'small' | 'regular' | 'large'; solid?: boolean }) {
  const icon = appIconSrc(app);
  const sizeClass = size === 'small' ? ' mos-app-icon-small' : size === 'large' ? ' suite-app-icon suite-app-icon-large' : ' suite-app-icon';
  return <span className={`mos-app-icon${sizeClass}${solid ? ' mos-app-icon-solid' : ''}`} aria-hidden="true">
    {icon ? <img alt="" src={icon} /> : <span>{initialsFor(app.name)}</span>}
  </span>;
}

// Only advertise an update the owner can actually apply; one that needs a newer
// MOS is explained in the detail panel instead.
function updateReady(app: AppPackageSummary) {
  return app.catalogUpdate?.status === 'update-available' && app.catalogUpdate.available?.compatibility === 'compatible';
}

// Silence means normal: an app that is simply on offer carries no status at all.
function rowStatus(app: AppPackageSummary, paused: boolean) {
  if (updateReady(app)) return <span className="mos-pill mos-pill-accent">Update ready</span>;
  if (statusFor(app, { paused }).className === 'is-available') return undefined;
  return <AppHealthIndicator app={app} paused={paused} />;
}

export function AppRow({ app, onOpen, open, storage }: { app: AppPackageSummary; onOpen: (app: AppPackageSummary) => void; open: boolean; storage: StorageEntry[] | null }) {
  return <DisclosureRow
    aside={rowStatus(app, Boolean(pausedByDrive(app.id, storage)))}
    expanded={open}
    lead={<AppIcon app={app} size="small" />}
    onToggle={() => onOpen(app)}
  >
    <strong>{app.name}</strong>
    <span className="mos-meta">{summaryFor(app)}</span>
  </DisclosureRow>;
}
