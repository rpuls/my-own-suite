---
title: Your files on a drive
description: Apps like Jellyfin keep their library on a drive you plug into the server. What goes on the drive, what goes in your backups, and how both come back on a new server.
---

Some apps work on files you already have: the films Jellyfin plays, the photos Immich can show from a folder. MOS keeps those on a drive you plug into the server, not on the server's own disk. You fill the drive from any computer, and the app finds what you put there.

## Two kinds of things, kept safe two ways

Your server holds two kinds of things, and MOS protects them differently.

**What an app makes** — accounts, settings, the catalog Jellyfin built from your films, the notes you wrote — lives in the app's own storage on the server, and every [backup](/docs/guides/backup-restore/) carries all of it.

**The files you already had** — the films, the photo folders — live on your drive. They are not in your backups: the drive is their home, and the copy of it you keep somewhere else is their backup. [Keeping copies](/docs/guides/keeping-copies/) explains why one copy is never enough.

Together, this is what lets a server be replaced. Install MOS on a new server, restore the backup, plug in the drive, and the app is back with its settings and its library. The drive is not tied to one server: any MOS server you plug it into reads its files.

## Which drives

A drive formatted as exFAT, NTFS or FAT32 — the way portable drives come, readable by Windows, macOS and Linux alike. The drive MOS runs from cannot hold app files, and neither can a drive formatted for Linux, though that one can hold backups.

A shared folder on your network works too. In **Settings → Storage**, choose **Add storage**, then **A shared folder on your network**, and give it the folder's address, such as `\\nas\media`, with a user your NAS or Windows PC made for MOS. The folder must be shared over SMB 3, which current NAS systems and Windows use by default; MOS does not connect with older versions. From then on it is a drive like any other: apps keep files there, backups can go there, and **Browse files** opens it. While the NAS is off, an app cannot show what it keeps there; MOS reconnects by itself when the NAS answers again. If the NAS stops accepting MOS's password, MOS stops using the folder within seconds, before the NAS locks the user out, and Storage asks for the new password.

## Installing an app with a drive

An app that needs a drive, like Jellyfin, says **Requires an extra storage device** until one is plugged in; then its install asks which drive. An app that can use a drive but does not need one, like Immich, offers it in its settings. MOS makes the app's folders on the drive, such as `MOS-files/apps/jellyfin/Movies`, and the app starts with them already set up — no library to configure.

Open **Settings → Storage** to see every drive plugged in and the storage you rent online, how full each is and what is on it. MOS opens a drive the moment it is plugged in, so a drive it was never told about — one from an old server, say — shows its app folders and any backups left on it straight away, before you pick it for anything.

## Apps that save to the drive

Some apps make files rather than read them: a recorder saving its recordings, a download manager saving what it fetched. Such an app can keep them in its own folder on the drive instead of on the server's own disk, and its install form and page say so. Those files are yours like the rest of the drive: they are not in your backups, you can open them from any computer, and they stay on the drive when you uninstall the app.

While the drive can only be read — because it needs a check, or because the NAS lets MOS read but not save — an app that saves there stays stopped and says why, and starts again by itself once it can save. Apps that only read the drive keep running. While the drive is not there at all, the app does not start, so nothing it makes lands on the server's own disk by mistake.

## Filling the drive

Copy files into those folders from any computer: plug the drive into your laptop, copy, plug it back into the server. MOS mounts it again and the app picks up what is new.

Or add files from your browser. **Browse files** on the drive in Settings → Storage shows everything on it — what MOS manages in color, the rest greyed to look at and download. Open `MOS-files`, then drag files onto the page to add them, make folders, rename, move within the drive, and delete. Big files arrive a piece at a time, so nothing half-added is ever left behind: after a dropped connection or a reload, drop the same file again and MOS asks the drive how far it got and carries on from there. Leaving the page while files are still arriving stops them, and MOS asks first.

## Unplugging it

**Eject** in Settings → Storage pauses the apps on the drive and says when it is safe to unplug; plugging it back in starts them again.

A drive pulled without ejecting, or cut off by a power failure, opens as normal when it returns, and its row in Settings → Storage says so until you eject it: a file being saved at that moment may be incomplete, and only a check on a Windows computer is a full one. A drive that cannot be written safely, such as one Windows left half shut down by fast startup, opens read-only, so your apps keep showing its files and nothing on it gets damaged. Apps that save files to it wait until it has been checked on a Windows computer: plug it in there, open the drive's Properties, choose Tools and then Check, and eject it before plugging it back in. **How to fix** on the drive's row in Settings → Storage shows the same steps. The start page, the app's own page and Settings say when a drive needs a check, could not be opened, is not connected or was ejected.

## Uninstalling an app

Uninstalling never touches your files. The app's folders stay on the drive, listed greyed under `apps` in the files screen, to browse or delete whole when you are sure.

## Backups and the drive

The same drive can hold your backups too, under `MOS-backups`, beside the app folders. MOS warns when you pick it, because one drive would then carry both the library and the backups of the apps that use it, and losing it would lose both. A separate drive for backups is the safer habit; [Keeping copies](/docs/guides/keeping-copies/) has the rest.
