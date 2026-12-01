// An app that needs a drive opens on the first one that can take its folders; one
// that can do without opens on "no drive", so a backup drive never becomes a photo
// folder by accident.

import { useEffect, useState } from 'react';

import { AddStorageDialog } from '../storage/AddStorageDialog';
import { pickerOffers, useStorage, type AppNames, type StorageEntry } from '../storage/model';
import { StoragePicker } from '../storage/StoragePicker';
import type { AppStorage } from './types';

export function driveChoiceLabel(storage: AppStorage) {
  return storage.label || 'Drive for its files';
}

export function writesToDrive(storage: Pick<AppStorage, 'folders'>) {
  return storage.folders.some((folder) => folder.access === 'write');
}

function namedFolders(folders: AppStorage['folders']) {
  return folders.length > 1 ? `${folderList(folders)} folders` : `a ${folderList(folders)} folder`;
}

// What one service reads from and saves to a drive, for the app page's list of services.
export function driveFoldersLine(storage: AppStorage, serviceId: string) {
  const folders = storage.folders.filter((folder) => folder.service === serviceId);
  const written = folders.filter((folder) => folder.access === 'write');
  const read = folders.filter((folder) => folder.access !== 'write');
  const lines = [];
  if (written.length) lines.push(`Saves files to ${namedFolders(written)} on a drive you pick. They are not backed up, and they stay there if you uninstall the app.`);
  if (read.length) lines.push(`${storage.required ? 'Reads' : 'Can read'} ${namedFolders(read)} on a drive you pick, without changing ${read.length > 1 ? 'them' : 'it'}. ${read.length > 1 ? 'They are' : 'It is'} not backed up.`);
  return lines.join(' ');
}

export function folderList(folders: Array<{ name: string }>) {
  const names = folders.map((folder) => folder.name);
  return names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names.at(-1)}` : names[0] || '';
}

// The storage the server has, and the drive picked. Null storage means still asking.
export function useDriveChoice(storage: AppStorage | null, enabled: boolean) {
  const { inventory, names, reload, storage: entries } = useStorage(enabled);
  const backupsKnown = inventory?.backupsKnown === true;
  const [drive, setDrive] = useState('');
  const [chosen, setChosen] = useState(false);
  const required = storage?.required === true;

  useEffect(() => {
    if (!entries || chosen || !required) return;
    setDrive(pickerOffers(entries, 'apps', { backupsKnown, names }).find((offer) => offer.selectable)?.entry.id || '');
  }, [backupsKnown, chosen, entries, names, required]);

  return {
    backupsKnown,
    drive,
    entries,
    missing: enabled && required && !drive,
    names,
    reload,
    setDrive: (next: string) => { setChosen(true); setDrive(next); },
  };
}

export function DriveChoice({ appName, backupsKnown, busy, drive, entries, names, onChange, onReload, storage }: {
  appName: string;
  backupsKnown: boolean;
  busy: boolean;
  drive: string;
  entries: StorageEntry[] | null;
  names: AppNames;
  onChange: (drive: string) => void;
  onReload: () => Promise<unknown>;
  storage: AppStorage;
}) {
  const [adding, setAdding] = useState(false);
  const folders = folderList(storage.folders);
  const several = storage.folders.length > 1;
  const writes = writesToDrive(storage);
  const made = several ? `a ${storage.folders.map((folder) => folder.name).join(' and a ')} folder` : `a ${folders} folder`;
  return <>
    <StoragePicker
      addHint="Plug in a drive, or connect storage online"
      backupsKnown={backupsKnown}
      busy={busy}
      context="apps"
      empty={storage.required ? <>
        <strong>No storage yet</strong>
        <p className="suite-meta">{appName} needs a drive for its files. Plug one into the server and it appears here.</p>
      </> : null}
      label={driveChoiceLabel(storage)}
      names={names}
      none={storage.required ? null : { facts: storage.description || (writes ? `${appName} works without a drive. Pick one to let it save files in a ${folders} folder on it.` : `${appName} works without a drive. Pick one to also show what is in a ${folders} folder on it.`), label: 'No drive' }}
      onAdd={() => setAdding(true)}
      onChange={onChange}
      question={`Where should ${appName} keep its files?`}
      storage={entries}
      value={drive}
    >
      {writes
        ? <p className="suite-meta">{appName} makes {made} there and saves its files in {several ? 'them' : 'it'}. The files are yours to open from any computer. They are not part of MOS backups, and they stay on the drive if you uninstall {appName}.</p>
        : <p className="suite-meta">{appName} makes {made} there. You fill {several ? 'them' : 'it'} from any computer. Files on the drive are not part of MOS backups.</p>}
    </StoragePicker>
    {adding ? <AddStorageDialog onClose={() => { setAdding(false); void onReload(); }} onConnected={() => { setAdding(false); void onReload(); }} /> : null}
  </>;
}
