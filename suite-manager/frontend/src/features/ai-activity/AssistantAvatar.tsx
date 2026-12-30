import { Avatar } from '../../components/ui';
import { packageIconUrl } from './SourceIcon';
import { avatarOf } from './timeline';

// The one face of an assistant on every screen: an installed app wears its own icon,
// anything else its name's monogram.
export function AssistantAvatar({ assistant, small }: { assistant: { appPackageId?: string | null; name: string }; small?: boolean }) {
  if (assistant.appPackageId) return <Avatar picture={packageIconUrl(assistant.appPackageId)} small={small} />;
  return <Avatar {...avatarOf(assistant.name)} small={small} />;
}
