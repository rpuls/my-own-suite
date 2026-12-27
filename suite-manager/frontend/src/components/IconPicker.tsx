import { useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { Icon } from './ui';

export type IconOption = { id: string; name: string; src: string };
type Anchor = { left: number; top: number; width: number };

// A picture from the suite itself, or none: an image address on another host
// would make the owner's browser ask a third party just to preview it.
function previewOf(value: string, options: IconOption[]) {
  const typed = value.trim();
  if (typed.startsWith('/')) return typed;
  return options.find((option) => option.id === typed.toLowerCase())?.src || null;
}

function IconArt({ onFail, src }: { onFail?: () => void; src: string | null }) {
  const [failed, setFailed] = useState(false);
  useEffect(() => setFailed(false), [src]);
  return <span aria-hidden="true" className="mos-icon-picker-art">
    {src && !failed ? <img alt="" onError={() => { setFailed(true); onFail?.(); }} src={src} /> : <Icon name="apps" />}
  </span>;
}

// The one field for a tile icon: type any name or image path Homepage can draw,
// or search the icon set and pick one by its picture.
export function IconPicker({ helperText, label, onChange, search, value }: {
  helperText?: ReactNode;
  label: string;
  onChange: (value: string) => void;
  search: (query: string) => Promise<IconOption[]>;
  value: string;
}) {
  const id = useId();
  const listId = `${id}-list`;
  const [anchor, setAnchor] = useState<Anchor | null>(null);
  const [options, setOptions] = useState<IconOption[]>([]);
  const [active, setActive] = useState(-1);
  const [searchFailed, setSearchFailed] = useState(false);
  const [artFailed, setArtFailed] = useState(false);
  const fieldRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLUListElement>(null);
  const searchRef = useRef(search);
  searchRef.current = search;

  useEffect(() => {
    let current = true;
    const timer = window.setTimeout(() => {
      searchRef.current(value.trim().startsWith('/') ? '' : value)
        .then((found) => { if (current) { setOptions(found); setSearchFailed(false); setActive(-1); } })
        .catch(() => { if (current) { setOptions([]); setSearchFailed(true); } });
    }, 150);
    return () => { current = false; window.clearTimeout(timer); };
  }, [value]);

  function open() {
    const rect = fieldRef.current?.getBoundingClientRect();
    if (rect) setAnchor({ left: rect.left, top: rect.bottom + 6, width: rect.width });
  }
  function close() { setAnchor(null); setActive(-1); }
  function pick(option: IconOption) {
    onChange(option.id);
    close();
    inputRef.current?.focus();
  }

  useEffect(() => {
    if (!anchor) return undefined;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node;
      if (!listRef.current?.contains(target) && !fieldRef.current?.contains(target)) close();
    };
    const onScroll = (event: Event) => { if (!listRef.current?.contains(event.target as Node)) close(); };
    document.addEventListener('pointerdown', onPointerDown);
    window.addEventListener('scroll', onScroll, true);
    window.addEventListener('resize', close);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      window.removeEventListener('scroll', onScroll, true);
      window.removeEventListener('resize', close);
    };
  }, [anchor]);

  // A list that would run past the bottom of the window opens above the field.
  useLayoutEffect(() => {
    const list = listRef.current;
    const field = fieldRef.current;
    if (!anchor || !list || !field) return;
    const height = list.getBoundingClientRect().height;
    const above = field.getBoundingClientRect().top - 6 - height;
    list.style.top = `${anchor.top + height > window.innerHeight - 8 && above >= 8 ? above : anchor.top}px`;
  }, [anchor, options]);

  useEffect(() => {
    if (active >= 0) document.getElementById(`${id}-option-${active}`)?.scrollIntoView({ block: 'nearest' });
  }, [active, id]);

  function onKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      if (!anchor) { open(); return; }
      const step = event.key === 'ArrowDown' ? 1 : -1;
      setActive((current) => (options.length ? (current + step + options.length) % options.length : -1));
    } else if (event.key === 'Enter' && anchor && options[active]) {
      event.preventDefault();
      pick(options[active]);
    } else if (event.key === 'Escape' && anchor) {
      event.stopPropagation();
      close();
    }
  }

  const status = searchFailed
    ? 'The icon list could not be loaded. Type an icon name or an image path instead.'
    : artFailed
      ? 'The icon pictures are not installed on this server yet; the next platform update installs them. A name you pick still works.'
      : helperText;

  return <div className="suite-control mos-icon-picker">
    <label className="suite-field-label" htmlFor={id}>{label}</label>
    <div className="mos-icon-picker-field" ref={fieldRef}>
      <IconArt src={previewOf(value, options)} />
      <input
        aria-activedescendant={anchor && active >= 0 ? `${id}-option-${active}` : undefined}
        aria-autocomplete="list"
        aria-controls={listId}
        aria-expanded={Boolean(anchor)}
        autoComplete="off"
        className="suite-input mos-icon-picker-input"
        id={id}
        onChange={(event) => { onChange(event.currentTarget.value); open(); }}
        onClick={open}
        onFocus={open}
        onKeyDown={onKeyDown}
        placeholder="Search icons, or type a name"
        ref={inputRef}
        role="combobox"
        spellCheck={false}
        value={value}
      />
      {value ? <button aria-label={`Clear ${label}`} className="suite-icon-button mos-icon-picker-clear" onClick={() => { onChange(''); inputRef.current?.focus(); }} type="button"><Icon name="x" /></button> : null}
    </div>
    {status ? <span className={`suite-control-help${searchFailed || artFailed ? ' is-warning' : ''}`} role={searchFailed || artFailed ? 'status' : undefined}>{status}</span> : null}
    {anchor ? createPortal(
      <ul aria-label={`${label} results`} className="mos-overlay mos-icon-picker-list" id={listId} ref={listRef} role="listbox" style={{ left: anchor.left, top: anchor.top, width: anchor.width }}>
        {options.length ? options.map((option, index) => <li
          aria-selected={index === active}
          className="mos-icon-picker-option"
          id={`${id}-option-${index}`}
          key={option.id}
          onClick={() => pick(option)}
          onMouseDown={(event) => event.preventDefault()}
          onMouseMove={() => setActive(index)}
          role="option"
        >
          <IconArt onFail={() => setArtFailed(true)} src={option.src} />
          <span className="mos-icon-picker-name">{option.name}{' '}<small>{option.id}</small></span>
        </li>) : <li className="mos-icon-picker-empty" role="presentation">{searchFailed ? 'No icon list to search.' : 'No icon matches, so this name shows no icon. An image address, or a name starting with mdi- or si-, is used as you type it.'}</li>}
      </ul>,
      document.body,
    ) : null}
  </div>;
}
