import { Mark } from '../../components/ui';

// An app's icon, or the mark for the suite itself, which follows the theme as no image could.
export function SourceIcon({ className, id, label, size }: { className?: string; id: string; label?: string; size: number }) {
  if (id === 'mos') return <Mark className={className} label={label} size={size} />;
  return <img alt={label ?? ''} className={className} height={size} src={`/suite-manager/api/apps/packages/${encodeURIComponent(id)}/icon`} width={size} />;
}
