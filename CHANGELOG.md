# Changelog

Updater-facing software changes only — documentation, site, repository, and cosmetic changes are excluded. Format follows Keep a Changelog; versioning follows Semantic Versioning.

Suite Manager shows these entries on its update screen, and `npm run release:check` holds `[Unreleased]` to the shape that screen reads:

- Group entries under `### Added`, `### Changed`, `### Deprecated`, `### Removed`, `### Fixed` or `### Security`.
- An entry is one top-level bullet that opens with a bold lead sentence: `- **What changes for the owner.** Detail.` The lead is the entry's title on the screen, and a server already running an entry with that lead is not shown it again, so every entry needs its own lead, and rewording one makes it new.
- An entry's sub-bullets and further paragraphs are indented two spaces under it. The screen drops anything else.

## [Unreleased]

### Added

- **Apps can save their files on a drive or shared folder you pick.** An app such as a recorder or a download manager can now keep what it makes in its own folder there, instead of on the server's own disk. The install form and the app's page say when an app saves files to the drive. Those files are yours: they are not in MOS backups, you can open them from any computer, and they stay on the drive if you uninstall the app. While the drive can only be read, because it needs a check or the NAS lets MOS read but not save, that app stays stopped and says why, waits with any app update, and starts again by itself once it can save there. Apps that only read their folder keep running. Apps from added sources can now keep folders on a drive too.
  - **Compatibility:** a package marks a folder `"access": "write"` under `storage.folders`, may share a folder with more of its services through `additionalMounts`, and must set `minimumMosVersion` to `0.25.0`. Every file on a drive or shared folder now shows as user and group 61000, and a service that writes to a folder runs as 61000 whatever its image says, with its volumes handed to that user. NTFS drives now open through ntfs-3g instead of the kernel's ntfs3 driver, which kept Linux owners on the drive and blocked writing apps; it writes more slowly on fast drives. The update opens every drive and shared folder again with the new settings, restarting the apps on it; one that something else holds at that moment says so in Storage and on the start page, with a **Reopen** that asks before it stops the apps there. This needs app agent contract 18.

- **Sign in to your apps with your My Own Suite account.** Immich, Memos, Paperless-ngx and Seafile now offer "Sign in with My Own Suite" beside their own sign-in: if you are signed in to Suite Manager, one click takes you in, with no second password. Each app keeps its own password too, so its phone and TV apps and the accounts of your household keep working as before. MOS signs in only you, the owner, as the administrator account the app already has. It is on for every app that offers it, including apps from sources you added, and there is no switch: the install form and the app's settings say when an app offers it. It needs your suite on HTTPS: until then the apps show only their own sign-in, and their settings say so.
  - **Compatibility:** Suite Manager is now an OpenID Connect provider at `https://<your suite address>/oidc`, built on `oidc-provider`. Its signing key and the owner's subject are kept in `oidc-provider.json` in Suite Manager's state, which is backed up. A package declares `oidc` with its redirect paths and reads `${oidc.*}`, and must set `minimumMosVersion` to `0.25.0`; apps installed before get it with their next app update.

- **An app you install can be one of your AI assistants.** An app that acts as an AI assistant now appears under Settings → AI assistants the moment it is installed, with every app at Off, and you choose what it may do exactly as for Claude or ChatGPT. Nothing to paste at install. Uninstalling the app removes it.
  - **Compatibility:** a package declares `assistant` and reads `${mcp.url}`, `${mcp.token}` and `${mcp.enabled}` in a service environment, and must set `minimumMosVersion` to `0.25.0`; the token is a machine secret MOS mints at install and keeps in Suite Manager's state, backed up with it; an update that adds `assistant` asks for your consent.

- **An app can give you a key of your own, only when you ask for one.** When an app offers a key you use somewhere else, such as an API key, it has none until you make one, at install or later in the app's settings, so no key exists that nothing needs. MOS shows a new key once to copy. In the app's settings you can make a new key or remove it at any time: saving restarts the app, and the old key stops working. MOS never shows a saved key again.
  - **Compatibility:** a package marks a generated secret setup field `"ownerKey": true` and must set `minimumMosVersion` to `0.25.0`.

- **An install that waits for its app says what it waits on, and you can stop it.** While MOS waits for a new app to say it is ready, the Starting app step shows what the app last answered and when MOS gives up, and **Stop installing** stops the wait. The app's containers are removed, its data and folders are kept, and **Finish install** tries again. An install still running when Suite Manager restarts now shows as Installing instead of Install incomplete, and cannot be started a second time over itself.
  - **Compatibility:** app agent contract 19.

- **You can let one AI assistant run commands on your server for a while.** With Developer mode on, an assistant's row under Settings → AI assistants offers **Allow terminal access** for 1 hour, 24 hours or 7 days, after your Suite Manager password. That assistant can then run commands on the server as root, for example to look into a problem with you, without SSH keys or passwords. The access ends by itself, when you press **End terminal access**, when you remove the assistant, and when the server restarts; ending it takes effect at once, even while the server is restarting. Only one assistant has it at a time, and an app that is an assistant never gets it.
  - **Compatibility:** adds the never-enabled unit `mos-terminal-agent.service` and its socket `/run/mos-terminal-agent/agent.sock`; the grant lives only in `/run`, so it is never backed up or restored.

### Changed

- **Your dashboard's icons come from your own server, and you pick one by searching.** Your browser used to fetch tile icons from a third-party CDN on every dashboard view. App tiles now show the app's own icon, and the Icon field in Add to Homepage searches the Dashboard Icons set by name, alias or category and shows each picture before you pick it; the icon set is installed on your server with MOS and refreshed by updates, so browsing and picking icons contacts no one. The moment MOS starts on this version, before any app restarts, tiles MOS placed for your apps switch to the app's own icon, and an icon you changed yourself stays; every other tile, yours included, moves onto your server's copy of its icon, and a name the icon set does not have leaves that tile without an icon rather than fetching one from outside. A Material Design, Simple Icons or selfh.st name you type, such as `mdi-link`, still works but is still loaded from that CDN.
  - **Compatibility:** install and every update now download the Dashboard Icons set (about 70 MB) from GitHub into the MOS checkout's `.cache/dashboard-icons/`, only when its pinned version changes. If that download fails, the update still completes and the next one tries again.

- **Every app restarts once after a platform update.** When MOS comes back on the new version it brings each installed app onto the new platform, one after another, and the Updates screen shows each one as it comes back. An app that does not come back is named there and on its own page. App versions still change only through the Apps screen.
  - **Compatibility:** Suite Manager keeps only what was last applied for each app and renders the rest from the app's settings each time; app agent contract 18.

- **The Apps screen is one calm list, grouped by where each app comes from.** The MOS catalog comes first, with companion apps such as ONLYOFFICE in the same panel, then a section per source you added, in alphabetical order. An app installed from a source now stays under that source instead of moving up among the MOS apps. Each app is a single row with its name and a line about it; only installed apps carry a status, and only when an update is ready does it say so. The search box says it also takes a GitHub link to add a source.

- **Your own domain gets one certificate for the whole suite.** A home server on its own domain now holds a single `*.<your domain>` certificate that covers the dashboard and every app, instead of one per app; while this update orders it, the certificates you already have keep serving, so the suite never goes without one. Moving to another domain now orders one certificate rather than about twelve: the old domain's certificate keeps covering your apps until each has moved, so none of their old names is ordered on its own, and the names of your apps no longer appear in the public certificate logs. Cloud servers keep one certificate per app.

- **An app package can run up to 32 services.** Packages were held to eight services and eight routes, which stopped apps that bring several background workers. Only services that a route, the health check or Suite Manager reaches now get a port on the server, and each keeps its own port until the app is uninstalled, so two apps can no longer fail by landing on the same one. An app that fails to start no longer leaves the services it did start running, and one whose port another program on the server took says so and gets a free port on the next try.
  - **Compatibility:** a package with more than eight services or routes must set `minimumMosVersion` to `0.25.0`; the manifest schema now caps both at 32. App agent contract 20.

- **Caddy is rebuilt with Go 1.27.5.** The web server in front of your apps stays on 2.11.9 and picks up Go's latest security fixes, including in its HTTP code. From now on an update rebuilds and restarts it only when its build changes, and otherwise reloads it, so your suite no longer stops answering for a few seconds during every update.

- **Suite Manager is built with newer tools.** Vite 8.4.2, `@vitejs/plugin-react` 6.3.1 and CodeMirror's editor view 6.44.3. Nothing you see changes.

### Removed

- **MOS no longer repairs an NTFS drive itself.** Check drive is gone: the quick repair it ran could lose files that were already saved when a drive was pulled while being written. A drive pulled while in use now opens as normal, and its row says so until you eject it. One that needs a check, such as a drive Windows left in fast startup or one pulled from Windows without ejecting it, still opens read-only so its apps can read it, and **How to fix** on its row shows how to check it on a Windows computer.

### Fixed

- **An update a restart or power cut stopped part-way can be finished.** The Updates screen used to say you were up to date while part of MOS still ran the old version. It now says the last update did not finish. When a restart cuts an update off, MOS finishes it by itself once the server is back, with the backup it already took, and tries again over the next hour if that fails, saying when. **Finish update** does the same by hand, including for the update from 0.24, and reuses a backup from the last hour. Neither needs the update check to reach GitHub. Your apps are brought onto the new version once the update has finished. An update also waits while an app is being installed or changed, instead of cutting it off.
- **A NAS that stops accepting MOS's password is noticed.** The server used to keep signing in with the old password about twice a second, which can get it locked out, while Storage still said ready. Within seconds MOS now stops that share and its apps, and Storage asks for the new password; the apps start again once it works.
- **App files never land on the server's own disk while their drive or shared folder is away.** The empty folder a drive or share opens on can no longer be written, so an app that starts while its storage is missing refuses to start instead of saving into it.
- **A NAS that hangs no longer freezes Suite Manager.** A shared folder whose server still accepts connections but stops answering used to stall the Apps, Overview and Storage screens, and every app action, until it came back. Storage now says the server is not answering and the rest of Suite Manager carries on.
- **A backup taken while an app updates can be restored.** Such a backup used to list the app version from before the update while holding the new one, and the restore then refused it. Backups and app work now never overlap: while a backup or restore runs, installing, updating, starting or restarting an app or using a drive waits until it has finished, and **Back up now** waits for app work the same way and is refused while a platform update runs, which used to cut it off. An automatic backup that finds app work running starts once it has finished. Stopping and uninstalling an app always work. A restore now also removes the images MOS built for the apps it took away, as uninstalling does. A power cut during a backup no longer leaves your apps stopped.
- **Apps from added sources keep the drive you select during installation.** If the app needs a drive and none was selected, Suite Manager tells you before starting it.

- **Raising what an AI assistant may do takes effect straight away.** An assistant, such as an app like Hermes, used to see newly allowed tools only after it restarted. MOS now tells every connected assistant that keeps a line open when its tools change, using the standard MCP notification.
- **Apps shut down cleanly instead of being killed.** Every apply, update, uninstall and platform update used to remove an app's containers outright, cutting off its database mid-write. Each app now gets 30 seconds to save its state and stop, on a server shutdown and a drive eject too. The AI tools of Paperless-ngx, Radicale and Seafile stop at once instead of waiting out those 30 seconds, which shortens every backup of those apps.
- **A drive and a copy of it plugged in together no longer confuse MOS.** Both used to appear in the drive picker under one name, and MOS could open either. Now Storage shows one entry: a drive MOS already has open stays in use, and otherwise MOS opens neither and asks you to unplug the copy.
- **A slow install, update or drive change is no longer given up on halfway.** Suite Manager used to stop waiting after a fixed time, such as 45 minutes for an update's build, while MOS's app service carried on, which could leave an app half changed. It now waits until the app service finishes, which always has limits of its own for each build, download and start.
- **An app shows Running, and opens, only once its own page loads.** After an install, a restart or a server restart, an app's containers come up while the app inside is still getting ready, and MOS used to call it Running and offer Open at once. The Apps screen now shows Starting, and Open waits, until the app has answered its own health check and, for an app that names the page you land on, such as Seafile, until that page loads. When the only thing missing is the certificate for its address, the app says Waiting for certificate instead, and its panel says the address opens as soon as the certificate arrives. An install's last check now waits for that page too, and an app update finishes only once the new version's page loads. The install steps say what each one does, from Creating your user to Checking the app is ready.
  - **Compatibility:** a package names its page as `health.page` and must set `minimumMosVersion` to `0.25.0`. Without it, an app counts as ready when its address answers, as before.
- **Uninstalling an app another app uses no longer breaks the other app.** Removing ONLYOFFICE, for example, used to leave Seafile pointing at an editor that was gone, and Seafile then failed to start until its settings were repaired by hand. The apps that used the removed app now restart without it straight away, and keep starting. Installing it again and connecting it works as before.
  - **Compatibility:** what a connection hands an app is read from the other app on every start and no longer stored in the app's own settings; the update deletes the stored copies.
- **Apps reach your suite's own address without leaving your network.** Sign in with My Own Suite, ONLYOFFICE inside Seafile and AI assistants that are apps now work on routers that do not route a request back inside, because every app container resolves the suite's name to the server itself.
  - **Compatibility:** app containers get `--add-host <suite name>:host-gateway`, plus the names of apps they are connected to; this needs app agent contract 18.
- **Storage shows the real free space of the system drive on cloud servers.** A server whose system disk has a separate `/boot` partition, as most cloud images do, no longer shows the space left on `/boot` as the space left for apps.
- **Moving your suite from one domain to another no longer leaves Settings waiting forever.** The old domain stops answering once the suite moves, so the Settings page that started the move now says so before it happens and, when the old domain goes quiet, sends you to Settings at the new one.
- **An install survives a busy image registry.** A base image download the registry refuses for a moment is tried again before the install gives up, and a drive that fails to open now writes the failing command's own output to the log.
- **An optional install field left empty no longer reaches the app as the text `${config.…}`.** The app now sees that variable unset, as it already did for a missing secret or an AI value MOS does not have, so apps from added sources that read an optional field work without a workaround.
- **A server can run far more than about thirty apps.** Each app's private network now takes a small address range of its own, so new installs no longer fail with "This app did not start" once Docker's short list of network ranges runs out. When an app's network still cannot be created, the install now says why.
  - **Compatibility:** new app networks are `/24` subnets from the private ranges `172.16.0.0/12`, then `192.168.0.0/16`, then `10.0.0.0/8`, skipping any range the server's own networks and routes use. An app keeps its network and addresses until it is uninstalled, across restarts and this update.
- **Radicale 3.9.3 hardens sign-in and request handling, and runs on a production web server.** Package 0.6.3 pads failed sign-ins to a steady time, rejects malformed request sizes and empty calendar uploads, and fixes a calendar search that could come back empty and a listing that could fail with a server error. Radicale now runs on the cheroot web server instead of its built-in test server. Clients can now move a calendar or address book to a new address; moving the calendar MOS created takes it off the dashboard widget, like deleting it would. Sharing, groups and iTIP invitations stay off.
- **Apps from added sources show their screenshots, and a source added from a branch link stays on that branch.** MOS keeps the screenshots a package ships from the copy it already downloads, so your browser still never contacts the source itself. Settings shows the branch an added source follows. Every added source is read again once after the update.

### Security

- **Immich 3.4.3 closes a critical flaw that let an uploaded file run code on the server.** Package 0.10.1 fixes a remote code execution through exiftool, which reads the metadata of every photo and video you upload. It also fixes integrity report downloads, the slideshow controls and the camera filter. Only the empty tables of the switched-off FUTO Backups feature change on the first start, but going back to 3.4.1 afterwards still means restoring a backup.

## [0.24.0] - 2026-12-01

### Added

- **The start page shows how your suite is doing.** One tile each for apps, AI assistants, updates, backups and storage, with a checkmark when all is well. When something stopped working by itself, such as an app that stopped, the drive an app keeps its files on, ChatGPT's tunnel, a failed update or backup, or a restart Ubuntu asked for, its tile names it and links to where it is fixed; a problem that can heal by itself is shown only once it has lasted two minutes. Settings marks the section concerned with a dot, and the diagnostics file lists the same findings.
- **A shared folder on your NAS or another computer can be storage, like a drive.** In Settings → Storage, choose **Add storage**, then **A shared folder on your network**, and enter its address and a user for MOS. MOS tests the folder first, then lets apps keep files there, back up to it and browse it. When the NAS is off, Storage says so, and MOS reconnects by itself once it answers again.
  - **Compatibility:** the platform installs `cifs-utils` and connects with SMB 3 only. Shares are mounted under `/media/mos-storage/share-<id>`, and their connection, password included, is kept in the root-only `storage.json`, which is not backed up. The app agent gains `POST /v1/storage/shares` and `/v1/storage/shares/test`.
- **AI assistants such as Claude Code can use your apps, only as far as you allow.** In Settings → AI assistants, connect any AI assistant that can add an MCP server by address and token, which gets its own token and a ready-to-paste setup, or connect ChatGPT through OpenAI's tunnel, which MOS runs for you so nothing new is opened to the internet. Then choose per app: Off, See, or See and do. Apps with their own sign-in let assistants in when you switch them on, with nothing to type: their package issues MOS a token, and switching off revokes it in the app. Adding an assistant asks for your Suite Manager password. Deleting, and anything that would share your data with others, is never offered, and an assistant makes at most 30 changes an hour. Memos is the first app to work with assistants: they can search your notes, save new ones, which are always private, and edit their text. Paperless-ngx follows: assistants can search and read your documents, add notes and file them under a title, date, sender, type and tags, but never delete or share one. Radicale needs no setup either: assistants can read your calendars and contacts, add an event and move or rename one, but never invite anyone or delete anything. In Seafile, assistants can list, search and read the files in your libraries, leaving encrypted ones out, but never change or share a file. Suite Manager lets an assistant see how your suite is doing as the start page shows it, check your apps, restart one that is stuck, arrange your Homepage dashboard without touching YAML, look into a problem one part of the diagnostics at a time, AI included, and see what assistants did. Every use appears under AI activity for 90 days, without what was read or written.
  - **Compatibility:** assistants connect to `https://<your suite address>/ai/mcp`, which is offered only on an HTTPS address. ChatGPT's tunnel runs as `mos-ai-tunnel.service` only while ChatGPT is connected; a server restored from a backup keeps it off until you turn it on. Assistant tokens and app tokens are kept in Suite Manager's state and are included in backups. Apps declare their MCP server under `exports` with type `mcp-server`, by service and path, and list the tools it may offer, each with a reviewed kind, in `ai-tools.json` beside the manifest, and an app update that starts offering tools asks for your consent. An app without its own MCP server can ship one as an unrouted service that MOS reaches with a key it generates (`auth.kind: package-secret`), and an app that needs the owner's own token declares commands that issue and revoke it (`auth.token`), run by the app agent's `POST /v1/apps/ai-token`; this needs app agent contract 15, so Paperless-ngx, Radicale, Seafile and Memos wait for this MOS.
- **Apps with AI features can ask an AI service you add once.** In Settings → AI in your apps, add a service with an OpenAI-compatible API, on a computer of your own or online, by its address, key and model, and test it. The diagnostics file says which apps ask which service and how its last test went. Each app with AI features gets a switch there, off until you turn it on, and Settings says when the address is on your own network. Paperless-ngx asks it for suggestions, and ONLYOFFICE gets experimental AI Tools in the editor.
  - **Compatibility:** app packages read the service through the new `${ai.*}` manifest values, and a package using them must set `minimumMosVersion` to `0.24.0`. Turning an app on or off restarts it. The service's key is kept as a secret file and rides in backups. Paperless-ngx is the first app to use it: package 0.4.3 turns on its document suggestions and chat with your documents when you switch it on.
- **Your Homepage dashboard keeps its last 20 versions.** Every change, whether made in Customize, by an app install, or by an AI, is saved under Customize → History, where you can go back to an earlier version or delete the ones you no longer need.
- **Suite Manager and your Homepage dashboard follow your device's light or dark mode.** Settings → Appearance lets you pick Auto, Light or Dark instead, kept per browser.
  - **Compatibility:** every platform update now rewrites Homepage's `custom.css` and `custom.js`, which used to be copied only at install, so hand edits to those two files on the server are replaced. Your dashboard YAML is untouched.
- **Memos joins the catalog for quick notes and checklists.** A private Google Keep for the household: write a line, tag it, tick off lists, and find notes again by tag or day. MOS installs it with sign-up turned off and creates your admin account from the install form, then you add the rest of the household from its settings.

### Changed

- **Moving your suite to a new address shows every app as it follows, and takes minutes instead of most of an hour.** Settings → Suite address lists the apps in the order they are rebuilt, with the one restarting now and how long it has taken, while the rest of your suite stays usable. An app restart, for a new address, an AI service switch or anything else, now reuses the image MOS already built for that app instead of building it again.
- **Caddy 2.11.9 stops cutting off live updates after a minute.** The platform update rebuilds Caddy, which fronts every app, on 2.11.9. It fixes 2.11.6's idle timeouts, which closed quiet streaming connections such as live notifications and could crash Caddy over HTTP/2, and brings 2.11.8's request-handling security fixes. Requests whose host is invalid or only dots are now refused with `400`.
- **Actual Budget 26.11.0 secures server sign-in and keeps budgets from being half-saved.** Package 0.2.3 signs out other sessions when the server password changes, requires the current password to change it, keeps credentials out of server logs, and stops a failed save from leaving a budget file half-written. MOS turns off the new in-app news feed, which fetched release highlights from GitHub, so Actual still contacts nothing outside your server.
- **Radicale 3.9.2 fixes calendar searches, saves and change tracking that phone and desktop clients rely on.** Package 0.5.7 fixes date-range searches on events with a time zone, reminders and tasks, empty text searches, saves sent with `If-Match: *` and contact searches, and lists calendar data about ten times faster. A calendar's change tag no longer repeats an earlier value, which could make a client skip a change, and one damaged entry no longer stops a whole calendar from listing. Free/busy views now list each busy period as its own event. Sharing, groups and the new iTIP invitations stay off.
  - Because the change tag takes a new form, connected clients recheck every calendar once after the update.
  - **Compatibility:** Radicale 3.9.1 and later reject usernames containing `$` or a backtick. An install with such a username fails to start on 3.9.2, so its update rolls back instead of locking you out. Usernames containing `'`, `"`, `*` or `?` could not sign in on Radicale 3.8 either, and now fail at start with the reason too. The default username, your email address, is normally unaffected.

### Security

- **MOS no longer keeps the passwords you type when installing apps.** Every app whose account MOS can create asks for your sign-in in the same section of the install form, starts once, and gets your password straight into the app; MOS never stores it, and the app's address shows a "being set up" page until your account exists, so nobody else can claim it first. A new Stirling PDF no longer opens with its published default login, while one installed earlier keeps the login it has, and Memos and Actual Budget no longer let the first visitor set them up. If an install is interrupted or the app refuses the password, the app stays installed and its page says **Choose your sign-in**. Apps that can change a password get **Set a new password** in their settings, behind your Suite Manager password; Navidrome and Stirling PDF cannot, so they do not offer it. Paperless-ngx 0.4.5, Seafile 0.4.1, Radicale 0.6.2, Immich 0.9.3, Jellyfin 0.1.5, Navidrome 0.1.1, Stirling PDF 0.2.9, Memos 0.2.2 and Actual Budget 0.2.3 work this way; an app installed earlier keeps its account and drops the stored password when it updates, though backups taken before the update still contain it until they are pruned.
  - **Compatibility:** packages declare an optional `account` block naming a service and a command they ship, which the app agent runs in the running container with `{username, email, password}` on stdin (new `POST /v1/apps/claim`, app agent contract 15); a package using it must set `minimumMosVersion` to `0.24.0`. `forgetAfterStart`, documented for 0.24.0, was removed before it shipped in a stable release, so a package that still declares it has that field ignored. A package version that drops a setup field or a volume now names it under the new optional `update.retired`, and MOS deletes the stored value of a dropped setup field once the update has applied; `update.breakingChanges` is ignored, and a package from a source you added that drops one without naming it asks you to agree first. Suite Manager and the app agent run with core dumps off after the managed update. An env var that reads a secret MOS does not hold is left out of the container instead of being passed as literal text.
- **Paperless-ngx 3.5.1 tightens permissions and sign-in, and runs bulk edits in the background.** Package 0.4.2 updates Django and the sign-in, API and permission libraries that upstream flagged for security fixes, checks permissions on every nested tag before deleting a parent and on the settings Paperless keeps for itself, and creates thumbnails with Poppler now that ImageMagick has been removed. Bulk edits no longer hold up the page, old sign-in sessions are cleared every night, notes can be written in Markdown, and workflows can be run by hand. There is no search index rebuild.
  - **Take a backup first:** the first start changes how Paperless-ngx stores nested tags, keeping every tag and its parent. Earlier versions cannot open the database afterwards, so going back means restoring the backup taken before the update.
  - Scripts that call Paperless' bulk edit API now get a task to follow instead of the finished result.
- **Immich 3.4.1 closes a batch of sharing and access leaks.** Package 0.9.1 fixes shared links that exposed metadata and album members, partner timelines and locked photos showing to people they should not, and missing access checks on duplicates and Live Photos. It also brings faster people, explore and shared-link pages, people sharing and birthday memories, and moves Valkey to 9.1.2. MOS turns off the usage reporting to Microsoft that Immich's machine-learning runtime gained, and keeps the new FUTO Backups feature switched off.
  - **Take a backup first:** Immich migrates its database on the first start and cannot go back to 3.2 afterwards. Machine learning switches to Immich's optimised v2 models, so it downloads its models from Hugging Face again the first time it runs (about 1.7 GB on disk with the default models). Results stay the same and no jobs need to run again.
  - Symbolic links in the Photos folder on your drive are no longer imported. Photos already imported through one stay.
- **Vaultwarden fixes two security flaws in website icons and emergency access.** Package 0.4.3, app 1.37.5, bundles web vault 2026.10.1, which newer Bitwarden apps need to turn two-step login on or off and to take over an account through emergency access.
  - The first start adds a column to the vault database. Vaultwarden 1.37.5 cannot undo this, so going back to package 0.4.2 means restoring a backup taken before the update.
- **Jellyfin 12.4 fixes a .NET flaw that a film database's reply could trigger.** Package 0.1.3 moves Jellyfin to .NET 10.0.14, fixing a Brotli decoding flaw (CVE-2026-111497) reachable through the replies Jellyfin downloads when it looks up films and plugins. Nothing else changes: there are no migrations, and reverting to package 0.1.2 remains safe.

## [0.23.1] - 2026-11-18

### Fixed

- **A recovery key that does not open the disk can no longer cost the server its security chip.** The unlock page now checks a typed recovery key against the disk itself, where a chip that happened to answer used to open the vault and report the key as accepted. MOS no longer re-teaches the chip with a key the disk refuses: that attempt failed and wiped the chip's working slot, so the next restart could not open at all. A chip that refuses early in startup is asked once more before the page asks for the key. After the key opens a locked server, its apps and Suite Manager now start; on Ubuntu Server they stayed stopped until the next restart.
- **The USB installer installs over an existing Ubuntu with LVM, and never starts a half-written copy.** Installing onto a disk that held Ubuntu with LVM used to fail because the old volumes still held the disk; the installer now releases them first. If an install stops part-way, the installer erases the unfinished copy before restarting, and a disk that still holds one is never started in place of the installer.

### Security

- **Every server installed from a new disk image gets its own recovery key.** The 0.22.0 and 0.23.0 images carried one backup recovery key for every download. First boot showed it as the server's recovery key while encrypting the disk with a different key, so the kit could not open the disk, and every server installed from one image shared the same backup key. New images carry no key, and the release check refuses an image that does. **If your server was installed from one of those images, change your recovery key after this update:** Suite Manager says so under Backup & Restore, and the change goes through the security chip, so it works while the chip still opens the disk. Backups made before the change can still be read with the old key by anyone who also has a copy of that backup storage.
  - Reported by @NworbLegin in #345. Thank you.

## [0.23.0] - 2026-10-27

### Added

- **This release is a big one.** Your files, your server, your apps. MOS can now give apps access to files on external drives, a long-awaited capability that opens the catalog to a whole new group of apps.

  To celebrate, two self-hosting favourites are joining the MOS catalog: **Navidrome** for your music and **Jellyfin** for your movies and shows. Connect your drive, bring your collection, and make yourself at home.

- **Navidrome and Jellyfin join the catalog, ready for your collection.** Pick a drive and administrator during installation; MOS sets up the app for you.
  - **Navidrome:** turn the music you own into a personal streaming service, with an artwork-rich library, search, playlists and favourites, without a music subscription. Compatible client apps also let you listen on Sonos and AirPlay speakers. Usage reporting is disabled, the login background is local, and online metadata and artwork are an installation choice. Listening-history sharing remains your choice inside Navidrome.
  - **Jellyfin:** stream your films and series to your screens, with Movies and Series libraries already configured and no setup wizard to complete.

- **Apps can read files from an external drive, and you can manage them in your browser.** Choose a drive at installation or in the app's settings, then add your collection through **Browse files** in Settings → Storage or from another computer. Reconnecting the drive starts its apps and discovers new files. App files stay on the drive after uninstall and are **outside suite backups**.
  - App files need an exFAT, NTFS or FAT32 drive separate from the system drive. MOS creates folders such as `MOS-files/apps/jellyfin/Movies` and gives apps read-only access.
  - **Browse files** supports uploads, downloads, folders, renaming, moving and deleting. Interrupted uploads resume when you drop the same file again. Files outside MOS-managed folders can be viewed and downloaded; folders left by uninstalled apps can be browsed or deleted. Deletion warns that these files are not backed up.
  - **Eject** pauses the drive's apps; reconnect it or choose **Use it again** to resume them. After an unsafe NTFS disconnect, apps can still read files, while writes wait for **Check drive**. Apps and Storage explain when a drive is disconnected, ejected or needs attention.
  - **Compatibility:** the `storage` manifest field requires MOS 0.23.0 and app agent contract 13. Package updates may add storage folders but cannot drop or rename them. The platform installs `mos-storage-attach@.service`, `/etc/udev/rules.d/90-mos-storage.rules`, `ntfs-3g` and `exfatprogs`; drives mount under `/media/mos-storage/<filesystem id>`, with NTFS still using the kernel's ntfs3 driver. File operations temporarily use `.mos-uploads` and `.mos-deleting` inside `MOS-files`.

- **Settings → Storage brings drives and storage online together.** See capacity, contents and availability in one place, then pick from the same list for apps and backups. Connected drives are inspected automatically, including backups another server left behind. Rename storage within MOS, or turn a leftover MOS installer stick into an ordinary drive with a progress display.
  - Linux-formatted drives can hold backups but not app files; unsupported formats are identified but not offered. MOS warns when you choose to back up a library onto its own drive.
  - **Compatibility:** `/var/lib/mos/storage.json` replaces the backup agent's `known-drives.json` and `object-destinations.json`. Connections to storage online migrate at startup; known drives migrate when connected. The shared storage module now owns drive mounting.

- **One drive or bucket can hold backups from several MOS servers.** Backup & Restore separates **This server's backups** from **Backups from another server**. You can restore another server's archive or erase just that archive without affecting the others; restoring makes this server take that server's place. Only this server's backups count towards its backup status.
  - **Compatibility:** drive backups move into `MOS-backups/archive-<8 hex>/` with a `MOS-REPOSITORY.json` identifying their server. The old root-level repository moves the first time the drive is writable. Storage online uses `MOS-backups/archive-<8 hex>/repository` and a shared `MOS-backups/catalog` restic index with a public password; an existing `MOS-backups/repository` stays in place and remains usable. Backups MOS has not opened since 0.20.0 no longer migrate automatically to your recovery key and appear locked.

### Changed

- **Backup & Restore makes destinations simpler, with automatic carry-over from 0.22.** **Back up now** chooses a destination for that backup; **Automatic backups** chooses the destination for scheduled backups and pre-update backups. Existing backup drives, storage online and schedules carry over without action. A disconnected drive migrates when you next connect it.

- **Immich can show photos from your drive and sets up its administrator for you.** Package 0.9.0 adds an optional read-only Photos folder and asks for administrator credentials during installation. Updating an existing installation asks once for your current Immich email and password.

- **Privacy reviews keep the human sign-off visible.** Each review names the person and app version they checked. Later AI checks cannot borrow that approval, and serious findings stay under **Waiting for a human review** until checked. Actual Budget, Paperless and Radicale receive package updates restoring their human review records.

- **Easy Door addresses avoid certificate limits on repeated installations.** Each server adds six random letters to its address. Existing addresses keep working; Settings → Address offers the new one, and moving requires updating bookmarks and phone apps. Backups preserve the letters so a restored server can recover its address.
  - **Compatibility:** the identity lives in `/var/lib/mos-easy-door/id`, outside the encrypted vault, and is included in backups. Addresses without the letters keep resolving and renewing until 1.0.

- **Paperless-ngx and Radicale receive security and compatibility updates.**
  - **Paperless-ngx package 0.3.6, app 3.3.4:** updates Pillow and aiohttp, removes withdrawn emSign certificates, and fixes document permissions, searches and exports. First startup rebuilds the search index, which can take longer for large archives. There are no database migrations; reverting the package remains safe.
  - **Radicale package 0.5.5, app 3.8.3:** restores standards-compliant free-busy responses without event details and excludes transparent recurring events. Calendar sharing and groups remain disabled.
- **Suite Manager runs on React 19.3.1.** This dependency update requires no action.

### Security

- **MOS updates now update Node.js too, starting with the October 2026 security fixes.** Each platform update installs the newest Node.js 22 release before restarting MOS services, beginning with 22.23.4. This closes the gap for older installations that missed remote code execution and certificate-check fixes. Diagnostics report the running version.

### Fixed

- **Backups finish safely and stay responsive when storage is unavailable.** Completion now waits for the drive's writes to finish. Backup & Restore and Updates report unreachable storage online promptly instead of hanging for minutes. An interrupted archive descriptor no longer causes a duplicate archive, and unreadable storage is reported as unreadable rather than empty.
- **A restore continues when one app cannot start.** Other apps still recover, and Backup & Restore names those needing attention. Image downloads can take as long as necessary instead of failing after five minutes on a fresh server.
- **App status and source errors explain what happened.** Stopped or repeatedly restarting apps say **Not running**. Failed app-source requests name the host and reason instead of returning an internal error.
- **Signing in works while HTTPS is still being set up.** A previous secure cookie no longer blocks HTTP sign-in, and that sign-in carries over when HTTPS becomes available.
- **Suite Manager restarts promptly during updates.** Open browser connections no longer hold shutdown up for 90 seconds.
- **Suite Manager waits out an update instead of half-working through it.** Pages switch to the new version only when its server starts, after checking the build is complete, so they no longer fail with "This page could not load" or "Not found" mid-update; that holds from this update on. From the next update, every page also shows a full-screen panel while MOS updates, with the active step clearly marked, and opens the new version when it is done.

## [0.22.0] - 2026-10-15

**This release is mostly behind the scenes: better infrastructure for app updates, and more automated testing to back it.** There aren't many new platform features this time, but this work matters for everything that comes next.

New app versions are now picked up, tested on a fresh server and prepared for release with far less manual work. That frees up time we used to spend on keeping up, so your apps stay up to date more reliably and we can spend more time on new features. It also means each new app adds less maintenance, which creates room for more apps to join the catalog 👀

### Added

- **Your suite's generated address gets trusted HTTPS by itself, with nothing to buy.** A server on your home network serves `https://home.192-168-…-….local.myownsuite.org` with a certificate every browser trusts. It switches over a few minutes after the certificate arrives, takes your apps with it, and enables apps that need HTTPS, such as password managers. Until it arrives, everything works over HTTP as before and **Settings → Suite address** says the certificate is on its way. **Compatibility:** the platform update rebuilds Caddy on 2.11.6 with a new DNS module, renders the whole Caddyfile from the machine's settings on every update, and stops sending `bootstrapHost` to the HTTPS agent. Existing home servers recorded on the generated address switch to HTTPS on their own, which restarts each installed app once. Caddy 2.11 caps request headers at 16 KiB, aborts stalled transfers after a minute and drops header names containing `_` or `.`, for every app.

- **A suite on a cloud server moves to your own domain with nothing but the domain.** **Settings → Suite address → Use your own domain** shows the one DNS record to add, waits until it reaches the server while saying what DNS answers, then moves your apps and Homepage, each with its own trusted certificate. No Cloudflare account or token is needed. A server installed with the install command was offered the home-network Cloudflare form instead, and a DigitalOcean install could not use its own domain at all.

- **Each app's privacy details now list every host it contacts.** The app's privacy view in Suite Manager shows what the app connects to, from its server or your browser, why, and who receives it. An update's review names any host the new version starts or stops contacting, and asks you to review the update when it adds one. Lists come with each app's next package version, and an app installed before then says its assessment predates them.

### Changed

- **Moving your suite to a new address says which apps restart, and shows each one as it goes.** Every installed app is rebuilt on the new address one at a time, which on a suite with many apps took minutes behind a spinner that said nothing. Settings now names those apps before you move, and during the move shows which app is being rebuilt, how many are done and roughly how long is left.
- **Settings is one grouped page you can search.** Settings are grouped under Your suite, Account & security, Apps, Advanced and Help, with a sidebar that lists every setting, follows where you are, and filters as you type (press `/` to search). Forms such as the suite address, the email relay and the owner password stay closed behind **Edit** or **Change** until you need them, while each card keeps its current status in view.
- **Paperless-ngx package 0.3.4 updates Paperless-ngx to 3.3.0.** It brings sharper full-text search, OCR text-layer fixes, stricter checks on bulk edits and permissions, and a two-factor prompt on Paperless' `/admin/` page. The first start after the update rebuilds the search index from scratch, so a large archive takes longer to come back. Suggestions for sender, type and tags return after the next hourly training. **Migrations run on start and are forward-only.**
- **Seafile package 0.3.3 updates Seafile to 13.0.28.** A read-only library API token can no longer move, copy or delete files. Your files, settings, WebDAV and ONLYOFFICE editing carry over unchanged, with no database migration.
- **Radicale package 0.5.3 updates Radicale to 3.8.1.** Free-busy lookups work again, all-day events and completed tasks show up when a client asks for a date range, contact searches by name or address no longer fail, and large calendars list faster. Calendar sharing, new in 3.8, stays off. **Compatibility:** Radicale 3.8 rejects usernames that start or end with `@`, contain more than one `@`, or contain a `,`. An install with such a username fails to start on 3.8.1, so its update rolls back to 3.7.6 instead of locking you out; the default username, your email address, is unaffected.
- **Suite Manager is built on newer libraries.** It now uses React 19.3, Vite 8.3 and TypeScript 7, plus the latest CodeMirror and YAML releases. Nothing changes in how you use it.

### Fixed

- **New installs work again while Caddy's own download server is down.** Since 9 October, Caddy's package repository has refused every download, so every fresh install and image build failed. MOS now takes the `caddy` package from Ubuntu. It only supplies Caddy's user and service, so your server keeps running Caddy 2.11.6, the version MOS builds itself. The platform update also removes Caddy's repository from your server.
- **An app update brings its Homepage tile's widget along, and a Homepage hiccup can no longer undo a healthy update.** An update left the tile's widget, such as Radicale's calendar, on the old package, and if Homepage was briefly unreachable it rolled back an update that had already succeeded. The tile's name and icon stay as they were.
- **Servers on stable releases read the app catalog again.** After a release with many changes, the catalog check failed with "Official catalog response exceeds the byte limit", so app updates published since, security fixes included, were not offered. An added app source whose latest commit was large failed the same way. MOS now asks GitHub only for the commit it needs, which stays small whatever the commit contains.

- **Booting the USB stick always reaches the installer, even on a machine that already runs MOS or Ubuntu.** The stick could restart into the existing install on the disk instead of installing, so reinstalling or starting over was impossible. If anything goes wrong it now stops with the reason on screen and restarts into the installer. **Compatibility:** this arrives with the next release's image, not through a platform update.
- **Three app privacy assessments said less left your server than does, and are corrected.** A network capture found these:
  - Stirling PDF's pages loaded Stripe and PostHog despite its analytics setting. Its new package keeps both on your server, though its pages still fetch icons from Iconify, so it is rated External dependency.
  - ONLYOFFICE downloaded plugins from GitHub at every start and loaded a Google font. Its new package turns both off.
  - Vaultwarden's web vault checks passwords against Have I Been Pwned, sending only the first five characters of each password's hash.

  Signed advisories flag the affected versions until you update. **Compatibility:** buying a Stirling PDF licence inside the app no longer works.
- **Installing or updating an app waits for the app, not a clock.** MOS gave up after 90 seconds, so a slow first start such as Paperless-ngx setting up its database showed as a failed install, and an update whose migration ran longer was rolled back midway. MOS now waits as long as the app keeps running, up to 15 minutes, and stops early only when it keeps crashing; the install shows how long each step has taken.
- **"Ready" means the app's address opens.** On your own domain each new app gets its own certificate a few seconds after it starts, and opening it straight away showed a browser error until then. An install now waits for the address, and if the certificate is late, says so while the app is already running.
- **The update screen lists what the update brings.** It read the changelog of the version already installed, so a server tracking a branch was shown changes it already had, and one on a stable release saw nothing for the new release. It now reads the update's own changelog and lists every entry the server does not have yet.
- **Actual Budget no longer announces releases you cannot install yet.** Its new package turns off the check that asked GitHub for Actual's latest version, since new versions come through MOS. It now contacts nothing outside your server.
- **App installs and updates finish even if you close the page.** Suite Manager now runs the whole install or update itself and the page only shows its progress, so a closed tab or a sleeping phone no longer leaves an app running but missing from Homepage, and a second click can no longer start a duplicate build. An update that took longer than a minute used to be reported as "Unable to update" although it went on to succeed; it now shows each step through to the end.
- **Moving your suite to its own domain now carries connected apps with it.** Seafile kept opening documents through ONLYOFFICE's old address after a move, and ONLYOFFICE lost its way back to Seafile, so the editor never loaded. Connected apps now follow the suite's address and are joined again as part of the move.
- **App health checks now reach apps that check which name they were asked for.** The check arrived under the server's loopback address, which Paperless-ngx refused with an error in its log on every check while still counting as healthy.

### Security

- **An installed app can no longer make changes in Suite Manager as you.** Apps are served next to Suite Manager, so a script on an app's page, through a flaw in the app or a hostile package, could have your browser change settings, delete backups or uninstall apps without asking you. Suite Manager now refuses any change that does not come from its own pages.
- **Suite Manager sign-ins expire after 14 days without use, and 90 days after signing in at the latest.** A stolen or forgotten browser session stayed valid until the owner password changed; now it runs out, and expired sessions are cleared at each sign-in. Within those limits, sign-in now also survives closing the browser. A sign-in older than 90 days ends with this update.
- **Immich package 0.8.3 updates Immich to 3.2.4, which closes a code-execution flaw any Immich account could trigger.** A crafted SVG upload could run code inside the Immich server ([GHSA-q89f-h332-8q2h](https://github.com/immich-app/immich/security/advisories/GHSA-q89f-h332-8q2h)), and 3.2.4 is the first release with the fix. The update also fixes sync stalls, a memory leak and people merging, and moves Valkey to 9.1.1 for its own security fixes. **Take a backup first:** Immich migrates its database on the first start, including how people and faces are stored, and cannot go back to 3.1 afterwards. Large libraries take longer to come back.
- **Vaultwarden package 0.4.2 updates Vaultwarden to 1.37.4, which fixes seven security flaws in the server.** The most serious let an organization member who had been revoked keep access to the organization's shared items ([GHSA-69q9-v8p6-xvx3](https://github.com/dani-garcia/vaultwarden/security/advisories/GHSA-69q9-v8p6-xvx3)); the others cover two-factor sign-in, organization invitations, attachments, event logs, item sharing and the organization API key. It also works with Bitwarden apps 2026.8.0 and newer, which 1.37.0 did not fully support. **Take a backup first:** the update adds a column to the vault database on first start. If an organization has Admins you don't fully trust, rotate its API key afterwards (Admin Console → Settings → Rotate API key), because Admins could read it before. Bitwarden CLI 2026.4.2 and older can no longer receive Sends.

## [0.21.0] - 2026-10-02

**Moving to a new machine in an emergency is now tested end to end on real hardware.** Before this release we ran the full fire drill:
- We wrote this release's image to a USB stick and installed it onto a bare mini PC.
- On that machine we restored a production server running 0.20.0 from its offsite bucket backup.
- We served its domain from the new machine in one click, using the credential the backup kept. No token was needed.

Every app came back with its data. The restored suite runs on an encrypted disk, though the server it came from never had one. So an unencrypted server can move onto encryption the same way: take a fresh backup, reinstall from this image, restore.

This release marks a huge milestone for MOS maturity and robustness! 🎉

### Added

- **A repository can now publish a whole catalog of apps, not just one.** Paste a GitHub repository into the Apps search and MOS lists every app it publishes — one app with its `manifest.json` at the root of `.mos/`, or many, one folder per app inside it. **Add this source** keeps it, so its apps sit alongside the MOS catalog and you install from them whenever you like; **Settings → App sources you added** lists what you have added, refreshes one on demand, and removes one. Removing a source keeps everything installed from it running with its data and settings, and only stops offering it updates. This makes room for the small services that will never merit official review — someone's curated community collection, or a catalog you keep for yourself — and MOS reviews none of it: they stay labelled unverified everywhere and never carry a privacy grade — not a pending one, because none is coming. Their privacy card says **Not assessed by MOS**, never repeats what the package claims about its own privacy, and instead lists what MOS enforces around it regardless: its own storage, its own addresses, no privileged access. They keep the same restricted runtime profile, and installing one builds its Dockerfiles on your server. MOS remembers what each source publishes instead of asking on every visit, so the Apps page never waits on GitHub and your sources keep working offline; it checks for a new commit every few hours at most, asks a source that stops answering less and less often, and says on the source's row when GitHub will no longer show it. An app installed from one of your sources shows **Update available** as soon as that remembered list holds a newer version, with the version, the commit and when MOS last looked; **Refresh now** says which of three things happened — the source moved and its apps were re-read, it was already current, or it could not be reached and why.
- **App data is encrypted on your own hardware.** A machine installed from this release's image keeps every app's data, your settings and your secrets in an encrypted vault that its security chip opens at startup, so a power cut needs nothing from you: a disk pulled out, moved into another machine or sold with it gives up nothing, while a thief who switches the whole machine on gets a server that opens itself. **Settings → Disk encryption** can make the chip ask for your Suite Manager password after every restart instead, which leaves a stolen server useless but keeps your apps off after a power cut until you type it; it is off by default and never asked during setup. If the chip ever refuses, the server still starts and asks for your recovery key on a page at its own address, and the console screen says so instead of "running". The server login now stays on that screen, after the address banner, until you confirm it in Suite Manager, and machines installed from one USB stick no longer inherit the stick's identity or its disk identifiers, so booting the stick again offers to reinstall over the disk it made. Existing servers and cloud installs are unchanged and report that their app data is not encrypted.
- **The recovery key is handed over at setup, and can be changed.** After you accept the terms, one page shows it beside the server login and Suite Manager opens only once you confirm you have saved both, because the key now opens the disk as well as the backups; the Home card and the Backup & Restore hold of 0.20.0 are gone with it. Until you confirm you have saved the key, a copy stays on the unencrypted part of the disk so the server can always open, a chip that refused before then is set up again the moment the server opens with that copy, and confirming removes it. **Backup & Restore → Show key → Change recovery key** makes a new key, moves the disk and every reachable backup over to it and shows it once with a new kit; a drive that was unplugged catches up when next connected, and snapshots taken before the change stay readable to anyone who already had the old key and a copy of the storage, which the screen says. A takeover restore now moves the replacement machine's disk to the old server's key as well, and never adds a key to the archive.
- **Backup & Restore says which copies are out of reach.** MOS remembers the drives it has backed up to, lists an unplugged one with the age of its copy, says per destination whether something that gets into the server could erase it, and after a backup to a drive that is not the automatic destination tells you to unplug it. Nothing is blocked.

- **A backup check or restore now says how long it will take, and shows where it is while it runs.** The restore dialog names the apps in the backup and gives a time for this machine, read off its own earlier jobs and how long each app took to build here; with no history yet it gives a stated range and says so. A running job shows its step of how many as the few things it consists of, with the group it is on opened into the stages inside it and folded away once they are done; a finished group can be opened again to read what it did. Inside a stage it shows which app of how many it is on, and reading a backup — which on a bucket is minutes of one stage — now reports the three reads it is made of instead of standing still. While Suite Manager is stopped for the middle of a restore, the **My Own Suite is busy** page shows the same groups, counts and expectation instead of a fixed sentence, and still works with no JavaScript. Existing servers get the page and its route through a managed platform update; the first estimate on any server is a range until it has timed a job.
- **MOS now keeps Ubuntu patched.** Security updates from Ubuntu's own channel install themselves, and **Updates** shows what is waiting, when it last checked and what it last installed, beside MOS and your apps. MOS never restarts your server on its own: when a patch needs one it says so and offers **Restart server**, which you confirm. Existing servers get this through a managed platform update; a server where you configured unattended-upgrades yourself is reported as yours and left alone.

- **An app with no page to open no longer offers one.** A package can mark its route `"kind": "api"` — an address only programs call, like a scan trigger — and MOS then shows its address for copying but no **Open** button and no Homepage tile. `routes[].kind` is an optional addition to manifest generation 1; a package using it needs `minimumMosVersion` 0.21.0.
- **Install says why an app cannot run on this server.** A package can declare `requirements.https`, and Suite Manager then disables **Install**, with the reason beside it, on a suite not served over HTTPS; an app built only for another processor is shown the same way instead of failing after you click. Vaultwarden and Actual Budget declare it, because neither works without HTTPS — over the Easy Door they installed and then showed a dead page or a fatal error. `requirements` is an optional addition to manifest generation 1; a package using it needs `minimumMosVersion` 0.21.0.
- **Paperless-ngx now publishes its address to other apps.** An app that accepts it — a scanner bridge, a mail importer, anything that files documents — takes Paperless's address from the connection instead of asking you to type it, and its uploads stay inside the server. Connecting puts that app on Paperless's own network, and removing it later leaves Paperless exactly as it was. What a connected app may do with your archive is decided by the Paperless API token you hand it: Paperless mints those in its own database and MOS never sees one, so make the app a Paperless user of its own rather than giving it your administrator's token.

### Changed

- **An app update preview now separates what an update changes for you from what MOS handles.** A setup value the new version stops asking for says the value you entered stays stored and will not be used, and an update that starts needing a capability nothing on this server provides names the app to install or update first, instead of applying cleanly and leaving a running app with nothing to hand its work to.
- **Every app now runs on its own private network.** An app with a single service used to share Docker's default network with every other app that had one, so those apps could reach each other directly without you connecting anything; each app now gets a network of its own, and two apps share one only because you connected them. Connecting puts the app that plugs in onto the network of the app it plugs into, never the reverse, so uninstalling it leaves the other app's network untouched — and an app's page now lists what shares its network, on both sides of the connection. The diagnostics file carries a map of which containers share which network, so whether one app could reach another is answerable after the fact. **Compatibility:** an installed app moves onto its own network the next time it is restarted, re-enabled or updated, and the app-agent contract is version 11.
- **Your suite has one recorded address, and changing it is one step that is checked.** Settings shows where your suite is published — the Easy Door, the name the server was installed with, or your domain — and moves it in one step that reports success only once the certificate has been issued and the name is served, then rebuilds your apps and Homepage on it and names any app that did not follow. The screen keeps asking while the web server restarts instead of retrying blindly. The Easy Door and the install-time name keep answering for Suite Manager after a domain is applied, so you can always get back to Settings. A domain a restored backup carried is offered there with the credential the backup kept, so serving it on the new server needs no token; and if this server's Easy Door address changes, Settings says so and offers to follow it. A machine installed from this release's image also keeps the address your router gave it across restarts and across a reinstall, so the name your apps are published at stays the one that works; previously a restart could return it to a different address and leave every app unreachable until you moved the suite to the new one. **Compatibility:** the address is recorded on the machine, not in the database. A server updated from an earlier release comes up on the name it was installed with, and its owner applies the domain again from Settings once. `/suite-manager/api/settings/https` and `/settings/https/apply` are replaced by `/settings/address` and `/settings/address/change`, which answers 202 and is polled.
- **Restoring onto another machine no longer asks what to do with your domain, and never moves it for you.** Your suite comes back on the address you started the restore from, with every app on it, and the domain the backup carried is set aside; the restore screen says beforehand that phone apps and sync clients set up against the old address keep failing until that name points here, and afterwards Backup & Restore says so again and sends you to Settings to serve it from this machine. **A restore never changes the address the machine is on**, so if you set a domain up on the new server before restoring, that domain is what your suite comes back on and the backup's is the one set aside. **Compatibility:** the restore request no longer takes a move-or-copy choice, and a restore of another server's backup now always takes on that server's recovery key rather than only when moving the address.

### Fixed

- **A restore that moved your domain could leave the server unreachable and still report success.** It rewrote the web server's configuration for a name this machine could not yet be reached at, and the reload that would have applied it was allowed to fail without being read — so the machine kept serving its pre-restore addresses while Suite Manager refused the address its owner was on, with no way back in through a browser. Moving the address during a restore is gone, and a reload the web server refuses is now reported on the restore instead of discarded. A restore also no longer writes the backup's DNS provider token over the one this machine is using: on a server that already had HTTPS of its own, that swap left the site working until the next restart and only then failed to renew. The backup's token is kept aside for when you choose to serve its domain from here.
- **A restore onto a machine that already ran apps could keep that machine's old app routes beside the restored ones, and never rebuilt Homepage's own routes.** Both route files are now reset and rebuilt from the backup alone, and Homepage is re-rendered after the apps are.
- **The console screen on your own hardware is readable, and no longer scrolls away.** On a machine whose firmware hands the kernel an 80x25 text console, the address banner and the server login came to 54 rows between them, so the logo, the state line and the whole of the first address were gone before the login prompt appeared. The screen now asks the console how tall it is: a machine with the rows to spare gets the full screen — the address reservation, both doors with the reason to prefer each, and what to do when one does not load — and only an 80x25 console, or one that will not answer, gets the twenty-row version that fits beside the login. The rules that separated its sections are gone, because the console font rendered them as a row of `?`, and the kernel no longer prints link-up and filesystem lines on top of the screen. The screen now also follows the machine: if the address moves under a running server — a lease that changed, a reservation made after it was installed — the banner repaints itself within a couple of minutes, instead of naming an address nothing answers on until someone thinks to restart. That matters because a server whose address moved is one you cannot reach Suite Manager on to be told, so this screen is the only thing left that can say where it went. **Compatibility:** this screen is written when the machine is installed, so it arrives with this release's image rather than through a platform update.
- **The diagnostics file now carries the web server's configuration.** `/etc/caddy/Caddyfile` and the two generated route files are included whole, so an address that returns 502 or nothing at all can be told from one that was never routed. A route file that does not exist says so rather than looking like a failed read, and no credential appears in these: the DNS token is referenced from a file, never written into them.
- **A home-network app on a standard port could not be added to Homepage.** **Add to Homepage → Home network app** asked for the address you already use at home and then refused every one that leaves the port out — `https://192.168.60.10` and `http://printer.lan` alike — with "the upstream host and explicit port are required", and the app URL it would get stayed a placeholder because the preview failed the same way. Only apps on an unusual port could be added. The scheme now supplies the port when the address does not name one.
- **A new server no longer reports a security event when it first fails to fetch the app catalog.** **Recent security activity** now counts only catalog data whose signature is missing or invalid; an ordinary failed refresh — no network yet, a timeout — shows only as the catalog's status.
- **Homepage now shows your dashboard settings from the first visit.** Homepage served a copy of its page made before MOS configured it, so a new browser saw the "Homepage" title, a version and update notice in the footer, and on some installs upstream's demo dashboard, until a returning browser happened to refresh it. Every Homepage start now rebuilds that page from your settings; existing servers get this through a managed platform update.
- **Backup & Restore no longer shows a restore progressing when it cannot see the server.** Every failed poll was discarded, so the page kept its last reading under a live spinner — during one restore it showed step 1 of 9 while the server was at step 7, and it would have done the same had the restore finished or stopped. It now reads the server's own progress file while Suite Manager is down, says how long it has had no answer, and says plainly when the machine is answering but refusing that address.

## [0.20.0] - 2026-09-15

### Added

- **MOS backs itself up before it updates itself, to one destination you choose for everything automatic.** Under **Backup & Restore**, the place you select under **Where backups go** is where scheduled backups and the backup before a MOS update go; a backup you take yourself goes there too unless you pick another for that one backup. Clicking Update takes a full backup first and only then applies. If that destination is not connected the update waits and starts by itself when it is back, and offers **Cancel update** or **Update without a backup** meanwhile; if the backup cannot be taken at all the update stops before changing anything. Backups and updates no longer collide: each waits for or refuses the other. These backups count towards your keep-last number like scheduled ones. App updates are not backed up first. A schedule set up before this release loses its destination: select one after updating.
- **Your backups now have a recovery key you hold.** MOS shows it once before your first backup, with a downloadable recovery kit, and will not back up until you confirm you have saved it; **Show key** under **Backup & Restore** shows it again behind your owner password, and names every place it opens. A replacement machine connects the same drive or bucket, chooses **Enter recovery key**, and restores. **Connecting to backups another server wrote never changes them** — not their contents and not the keys that open them: MOS keeps the key you entered on this machine to read that place, and **Forget this key** on its row takes it back off. That key becomes this machine's own only when you restore from it and choose to take the other server's place instead of restoring as a copy. Backups taken before this release keep working and move to the new key the first time each destination is opened.
- **Backups can now go to an S3-compatible bucket**, so a copy lives somewhere other than the building the server is in. Connect one under **Backup & Restore** with your provider's endpoint, bucket and access key; **Test connection** tells you before you save whether MOS can reach it, and says which of a wrong key, a missing bucket or an unreachable address it hit. A bucket is then a destination like a drive — back up to it by hand or on a schedule, check, note, restore and delete work the same way — and everything is encrypted before it leaves the server, so the provider cannot read what you store. Backups already on a drive are untouched.
- **Backups can now run on their own.** Pick a drive, daily or weekly, and a time, and MOS backs the whole suite up without being asked — times are in the time zone you set the schedule from, not the server's, so 3am means 3am where you are. If the drive is not connected when the time comes, MOS waits and backs up as soon as it is back rather than reporting a failure; if the server was switched off through the window, it catches up once shortly after starting, not once per missed day. Retention keeps the last 3, 7, 14 or 30 automatic backups and prunes the oldest after a new one succeeds. **Backups you take yourself are never removed automatically**, whatever retention is set to, including any taken before this release.

### Changed

- **Apps show their own version.** An app's page and its update preview now name the version the app itself publishes, and an update that only changes MOS's packaging says the app stays as it is; the MOS package version moves under **Advanced details**. Packages declare it with the new optional manifest field `appVersion`; every catalog package now does, which is why each one carries a new package version requiring MOS 0.20.0.
- **App updates now come from whichever is newer: the published catalog, or the packages your MOS version shipped with.** Previously only the catalog on `main` was consulted, so a server following the Staging branch was never offered the app versions it was already carrying, and a server that had never reached GitHub was offered nothing at all. Both now work, and when the newer package is already on the server nothing is downloaded. Servers on Stable or Main are unaffected: a tie goes to the catalog, so they take the same route as before.
- Paperless-ngx package 0.3.0 updates Paperless-ngx to 3.1.3. Its AI suggestions can apply themselves through a workflow action and now prefer the tags and correspondents you already use; they stay off until you configure an AI backend under Paperless' own Settings, which MOS neither sets nor exposes. **Migrations run on start and are forward-only.**
- **Backup & Restore is rebuilt around one question: am I safe, where does it go, when was the last one.** The page opens with that answer and **Back up now**, then the places your backups can go, then the schedule, the restore points and the activity — in the order you would ask for them. Choosing where backups go is now selecting a place in the list, and each place states its own condition in one line instead of a pill, a helper and a footer that each said part of it. **A place holding another server's backups now says so permanently**, on its own row and in the key panel, rather than in one sentence that vanished on reload — so with several drives and buckets you can see which key opens which. Restore points are grouped under the place that holds them, adding a destination is a short guided flow, and technical detail (fingerprints, paths, engine names) is behind **Advanced details** as everywhere else.
- **Restoring a backup onto a different machine now asks what to do with your address.** A domain can only point at one machine, so when the backup came from another server and carries one, the restore screen asks before anything starts: **Move my address to this machine** serves the domain from here and you then point the name at the new server, or **Restore as a copy** runs the apps on this machine's own address and keeps the domain aside under **Settings** to move later. Restores onto the same machine, or of backups without a domain, are not asked. Backups written before this release do not record their machine or domain, so a restore of one is treated as this machine's own; take a fresh backup after updating before rehearsing a move. Dashboard tiles now open apps on the applied domain whichever address you reached Home through; after the first replacement-machine restore they pointed at an address nothing served. On a machine that still shows **Save your server login** on Home, backups and restores wait until you have saved it: a backup taken before that would carry the server password, and a restore would delete this machine's only copy of it.
- Owner password hashing moved up to current guidance — about eight times the previous work per attempt — and your existing password is upgraded to it the next time you sign in, without signing you out anywhere else. Signing in now takes a noticeable fraction of a second by design. The slowdown that follows repeated wrong passwords also survives a restart, so restarting MOS no longer hands whoever is guessing a fresh budget; it is recorded against a keyed digest of the address, never the address itself.
- A browser you have signed in from before is no longer held up by someone else guessing your password. The slowdown that protects your account from guessing across many addresses used to apply to you too; a browser you have used before now skips it, and only its own address is judged. A new browser during such an attack still waits, and changing your password forgets every remembered browser except the one you changed it from.
- **MOS now sends you one email when someone is repeatedly trying your password**, if an email relay is configured under **Settings → Email relay** — at most one message a day, with the count of turned-away attempts. This is the first message MOS sends on its own behalf; the relay is otherwise still only for apps.
- Backups are now written into an encrypted, deduplicating store on the backup drive (schema version 4): repeat backups only store what changed, and the drive alone cannot be read without the key held on the server. Restoring from it is **verified** — the recovery drills were re-run against the new storage on real hardware, including pulling the drive mid-backup, killing the restore outright, and cutting power partway through one, plus a 15.4 GB restore that came back byte-for-byte with every owner, permission and timestamp intact. **Compatibility:** backups written by MOS 0.19 or earlier, as unencrypted bundles, can no longer be restored by this release; they stay listed and can be deleted to free their space, and restoring one needs MOS 0.19 or earlier. Downloading a backup as a single file and uploading one back are gone with that format — the store on the drive is the copy you keep, and moving it to another machine means attaching the drive. A drive holding a storage format this version does not speak is refused rather than written into.

### Fixed

- **App versions now come from the branch your server follows.** MOS read the app catalog from `main` whatever its update track, so a server on the Staging or Main branch could not be offered an app version published on its own branch, and a release that needed something new from the catalog could not read the one published before it — on the Staging track, every refresh failed. A branch track now reads its own branch and a stable release still reads `main`, which is what publishes an app update between MOS releases. **Compatibility:** `apps/catalog.json` must be signed on any branch a server follows, exactly as on `main`.
- **A failed app-catalog refresh now says why.** The reason existed only in the browser console and in no part of the diagnostics file, which reported such a server as having nothing wrong with it; it now reaches the server log once per change of state, appears in the diagnostics file beside the update check, and is readable under **Advanced details** on the Apps screen. A catalog a release cannot read is reported as version skew rather than an invalid catalog: apps keep updating from the packages that MOS version shipped with, so nothing is broken while it lasts.
- A restore no longer shows a browser error while it runs. Suite Manager is stopped on purpose for the middle of a restore, so refreshing the page used to give a bare `502 Bad Gateway`; it now answers with a page saying MOS is busy and will come back on its own, and that page retries by itself until it does.
- A drive formatted end to end, with no partitions on it, can now be mounted from **Backup & Restore**. Only partitions were offered before, so such a drive could not be attached at all.
- Space left behind by an interrupted backup is now reclaimed. A backup cut short — by a power loss, or by the drive being pulled — leaves data in the backup store that nothing refers to, and leaves the mountpoint on the system disk holding whatever was written after the drive went away (34 MB in our tests, and invisible once the drive is back). The first is collected at the start of the next backup to that destination, the second when MOS starts. Previously only deleting a backup ever reclaimed either.
- Restoring a backup now rebuilds apps on the web address recorded in the backup itself. Previously, on a server that got its domain after installation (typical for own-hardware installs), a restore rewrote every app route to the install-time LAN address, leaving all apps unreachable over HTTPS until the owner re-applied their HTTPS settings.
- A backup that fails because the drive was unplugged while MOS was writing to it now says so, instead of showing the storage engine's own message about a file path it could not write.
- The diagnostics file now reports what it actually read. Output from a command that finished quickly could be dropped as it was collected, so running services were listed as `unknown` and called out under **What looks wrong**, and log sections could come back short — while the file still said every source answered. A Docker daemon that cannot be reached is now listed under what could not be collected, rather than reported as a machine with no containers.

## [0.19.0] - 2026-09-04

### Contributors

- This release carries My Own Suite's first community contribution. **[@okeycj](https://github.com/okeycj)** added backend test coverage for the HTTPS settings and backup-inventory services (#259), thank you. 

### Added

- Suite Manager keeps technical detail out of the way until you ask for it. Package ids, digests, ports, volume names, generated configuration and raw logs are no longer shown on healthy screens; **Settings → Technical controls** brings them all back, per owner and off by default. Diagnostics on a screen that is reporting a failure stay visible either way, so a bug report can still quote them.
- Installed apps can now take environment variables you set yourself, under **Advanced details** in an app's **Settings** dialog. It is for values an app's own documentation asks for that MOS never knew to ask about — an upstream API credential, a feature switch — and it needs **Settings → Technical controls** switched on. Names MOS already manages are refused by name rather than silently ignored, hidden values are stored like any other app secret and never shown again, and MOS restarts the app and waits for it to answer: a value that stops it starting is rolled back to the previous environment on its own. Your variables survive app updates. **Compatibility:** a published privacy assessment describes an app as MOS ships it, so an app carrying your own variables says so on its posture panel.
- **Settings → When something is not working** gathers what MOS knows into one downloadable text file: what is running, what failed recently and why, and the relevant service and app logs, led by a summary of what looks wrong. Read it yourself, send it to someone helping you, or give it to an AI assistant. Passwords and app secrets are removed by exact value before it is written and the file reports how many it masked, but **server and app names and local network addresses are kept** — not secret, and a broken address cannot be diagnosed without them — which the file states in its own header. Collection uses a new read-only host agent that a managed update installs for you; the export needs a signed-in owner, so it cannot help someone locked out of Suite Manager.
- MOS now records why something failed instead of discarding it. An app that will not install or start explains what went wrong and what to do about it, with the error code and the runtime's own output kept under **Advanced details** so a bug report can quote them; the explanation disappears on its own once the app works again. Suite Manager's own internal errors were previously written nowhere at all — they are now logged, and the message you see carries a short reference code that finds the matching line, so "Internal server error." is finally something you can report. Server logs are also now bounded: the journal was allowed to grow to a tenth of the disk, which on a small server is gigabytes competing with your own data.
- The reason behind a failed privileged command is kept as well. A `docker build` that fails, a Caddy validation that rejects a file, a service that will not restart, or a platform update step that exits non-zero now reports the last lines it wrote — never the command line, which for an app container carries its secrets — with secret values masked by the agent and again by Suite Manager. A failed platform update shows its reason on **Updates**, a failed HTTPS or Homepage apply on its own screen under **Advanced details**, and all of them reach the diagnostics file. Where every HTTPS failure used to read `HTTPS_APPLY_FAILED`, the code now names the step that failed, and an update step that hangs fails after an hour instead of holding the job open forever.
- Own-hardware installs now work on machines with more than one internal disk, which the installer previously refused outright. It lists every disk large enough in a stable order and says what each already holds — `empty - no partitions`, or `NOT EMPTY` with the filesystems and labels it found — so the spare drive is distinguishable from the one with your photos on it. Only the disk you pick is touched; the confirmation names it and its contents again before anything is erased.
- **Settings → Email relay** lets you point MOS at one outbound SMTP server — your mailbox provider, or a service like Fastmail or Mailgun — so apps that send mail have a way to send it. You enter the host, port and login your provider gives you; MOS matches the encryption to the port for you, verifies the login, and lets you send yourself a test message. The relay password is stored like any app secret and never shown again. One relay is shared with every app that asks for it and MOS never uses it for itself; it is optional, and nothing changes if you leave it unset. **Vaultwarden, Immich, Paperless-ngx, Seafile and Radicale** now send their email through it — invitations, share links, notifications, password resets, calendar invites — when a relay is set, and stay exactly as private as before when one is not. **Compatibility:** apps read the relay through a new manifest template namespace, `${smtp.*}`, added to manifest generation 1 in this release; a package that uses it must set `minimumMosVersion` to this version, and older MOS releases refuse such a package rather than misconfiguring it. The relay resolves only when an app's runtime is built, so it never enters a stored projection or package digest — changing it does not make installed apps look out of date; they pick it up on their next update or restart.

### Changed

- Installing an app now opens the same review dialog for every app in the catalog, replacing the **Prepare** panel some apps showed and the bare **Install** button the rest had. It lists whatever the app needs from you, the web address it will get, and whether to put a shortcut on Homepage. Apps that need nothing say so rather than installing on the first click.
- That dialog reopens as **Settings** once an app is running, and is no longer hidden behind technical controls. The values you gave at install are shown there as facts rather than editable fields: most are read only once, when the app first starts, so changing them afterwards would either do nothing or stop the app reaching its own data. Change them from inside the app itself.

### Fixed

- Fixed update checks that failed intermittently for months on some networks, leaving the Updates screen stuck on **Already up to date**. The cause was git's default transport (protocol v2 over HTTP/2) having its reply truncated mid-stream, which git misread as a login prompt; the updater now fetches over protocol v0 and HTTP/1.1, which is deterministic. A check that still fails now reports itself as failed, retries before giving up, and shows what github.com actually answered — HTTP status, request id, and whether this server sent a stored login — under **Advanced details** and in the diagnostics file; **Update now** refuses on an unchecked state instead of claiming there is nothing to do, and a running update no longer re-fetches on every status poll.
- Installing on your own hardware now registers the installed disk with the machine's firmware. Firmware that does not try the removable-media boot path on a fixed disk reported *no bootable drive* with the USB stick removed and booted normally with it in — a finished install that read as a failed one, and more likely now that the installer can offer several disks. If the firmware refuses the entry, the installer says so and names the disk to pick in the BIOS/UEFI screen.
- App containers can no longer fill the server's disk with their own logs. Each keeps at most 30 MB, where before a single app logging on a loop could take down the whole suite. Existing apps take the cap the next time they are applied or updated.
- Updating MOS no longer leaves your browser running the interface from before the update. The Updates screen reloads itself once an update that changed the interface finishes, any other open tab offers a **Reload**, and the Suite Manager page is no longer cacheable, so a reload can no longer hand back the old version.
- The own-hardware installer no longer turns a mistyped answer into a silent non-install. It numbers the choices, takes the erase confirmation as a separate step, and asks again on anything it does not recognise. Previously any answer other than exactly `YES` — a lowercase `yes` included — continued booting from the USB stick and brought the suite up there, which looked like a finished install on a machine that stopped booting the moment the stick came out. A machine running from the stick now says so on its console instead of reporting itself installed, and the stick is no longer expanded to fill itself, so it stays usable as an installer.

## [0.18.0] - 2026-08-17

### Added

- A home-server install now has two ways in, and the screen shown when the install finishes offers both: `http://home.mos.home`, which needs a `*.mos.home` rule in your own router or Pi-hole, and `http://home.<your-lan-ip-with-dashes>.local.myownsuite.org` — for example `home.192-168-123-45.local.myownsuite.org` — which needs nothing set up on any device. Installed apps answer under whichever you use, neither address is a setting, and dashboard tiles now open the app through the address you arrived on instead of the one that installed it. **The second address sends DNS lookups for your app subdomains to MOS-operated nameservers, which do not log queries; the first never involves MOS infrastructure.** It contains your server's LAN address, so set a DHCP reservation — both addresses need one, and if it changes, saved links and app addresses break until each app is applied again. Applying your own domain with HTTPS stops the second address being served, and cloud/VPS installs are unaffected.
- App packages can declare what each of their services needs to run — memory and CPU at rest, and at peak where a service has heavy work to do — and the Resources view shows the figures beside the existing light/medium/heavy band. Radicale and Stirling PDF declare them first; apps without figures read as before. **Compatibility:** `resources.services.<id>.requires` is an optional addition to manifest generation 1 that older releases ignore, so packages using it require this release.
- **Actual Budget**: envelope budgeting, one service and one volume. Sets its own password on first open; connects to no bank unless you add sync credentials.
- **Paperless-ngx**: searchable scanned documents, OCR on your own server in the language chosen at install (EN/NL/DE/FR/IT/ES). Cloud AI, remote OCR and its own update check are off. Rated "Private by default" — no outbound traffic observed.

### Changed

- Installing on your own hardware now uses a prebuilt disk image (`.img.xz`, ~2 GB) instead of an ISO installer: the machine is installed and boot-tested in the release pipeline and you flash the finished result, so first boot downloads nothing and takes minutes instead of 15–30. **Compatibility:** the target machine must boot in UEFI mode and have a single internal disk — it names the disk it found and asks you to type `YES` rather than erasing anything on its own. Existing servers are unaffected and the ISO is no longer published.
- Servers installed from the image now show a My Own Suite login message instead of Ubuntu's. Canonical's version advertised Ubuntu Pro, printed a package-update count that contradicted the Updates screen, and fetched news from `motd.ubuntu.com` on a timer — an outbound call no owner asked for. The image still states plainly that it is built from Ubuntu and is not a Canonical product.
- Privacy labels reworked around one question: does anything leave your server, and who decided. New "Your choice" label where an in-app setting stops it; "External dependency" now means nothing can, and that MOS accepted the trade. Labels link to the full published assessment. Seafile → "Private by default"; Vaultwarden → "Your choice" (fetches website icons; Settings → "Show website icons" stops it). No grade moved. **Compatibility:** the assessment format changed, so all eight packages ship patch updates requiring this release. Update MOS before apps — older installs are not offered these versions rather than failing partway.
- Immich's privacy assessment redone from network captures: "Privacy configured" → "External dependency". The map requests tiles from Immich's tile service, which logs tile, IP and timing, and MOS pins the config so it cannot be disabled; photo coordinates are never sent. Version check goes to version.immich.cloud, not GitHub.
- Immich package 0.5.0 updates Immich to v3.1.0; its health check now targets an endpoint Immich serves. **Migrations are forward-only — no downgrade after this applies.** Live Photos uploaded in the background on the previous version may lack thumbnails until Immich's "missing" job runs.
- Catalog packages name the full set of products they replace, and app search matches them: "onedrive", "lastpass" and "ynab" find the right app.
- Vaultwarden and Stirling PDF show screenshots before install. Patch update; no runtime change.
- The app list shows each app's one-line summary instead of the opening paragraph of its full description, which had turned the catalog into a wall of text; the full description still opens with the app. Radicale, Seafile, Stirling PDF, ONLYOFFICE and Vaultwarden ship plainer summaries to match, and Stirling PDF moves from "Light" to "Medium" resources, which its declared figures now back up.

### Fixed

- The Apps screen now reliably picks up new apps and versions. Its background catalog fetch rejected itself as "too soon" if Apps had been opened in the last 30 seconds, and never retried after a failure, so the list could sit stale for hours.
- Backing up to an exFAT or NTFS drive no longer fails with "EPERM: operation not permitted, chmod ...". The snapshot is now built on the system disk and only the finished archive written to the drive. Affected every installation with apps; the backup failed rather than producing an incomplete bundle.

## [0.17.0] - 2026-08-08

### Added

- Seafile now enables its WebDAV extension: WebDAV-capable clients (for example the ONLYOFFICE mobile apps) can connect at `https://seafile.<your-domain>/seafdav` using Seafile account credentials.

### Changed

- The app package manifest is now a locked, versioned contract (generation 1). Manifests declare `manifestVersion: 1`, unknown fields are ignored instead of sometimes rejecting the package, every `${…}` template reference is validated against the fields it names, and a published JSON Schema (`apps/manifest.schema.json`) plus `npm run apps:manifest:check` let package authors validate without running MOS. All six catalog packages ship a patch update migrated to the locked shape (`catalog.replaces` is now a list, redundant route ports and dead onboarding metadata removed); the migrated packages require this MOS release or newer.

## [0.16.1] - 2026-08-08

### Changed

- The hosted one-line installer installs the latest published release instead of the tip of `main`, so both installer paths now start on the same release commit. Cloud installs previously picked up unreleased commits while still reporting the last release version.

### Fixed

- Installing an app whose images take more than three minutes to build no longer fails with "App runtime apply timed out". The app was in fact running — Suite Manager had stopped waiting and lost track of it. ONLYOFFICE hit this on a small server; an app left stuck this way recovers by running its install again.

### Security

- USB-installed servers no longer expose an unauthenticated endpoint that wipes the suite. It deletes every installed app's containers and volumes, and was enabled on published installer images, so any device on the same network could have triggered it. It is now confined to the disposable test-VM build profile, and a release build fails if a publishable image carries it. Machines installed from the v0.16.0 image close the endpoint when they take this update; reinstalling is not required.

## [0.16.0] - 2026-08-07

### Added

- Onboarding requires accepting the terms of use before the owner account is created.
- Settings can change the owner password. It verifies the current password, then signs every other browser out — the way to replace a password first set over plain HTTP on own-hardware and local installs.

### Changed

- Suite Manager's menu combines Dashboard and Customize into one row.
- Customize saves in one click. Validation runs as part of saving rather than as a separate button, and the reload button is replaced by a reload offered only when the file changed underneath the editor.
- The welcome screen adapts to whether any apps are installed.
- An installed app with an update waiting leads with **Review update**; opening the app stays beside it.
- App setup forms can prefill values from the owner profile (`${owner.name}` / `${owner.email}` manifest defaults), on install and when an update asks for newly required values. Radicale 0.4.0 uses this: the username prefills with the owner email and a new "Calendar name" field names the seeded calendar in connected clients — replacing the bare "default-calendar" slug phones showed, which invited deleting and recreating the calendar and silently broke the dashboard widget.
- Fresh installs resolve the control plane's dependencies with `npm ci` instead of `npm install`, matching what managed updates already did. Installs now use the committed lockfile exactly and fail fast if it and `package.json` disagree.

### Fixed

- A new Radicale install no longer shows a broken Homepage calendar widget. Homepage treats a feed with no entries as an error, so the package now seeds a yearly "Your independence day" event dated the install day. Existing calendars are untouched.
- Dialogs and action menus opened from app details now centre on screen and frost correctly.
- USB installer hardening: the installed server keeps its own hostname, the Ubuntu install phase no longer needs network access (first boot still does), the success screen shows the server's LAN IP with the local DNS override to add, and the ISO carries a `MOS-INSTALLER` volume label.
- The Vaultwarden package moves to server 1.37.0, restoring vault sync for Bitwarden clients 2026.7.0 and newer.
- Homepage customization now supports one level of nested service groups (sections inside a category), as Homepage itself renders and as MOS1 layouts used. Previously nested entries were silently accepted but ignored: their home-service Caddy routes were dropped on save and their metadata skipped validation. Guided add/remove and app URL reconciliation now reach entries inside subgroups too.

### Security

- The USB installer no longer decides the server's console password when the ISO is built. The autoinstall ships a locked account, and the installed machine generates its own login on first boot. The password is shown on the server's own screen and handed over once in Suite Manager, which deletes it as soon as the owner confirms they saved it — so it exists only on the machine that uses it. This replaces both the committed placeholder hash that briefly owned the account during install and the `MOS-server-login.txt` file written beside the ISO. **Anyone who has shared a built ISO should treat its machine password as public and change it.** Setting `LINUX_PASSWORD` still pins a password for a lab machine you own, and an ISO built that way must not be shared.

## [0.15.0] - 2026-07-25

### Added

- My Own Suite is now officially licensed as free and open-source software under the GNU Affero General Public License v3.0 only.

## [0.14.0] - 2026-07-24

### Added

- Every official catalog app now carries a published MOS privacy assessment. Immich, ONLYOFFICE, Vaultwarden, and Seafile are graded B ("Privacy configured"), while Radicale is graded A ("Private by default"). Their package versions were bumped so existing installations receive the assessments through ordinary app updates.

### Changed

- Suite Manager's app detail view now puts status, screenshots, privacy posture, resources, connections, and owner-relevant information first, with low-level diagnostics kept under Advanced details. App packages can now ship screenshots through the authenticated package API.
- Cloud owner setup now asks for the one-time claim key before account details when a setup link is incomplete, accepts the full printed key line, and allows a mis-copied key to be replaced. Owner setup also requires password confirmation.
- Privacy posture is presented as an A-to-D grade instead of a 0–10 score throughout Suite Manager and update review.
- The installer now prints one correct finish-setup link: cloud installs show only the claim-key URL required to create the owner account.
- Optional catalog and advisory refreshes now run quietly in the background. The Apps screen uses the signed catalog bundled with the release and no longer interrupts owners when a network refresh is stale or unavailable.
- Suite Manager's first-run screen now guides owners through installing an app, adding it to Homepage, and creating a backup. App connections use a clearer visual with a direct Connect action.
- App update availability is now determined by package version and MOS compatibility. Package contents must change version, downloaded updates remain verified against the signed catalog digest, privacy-assessment metadata no longer blocks official updates, and incompatible updates are explained in app details without an actionable badge.

### Fixed

- Catalog refresh now accepts a valid `304 Not Modified` response while continuing to reject actual redirects.
- Newly installed apps no longer show false catalog-integrity conflicts when the local checkout and catalog branch are at different commits.

### Compatibility

- Catalog package versions are Immich 0.4.0, ONLYOFFICE 0.2.0, Radicale 0.3.0, and Seafile, Stirling PDF, and Vaultwarden 0.2.1. Radicale also updates to 3.7.6.

## [0.13.0] - 2026-07-21

### Changed

- The Stable update track can now apply tagged releases. Fresh installs default to Stable, named-branch checkouts continue following their branch, and branch-track updates land exactly on the tracked remote branch even after rewritten history.

## [0.12.0] - 2026-07-21

Milestone release: My Own Suite is now an app platform instead of a fixed suite, with versioned and signed app packages managed individually through Suite Manager.

### Added

- Added browser owner setup, an authenticated Home/Suite Manager control plane, manifest-driven app lifecycle management, Homepage customization, private-LAN and public-VPS HTTPS, whole-suite backup and restore, and managed platform updates.
- Added independently versioned app packages with validated snapshots, preview, build, health-check, activation, rollback, recovery, and lifecycle handling. External Git packages use the same constrained pipeline and remain visibly **External · Unverified**.
- Added MOS Privacy Posture with evidence, provenance, freshness, per-dimension findings, and an explicit unrated state.
- Added hosted stable and development installers, a zero-configuration USB installer, and cloud and local installation paths.
- Added packages for Stirling PDF, Vaultwarden, Radicale, Seafile, ONLYOFFICE, and Immich, including setup fields, secrets, multi-service runtimes, Homepage projections, and Seafile/ONLYOFFICE integration.

### Changed

- App installs and updates retain the exact validated package snapshot. Update review shows permissions, privacy changes, migrations, downtime, backup requirements, and breaking changes before applying the reviewed digest.
- Uninstall confirmation now clearly distinguishes permanent removal of app resources and data from stopping an app while retaining its data.
- Whole-suite backup and restore now use schema version 3 with owned-resource inventory, database-consistent snapshots, size accounting, preflight bundle checks, uploaded-bundle validation, operator notes, and interruption recovery. Restore reconciles resources created after the backup, preserves one rescue generation, verifies the restored inventory, checks disk space, and refuses ambiguous or unsafe destinations. Version 2 bundles remain restorable.
- Managed platform reconciliation refreshes Suite Manager, Caddy wiring, Homepage, systemd units, and repo-owned host agents without rebuilding installed apps. Main and Staging branch tracks are selectable; installed apps continue updating separately from their retained package snapshots.

### Fixed

- Hardened app update interruption and rollback recovery, integrated-app updates, disabled and concurrent lifecycle handling, external app identity and configuration, orphan reporting, privacy-review validation, bounded backup hashing, image cleanup, and runtime status reporting.
- Public-cloud owner setup now uses trusted HTTPS, a root-only one-time claim secret, secure cookies, and firewall configuration.
- Fixed DNS-01 and Homepage route reconciliation so MOS-owned links follow the active domain without rewriting user-authored links, and managed updates retain installed Home and state paths.

### Security

- Official catalog and advisory files now require offline Ed25519 verification against the key shipped with the release; invalid or missing signatures fail closed.
- External packages are rejected before build or apply when they request unsafe privileges or undeclared capabilities. Downloads use immutable revisions with bounded time, redirects, size, file count, extraction, canonical paths, and concurrency.
- Added bounded progressive login throttling by client and account, trusted-proxy handling, `Retry-After`, and secret-free security aggregates with retention limits.

### Compatibility

- Removed the temporary generation label from MOS-owned environment variables, runtime paths, services, sockets, containers, and backup folders. Prototype environments should be reset before validation.
- MOS paths now live at the repository root, and the control-plane URL moved from `suite-manager.<domain>/setup/` to `home.<domain>/suite-manager/`.
- The app-agent contract is version 9. Manifests may constrain `amd64` and `arm64`; backup schema 2 rejects pre-snapshot bundles; external routes use `ext-<host>`; and releases require matching signed catalog and advisory metadata.
- USB installer owner fields were removed. Owners are created in the browser, and each installer build generates a unique machine login password.

### Known limitations

- MOS is beta. Platform updates leave installed apps on their package snapshots; apps update separately.
- Backups are manual, whole-suite, unencrypted, destination-limited, and version-sensitive. Restore requires a compatible MOS installation, and rollback is not guaranteed across data migrations.
- External packages remain unverified; publisher-key verification and cryptographic replay prevention are not yet implemented.

## [0.11.0] - 2026-06-07

### Changed

- Added repo-owned self-host service and backup agents. Managed reconciliation now maintains their systemd units, sockets, tokens, and Suite Manager mounts, while compatibility wrappers preserve the former update-agent paths.
- Added offline whole-suite backup and restore with mounted local, removable, and network destination discovery, capacity and free-space checks, cold volume archives, bundle validation, rescue copies, persistent job state, and capability-driven Suite Manager controls.
- Update and backup actions are now capability-driven: managed controls appear only when their corresponding host agent advertises support.
- Homepage customization can validate and apply generated external Caddy proxy routes through the service agent or `npm run caddy:external-proxies:apply`, while explicit user-authored links remain untouched.
- Added Cloudflare DNS-01 HTTPS configuration through Suite Manager, using a shared `DOMAIN`, `PUBLIC_URL_SCHEME`, and `MOS_TLS_MODE` contract for Caddy routes and managed Homepage links.

### Compatibility

- Self-host reconciliation manages `mos-update-agent`, `mos-service-agent`, and `mos-backup-agent`, their `/run` sockets, `/etc` token files, and Suite Manager env/socket mounts.
- `SUITE_MANAGER_UPDATES_MODE` was removed from active configuration.
- Caddy now imports generated snippets from `deploy/vps/generated/caddy/*.caddy`; DNS-01 mode also uses `deploy/vps/services/caddy/.env` and requires HTTPS, a real domain, an ACME email, and a Cloudflare API token.

### Fixed

- Managed updates can recover when the only dirty file is the generated external-proxy Caddy snippet.
- Fixed onboarding clipboard feedback and hardened Vaultwarden onboarding against upstream UI changes.

## [0.10.0] - 2026-05-29

### Changed

- Updated application images and dependencies, including Seafile 13 and its native database, admin, and cache bootstrap settings.
- Replaced Seafile's Memcached service with Valkey and added a migration for existing installations.
- Improved self-host installer handoff so domain, Linux, and Suite Manager settings flow through one first-boot manifest, supported Ubuntu media can be fetched automatically, and installation remains human-confirmed.
- Added managed self-host updates through `mos-update-agent`, including update-track selection, job status, full profiled image rebuilds, container recreation, and obsolete-service cleanup without removing persistent volumes.
- Added named own-infrastructure migrations for compatibility changes during managed updates.
- Moved Homepage customization into Suite Manager-owned runtime config with allow-listed YAML, CSS, and JavaScript editing and validation.

### Compatibility

- The Seafile cache service is now `seafile-valkey`; cache configuration uses `CACHE_PROVIDER=redis` and `REDIS_*` variables instead of `MEMCACHED_*`.
- Self-host setup recognizes `UPDATE_TRACK` and `UPDATE_REF`, and managed installs use `SUITE_MANAGER_UPDATES_MODE=managed`.
- Homepage runtime config uses `HOMEPAGE_CONFIG_SYNC_TOKEN`; `services.yaml` remains generated from `services.template.yaml`.

### Fixed

- Fixed Vaultwarden startup when shared SMTP is disabled, Suite Manager startup with default Homepage runtime state, self-host owner and domain propagation, ONLYOFFICE startup with newer images, and PostgreSQL 18 volume layout for Vaultwarden.

## [0.9.0] - 2026-04-17

### Changed

- Hardened the single-USB installer so it requires explicit confirmation, carries the primary user into bootstrap, and starts the stack after setup.
- Added deployment-aware update status in Suite Manager, release metadata checks, and manual self-host/VPS update commands with preflight safeguards.
- Reworked onboarding into dependency-based tracks after Vaultwarden credential setup.
- Added optional shared SMTP configuration consumed by Seafile and Vaultwarden.

## [0.8.0] - 2026-04-10

Milestone release: MOS gained a validated self-host installation path on home-server hardware over LAN.

### Changed

- Added an Ubuntu 24.04 single-USB installer builder with a clearly destructive boot entry and a ready-to-flash output image.
- Hardened the default stack against third-party calls by removing remotely hosted fonts and Homepage icons, disabling Vaultwarden relay push, and disabling Stirling PDF analytics by default.
- Fixed Vaultwarden credential-import onboarding and a Suite Manager runtime syntax error.

## [0.7.0] - 2026-03-29

### Added

- Added the Ubuntu 24.04 self-host bootstrap path, canonical `appname.mos.home` and `appname.mos.<your-domain>` addressing, Cloudflare wildcard tunnel scaffolding, and unattended installation support.

### Changed

- Hardened the default stack against third-party calls by removing remotely hosted fonts and Homepage icons, disabling Vaultwarden relay push, and disabling Stirling PDF analytics by default.

### Fixed

- Fixed Vaultwarden credential-import onboarding so the flow advances after manual confirmation.

## [0.5.0] - 2026-03-24

### Changed

- Improved first-run credential handoff from Suite Manager to Vaultwarden.
- Changed the default Docker Compose project name to `mos`; generated networks and named volumes now use the `mos_` prefix instead of `vps_`.
- Hardened local cross-platform operation with simpler `*.localhost` routing and Windows-safe script and entrypoint line endings.

## [0.4.0] - 2026-03-18

### Added

- Added the authenticated Suite Manager control plane with persistent onboarding state and guided first-run setup.

### Changed

- Made Suite Manager the single control-plane entry point, with Homepage linking into `/setup/`.
- Improved onboarding with Vaultwarden-first setup, guided Radicale connection, clearer completion, and a direct return to Homepage.
- Replaced the bootstrap-token gate with owner email/password authentication and signed sessions. `BOOTSTRAP_TOKEN` was replaced by required `OWNER_PASSWORD` and `SESSION_SECRET`; `SUITE_MANAGER_URL` now requires the `/setup/` suffix.
- Removed `HOMEPAGE_PUBLIC_URL` from the Suite Manager contract in favor of `HOMEPAGE_URL`.
- Added shared owner and integration inputs for Suite Manager and changed local/VPS Vaultwarden routing to HTTPS.

## [0.3.0] - 2026-03-09

### Added

- Added the initial Suite Manager service with status reporting and Homepage health checks.

### Changed

- Reworked VPS/local setup around shared Suite Manager inputs and service-level env templates.
- Simplified `vps:init` and `vps:doctor` for the new template layout and removed legacy `.env.example` compatibility.
- Fixed `vps:rebuild` so clean-slate rebuilds remove profiled service volumes and auth state.

## [0.2.0] - 2026-03-08

### Added

- Added `vps:init`, `vps:doctor`, and `vps:up` for non-destructive VPS configuration and startup.
- Added generated and shared secret expressions plus derived Base64 values in env templates.

## [0.1.0] - 2026-03-04

First official release of My Own Suite, establishing the release foundation and initial Docker Compose application stack.
