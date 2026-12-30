import { Fragment, createContext, useContext, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ButtonHTMLAttributes, type CSSProperties, type InputHTMLAttributes, type ReactNode, type RefObject, type SelectHTMLAttributes, type TextareaHTMLAttributes } from 'react';
import { createPortal } from 'react-dom';
import { AI_DIRECTION_WORDS, AI_ICON_PATHS, AI_PICTURE, AI_PICTURE_VIEWBOX, SUITE_MARK, type AiDirection, type AiIconName, type AiPictureSize } from './ai-drawing';

export type IconName = 'alert' | 'apps' | 'arrow-right' | 'backup' | 'braces' | 'chat-spark' | 'check' | 'chevron-right' | 'chip-spark' | 'cloud-bucket' | 'cloud-sparkle' | 'cloud-storage' | 'copy' | 'customize' | 'dashboard' | 'download' | 'external' | 'eye' | 'eye-off' | 'file' | 'folder' | 'globe' | 'hard-drive' | 'home' | 'info' | 'key' | 'lock' | 'mail' | 'menu' | 'more' | 'network-drive' | 'palette' | 'plus' | 'refresh' | 'screens' | 'search' | 'settings' | 'shield' | 'sign-out' | 'sparkle' | 'update' | 'upload' | 'usb-drive' | 'usb-stick' | 'x';

function aiIcon(name: AiIconName) {
  return <>{AI_ICON_PATHS[name].map((d) => <path d={d} key={d} />)}</>;
}

export function Icon({ name }: { name: IconName }) {
  const paths: Record<IconName, ReactNode> = {
    alert: <><path d="M12 3 2.5 20h19L12 3Z" /><path d="M12 10v4.5" /><path d="M12 17.5h.01" /></>,
    apps: <><rect height="7" rx="1" width="7" x="3" y="3" /><rect height="7" rx="1" width="7" x="14" y="3" /><rect height="7" rx="1" width="7" x="3" y="14" /><path d="M14 17.5h7M17.5 14v7" /></>,
    'arrow-right': <><path d="M5 12h14" /><path d="m13 6 6 6-6 6" /></>,
    backup: <><path d="M4 7a2 2 0 0 1 2-2h12a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V7Z" /><path d="M8 15h8M9 9h6M9 12h6" /></>,
    braces: <><path d="M8 3H7a2 2 0 0 0-2 2v5a2 2 0 0 1-2 2 2 2 0 0 1 2 2v5a2 2 0 0 0 2 2h1" /><path d="M16 21h1a2 2 0 0 0 2-2v-5a2 2 0 0 1 2-2 2 2 0 0 1-2-2V5a2 2 0 0 0-2-2h-1" /></>,
    'chat-spark': aiIcon('chat-spark'),
    check: <path d="M5 13l4 4 10-10" />,
    'chevron-right': <path d="M9 6l6 6-6 6" />,
    'chip-spark': aiIcon('chip-spark'),
    'cloud-bucket': <><ellipse cx="12" cy="6" rx="8" ry="3" /><path d="M4 6l1.8 12.2c.3 1.6 3 2.8 6.2 2.8s5.9-1.2 6.2-2.8L20 6" /><path d="M5.2 11c1.4 1.1 3.9 1.8 6.8 1.8s5.4-.7 6.8-1.8" /></>,
    'cloud-sparkle': <><path d="M7 18a4 4 0 0 1-.4-7.98 5.5 5.5 0 0 1 10.5-1.2A3.75 3.75 0 0 1 18 18Z" /><path d="m12 10.5.8 2.2 2.2.8-2.2.8-.8 2.2-.8-2.2-2.2-.8 2.2-.8z" /></>,
    'cloud-storage': <><path d="M7 18a4 4 0 0 1-.4-7.98 5.5 5.5 0 0 1 10.5-1.2A3.75 3.75 0 0 1 18 18Z" /><path d="M12 12v5" /><path d="m9.5 14.5 2.5-2.5 2.5 2.5" /></>,
    copy: <><rect height="14" rx="2" ry="2" width="14" x="8" y="8" /><path d="M4 16a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2" /></>,
    customize: <><path d="M4 20h4l11-11a2.8 2.8 0 0 0-4-4L4 16v4Z" /><path d="m13.5 6.5 4 4" /></>,
    dashboard: <><rect height="7" rx="1" width="7" x="3" y="3" /><rect height="7" rx="1" width="7" x="14" y="3" /><rect height="7" rx="1" width="7" x="3" y="14" /><rect height="7" rx="1" width="7" x="14" y="14" /></>,
    download: <><path d="M12 3v12" /><path d="m7 10 5 5 5-5" /><path d="M4 21h16" /></>,
    external: <path d="M7 17L17 7M9 7h8v8" />,
    eye: <><path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7-10-7-10-7Z" /><circle cx="12" cy="12" r="3" /></>,
    'eye-off': <><path d="M10.6 6.2A9.8 9.8 0 0 1 12 6c6.4 0 10 6 10 6a17.6 17.6 0 0 1-3 3.6" /><path d="M6.3 7.7A17.6 17.6 0 0 0 2 12s3.6 6 10 6a9.8 9.8 0 0 0 3.6-.7" /><path d="M9.9 9.9a3 3 0 0 0 4.2 4.2" /><path d="m3 3 18 18" /></>,
    file: <><path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8Z" /><path d="M14 3v5h5" /></>,
    folder: <path d="M3.5 7.5a2 2 0 0 1 2-2h4l2 2.5h7a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2Z" />,
    globe: <><circle cx="12" cy="12" r="9" /><path d="M3 12h18" /><path d="M12 3a14 14 0 0 1 0 18a14 14 0 0 1 0-18Z" /></>,
    'hard-drive': <><path d="M5.5 5.1 2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.5-6.9A2 2 0 0 0 16.8 4H7.2a2 2 0 0 0-1.7 1.1Z" /><path d="M2 12h20" /><path d="M6 16h.01M10 16h.01" /></>,
    home: <><path d="M3.5 11 12 4l8.5 7" /><path d="M5.5 9.5V19a1 1 0 0 0 1 1H10v-5.5h4V20h3.5a1 1 0 0 0 1-1V9.5" /></>,
    info: <><circle cx="12" cy="12" r="9" /><path d="M12 11v5" /><path d="M12 7.5h.01" /></>,
    key: <><circle cx="7.5" cy="15.5" r="3.5" /><path d="m10 13 8.5-8.5" /><path d="m15.5 7.5 2 2" /><path d="m18 5 2 2" /></>,
    lock: <><rect height="11" rx="2" width="16" x="4" y="11" /><path d="M8 11V7a4 4 0 0 1 8 0v4" /></>,
    mail: <><rect height="14" rx="2" width="18" x="3" y="5" /><path d="m3 7 9 6 9-6" /></>,
    menu: <><path d="M4 7h16M4 12h16M4 17h16" /></>,
    more: <><circle cx="12" cy="5" r="1.2" /><circle cx="12" cy="12" r="1.2" /><circle cx="12" cy="19" r="1.2" /></>,
    palette: <><path d="M12 22a1 1 0 0 1 0-20 10 9 0 0 1 10 9 5 5 0 0 1-5 5h-2.25a1.75 1.75 0 0 0-1.4 2.8l.3.4a1.75 1.75 0 0 1-1.4 2.8z" /><circle cx="13.5" cy="6.5" r="0.6" /><circle cx="17.5" cy="10.5" r="0.6" /><circle cx="6.5" cy="12.5" r="0.6" /><circle cx="8.5" cy="7.5" r="0.6" /></>,
    plus: <path d="M12 5v14M5 12h14" />,
    'network-drive': <><path d="M3 5.5A1.5 1.5 0 0 1 4.5 4H9l2 2h8.5A1.5 1.5 0 0 1 21 7.5v6a1.5 1.5 0 0 1-1.5 1.5h-15A1.5 1.5 0 0 1 3 13.5Z" /><path d="M12 15v3.5" /><circle cx="12" cy="20" r="1.5" /><path d="M3 20h7.5M13.5 20H21" /></>,
    refresh: <><path d="M3 12a9 9 0 0 1 9-9 9.75 9.75 0 0 1 6.74 2.74L21 8" /><path d="M21 3v5h-5" /><path d="M21 12a9 9 0 0 1-9 9 9.75 9.75 0 0 1-6.74-2.74L3 16" /><path d="M3 21v-5h5" /></>,
    screens: <path d="M9 3H3v6M15 3h6v6M9 21H3v-6M15 21h6v-6" />,
    search: <><circle cx="11" cy="11" r="7" /><path d="m21 21-4.3-4.3" /></>,
    settings: <><circle cx="12" cy="12" r="3" /><path d="M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2Z" /></>,
    shield: <><path d="M12 3 4 6v6c0 5 3.5 7.5 8 9 4.5-1.5 8-4 8-9V6l-8-3Z" /><path d="m9 12 2 2 4-4" /></>,
    'sign-out': <><path d="M10 17l5-5-5-5M15 12H3" /><path d="M14 3h5a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2h-5" /></>,
    sparkle: <path d="M12 3l1.9 5.1L19 10l-5.1 1.9L12 17l-1.9-5.1L5 10l5.1-1.9z" />,
    update: <><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" /><path d="m7 10 5 5 5-5" /><path d="M12 15V3" /></>,
    upload: <><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" /><path d="m17 8-5-5-5 5" /><path d="M12 3v12" /></>,
    'usb-drive': <><rect height="17" rx="2" width="12" x="2.5" y="3.5" /><path d="M5.5 7.5h6" /><path d="M7 17h.01" /><path d="M14.5 10h3a2.5 2.5 0 0 1 2.5 2.5V17" /><rect height="4" rx="1" width="3" x="18.5" y="17" /></>,
    'usb-stick': <><rect height="12" rx="2" width="9" x="7.5" y="10" /><path d="M9.5 10V3.5h5V10" /><path d="M11 6h.01M13 6h.01" /></>,
    x: <path d="m6 6 12 12M18 6 6 18" />,
  };
  return <svg aria-hidden="true" className="suite-icon" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="2">{paths[name]}</svg>;
}

export type ConnectApp = { iconUrl?: string; name: string };

// Connect-apps visual: one continuous line drawing of two rounded boxes, with
// a plug cable leaving the source app and a socket waiting on the app it plugs
// into. The app icons render inside the boxes as part of the SVG, falling back
// to initials when a package has no icon.
//
// This is the same mark the public site draws for "apps that work together"
// (site/src/components/AppConnect.astro); the geometry below must stay
// identical to that file, and the styling comes from the shared
// .mos-connect-visual branding class.
export function AppConnect({ size = 'md', source, target }: { size?: 'md' | 'sm'; source: ConnectApp; target: ConnectApp }) {
  const initials = (name: string) => name.split(/\s+/).filter(Boolean).slice(0, 2).map((word) => word[0]!.toUpperCase()).join('');
  const inset = (app: ConnectApp, x: number) => (app.iconUrl
    ? <image height="56" href={app.iconUrl} width="56" x={x} y="52" />
    : <text fill="currentColor" fontSize="34" fontWeight="800" textAnchor="middle" x={x + 28} y="92">{initials(app.name)}</text>);
  return <svg aria-label={`${source.name} plugs into ${target.name}`} className={`mos-connect-visual${size === 'sm' ? ' mos-connect-visual-sm' : ''}`} fill="none" role="img" viewBox="0 0 460 160">
    <g stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="7">
      <rect height="112" rx="26" width="112" x="12" y="24" />
      <rect height="112" rx="26" width="112" x="336" y="24" />
      <line x1="124" x2="172" y1="80" y2="80" />
      <path d="M 210 52 L 200 52 A 28 28 0 0 0 200 108 L 210 108 Z" />
      <line x1="210" x2="236" y1="66" y2="66" />
      <line x1="210" x2="236" y1="94" y2="94" />
      <path d="M 252 50 L 260 50 A 30 30 0 0 1 260 110 L 252 110 Z" />
      <line x1="290" x2="336" y1="80" y2="80" />
    </g>
    {inset(source, 40)}
    {inset(target, 364)}
  </svg>;
}

// The MOS mark's geometry in its 100-unit box, in currentColor.
function MarkShape() {
  const { core, dots, rays } = SUITE_MARK;
  return <>
    <g fill="none" stroke="currentColor" strokeLinecap="round" strokeWidth="6.5"><path d={rays} /><rect {...core} /></g>
    <g fill="currentColor">{dots.map(([cx, cy]) => <circle cx={cx} cy={cy} key={`${cx} ${cy}`} r="13" />)}</g>
  </>;
}

// The logo, in the brand colour of the current theme. A label makes it an image; without one it is decoration.
export function Mark({ className, label, size }: { className?: string; label?: string; size?: number }) {
  return <svg aria-hidden={label ? undefined : true} aria-label={label} className={className ? `mos-mark ${className}` : 'mos-mark'} height={size} role={label ? 'img' : undefined} viewBox="0 0 100 100" width={size}><MarkShape /></svg>;
}

function SuiteHouse() {
  return <>
    <path className="s" d={AI_PICTURE.house} />
    <svg className="mark" viewBox="0 0 100 100" {...SUITE_MARK.place}><MarkShape /></svg>
  </>;
}

function AiChat() {
  return <><path className="a" d={AI_PICTURE.chat} /><path className="spark" d={AI_PICTURE.chatSpark} /></>;
}

function AiCloud() {
  return <g transform={AI_PICTURE.cloudFit}><path className="a" d={AI_PICTURE.cloud} /><path className="spark" d={AI_PICTURE.cloudSpark} /></g>;
}

// Who asks whom: a chat reaching into the suite, or the suite reaching out to an AI service. The site's
// twin is AiDirectionPicture.astro. AppConnect draws app-to-app integration; the two never sit side by side.
export function AiDirectionPicture({ direction, size }: { direction: AiDirection; size: AiPictureSize }) {
  const inward = direction === 'in';
  const { label, parties } = AI_DIRECTION_WORDS[direction];
  return <svg aria-label={label} className={`mos-ai-pic is-${direction} is-${size}`} role="img" viewBox={AI_PICTURE_VIEWBOX[size]}>
    {inward ? <AiChat /> : <SuiteHouse />}
    <path className="beam" d={AI_PICTURE.beam} />
    <path className="head" d={AI_PICTURE.head} />
    <g transform={AI_PICTURE.answerer}>{inward ? <SuiteHouse /> : <AiCloud />}</g>
    {size === 'lg' ? parties.map((party, index) => <text key={party} x={AI_PICTURE.labelX[index]} y={AI_PICTURE.labelY}>{party}</text>) : null}
  </svg>;
}

export type Place = 'home' | 'internet' | 'private';

const PLACE_ICON: Record<Place | 'depends', IconName> = { depends: 'info', home: 'home', internet: 'globe', private: 'lock' };

// Where data goes, in one muted sentence. The house, lock and globe mean a place; `depends` names none.
export function DestinationLine({ children, variant }: { children: ReactNode; variant: Place | 'depends' }) {
  return <p className={`mos-destination is-${variant}`}><Icon name={PLACE_ICON[variant]} /><span>{children}</span></p>;
}

// Decorative: the row's own words name the place.
export function PlaceTile({ place }: { place: Place }) {
  return <span aria-hidden="true" className={`mos-place-tile is-${place}`}><Icon name={PLACE_ICON[place]} /></span>;
}

// Decorative, in a Row label: the label's own words name the subject.
export function IconTile({ icon }: { icon: IconName }) {
  return <span aria-hidden="true" className="mos-icon-tile"><Icon name={icon} /></span>;
}

export function Drawer({ children, onClose, open, title }: { children: ReactNode; onClose: () => void; open: boolean; title: string }) {
  const closeRef = useRef<HTMLButtonElement>(null);
  const drawerRef = useRef<HTMLElement>(null);
  useEffect(() => {
    if (!open) return;
    closeRef.current?.focus();
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
      if (event.key !== 'Tab' || !drawerRef.current) return;
      const focusable = [...drawerRef.current.querySelectorAll<HTMLElement>('a[href], button:not([disabled])')];
      const first = focusable[0];
      const last = focusable.at(-1);
      if (!first || !last) return;
      if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
      else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [onClose, open]);
  if (!open) return null;
  return createPortal(
    <div className="suite-drawer-layer"><button aria-label="Close navigation menu" className="suite-drawer-backdrop" onClick={onClose} tabIndex={-1} type="button" /><aside ref={drawerRef} aria-label={title} aria-modal="true" className="suite-drawer" role="dialog"><div className="suite-drawer-header"><strong>{title}</strong><button ref={closeRef} aria-label="Close navigation menu" className="suite-icon-button" onClick={onClose} title="Close menu" type="button"><Icon name="x" /></button></div>{children}</aside></div>,
    document.body,
  );
}

// `helperTone` "error" is for a value that cannot work and blocks the form; "warning" for one that may not.
export function TextInput({ helperText, helperTone = 'muted', label, ...props }: InputHTMLAttributes<HTMLInputElement> & { helperText?: ReactNode; helperTone?: 'error' | 'muted' | 'warning'; label: string }) {
  const help = helperText ? <span className={`suite-control-help${helperTone === 'muted' ? '' : ` is-${helperTone}`}`} role={helperTone === 'error' ? 'alert' : undefined}>{helperText}</span> : null;
  return <label className="suite-control"><span className="suite-field-label">{label}</span><input className="suite-input" {...props} />{help}</label>;
}

// A field with the one action that acts on it. Only the input and the button
// share a row, so the button lines up with the input rather than with the whole
// label-input-help stack, which is what the hand-built pairs got wrong.
export function InputAction({ action, attached = false, helperText, label, ...props }: InputHTMLAttributes<HTMLInputElement> & {
  action: ReactNode;
  attached?: boolean;
  helperText?: ReactNode;
  label: string;
}) {
  const id = useId();
  return <div className="suite-control">
    <label className="suite-field-label" htmlFor={id}>{label}</label>
    <div className={`suite-input-action${attached ? ' suite-input-action-attached' : ''}`}>
      <input className="suite-input" id={id} {...props} />
      {action}
    </div>
    {helperText ? <span className="suite-control-help">{helperText}</span> : null}
  </div>;
}

export function TextArea({ helperText, label, ...props }: TextareaHTMLAttributes<HTMLTextAreaElement> & { helperText?: ReactNode; label: string }) {
  return <label className="suite-control"><span className="suite-field-label">{label}</span><textarea className="suite-input suite-textarea" {...props} />{helperText ? <span className="suite-control-help">{helperText}</span> : null}</label>;
}

// The shared dropdown: the one native <select> under every choice in Suite
// Manager, so the open list reads the same everywhere. Its look is
// `.mos-dropdown` in branding/styles/mos.css. That look is interim: Claude
// Design will specify the final dropdown for the MOS design system.
export function Dropdown({ className, ...props }: SelectHTMLAttributes<HTMLSelectElement>) {
  return <select className={`mos-dropdown${className ? ` ${className}` : ''}`} {...props} />;
}

export function Select({ children, helperText, label, ...props }: SelectHTMLAttributes<HTMLSelectElement> & { children: ReactNode; helperText?: ReactNode; label?: string }) {
  return <label className="suite-control">{label ? <span className="suite-field-label">{label}</span> : null}<Dropdown className="suite-input suite-select" {...props}>{children}</Dropdown>{helperText ? <span className="suite-control-help">{helperText}</span> : null}</label>;
}

// The shared confirmation checkbox: a boxed, full-width row whose whole surface
// is the hit target. Used wherever a deliberate acknowledgement gates an action,
// so "I have read this" looks and behaves the same everywhere it is asked.
export function Checkbox({ children, ...props }: Omit<InputHTMLAttributes<HTMLInputElement>, 'type'> & { children: ReactNode }) {
  return <label className="suite-confirm"><input className="suite-confirm-box" type="checkbox" {...props} /><span>{children}</span></label>;
}

// Picks a row for a bulk action, ticked and unticked freely — unlike Checkbox,
// which gates a submit. Its look is .mos-select-box in the branding stylesheet.
export function SelectBox({ label, ...props }: Omit<InputHTMLAttributes<HTMLInputElement>, 'type'> & { label: string }) {
  return <label className="mos-select-box"><input aria-label={label} type="checkbox" {...props} /><span aria-hidden="true" className="mos-select-box-mark"><Icon name="check" /></span></label>;
}

export function ProgressBar({ label, value }: { label: string; value: number }) {
  const percent = Math.round(Math.min(1, Math.max(0, value)) * 100);
  return <div aria-label={label} aria-valuemax={100} aria-valuemin={0} aria-valuenow={percent} className="mos-progress" role="progressbar"><span className="mos-progress-fill" style={{ width: `${percent}%` }} /></div>;
}

// One of several, standing on its own in a row that also holds buttons. Its look
// is .mos-radio in the branding stylesheet, the same mark ChoiceRow draws.
export function Radio({ label, ...props }: Omit<InputHTMLAttributes<HTMLInputElement>, 'type'> & { label: string }) {
  return <label className="mos-radio"><input aria-label={label} className="mos-radio-input" type="radio" {...props} /><span aria-hidden="true" className="mos-radio-mark" /></label>;
}

type ChoiceRowProps = {
  accent?: boolean;
  children: ReactNode;
  disabled?: boolean;
  icon: IconName;
} & (
  | { onPick: () => void; radio?: undefined }
  | { onPick?: undefined; radio: { checked: boolean; name: string; onChange: () => void; value: string } }
);

// One choice among several, as a row: the icon, then the title and its facts.
// With `radio` the choice is kept until something submits it; with `onPick` it
// acts at once. Its look is .mos-choice-row in the branding stylesheet.
export function ChoiceRow({ accent = false, children, disabled = false, icon, onPick, radio }: ChoiceRowProps) {
  const body = <><span className="mos-choice-icon"><Icon name={icon} /></span><span className="mos-choice-body">{children}</span></>;
  const className = `mos-choice-row${accent ? ' is-accent' : ''}`;
  if (radio) {
    return <label className={`${className}${disabled ? ' is-disabled' : ''}`}>
      <input checked={radio.checked} className="mos-radio-input" disabled={disabled} name={radio.name} onChange={radio.onChange} type="radio" value={radio.value} />
      <span aria-hidden="true" className="mos-radio-mark" />
      {body}
    </label>;
  }
  return <button className={`${className} is-action`} disabled={disabled} onClick={onPick} type="button">{body}</button>;
}

// A row that opens to more: icon first, chevron last, and the whole row one
// hit target. The head button stretches over the row; anything that acts on the
// row goes in `trailing`, above it rather than inside a button. Its look is
// .mos-disclosure in the branding stylesheet. A state pill goes in `aside`, so it is announced with the row.
export function DisclosureRow({ aside, children, disabled = false, expanded, icon, label, lead, onToggle, trailing }: {
  aside?: ReactNode;
  children: ReactNode;
  disabled?: boolean;
  expanded: boolean;
  // The button's accessible name where its content does not say what it opens.
  label?: string;
  onToggle: () => void;
  trailing?: ReactNode;
} & (
  | { icon?: IconName; lead?: undefined }
  | { icon?: undefined; lead: ReactNode }
)) {
  return <div className={`mos-disclosure${expanded ? ' is-expanded' : ''}${disabled ? ' is-disabled' : ''}`}>
    <button aria-expanded={expanded} aria-label={label} className="mos-disclosure-head" disabled={disabled} onClick={onToggle} type="button">
      {lead ? <span className="mos-disclosure-lead">{lead}</span> : icon ? <span className="mos-disclosure-icon"><Icon name={icon} /></span> : null}
      <span className="mos-disclosure-body">{children}</span>
      {aside ? <span className="mos-disclosure-aside">{aside}</span> : null}
    </button>
    {trailing ? <div className="mos-disclosure-trailing">{trailing}</div> : null}
    <span aria-hidden="true" className="mos-disclosure-chevron"><Icon name="chevron-right" /></span>
  </div>;
}

// The shared setting switch: label and optional description on the left, the
// switch on the right, the whole row a hit target. Use it for a preference that
// takes effect the moment it is flipped.
//
// Deliberately a different control from Checkbox rather than a restyling of it.
// A checkbox is a deliberate acknowledgement that gates something else and is
// submitted with it ("I have read this"); a switch *is* the change, with no
// submit step to follow. Keeping the two distinct is what stops a third
// almost-fitting control appearing the next time neither is quite right.
export function Switch({ description, label, ...props }: Omit<InputHTMLAttributes<HTMLInputElement>, 'type'> & { description?: ReactNode; label: ReactNode }) {
  return <label className="suite-switch">
    <span className="suite-switch-copy">
      <span className="suite-switch-label">{label}</span>
      {description ? <span className="suite-switch-help">{description}</span> : null}
    </span>
    {/* A real checkbox, only repainted: keyboard, focus and form semantics stay
        the platform's. The decorative track must remain its immediate sibling —
        the shared .mos-switch-* rules are written against that order. */}
    <input className="mos-switch-input" role="switch" type="checkbox" {...props} />
    <span aria-hidden="true" className="mos-switch-track"><span className="mos-switch-knob" /></span>
  </label>;
}

// Two to four short steps on one scale, such as Off / See / See and do, that
// take effect the moment one is picked. Its look is .mos-segmented in the
// branding stylesheet; the inputs stay real radios, so arrow keys are the platform's.
// While `busy` a change is ignored rather than the inputs disabled, so keyboard focus stays where it was.
export function Segmented<T extends string>({ busy = false, disabled = false, label, onChange, options, value }: {
  busy?: boolean;
  disabled?: boolean;
  label: string;
  onChange: (value: T) => void;
  options: Array<{ label: string; value: T }>;
  value: T;
}) {
  const name = useId();
  return <span aria-busy={busy || undefined} aria-label={label} className="mos-segmented" role="radiogroup">
    {options.map((option) => <label className="mos-segmented-option" key={option.value}>
      <input checked={option.value === value} className="mos-segmented-input" disabled={disabled} name={name} onChange={() => { if (!busy) onChange(option.value); }} type="radio" value={option.value} />
      <span className="mos-segmented-label">{option.label}</span>
    </label>)}
  </span>;
}

// Narrows a page to one of a handful of named things, such as which AI. Unlike
// Segmented the options are not steps on a scale and may wrap onto more lines.
export function FilterChips<T extends string>({ label, onChange, options, value }: {
  label: string;
  onChange: (value: T) => void;
  options: Array<{ label: string; lead?: ReactNode; value: T }>;
  value: T;
}) {
  return <div aria-label={label} className="mos-filter-chips" role="group">
    {options.map((option) => <button aria-pressed={option.value === value} className={`mos-filter-chip${option.lead ? ' has-lead' : ''}`} key={option.value} onClick={() => onChange(option.value)} type="button">
      {option.lead}{option.label}
    </button>)}
  </div>;
}

type AvatarLook = { background: string; initials: string; ink?: string; picture?: never } | { background?: never; initials?: never; ink?: never; picture: string };

export function Avatar({ background, initials, ink = '#ffffff', picture, small = false }: AvatarLook & { small?: boolean }) {
  return <span aria-hidden="true" className={`mos-avatar${small ? ' mos-avatar-small' : ''}`} style={picture ? undefined : { background, color: ink }}>
    {picture ? <img alt="" src={picture} /> : initials}
  </span>;
}

// The settings row: label left, value right, hairline between neighbours. One
// element covers every line of app configuration, and the only distinction it
// draws is colour â€” a value in text-strong can be typed into, a value in
// text-muted is a fact. Deliberately not a disabled input for the read-only
// case: a disabled field says "not yet", and these values need to say "this is
// how it is". Its look lives in the shared branding stylesheet as .mos-row*, so
// the same row appears identically wherever it is used.
// A panel whose sections run to its edges, divided by hairlines, instead of
// each becoming another bordered box inside it. Reach for this whenever a panel
// holds a list or more than one region: it is the shape the "avoid cards inside
// cards" rule asks for, and it is what lets a row tint its full width. The look
// lives in the shared branding stylesheet as .mos-panel-flush and friends, so
// the same section appears identically wherever it is used.
//
// Compose it from PanelHead, PanelBand, PanelList/PanelItem and PanelBody in
// whatever order the screen needs; the hairlines sort themselves out. An
// overlay opened from inside must portal to <body>, as Dialog, Drawer and
// ActionMenu already do — the panel clips to its own radius.
export function Panel({ children, className, density = 'regular' }: {
  children: ReactNode;
  className?: string;
  // "tight" is for narrow columns and dialogs, where the regular inset eats the
  // width the content needs.
  density?: 'regular' | 'tight';
}) {
  return <section className={`mos-panel mos-panel-flush${density === 'tight' ? ' mos-panel-flush-tight' : ''}${className ? ` ${className}` : ''}`}>{children}</section>;
}

// The padded header of a section: what this region is on the left, what you can
// do to it on the right. `title` is an eyebrow by default, because it labels a
// region of a panel the owner is already reading; `heading` makes it the title
// of a panel that is itself one item in a longer page, such as one setting.
// The icon a page gives each of its sections, so a section's title wears the same
// icon as the page's own index. Only a titled head (`heading`) shows it.
export const SectionIcon = createContext<IconName | null>(null);

// A titled head keeps its actions on the title row; `figure` sits beside them, or on its own line when narrow.
export function PanelHead({ actions, children, figure, heading, title }: {
  actions?: ReactNode;
  children?: ReactNode;
  figure?: ReactNode;
  heading?: 'h2' | 'h3';
  title: ReactNode;
}) {
  const icon = useContext(SectionIcon);
  const actionSlot = actions ? <div className="mos-panel-head-actions">{actions}</div> : null;
  const figureSlot = figure ? <div className="mos-panel-head-figure">{figure}</div> : null;
  if (!heading) {
    return <div className="mos-panel-head">
      <div><p className="mos-eyebrow">{title}</p>{children}</div>
      {figureSlot}
      {actionSlot}
    </div>;
  }
  const Heading = heading;
  // Focusable from code, so a closing dialog or a link from another card can land here.
  const titled = <Heading className="mos-card-title" tabIndex={-1}>{title}</Heading>;
  return <div className={`mos-panel-head mos-panel-head-titled${figure ? ' has-figure' : ''}`}>
    <div className="mos-panel-head-grid">
      <div className="mos-panel-head-title">{icon ? <span aria-hidden="true" className="mos-panel-head-icon"><Icon name={icon} /></span> : null}{titled}</div>
      {figureSlot}
      {actionSlot}
      {children ? <div className="mos-panel-head-text">{children}</div> : null}
    </div>
  </div>;
}

// A detail inside a dialog that opens in place, one construction for every such disclosure.
export function InlineDisclosure({ children, summary }: { children: ReactNode; summary: string }) {
  const [open, setOpen] = useState(false);
  return <Panel density="tight">
    <PanelList>
      <PanelItem flush>
        <DisclosureRow expanded={open} onToggle={() => setOpen(!open)}><strong>{summary}</strong></DisclosureRow>
        {open ? <div className="suite-inline-disclosure-body">{children}</div> : null}
      </PanelItem>
    </PanelList>
  </Panel>;
}

// The line after a head's lead that names the exact technical term, for the reader who wants it.
export function PanelHeadHood({ children }: { children: ReactNode }) {
  return <p className="mos-panel-head-hood"><strong>Under the hood:</strong> {children}</p>;
}

// The one look a settings card's head action has, so no card picks its own
// colour, size or icon. A guard test keeps raw buttons out of those heads.
export function PanelHeadButton({ accessibleLabel, children, disabled, href, onClick }: {
  // Must contain the visible word, such as "Add an AI assistant" for Add.
  accessibleLabel?: string;
  children: ReactNode;
  disabled?: boolean;
  href?: string;
  onClick?: () => void;
}) {
  const className = 'mos-btn mos-btn-secondary';
  return href
    ? <a aria-label={accessibleLabel} className={className} href={href}>{children}</a>
    : <button aria-label={accessibleLabel} className={className} disabled={disabled} onClick={onClick} type="button">{children}</button>;
}

// A full-bleed strip that comments on the section next to it — a fact that
// belongs to the list rather than to any one row in it. Adjacency is the
// explanation, which is why it is a band and not a notice somewhere else.
// One centred line: the fact, then the qualification, then at most one quiet
// action. It is deliberately not a Notice — a notice interrupts, a band
// annotates, and this one is read every visit.
export function PanelBand({ busy = false, children, icon, layout = 'centred', note, reason, title, tone = 'neutral' }: {
  busy?: boolean;
  // A trailing action. Keep it ghost-quiet: the band is not what the owner
  // came to the page to do.
  children?: ReactNode;
  icon?: IconName;
  // "row" reads as one sentence with its action at the end, for a band long
  // enough that centring would stack it into three lines.
  layout?: 'centred' | 'row';
  note?: ReactNode;
  // What the wait behind busy is for.
  reason?: SpinnerReason;
  title: ReactNode;
  tone?: 'accent' | 'info' | 'neutral' | 'warning';
}) {
  const text = <><span className="mos-panel-band-title">{title}</span>{note ? <> <span className="mos-panel-band-note">{note}</span></> : null}</>;
  return <div className={`mos-panel-band${tone === 'neutral' ? '' : ` mos-panel-band-${tone}`}${layout === 'row' ? ' mos-panel-band-row' : ''}`} aria-busy={busy || undefined}>
    {busy ? <span className="mos-panel-band-icon"><Spinner reason={reason} /></span> : icon ? <span className="mos-panel-band-icon"><Icon name={icon} /></span> : null}
    {layout === 'row' ? <span className="mos-panel-band-text">{text}</span> : text}
    {children}
  </div>;
}

export function PanelList({ children }: { children: ReactNode }) {
  return <div className="mos-panel-list">{children}</div>;
}

// One entry. It owns only its inset and the rule above it; what goes inside is
// the feature's own layout, because a destination, an app and an invoice do not
// share a shape.
export function PanelItem({ children, className, flush = false, selected = false, quiet = false }: {
  children: ReactNode;
  className?: string;
  // The item's own children carry the inset instead — for an entry that is a
  // whole-row button, or one that expands into more than one region.
  flush?: boolean;
  // Present but not usable and not at fault — quieter, never hidden.
  quiet?: boolean;
  selected?: boolean;
}) {
  return <div className={`mos-panel-item${flush ? ' mos-panel-item-flush' : ''}${selected ? ' mos-panel-item-selected' : ''}${quiet ? ' mos-panel-item-quiet' : ''}${className ? ` ${className}` : ''}`}>{children}</div>;
}

// A padded block for a section that is prose or controls rather than a list.
export function PanelBody({ children, className }: { children: ReactNode; className?: string }) {
  return <div className={`mos-panel-body${className ? ` ${className}` : ''}`}>{children}</div>;
}

export function Rows({ children, lead = false }: { children: ReactNode; lead?: boolean }) {
  return <div className={`mos-rows${lead ? ' mos-rows-lead' : ''}`}>{children}</div>;
}

export function Row({ aside, children, help, helpTone = 'muted', label, layout = 'inline' }: {
  aside?: ReactNode;
  children?: ReactNode;
  help?: ReactNode;
  helpTone?: 'invalid' | 'muted' | 'permanent';
  label: ReactNode;
  // "stacked" puts the label on its own line above a full-width control. Use it
  // for a row the owner types into; a row that only shows a value, or carries a
  // switch or a button, stays inline.
  layout?: 'inline' | 'stacked';
}) {
  const helpLine = help ? <p className={`mos-row-help${helpTone === 'permanent' ? ' mos-row-help-permanent' : ''}${helpTone === 'invalid' ? ' mos-row-invalid' : ''}`} role={helpTone === 'invalid' ? 'alert' : undefined}>{help}</p> : null;
  return <div className={`mos-row${layout === 'stacked' ? ' mos-row-stacked' : ''}`}>
    <div className="mos-row-main"><span className="mos-row-label">{label}</span>{children}</div>
    {aside ? <div className="mos-row-foot">{helpLine}<span className="mos-row-aside">{aside}</span></div> : helpLine}
  </div>;
}

// Groups a value with the controls that act on it, so the pair stays one
// right-hand item however narrow the row gets.
export function RowTrailing({ children }: { children: ReactNode }) {
  return <span className="mos-row-trailing">{children}</span>;
}

export function RowValue({ children, code, mask }: { children?: ReactNode; code?: boolean; mask?: boolean }) {
  return <span className={`mos-row-value${code ? ' mos-row-code' : ''}${mask ? ' mos-row-mask' : ''}`}>
    {mask ? '\u2022\u2022\u2022\u2022\u2022\u2022\u2022\u2022' : children}
  </span>;
}

// `state` is for a field the form is actually waiting on: "missing" marks one
// that is required and still empty, "filled" one that is required and given, so
// a glance at the dialog says what is left to do. A field nothing is blocked on
// passes no state and stays neutral — colouring those too would make the two
// that matter disappear into the noise.
export function RowInput({ code, state, ...props }: InputHTMLAttributes<HTMLInputElement> & { code?: boolean; state?: 'filled' | 'missing' }) {
  return <input className={`mos-row-input${code ? ' mos-row-code' : ''}${state ? ` mos-row-input-${state}` : ''}`} {...props} />;
}

// A choice in a row, boxed exactly like RowInput so it lines up with the typed
// fields around it.
export function RowSelect({ children, state, ...props }: SelectHTMLAttributes<HTMLSelectElement> & { children: ReactNode; state?: 'filled' | 'missing' }) {
  return <Dropdown className={`mos-row-input${state ? ` mos-row-input-${state}` : ''}`} {...props}>{children}</Dropdown>;
}

export function RowAction({ danger, icon, label, ...props }: Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'type'> & { danger?: boolean; icon: IconName; label: string }) {
  return <button aria-label={label} className={`mos-row-action${danger ? ' mos-row-action-danger' : ''}`} title={label} type="button" {...props}><Icon name={icon} /></button>;
}

// A switch row: the whole row is the hit target, which is why this renders a
// <label> rather than composing Row. Same track and knob as the boxed Switch â€”
// only the surround differs, so "on" reads the same everywhere.
export function RowSwitch({ description, label, ...props }: Omit<InputHTMLAttributes<HTMLInputElement>, 'type'> & { description?: ReactNode; label: ReactNode }) {
  return <label className="mos-row">
    <span className="mos-row-main">
      <span className="mos-row-label">{label}</span>
      <input className="mos-switch-input" role="switch" type="checkbox" {...props} />
      <span aria-hidden="true" className="mos-switch-track"><span className="mos-switch-knob" /></span>
    </span>
    {description ? <span className="mos-row-help">{description}</span> : null}
  </label>;
}

export function Notice({ children, title, variant = 'info' }: { children: ReactNode; title: ReactNode; variant?: 'error' | 'info' | 'success' | 'warning' }) {
  return <div className={`suite-notice suite-notice-${variant}`} role={variant === 'error' ? 'alert' : 'status'}><strong>{title}</strong><div>{children}</div></div>;
}

export type AdvancedFact = { code?: boolean; label: string; value: string };

type TechnicalControls = { enabled: boolean; setEnabled: (next: boolean) => Promise<void> };

// Defaulting to off rather than throwing is deliberate: a subtree rendered
// outside the provider hides its technical surface instead of crashing, so the
// failure mode of a wiring mistake is the safe direction.
const TechnicalControlsContext = createContext<TechnicalControls>({ enabled: false, setEnabled: async () => {} });

export function TechnicalControlsProvider({ children, enabled, setEnabled }: { children: ReactNode; enabled: boolean; setEnabled: (next: boolean) => Promise<void> }) {
  const value = useMemo<TechnicalControls>(() => ({ enabled, setEnabled }), [enabled, setEnabled]);
  return <TechnicalControlsContext.Provider value={value}>{children}</TechnicalControlsContext.Provider>;
}

// Reading the preference directly is the exception, not the rule. AdvancedPanel
// gates itself, so a screen never writes `{enabled ? ... : null}` around a
// disclosure and a new advanced surface cannot leak because someone forgot to.
// Reach for this hook only when an entire section rather than a disclosure is
// technical-only, and say in a comment why the panel was not enough — otherwise
// the gating scatters back across the screens this component collected it from.
export function useTechnicalControls(): TechnicalControls {
  return useContext(TechnicalControlsContext);
}

// The one place Suite Manager shows technical surface: package ids, digests,
// ports, generated configuration, raw logs, and the manual overrides an owner
// owns. It decides its own visibility, which is why no call site may hand-roll
// a .suite-advanced disclosure — a unit test enforces that.
//
// `reveal` has no default because it is a judgement the author has to make.
// "on-failure" renders whatever the preference says, and is legal only where
// the surrounding UI is already reporting that something went wrong: a broken
// screen is the one place diagnostics help rather than intimidate, and
// CONTRIBUTING.md asks bug reporters to paste what is under this disclosure.
// "technical-mode" is everything else, and renders nothing at all — no hidden
// markup, nothing in the accessibility tree — until the owner opts in.
//
// `facts` and `output` take strings so the copy text can be derived from the
// same values that are displayed; a hand-passed `copyText` is a second copy of
// the same data waiting to go stale, so it stays an override for content that
// is neither. `children` renders below both and takes anything — a form, a
// textarea, a whole feature. The body is a grid, so a child gets the panel's own
// spacing and fills its width: right for a field or a fieldset, and the reason a
// row of buttons belongs in a .suite-editor-actions wrapper rather than loose in
// the panel.
export function AdvancedPanel({
  children,
  className,
  copyText,
  facts,
  layout = 'block',
  output,
  reveal,
  summary = 'Advanced details',
}: {
  children?: ReactNode;
  className?: string;
  copyText?: string | (() => string);
  facts?: AdvancedFact[];
  // "row" makes the disclosure one more line in a list of Rows — same height,
  // same hairline, chevron where a value would be. A variant of the shared
  // panel rather than a hand-rolled disclosure beside it, so a screen built
  // from rows does not have to choose between the row shape and this gating.
  layout?: 'block' | 'row';
  output?: string;
  reveal: 'on-failure' | 'technical-mode';
  summary?: string;
}) {
  const { enabled } = useTechnicalControls();
  const [copyState, setCopyState] = useState<'' | 'copied' | 'unavailable'>('');
  useEffect(() => {
    if (!copyState) return undefined;
    const timer = window.setTimeout(() => setCopyState(''), 2_000);
    return () => window.clearTimeout(timer);
  }, [copyState]);

  if (reveal === 'technical-mode' && !enabled) return null;

  // Readable label/value lines rather than JSON: this text exists to be pasted
  // into a bug report and read by a person.
  const derived = [
    (facts || []).map((fact) => `${fact.label}: ${fact.value}`).join('\n'),
    output || '',
  ].filter(Boolean).join('\n\n');
  const resolveCopyText = () => (typeof copyText === 'function' ? copyText() : copyText ?? derived);
  const copyable = typeof copyText === 'function' || Boolean(copyText) || Boolean(derived);

  // MOS on plain HTTP is a non-secure origin with no navigator.clipboard, which
  // is the normal state of a fresh install rather than an edge case. Failing
  // visibly and leaving the text selectable is the whole recovery.
  async function copy(): Promise<void> {
    try {
      await navigator.clipboard.writeText(resolveCopyText());
      setCopyState('copied');
    } catch {
      setCopyState('unavailable');
    }
  }

  return <details className={`suite-advanced${layout === 'row' ? ' mos-row-disclosure' : ''}${className ? ` ${className}` : ''}`}>
    <summary>
      {layout === 'row' ? <><span className="mos-row-label">{summary}</span><span className="mos-row-chevron"><Icon name="chevron-right" /></span></> : summary}
    </summary>
    <div className="suite-advanced-body">
      {copyable ? <div className="suite-advanced-actions">
        <span className="suite-advanced-copy-state" role="status">{copyState === 'copied' ? 'Copied' : copyState === 'unavailable' ? 'Could not copy. Select the text instead.' : ''}</span>
        <button aria-label={`Copy ${summary.toLowerCase()}`} className="suite-icon-button" onClick={() => void copy()} title="Copy" type="button"><Icon name="copy" /></button>
      </div> : null}
      {facts?.length ? <dl>{facts.map((fact) => <Fragment key={fact.label}><dt>{fact.label}</dt><dd>{fact.code ? <code>{fact.value}</code> : fact.value}</dd></Fragment>)}</dl> : null}
      {output ? <pre>{output}</pre> : null}
      {children}
    </div>
  </details>;
}

// A secret MOS hands the owner to keep: shown whole, in the groups it was
// designed to be read in, and copyable, because the realistic things someone
// does with one are copy it into a password manager or write it onto paper. Its
// look is shared branding (.mos-secret*), so a secret reads the same wherever
// MOS shows one, and the copy behaviour is the panel's: a fresh install on plain
// HTTP has no navigator.clipboard, so failing visibly and leaving the text
// selectable is the whole recovery.
//
// `masked` starts the value hidden behind dots with a Show button, for a page
// someone else in the room could read; copying never needs it visible, and a
// copy that fails unmasks it so the fallback of selecting the text works.
export function SecretText({ label, masked = false, value }: { label: string; masked?: boolean; value: string }) {
  const [copyState, setCopyState] = useState<'' | 'copied' | 'unavailable'>('');
  const [hidden, setHidden] = useState(masked);
  useEffect(() => {
    if (!copyState) return undefined;
    const timer = window.setTimeout(() => setCopyState(''), 2_000);
    return () => window.clearTimeout(timer);
  }, [copyState]);

  async function copy(): Promise<void> {
    try {
      await navigator.clipboard.writeText(value);
      setCopyState('copied');
    } catch {
      setCopyState('unavailable');
      setHidden(false);
    }
  }

  return <div className="mos-secret">
    <code className={hidden ? 'mos-secret-value mos-secret-masked' : 'mos-secret-value'}>{hidden ? '•'.repeat(value.length) : value}</code>
    <div className="mos-secret-actions">
      <span className="mos-secret-state" role="status">{copyState === 'copied' ? 'Copied' : copyState === 'unavailable' ? 'Could not copy. Select the text instead.' : ''}</span>
      {masked ? <button aria-label={`${hidden ? 'Show' : 'Hide'} ${label}`} aria-pressed={!hidden} className="suite-icon-button" onClick={() => setHidden((current) => !current)} title={hidden ? 'Show' : 'Hide'} type="button"><Icon name={hidden ? 'eye' : 'eye-off'} /></button> : null}
      <button aria-label={`Copy ${label}`} className="suite-icon-button" onClick={() => void copy()} title="Copy" type="button"><Icon name="copy" /></button>
    </div>
  </div>;
}

// Portalled like ActionMenu, so a flush panel's clipping cannot cut it off.
// Placed below its anchor, or above it when the viewport has no room below.
export function Tooltip({ children, info = false, label }: { children: ReactNode; info?: boolean; label: ReactNode }) {
  const id = useId();
  const anchorRef = useRef<HTMLSpanElement>(null);
  const tipRef = useRef<HTMLSpanElement>(null);
  const [open, setOpen] = useState(false);
  useLayoutEffect(() => {
    const anchor = anchorRef.current?.getBoundingClientRect();
    const tip = tipRef.current;
    if (!open || !anchor || !tip) return;
    const edge = 16;
    const left = anchor.left + anchor.width / 2 - tip.offsetWidth / 2;
    tip.style.left = `${Math.min(Math.max(left, edge), window.innerWidth - tip.offsetWidth - edge)}px`;
    const fitsBelow = anchor.bottom + 8 + tip.offsetHeight <= window.innerHeight - edge;
    tip.style.top = `${fitsBelow ? anchor.bottom + 8 : anchor.top - 8 - tip.offsetHeight}px`;
  }, [open]);
  return <span ref={anchorRef} aria-describedby={id} className="mos-tooltip-anchor" onBlur={() => setOpen(false)} onFocus={() => setOpen(true)} onMouseEnter={() => setOpen(true)} onMouseLeave={() => setOpen(false)} tabIndex={info ? undefined : 0}>
    {children}
    {createPortal(<span ref={tipRef} className={`mos-overlay mos-tooltip${info ? ' mos-info-card' : ''}`} hidden={!open} id={id} role="tooltip">{label}</span>, document.body)}
  </span>;
}

// The (i) beside a heading: what the section is for, as an optional picture, a title and a few lines.
export function InfoTip({ children, label, picture, title }: { children: ReactNode; label: string; picture?: ReactNode; title: ReactNode }) {
  return <Tooltip info label={<>{picture}<strong>{title}</strong>{children}</>}>
    <button aria-label={label} className="mos-info-button" type="button"><Icon name="info" /></button>
  </Tooltip>;
}

const FOCUSABLE = 'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

// Tab wraps around inside an open dialog instead of walking the page behind it.
function keepFocusInside(container: HTMLElement, event: KeyboardEvent) {
  const focusable = [...container.querySelectorAll<HTMLElement>(FOCUSABLE)].filter((element) => element.offsetParent !== null);
  const first = focusable[0];
  const last = focusable[focusable.length - 1];
  if (!first || !last) return;
  const active = document.activeElement;
  if (!container.contains(active)) {
    event.preventDefault();
    first.focus();
  } else if (event.shiftKey && active === first) {
    event.preventDefault();
    last.focus();
  } else if (!event.shiftKey && active === last) {
    event.preventDefault();
    first.focus();
  }
}

// Back to the opener, or its panel's heading when the opener is gone; skipped when focus is already somewhere.
// A menu item gives focus back to its kebab before it opens a dialog, so the kebab is the opener.
function focusReturn(opener: Element | null) {
  const heading = opener?.closest('.mos-panel')?.querySelector<HTMLElement>('.mos-panel-head .mos-card-title') ?? null;
  return () => {
    if (document.activeElement && document.activeElement !== document.body) return;
    if (opener instanceof HTMLElement && opener.isConnected) opener.focus();
    if (document.activeElement !== opener && heading?.isConnected) heading.focus();
  };
}

// A slide-over panel that is not a Dialog, such as an app's details, takes the keyboard the same way:
// focus moves into it, Tab stays inside, Escape closes it, and focus goes back to what opened it.
export function useSlideOverFocus(layerRef: RefObject<HTMLElement | null>, onClose: () => void) {
  const onCloseRef = useRef(onClose);
  useEffect(() => { onCloseRef.current = onClose; }, [onClose]);
  useEffect(() => {
    const restoreFocus = focusReturn(document.activeElement);
    const layer = layerRef.current;
    if (layer && !layer.contains(document.activeElement)) layer.querySelector<HTMLElement>('[role="dialog"]')?.focus();
    const onKeyDown = (event: KeyboardEvent) => {
      // A dialog or menu opened from the panel owns the keyboard until it closes.
      if (!layer || document.querySelector('.suite-modal-backdrop, .suite-actions-popover')) return;
      if (event.key === 'Escape') onCloseRef.current();
      if (event.key === 'Tab') keepFocusInside(layer, event);
    };
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('keydown', onKeyDown);
      restoreFocus();
    };
  }, [layerRef]);
}

export function Dialog({ children, className, dismissible = true, footer, header, onClose, status, title }: {
  children: ReactNode;
  className?: string;
  dismissible?: boolean;
  footer?: ReactNode;
  header?: ReactNode;
  onClose: () => void;
  // A wait or result beside the actions, announced politely. Pass it, even as null, from the first
  // render: a live region that appears with its message is often not read out.
  status?: ReactNode;
  title: string;
}) {
  const [restoreFocus] = useState(() => focusReturn(document.activeElement));
  const closeRef = useRef<HTMLButtonElement>(null);
  const dialogRef = useRef<HTMLElement>(null);
  const onCloseRef = useRef(onClose);
  const editedRef = useRef(false);
  const pressedBackdropRef = useRef(false);
  const dismissibleRef = useRef(dismissible);
  useEffect(() => {
    onCloseRef.current = onClose;
    dismissibleRef.current = dismissible;
  }, [dismissible, onClose]);
  useEffect(() => {
    if (!dialogRef.current?.contains(document.activeElement)) closeRef.current?.focus();
    const onKeyDown = (event: KeyboardEvent) => {
      // A dialog opened from a dialog owns the keyboard until it closes.
      const backdrops = document.querySelectorAll('.suite-modal-backdrop');
      if (backdrops[backdrops.length - 1] !== dialogRef.current?.parentElement) return;
      if (event.key === 'Escape' && dismissibleRef.current && !editedRef.current) onCloseRef.current();
      if (event.key === 'Tab' && dialogRef.current) keepFocusInside(dialogRef.current, event);
    };
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('keydown', onKeyDown);
      restoreFocus();
    };
  }, [restoreFocus]);
  // Every dialog is header, body and optional footer; only the body scrolls,
  // and only vertically, so the title, × and actions never leave the screen.
  //
  // One rule for every dialog: Escape and a click on the backdrop dismiss it
  // until the owner changes any field in it; from then on only × and the
  // dialog's own buttons close it, and the same from the start when it is not
  // `dismissible`, such as a setup still waiting to finish. A click counts as a backdrop click only when
  // it also started there, so a text selection dragged past the edge is not one.
  //
  // Portalled to <body> for the same reason as Drawer and ActionMenu: a dialog
  // opened from inside a frosted surface (the app detail slide-over, any
  // .mos-panel) would otherwise take that ancestor as its containing block, so
  // `position: fixed` centres it on the panel instead of the screen and its
  // frost blurs nothing. Screen-centred and frosted is the only correct result.
  return createPortal(
    <div className="suite-modal-backdrop" onClick={(event) => { if (event.target === event.currentTarget && pressedBackdropRef.current && dismissibleRef.current && !editedRef.current) onCloseRef.current(); }} onPointerDown={(event) => { pressedBackdropRef.current = event.target === event.currentTarget; }} role="presentation"><section ref={dialogRef} aria-label={title} aria-modal="true" className={`suite-dialog mos-panel${className ? ` ${className}` : ''}`} onChange={() => { editedRef.current = true; }} role="dialog"><div className="suite-dialog-header">{header ?? <h2>{title}</h2>}<button ref={closeRef} aria-label={`Close ${title}`} className="suite-icon-button" onClick={onClose} type="button"><Icon name="x" /></button></div><div className="suite-dialog-body">{children}</div>{footer || status !== undefined ? <div className={`suite-dialog-footer${footer || status ? '' : ' is-empty'}`}>{status !== undefined ? <div className="suite-dialog-status" role="status">{status}</div> : null}{footer}</div> : null}</section></div>,
    document.body,
  );
}

// Shared kebab ("...") action menu, used by every screen that needs one. The
// menu renders through a portal at body level like Dialog/Drawer: nested
// inside a frosted panel, an ancestor backdrop-filter becomes the popover's
// backdrop root and the frost blur never reaches the page, leaving unreadable
// text-on-text.
export function ActionMenu({ ariaLabel = 'More actions', disabled, items }: { ariaLabel?: string; disabled?: boolean; items: Array<{ label: string; onSelect: () => void }> }) {
  const [anchor, setAnchor] = useState<{ buttonTop: number; right: number; top: number } | null>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  function toggle() {
    if (anchor) { setAnchor(null); return; }
    const rect = buttonRef.current?.getBoundingClientRect();
    if (rect) setAnchor({ buttonTop: rect.top, right: Math.max(8, window.innerWidth - rect.right), top: rect.bottom + 8 });
  }
  // A menu that would run past the bottom of the window opens above its button.
  useLayoutEffect(() => {
    const menu = menuRef.current;
    if (!anchor || !menu) return;
    const height = menu.getBoundingClientRect().height;
    const above = anchor.buttonTop - 8 - height;
    if (anchor.top + height > window.innerHeight - 8 && above >= 8) menu.style.top = `${above}px`;
  }, [anchor]);
  useEffect(() => {
    if (!anchor) return undefined;
    const close = () => setAnchor(null);
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node;
      if (!menuRef.current?.contains(target) && !buttonRef.current?.contains(target)) close();
    };
    const onKeyDown = (event: KeyboardEvent) => { if (event.key === 'Escape') close(); };
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    window.addEventListener('scroll', close, true);
    window.addEventListener('resize', close);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('scroll', close, true);
      window.removeEventListener('resize', close);
    };
  }, [anchor]);
  return <>
    <button aria-expanded={Boolean(anchor)} aria-haspopup="menu" aria-label={ariaLabel} className="suite-icon-button" disabled={disabled} onClick={toggle} ref={buttonRef} title={ariaLabel} type="button"><Icon name="more" /></button>
    {anchor ? createPortal(
      <div className="mos-overlay suite-actions-popover" ref={menuRef} role="menu" style={{ right: anchor.right, top: anchor.top }}>
        {items.map((item) => <button key={item.label} onClick={() => { buttonRef.current?.focus(); setAnchor(null); item.onSelect(); }} role="menuitem" type="button">{item.label}</button>)}
      </div>,
      document.body,
    ) : null}
  </>;
}

export function Stepper({ currentStepIndex, reason, steps, working = false }: { currentStepIndex: number; reason?: SpinnerReason; steps: string[]; working?: boolean }) {
  return <ol className="suite-stepper" aria-label="Progress">{steps.map((step, index) => {
    const done = index < currentStepIndex;
    const active = index === currentStepIndex;
    return <li aria-current={active ? 'step' : undefined} className={done ? 'is-done' : active ? 'is-active' : ''} key={step}>
      {done ? <Icon name="check" /> : active && working ? <Spinner reason={reason} /> : null}
      {done ? step : `${index + 1}. ${step}`}
    </li>;
  })}</ol>;
}

// For a moment the whole of Suite Manager must wait out, such as a MOS update: portalled
// and modal like Dialog, but with nothing that closes it, since nothing behind it may be used.
export function ScreenHold({ children, label, tone = 'info' }: { children: ReactNode; label: string; tone?: 'error' | 'info' | 'success' | 'warning' }) {
  const holdRef = useRef<HTMLElement>(null);
  useEffect(() => {
    holdRef.current?.focus();
    const onKeyDown = (event: KeyboardEvent) => { if (event.key === 'Tab' && holdRef.current) keepFocusInside(holdRef.current, event); };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, []);
  return createPortal(
    <div className="suite-modal-backdrop suite-hold-backdrop" role="presentation"><section ref={holdRef} aria-label={label} aria-live="polite" aria-modal="true" className={`suite-hold mos-panel is-${tone}`} role="dialog" tabIndex={-1}>{children}</section></div>,
    document.body,
  );
}

export type SpinnerReason = 'apps' | 'network' | 'restart';
type SpinnerKind = SpinnerReason | 'working';
// A loop is the mark morphing through the keyframes designed for that kind of wait (branding/spinners);
// its rest is the same path held at the frame the loop begins and ends on.
type SpinnerMotion = { loop: string; rest: string };

const SPINNER_FILES: Record<SpinnerKind, () => Promise<{ default: string }>> = {
  apps: () => import('../branding/spinners/mos-spinner-apps.svg?raw'),
  network: () => import('../branding/spinners/mos-spinner-network.svg?raw'),
  restart: () => import('../branding/spinners/mos-spinner-restart.svg?raw'),
  working: () => import('../branding/spinners/mos-spinner.svg?raw'),
};
const loadedMotion = new Map<SpinnerKind, SpinnerMotion>();
// The length of .mos-spinner-in and .mos-spinner-out in mos.css.
const SPINNER_DISSOLVE_MS = 240;

function readMotion(svg: string): SpinnerMotion {
  const path = svg.slice(svg.indexOf('<path'), svg.lastIndexOf('</svg>'));
  // Spinner begins the loop itself once it is painted; until then the path holds its rest frame.
  const loop = path.replace(/<animate(Transform)? /g, '<animate$1 begin="indefinite" ');
  return { loop, rest: `${path.slice(0, path.indexOf('>') + 1)}</path>` };
}

function useSpinnerMotion(kind: SpinnerKind) {
  const [, arrived] = useState(0);
  useEffect(() => {
    if (loadedMotion.has(kind) || window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    let live = true;
    // A spinner whose motion never arrives keeps showing what it has.
    void SPINNER_FILES[kind]().then(({ default: svg }) => {
      loadedMotion.set(kind, readMotion(svg));
      if (live) arrived((count) => count + 1);
    }).catch(() => undefined);
    return () => { live = false; };
  }, [kind]);
  return loadedMotion.get(kind) ?? null;
}

// The mark at work. Without a reason it breathes; with one it shows what the wait is for. A change of reason
// takes over at the playing loop's rest frame, dissolving into the next loop as that starts from its own.
export function Spinner({ reason }: { reason?: SpinnerReason }) {
  const wanted = useSpinnerMotion(reason ?? 'working');
  const svgRef = useRef<SVGSVGElement>(null);
  const handovers = useRef(0);
  const [playing, setPlaying] = useState(wanted);
  const [leaving, setLeaving] = useState<{ id: number; rest: ReactNode } | null>(null);

  useEffect(() => {
    if (!wanted || wanted === playing) return;
    const handOver = () => {
      handovers.current += 1;
      setLeaving({ id: handovers.current, rest: playing ? <g dangerouslySetInnerHTML={{ __html: playing.rest }} /> : <MarkShape /> });
      setPlaying(wanted);
    };
    const loop = playing ? svgRef.current?.querySelector('animate') : null;
    // The still mark is at rest already; a loop is at rest each time it repeats.
    if (!loop) { handOver(); return; }
    loop.addEventListener('repeatEvent', handOver);
    return () => loop.removeEventListener('repeatEvent', handOver);
  }, [playing, wanted]);

  // The loop begins from its rest frame after the next paint: Chromium shows no frame of an animation
  // begun in the task that inserted it, and the svg's timeline has run since the spinner mounted.
  useEffect(() => {
    if (!playing) return;
    let frame = requestAnimationFrame(() => {
      frame = requestAnimationFrame(() => {
        const svg = svgRef.current;
        if (!svg) return;
        svg.setCurrentTime(0);
        svg.querySelectorAll<SVGAnimationElement>('animate, animateTransform').forEach((animation) => animation.beginElementAt(0));
      });
    });
    return () => cancelAnimationFrame(frame);
  }, [playing]);

  useEffect(() => {
    if (!leaving) return;
    const timer = window.setTimeout(() => setLeaving(null), SPINNER_DISSOLVE_MS);
    return () => window.clearTimeout(timer);
  }, [leaving]);

  const entering = leaving ? 'mos-spinner-in' : undefined;
  return <svg ref={svgRef} aria-hidden="true" className="mos-spinner" viewBox="0 0 100 100">
    {leaving ? <g className="mos-spinner-out" key={leaving.id}>{leaving.rest}</g> : null}
    {playing ? <g className={entering} dangerouslySetInnerHTML={{ __html: playing.loop }} key="loop" /> : <g className={entering} key="still"><MarkShape /></g>}
  </svg>;
}

// A line of text still on its way, inside a .mos-pending panel; width is its expected share of the row.
export function PendingLine({ width = '70%' }: { width?: string }) {
  return <span aria-hidden="true" className="mos-pending-line" style={{ '--mos-pending-width': width } as CSSProperties} />;
}

// A list row still on its way: a round mark where a who will lead it, the place tile's square where a where will.
export function PendingRow({ lead, name, meta }: { lead: 'avatar' | 'tile'; meta: string; name: string }) {
  return <PanelItem className="mos-pending-row">
    <span aria-hidden="true" className={`mos-pending-mark mos-pending-lead is-${lead}`} />
    <span className="mos-pending-lines"><PendingLine width={name} /><PendingLine width={meta} /></span>
  </PanelItem>;
}
