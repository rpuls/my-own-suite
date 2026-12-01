# Jellyfin MOS Package

## Environment Variables

- `JELLYFIN_PUBLISHEDSERVERURL`: Projected from the app public URL, so clients that discover the server are told its HTTPS address. .NET reads Jellyfin's settings case-insensitively, which is why the upper-case name the manifest requires still applies.
- `MOS_LIBRARIES`: The libraries the package creates, as `Name|collection type|container path` entries separated by `;`. Each must match a folder under `storage` in the manifest.

## Volumes And Persistence

- `config:/config`: Server configuration, the library database, users and watch history. Backed up with the suite.
- `cache:/cache`: Transcodes and image cache. Rebuilt on demand.

Disable preserves these volumes. Uninstall removes them; the films on the drive are never touched.

## Folders On The Owner's Drive

The manifest declares two folders under `storage`, required, so MOS refuses the install until the server has a drive formatted as exFAT, NTFS or FAT32. On install MOS creates `MOS-files/apps/jellyfin/Movies` and `MOS-files/apps/jellyfin/Series` on the drive the owner picks and mounts them read-only at `/media/movies` and `/media/series`. They are not app volumes: the suite backup does not include them and uninstall leaves them on the drive.

Because the mounts are read-only, every library is created with `SaveLocalMetadata`, `SaveSubtitlesWithMedia`, `SaveLyricsWithMedia` and `SaveTrickplayWithMedia` off, so Jellyfin never tries to write beside the media.

## First Start

Jellyfin creates its administrator and libraries only through its API, against `http://127.0.0.1:8096`. It starts once and answers `/health` with its first-run wizard still open, so its address shows MOS's "being set up" page until the wizard is done. Then the app agent runs [mos-account](./mos-account) inside the container, with the owner's sign-in name and password as one JSON line on stdin:

1. If `StartupWizardCompleted` is false, finishes the wizard as the owner.
2. Signs in and creates an API key named `MOS`, kept in `/config/mos-api-key` (mode 0600), so later starts work without the password, also after the owner changes it.
3. Sets that user's password through the key (creating an administrator if the name changed; Jellyfin writes characters such as `+` and `ø` in a name as `\uXXXX`, so the two names are compared decoded), and adds the libraries below.

The password reaches curl in the request body on stdin and the key through a pipe, so neither is ever on a command line. Run again with a new password, the same steps are how MOS resets it: an API key acts as an administrator, so no current password is asked. A start without the key logs nothing and leaves the libraries alone.

On every start with the key, a background job uses it to:

1. Add a library for each `MOS_LIBRARIES` entry whose path is mounted and not yet a library, with realtime monitoring on.
2. Call `POST /Library/Refresh` on every start. MOS restarts the container when the drive is plugged back in, so files copied onto it elsewhere are found then; while the drive is attached, Jellyfin's file watcher picks up changes itself.

A failed library step is logged with a `MOS:` prefix and retried at the next start; it never holds the server back.

Before the server starts, the wrapper also sets `KnownProxies` in `/config/config/network.xml` to the container's gateway, where Caddy's requests arrive, so Jellyfin takes the visitor's address from `X-Forwarded-For` and a user's "Allow remote connections" setting works. It rewrites that entry on every start because the gateway changes with the network. On first start it also sets `LocalNetworkSubnets` to the private ranges; the owner can change them afterwards in the dashboard. Jellyfin reads this file only at start.

## Health Check

- `http://jellyfin:8096/health`

## Transcoding

MOS grants containers no device access, so there is no hardware acceleration: transcoding runs on the CPU with the bundled `jellyfin-ffmpeg`. Clients that play the file directly use no CPU for it.

## Manageability

The best way MOS has for each need, from the four it may use: a setting declared at start, a command the package ships, an API call with a key the app issued, and an API call with a password the owner typed once (only ever inside a package command).

| Need | Best way |
| --- | --- |
| Settings | A setting declared at start |
| First account | A command the package ships, which signs in once to mint its own key |
| Storage | A setting declared at start; the libraries through the key in the volume |
| Password reset | A command the package ships, through the key in the volume |
| AI token | None: no AI tools |
