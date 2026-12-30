# Decisions

This file records architectural decisions that should survive beyond a single issue or PR. Keep entries short, dated, and practical.

For documentation ownership rules, see [docs/README.md](./README.md).

## 2026-12-19: A Home Server On An Owned Domain Holds One Wildcard Certificate

Decision: a home server on an owned domain orders one certificate, `*.<domain>`, through Cloudflare DNS-01, and every host MOS serves under the domain uses it: `home.`, every app and every Homepage route. `renderCaddyfile` names it in the global `tls_automate_names` option (Caddy 2.11.6 or later), which manages the certificate without adding a site, and Caddy skips any name a managed wildcard covers. App and Homepage route blocks stay in their own files, rendered by their agents, with no `tls` of their own. The apex is not a host MOS serves. The Easy Door keeps its own wildcard, and a public server keeps one certificate per host over HTTP-01, because the authority cannot check a wildcard there without a DNS credential.

Reason: one certificate per host meant a move between domains ordered about twelve certificates, and the lab's address moves hit Let's Encrypt's fifty certificates per registered domain per week on 2026-12-18. Each certificate also wrote an app name into the public Certificate Transparency logs, so anyone could read which apps an owner runs.

Consequences:

- **A move orders one certificate.** A domain-to-domain move renders only the new domain's wildcard; the old name closes at the move, as decided on 2026-12-15. Every check that waits for a certificate is a verified handshake for a name, which a covering wildcard answers, so the apply's wait for `home.<domain>`, the address probe and the app readiness probe are unchanged.
- **Certificates per host already in Caddy's store are left unused** and expire. On the first render after the update, the hosts wait for the wildcard, which normally comes within a minute.
- **The logs show only `*.<domain>`**, so they still show that the domain has a server, but not what it runs.

## 2026-12-18: Sign-In With My Own Suite Follows The Package's Declaration, With No Owner Switch

Decision: every installed app whose package declares `oidc` is a client of MOS's sign-in and receives `${oidc.*}`, whatever its source. There is no owner switch and no per-source default; the `app_sign_in` table is dropped by migration 33. Every app still gets an owner username and password at install through the `account` verb, and sign-in with MOS comes in addition to that password, never instead of it. MOS signs in only the owner.

Reason: the switch protected against nothing. The app learns only that the owner is its owner, inside that app; its token is bound to its client id and carries no MOS power, and it already receives the owner's email through `${owner.email}`. Lockout cannot happen because the password stays. An app whose sign-in proves unsafe is fixed by a package update, which an owner does not have to know to look for, while the switch cost every owner a setting the install form never offered.

Consequences:

- **An app whose sign-in the owner had turned off is signed in again** at its next apply, which the re-apply after the platform update performs.
- **A package with `oidc` keeps password sign-in first-class**: it never redirects to MOS by itself and never turns password login off, so phone and TV apps, watches and scripts keep working.
- **Household members use the app's own accounts.** Signing anyone but the owner in through MOS is a separate change of position.
- **Sign in with My Own Suite works on the suite's HTTPS address; on any other door the app's own password is the way in** (decided 2026-12-22). While the recorded address is plain HTTP, MOS registers no client and projects no `${oidc.*}`, because the apps refuse an HTTP issuer or the flow and a button that cannot work only traps the owner. The recorded address is the one input: a move to HTTPS, including the Easy Door watch switching once its certificate is held, re-applies every app, and nothing else flips it. MOS never rebuilds apps around the door in use or around a live check of HTTPS: a suite set up for HTTPS keeps the button when HTTPS fails from some client, and the HTTP recovery door stays open, with the password as the rescue. A sign-in MOS refuses ends on a page that says where sign-in works and to use the app's password here.
- **An app's own session may outlive a MOS sign-out** (decided 2026-12-22). Each app keeps the session it made until that session ends by the app's own rules; there is no back-channel logout. With one owner and the app's password always kept, this is accepted, not a gap to close before release.
- **Containment is a package update plus revocation**: a stopped or uninstalled app's client is revoked, and a stopped app is refused until it starts again.
- **An http suite address is not handled by this decision**; an app that refuses an http issuer is a state MOS should detect and explain, decided separately.

## 2026-12-16: MOS Tells An Assistant When Its Tools Change, Through MCP's Own Notification

Decision: the AI gateway declares `tools.listChanged` and accepts Streamable HTTP's GET, an event stream each assistant may hold open. When the owner changes what an assistant may use (a level, its default, its switch, an exception, an accepted tool, an app's token), MOS sends `notifications/tools/list_changed` on that assistant's streams, or on every stream when an app's own tools change. The streams live in memory only.

Reason: lowering a level already took effect at once, because every call is decided again, but an assistant lists its tools once and so never saw a raised level until it restarted. Restarting an app assistant on every level change would interrupt its conversations and would not help an assistant outside MOS; the protocol already has the message for this, and Hermes acts on it.

Consequences:

- **An assistant that does not hold the stream still sees new tools only when it lists again**, as before.
- **Installing or removing an app does not announce yet**; its tools reach assistants at their next listing.

## 2026-12-16: Every App Container Is Stopped With A 30-Second Grace, Never Killed

Decision: the app agent creates every container with `--stop-timeout 30` and removes a container only after `docker stop`, so each service gets SIGTERM (or its image's own stop signal) and 30 seconds to close its files on every apply, update, uninstall, drive eject and server shutdown. The grace is one platform value, not a manifest field.

Reason: removal used `docker rm -f`, which kills at once, so every re-apply after a platform update cut off each app's database mid-write and left it to crash recovery. A per-package grace would be a manifest contract amendment for a need no package has shown; one generous value serves every app, and an app that ignores the signal costs only those seconds.

Consequences:

- **Stopping or re-applying an app that ignores its stop signal takes up to 30 seconds longer.** It is still killed then.
- **Containers created by an earlier release keep Docker's 10 seconds** until their app is next applied, which the re-apply after this update does.

## 2026-12-16: A Drive Is One Filesystem ID, And Two Devices Sharing One Open Neither

Decision: MOS keeps a drive by its filesystem ID, so Storage and every picker list one entry per ID. When two plugged-in devices share an ID, as a drive and a copy of it do, the device MOS already has open stays the drive; with neither open, MOS opens neither and the entry says to unplug the one it should not use. A loop device whose image file was replaced counts as pulled: its medium is gone, as a pulled USB disk's is when the kernel deletes the device.

Reason: choosing by a rule (larger, newer, first listed) would sometimes open the copy and hand apps the wrong files without a word, while refusing a drive already in use would take files away from running apps for a copy the owner may only be reading.

Consequences:

- **A copy made with a cloning tool is not a second drive.** The owner unplugs one, or gives the copy a new filesystem ID on another computer.
- **The drive drills' replug is honest again:** the stale loop device a pull leaves behind is no longer offered, as a real pull leaves none.

## 2026-12-16: The App Agent Owns The Deadline Of Every Change It Makes

Decision: Suite Manager sets no time limit on an app agent call that changes something (apply, update build, activate and rollback, drive and file operations, snapshots, stop, remove). It waits until the agent answers, or until the agent's socket closes because the agent stopped. Every step the agent takes is bounded on its own side (a build 15 minutes, a base image download 40 minutes, a health wait 15 minutes, any other command 2 minutes unless set), so the agent always answers. Reads the screens wait on (status, storage inventory, container states, a health probe, a share test) keep a 3-minute limit, because there a stuck agent must not freeze a page.

Reason: Suite Manager's limits were guessed sums of the agent's (45 minutes was three 15-minute builds), and no sum holds once the number of services and downloads varies. When Suite Manager hung up first the agent carried on, and the app was left with containers running and its record unapplied. Raising the numbers only moved the edge.

Consequences:

- **A bug that made the agent never answer would leave the operation waiting** instead of failing; the install and update jobs keep showing their step, and restarting the agent fails the call.
- **`APP_AGENT_TIMEOUT` now means a read the agent did not answer**, and the Apps screen says MOS lost touch with its own app service.

## 2026-12-16: Running Means The App Answered Its Health Check Since Its Containers Last Started

Decision: An installed app is Running only when its containers are up and it has answered its package's health check since they last started. Between the two it is Starting. Suite Manager asks the agent for each app's container start time, checks an app once per start in the background, and holds the answers in memory keyed by that start time, so nothing is stored and a restart makes the app prove itself again. A check that answers within a second is waited for, so a healthy app never flickers to Starting.

Reason: The torture test of 2026-12-15 found Actual Budget, Seafile and Navidrome called Running while they could not yet be used. After a reboot Docker starts the containers by itself and MOS never looked further than their state.

Consequences:

- **Running is only as deep as the package's health check.** A package whose health URL answers before the app is usable (seen on 2026-12-15 for Actual Budget, Seafile and Navidrome) is still called Running early; the cure is a deeper health URL in that package, which is a package release.
- **The E2E harness reads the same state**: `appRunning` requires it, and `verify` waits for it before opening an app.

## 2026-12-16: A Connection's Values Are Read From Its Provider On Every Apply, And Removing A Provider Re-Applies Its Consumers

Decision: A connection between two apps is one record: the relationship row (provider, consumer, slot). What the consumer receives through it, the provider's address and the secrets its export names, is never stored with the consumer. The rendered compose carries `${integration.<slot><Variable>}` references, a projection-only namespace like `${ownerEnv.*}`, and every apply resolves them from the provider as it is then. A connection whose provider is gone contributes nothing, so its variables are left out. Uninstalling a provider re-applies each app it fed straight away, and that never fails the uninstall.

Reason: On 2026-12-15 uninstalling ONLYOFFICE left Seafile running against an editor that was gone, and the next start of Seafile failed for good: connecting had copied ONLYOFFICE's address and a path to its JWT file into Seafile's own config rows, and uninstall deleted the file. Those rows were derived state stored as input (rule 10), so every way a provider can disappear (uninstall, a restore without it, a failed install) had to know to clean them up, and none did.

Consequences:

- **A move or a rotated provider secret needs no re-resolve step**: the next apply of the consumer reads the new values.
- **Migration 32 drops the copies** (`source = 'system'`, keys starting `integration`) from every consumer, including those restored from an older backup.
- **The E2E `@full` path uninstalls each provider among its apps**, stops and starts every app it fed, then installs and connects it again.

## 2026-12-15: A Move Closes The Name It Leaves, And A Page On That Name Is Told Before It Goes

Decision: The web server serves the recorded address and the two doors, and nothing else. Moving the suite closes the name it leaves: the host gate refuses it once the new address is recorded, and the web server stops serving it at its next render, which for a domain is the move itself. There is no grace period and no redirect. This holds the same way for every kind of move (domain to domain, domain to Easy Door, an old Easy Door name to the live one); only the doors never close. Because a page on the closing name loses its server partway through the move by design, the server says so up front: the answer to the change, and the status while it runs, carry `closesThisAddress` for the name the request came in on. A page told that hands the owner over to Settings at the new name, and names the door in case the device cannot resolve the new name yet. It never polls the new name across origins and never waits on a timer.

Reason: On 2026-12-15 a move from one domain to another finished, but the page that started it stayed on "Configuring the web server" forever: the old domain stopped answering at TLS, and the page offered the new address only on a 421 it never got. Keeping the old name open would settle the question the wrong way. MOS may no longer hold the old name's DNS, its certificate renewal or its token (a home server's Cloudflare token is replaced by the new zone's), and a kept name with an expiry would be a stored record of something derived, which rule 10 rejects. The doors already are the way back in, so the old name has no work to do.

Consequences:

- **Which names close is decided once, on the server** (`SuiteAddressService.servedHosts`), and the host gate is built from the same set. The page never works it out from URLs.
- **A move that fails puts the old name back.** The agent's rollback restores the old web server, and a page still polling the old name reads the failure there.
- **Sign-in follows the name.** A session belongs to the name it was made on, so the owner signs in once at the new name. The E2E `dns01` step follows the same handover link.

## 2026-12-14: AI Is Capabilities MOS Hands Over, An App Declares Each Side It Takes, And MOS Never Infers Its Kind

Decision: MOS holds generic capabilities an app may take part in: a **model service** (an OpenAI-compatible endpoint with a key and a model), the **tool server** (the gateway at `/ai/mcp`), **sign-in** (OpenID Connect) and an **inbound address** (a route of kind `api`). Each is handed to an app the way the email relay is: a record MOS holds, a binding the owner makes in Settings, and values projected into the app's environment when it starts. MOS is never on the wire, except at the gateway, where it decides each tool call. An app takes a side of a capability by declaring it in its manifest: it reads `${ai.*}` to consume a model, declares `assistant` and reads `${mcp.*}` to consume the suite's tools, declares `exports` of type `mcp-server` to offer tools, declares `oidc` to be signed in, and gives a route `kind: api` to be called. Declarations are independent and additive; MOS never derives what kind of app something is, and one capability's binding never implies another's.

An app that declares `assistant` is an AI assistant in Settings → AI assistants, with a client token MOS mints at install as a machine secret and projects as `${mcp.token}`, and with the default level Off for every source. Its row lives and dies with the app instance.

Reason: the three capabilities MOS already hands over (`${smtp.*}`, `${ai.*}`, `${oidc.*}`) share one pattern, and the gateway was that pattern without its consumer half, so an agent app had to carry the suite's address and a hand-made token as setup fields fixed at install. An attempt to fill the gap by creating an assistant for any app that read a `${ai.toolsToken}` key, when its AI service was switched on, was reverted: it inferred a role from usage, widened two accesses on one switch, bound the assistant's life to an unrelated choice and gave one secret kind a second home. Finishing the pattern needs none of that.

Consequences:

- **`${mcp.*}` is env-only, gated by `minimumMosVersion` 0.25.0, and requires the `assistant` block.** The validator refuses the namespace in a package without the block, and refuses the block in a package without a service reading the namespace. `${mcp.token}` is secret-grade, like `${ai.apiKey}`.
- **An app client is a client.** Kinds, levels, exceptions, pins, the 30 changes an hour, untrusted-data wrapping and the activity log apply to it unchanged. `ai_clients.route` gains `app`; `ai_clients.instance_id` ties the row to the instance; the token hash is derived from the secret in the secret store, which is the token's one home.
- **At Off the app sees nothing.** It authenticates and lists zero tools until the owner raises a level, which asks for the Suite Manager password as for any assistant. A package that adds `assistant` in an update asks consent through a permission, as `exports.mcp` asks through `ai-tools`.
- **Uninstall deletes the row and the secret; stop and disable change nothing.** An update that drops `assistant` removes them too. Rotate token restarts the app. Activity entries outlive the app, as they outlive a removed assistant.
- **Every app container resolves the suite's own names to its host.** Suite Manager derives `hostAliases` on each apply (the suite address, its Easy Door name, and the addresses of the apps this one is connected to) and the app agent, from contract 18, runs each container with `--add-host <name>:host-gateway`, choosing the address itself. Sign-in's back channel, an app calling a connected app's public address, and `${mcp.url}` then work on routers that do not send a request back inside. The aliases are derived, never stored; `extraHosts` stays forbidden in a manifest.
- **Outside tool servers, prompt traffic, inbound keys and vendor-native APIs stay outside MOS.** An agent app reaches a third-party MCP server through its own settings, never through values MOS hands it.
- **Setup fields never hold a binding.** A value the owner may want to change later belongs in Settings and is projected; `${mcp.*}` removes the last reason an agent package had to ask for one at install.

## 2026-12-10: MOS Never Repairs An NTFS Drive Itself; Windows Checks It

Decision: An NTFS drive that needs a check stays open read-only and is never repaired by MOS. **Check drive** and its `ntfsfix --clear-dirty` are gone; the drive's row says, in plain words, to check it on a Windows computer (Properties, Tools, Check) and offers those steps behind **How to fix**. Reading apps keep running and writing apps stay held, as before. This replaces the Check half of 2026-10-18.

Reason: No Linux tool repairs NTFS as `chkdsk` does. In the lab (kernel 6.8, ntfs-3g 2022.10.3), a drive pulled mid-write and then cleared by `ntfsfix` lost files that had already been flushed in 3 of 4 runs, and the kernel driver and ntfs-3g disagreed on what the volume held. Clearing the flag made a damaged volume look healthy and then let apps write to it. A drive that needs a check is rare, and a read-only drive loses nothing.

Consequences:

- **The same message covers Windows fast startup**, which leaves a volume in the same state.
- **The lab E2E `drive-check` step stands in for the Windows trip**: it pulls the image, clears the flag on it outside MOS, and plugs it back in.
- **Check may return** only with a tool proven in the lab to keep saved files after a cut.

## 2026-12-10: NTFS Drives Open Through ntfs-3g, Which Keeps No Linux Owners On The Drive

Decision: NTFS drives are mounted with `ntfs-3g` (`big_writes,windows_names,usermapping=/dev/null/none,norecover` plus the ownerless options), not the kernel's `ntfs3`. ntfs-3g is a process, so the app agent starts it as a transient systemd mount unit (`systemd-mount`) that outlives the agent and the attach unit. Only when ntfs-3g refuses a drive is it shown through `ntfs3`, read-only, as a drive that needs a check on Windows. This reverses the driver choice of 2026-10-18; its read-only state and Eject rules stay.

Reason: ntfs3 stores Linux owners and modes on the drive (`$LXUID`, `$LXGID`, `$LXMOD`) for anything it creates or changes, and reads them back in place of the mount options, so a folder MOS made stayed `root:mos-agent 0770` and no writer could write (issue #378, kernel 6.8). ntfs-3g stores nothing and shows every file with the mount options. In the lab (kernel 6.8.0-151, ntfs-3g 2022.10.3) it also kept every saved file across four cuts mid-write, where ntfs3-written drives lost files. It is slower on fast media (143 against 336 MB/s for a large write, about 1 ms against 0.2 ms per small file on a loop image); on a real USB hard disk the disk itself was slower than either (34 MB/s and 1.95 ms per file natively).

Consequences:

- **ntfs-3g never marks a drive dirty**, so Windows does not ask for a check after a pull. A drive Windows left hibernated, or with fast startup on, ntfs-3g opens read-only by itself, and MOS shows it as needing a check.
- **MOS keeps its own "opened" note instead**: the boot id in the drive's `storage.json` record, set when it opens a drive read-write and cleared by Eject. A drive that comes back with this boot's note opens as normal and its row says it was removed while in use, until it is ejected; a server restart unmounts cleanly, so an older boot's note says nothing.
- **`norecover` keeps a drive Windows did not close properly read-only.** ntfs-3g's default resets such a drive's journal and opens it read-write, throwing away what the journal still had to apply; with `norecover` it refuses, and the drive opens through `ntfs3` read-only as needing a check.
- **`windows_names` refuses names Windows cannot open** (`:`, `?`, a trailing dot), so an app gets an error instead of a file Windows cannot read. `usermapping` stops a planted `.NTFS-3G/UserMapping` file switching the drive to per-file owners.
- **Folders made under 0.23 to 0.24 need no migration**: ntfs-3g ignores what ntfs3 stored, and a rollback to ntfs3 reads ntfs-3g's files with the mount options.
- **The files screen accepts `fuseblk`** as a writable drive.

## 2026-12-01: An App May Write To Its Own Folder, And Every Drive Shows One Owner

Decision: A `storage` folder carries an `access` of `read` (the default) or `write`, and may carry `additionalMounts`, the same folder in more services of the package, each with its own path and access (manifest additions, MOS 0.25.0, enforced as the minimum). A `write` mount is bound read-write; every other mount stays a read-only bind. App-folder storage is ownerless: exFAT, NTFS, FAT32 and SMB are mounted as user and group 61000, the files identity (`FILES_ID`), folders `0775` and files `0664` (`uid=61000,gid=61000,fmask=0113,dmask=0002`, FAT32 adding `quiet`; SMB `forceuid,forcegid,file_mode=0664,dir_mode=0775,nounix`). Every service with a `write` mount runs as `--user 61000:61000`, whatever its image names, and the app agent creates it with `docker create`, gives its named volumes to 61000 when their top is not already, and only then starts it. An app with a `write` folder is held while its drive can only be read: the attach stops it instead of restarting it, an apply refuses to start it, its address shows the paused page, and the next attach that opens the drive read-write starts it. Packages from added sources may declare `storage`, written folders included.

Reason: These filesystems keep no Linux owner per file, so "this app may write here" can only be said at mount time. An earlier draft gave writers a group (`--group-add`) on a root-owned mount; it failed in #378, because a writer that is not the owner cannot `chmod`, set times or copy with metadata, which ordinary tools and apps do. One identity that owns every file, and that every writer runs as, makes all of that work without root, and owner files copied on from another computer look the same as app files. Each container still sees only its own bind-mounted folders, so a writer reaches no other app's folder, and the read-only bind keeps a reader read-only whatever the mode bits say.

Consequences:

- **The managed update opens every drive and share again** when an older MOS opened it with other options or another driver, restarting the apps on it, so nothing waits for an eject or a restart.
- **The held state is the one the 2026-10-18 entry promised.** Nothing is held for a full drive: stopping the app frees no space, and the app is told by the write that failed.
- **Files an app writes are the owner's,** like everything under `MOS-files`: not backed up, left on the drive after uninstall, and browsed, moved and deleted in Files with the usual confirmation.
- **A package that makes a folder written, for any of its services, asks for more access** (`folder-write:<name>`), so the update asks the owner first.
- **`chmod` changes nothing and `chown` to another owner may fail** on these folders; a package must not need them, and drops `PUID`/`PGID`-style settings.
- **An image that must start as root to work does not suit a written folder.** The s6-overlay images tried run as 61000 unchanged. Dropping capabilities and `no-new-privileges` for writers is later work.

## 2026-11-30: An App Reaches The Owner's AI Service Itself, Through Values MOS Hands It

Decision: "AI in your apps" gives an app the address, key and model of an OpenAI-compatible service the owner added once in Settings. A package reads them through the `${ai.*}` manifest namespace, which resolves only in a service's environment and only for an app the owner switched on; for any other app, and for a value MOS does not have, the variable is left out. MOS hands the address to the app and never proxies its traffic. Turning an app on or off re-renders its environment and restarts it.

Reason: Apps with AI features already speak the OpenAI API and only need to be told where it is. A proxy would put MOS in the path of every prompt and answer, which is traffic it has no reason to see, and would make Suite Manager a dependency of the app at runtime.

Consequences:

- **The key is a secret file** in Suite Manager's state, like any other machine secret, and rides in backups with it.
- **`${ai.*}` is env-only and gated by `minimumMosVersion` 0.24.0**, like any new namespace; the validator refuses it anywhere but a service's environment.
- **What the app sends goes straight from the app to the service.** MOS itself calls the service only from Settings, to list models and test it, and records how the last test went.
- **A switch is a restart**, so turning AI on for an app interrupts it briefly; nothing changes for an app that is off.

## 2026-11-29: A Package Says What It Stops Holding, And The Check Runs Before Signing

Decision: An app update must carry forward, or name as retired, everything MOS holds for the installed version: the stored value of each setup field and each named volume. A version that drops one lists it under the optional `update.retired` (added to the manifest contract in 0.24.0), one item per entry with a sentence for the owner. `npm run apps:version:check` compares every changed official package with the published catalog and refuses a drop with no entry, so the author hears it before the catalog is signed. On a server, a drop from a MOS-reviewed package is applied and described; a drop with no entry from any other source asks the owner to agree first. `update.breakingChanges` is ignored.

Whether an update breaks something is three questions with three different knowers:

| Question | Who knows | Where it is checked |
| --- | --- | --- |
| Is this server ready? | MOS (`minimumMosVersion`, app agent contract, host requirements) | On the server, which refuses; the owner can fix it |
| What happens to what MOS holds for the app? | MOS sees the drop; only the author knows whether it is still needed | Before signing, from `update.retired` |
| Does the app still open its own data? | Only the author, and only a test proves it | The `@upgrade` E2E path; on the server, backup, health check and automatic rollback |

Reason: The earlier rule guessed "breaking" from the manifest's shape and ran only on the owner's server, where nobody can fix a package. It refused six packages that dropped a password used once at first start, and the declaration that opened the gate named an area rather than an item, was lost on a jump across versions, and changed nothing about what MOS did.

Consequences:

- **An entry lives for one version.** Once the release that dropped the item is published, the check refuses the entry in the next version of that package, so a manifest never carries history.
- **A jump across versions rests on the signature.** Every step in the official catalog passed the check before it was signed, so a server does not need the entry to still be there; an owner who skips the version that carried it reads MOS's own sentence without the author's.
- **MOS deletes the stored value of a dropped setup field** once the update has applied, and leaves a dropped volume on the server, where uninstalling the app does not remove it.
- **A field cannot keep its id and change `secret` or `type`.** MOS stores a value by both, so the check and the server both refuse it; the new shape takes a new id and the old one is retired.
- **Nothing on a server can see an app that starts healthy with empty data.** A moved mount path or a changed data format is caught only by `@upgrade`, which installs the last release, uses each app, updates the platform and every app, and runs each app's own check that its data survived.
- **This amends a locked field's meaning without a new generation.** No published package declared `update.breakingChanges`, and ignoring it can only make a package that relied on it ask the owner where it used to pass.

## 2026-11-28: An Owner's App Password Travels Once, On A Command's Stdin, And An App Opens Only Once It Has Its Owner

Decision: MOS never stores an owner's app password. A package that lets MOS create its first administrator declares an `account` block: a service and a fixed command it ships. When the app is healthy, the app agent reads that block from the verified snapshot, runs the command in the running container, and writes `{username, email, password}` to its stdin; the password lives in the install job's memory and nowhere else. Until the command has succeeded, the app's address serves a "being set up" page in place of the app, so nobody else can claim an unclaimed app. The same command, run again, is the retry after a failed install and **Set a new password**. A second pair of commands under the AI tools export, `auth.token`, issues and revokes the token MOS's AI gateway uses, so switching AI tools on asks for nothing.

Every secret is one of four kinds, each with one home:

| Kind | Made by | MOS keeps it? | Home |
| --- | --- | --- | --- |
| Owner password | A person | Never | The app's own user table, hashed |
| Machine secret | MOS, at install | Yes | MOS's secret store and the container environment |
| Issued key | The app | Where its user lives | The app's volume (the package's own key) or MOS's secret store (the AI token) |
| Entrusted credential | The owner, for an outside service | Yes | MOS's secret store, passed to the apps that use it |

MOS may change an app in four ways only: a setting declared at start; a command the package ships, run by the agent in the container; an API call with a key the app issued; and an API call with a password the owner typed, used once. MOS's own code uses the first two; the last two appear only inside a package's command. Driving an app's web pages like a person is never allowed. The verbs are a closed list: set the account, issue an AI token, revoke an AI token. A package implements a verb or declares it cannot (`"reset": false`); a new verb is a platform decision.

Widening access asks for the Suite Manager password and narrowing it never does: setting a new app password and adding an AI assistant ask for it; switching AI tools off, stopping and uninstalling stay one click.

Reason: The password used to travel on a permanent channel, a secret file, then the container environment and Docker's stored config, and getting it back out cost a second start of every app plus a "start privately" routine in each seeded package. The holding page replaces those routines with one rule, and the command is the one moment an administrator session exists, so it also mints whatever key the package needs for every later start.

Consequences:

- **An app with no marker is claimed.** `app_instances.awaiting_account_since` is set at install for a package with an `account` block and cleared by a successful claim, so every app installed before this has no marker and is never held. Every apply, update activation and rollback of a waiting app renders the held page, and the agent keeps the open routes beside the snapshot (`open-routes.caddy`, root-only) for the claim to put in place without a restart.
- **A refused or interrupted claim leaves the app installed, healthy and held.** Nothing is rolled back or rebuilt; the app's page asks for the sign-in again. The sign-in name is the stored setup value and does not change on a retry.
- **The command is the package's own.** The request never carries a command or a service; the agent takes both from the snapshot it verified against the digest, masks the password by value in everything it returns, and allows two minutes.
- **Some apps cannot reset.** Navidrome and Stirling PDF change a password only inside a signed-in session, so their packages declare `"reset": false` and offer no **Set a new password**; run again, their commands only check that the same password still works.
- **`forgetAfterStart` is gone.** It was documented for 0.24.0 and removed before a stable release; an old manifest that declares it has the field ignored.
- **Core dumps are off** for Suite Manager and the app agent, which hold the password in memory during a claim, once the managed update has applied. Fresh installs get it at their first managed update, because the installer's rendered output is locked to a recorded cloud walkthrough.
- **Machine secrets do not change.** Generated database passwords and signing keys stay in the container environment.

## 2026-10-25: A Server Off The Stable Track Counts Its Own Branch's Packages As Compatible

Decision: A server whose catalog ref is not `main`, such as staging or a lab branch, counts an official package from that ref, or from its own checkout, as meeting `minimumMosVersion`. A stable server and every third-party source stay strict.

Reason: Staging carries the next release's code under the current version number, so a package raised to the next release's minimum was refused on exactly the servers built to test it, and app updates had to wait for a release.

Consequences:

- **A staging server is not protected by the version check.** A package that really needs code staging lacks fails when it installs rather than being refused.

## 2026-10-25: Stale Claims And Site Accessibility Are Gating Checks, And Site Links Are Reported

Decision: `npm run docs:claims` and the site's accessibility run are entries in `scripts/checks.cjs`, so they gate every push, CI and the release. The site's link check runs in CI and reports to the job summary without gating.

Reason: The July 2026 audit found claims outliving their facts. Gating on links blocked every merge for three days while finding one real broken link, because the check reaches about 110 hosts MOS does not run.

Consequences:

- **A broken link fails nothing.** It shows only in the CI job summary, so someone has to read it there.

## 2026-11-11: A Shared Folder On The Network Is A Drive, Reached Over SMB 3

Decision: A shared folder on a NAS or another computer is a third kind of storage beside drives and buckets, and above `system-agents/apps/shares.cjs` it is a drive. The app agent owns it: it writes the share's record (`shares` in `storage.json`, password included, root-only like bucket keys), mounts it with `mount.cifs` at `/media/mos-storage/<share-id>` with the same readable-by-any-container permissions an exFAT drive gets, and lists it in the drive inventory with `kind: 'share'`. App folders, backup archives, Browse files, Eject (shown as Disconnect), Use it again, paused app pages and the storage picker all take it through the drive paths, and every capability a drive has, a share has. SMB 3 is the only protocol: NFS was declined, because it authenticates hosts rather than users and so cannot keep one platform's folder from another.

Reason: The owner's storage should be wherever they keep things, and a NAS with one isolated folder and one user per platform is the common home setup. Treating it as a new consumer-facing type would have meant teaching backups, app folders and the file browser a fourth thing; giving it a drive's shape below the inventory meant none of them changed.

Consequences:

- **A share has no plug-in event, so the app agent reconnects.** Once a minute it opens every share that should be open and is answering, then restarts the containers reading it, so a NAS that was off at boot comes back by itself. A refusal retrying cannot fix (wrong password, no such folder, SMB older than 3) is not retried until the owner acts, because a NAS can lock an account that keeps failing.
- **A NAS that went away must never stall MOS.** Every look into a share is preceded by a two-second probe of port 445; one that does not answer is `unreachable`, its mount path is withheld, and nothing reads its free space, folders or archives. The mount is `soft` with a ten-second echo, so an app reading it gets errors rather than hanging.
- **The password never appears in argv.** It reaches `mount.cifs` through a root-only `credentials=` file that exists only for the mount; the inventory and Suite Manager carry the address and username, never the password.
- **How an open share is reached is not changed in place.** Edit connection is offered once it is disconnected or not answering, so editing never has to stop and restart apps inside one request.
- **What protects the copy is the NAS.** MOS can delete what it wrote to a share, as with a bucket; snapshots on the NAS are what an attacker on the server cannot undo, and the form and the Keeping copies guide say so.
- `cifs-utils` is a host tool the reconciler installs, beside `ntfs-3g` and `exfatprogs`.

## 2026-10-24: Backups Look In Every Place, And Only The Default Backup Destination Is Chosen

Decision: There is no backup destination any more. Storage lists places, every connected drive in a format that holds backups and every bucket connection, and the backup agent treats them alike: it looks for archives in all of them and sorts what it finds into this server's and other servers'. **Back up now** picks any place; the first backup there creates this server's archive beside whatever other servers keep. The one stored choice is the **default backup destination** (`primary-destination.json`), set from the schedule or with a backup taken by hand, and used by scheduled backups and the backup before a MOS update; when it is not connected they wait and say so. A bucket holds any number of archives as a drive does, at `MOS-backups/archive-<8 hex>/repository`. Because a bucket has no folders to list and MOS speaks no S3 itself, each bucket keeps a catalog beside them, `MOS-backups/catalog`: a restic repository with a published password, holding one tagged snapshot per archive that names the server which made it, written before the archive's repository, as a drive's descriptor is. The archive 0.22 left at `MOS-backups/repository` is read where it lies, as the archive named `repository`. Storage adds and manages places; Backups never sets storage up.

Reason: Three answers to "is this a backup place" (the storage claim, the backup agent's destination list, the storage page's facts) disagreed for a bucket holding another server's backups, so connecting one from Backups listed its archive and still said there were no backups, and picking it again did nothing. Buckets were searched only once claimed while drives were searched on sight, and a bucket could hold one archive while a drive held many. Treating every place the same, and asking the owner only where backups go by default, removes the claim and every place it could disagree.

Consequences:

- **Storage no longer remembers a drive for backups.** The `backups` claim is gone from drive and bucket records; a drive with this server's backups that is unplugged leaves Storage and Backups, and the scheduler names the default destination it is waiting for from its own record.
- **A catalog's password is public by design.** It holds archive names, host names and install ids, the same facts a drive's plaintext descriptor shows; the archives themselves stay under each server's recovery key.
- **Restoring another server's archive adopts its key**, and with no default backup destination set makes that archive's place the default.
- **A bucket's catalog is cached like its archives' indexes**, so another server's new archive appears within one index interval.

## 2026-10-23: Every Easy Door Name Carries An Install Id

Decision: The Easy Door label is the LAN address followed by a six-letter install id, `<address>-<id>`: `home.1-100-kqmzrt.local.myownsuite.org` for 192.168.1.100, `home.10-0-0-5-kqmzrt.local.myownsuite.org` for 10.0.0.5. 192.168.c.d is written as `c-d` and the other two RFC1918 ranges keep all four numbers, so the count of numbers tells the forms apart and there is one spelling per address. The id is drawn once from a CSPRNG out of the 23 lowercase letters without i, l and o, so it can never be read as an octet. `shared/easy-door.cjs` owns the shape and the id; the nameserver and the responder spell the same label out in RE2 and a unit test runs the Corefile's own templates against names the module makes. The nameserver still decodes the address from the name and ignores the id, so the zone stays stateless and the RFC1918 rule is unchanged. The id lives in `/var/lib/mos-easy-door/id`: outside the vault, because the console banner names the door on a machine still waiting for its password, and world-readable, because Suite Manager is not root. Root processes create it the first time they need a name (on a fresh install the banner is first), Suite Manager only reads it, and the image bake removes it with the SSH host keys. It is backed up and restored, and a backup without one leaves the machine's own id in place.

Reason: Let's Encrypt declined the rate-limit adjustment for `myownsuite.org` on 2026-10-22 until two MOS users on the same LAN address stop receiving certificates for the same names, and they were right on the merits. The duplicate-certificate limit, five a week for an identical set of names, cannot be raised by anyone, so with shared names the sixth box on `192.168.1.100` in a week got no certificate at all, and the lab hit it by reinstalling on one address. Plex solved the same problem the same way (`<ip>.<hash>.plex.direct`). The id is a distinctness id and not a credential: it proves nothing, nothing authenticates with it, and anyone may resolve any id. It is carried by backups because the name is what every phone and sync client is bound to: a suite restored onto a replacement machine can take its old name back with one Move, and every device works again.

Consequences:

- **A suite moves onto its new name by the owner's hand.** A changed id is drift like a DHCP move (2026-09-20): the suite stays published where it is, both names stay admitted and both wildcards stay rendered, and Settings offers the Move. That covers a 0.22 server after its update and a restore that brought back another id, so neither changes the address the owner is standing on.
- **Names without an id stay answered until 1.0** (roadmap **H12**). Released 0.22 servers depend on the live nameserver and responder for their door and their renewals. The nameserver answers both shapes, the responder accepts both and keeps eight tokens per name because the old names are shared; at 1.0 both drop the old shape and the cap falls to two.
- **The id is public.** Certificate Transparency logs now show one entry per install where they showed one per private address, so anyone can count MOS installs and follow one install's renewals and DHCP moves. It is not linkable to a person or a public address.
- **No one can work the name out from the address any more.** The console banner, Suite Manager and `home.mos.home` are how an owner finds it.
- **B2** makes the fifty-per-week budget per install rather than per LAN address.

## 2026-10-22: A 0.22 Server Carries Its Backups, Drives And Storage Online Over By Itself

Decision: The one compatibility bridge before alpha. A server updating from 0.22 keeps its backups, its backup drives and its storage online with nothing to do: the backup agent's `carry-over.cjs` adopts what 0.22 left behind on sight, idempotently, and nothing else in the codebase knows the old shapes. At start it folds `object-destinations.json` into the storage record and deletes the old file, and rewrites `primary-destination.json` if a drive was named by something other than its filesystem id. On every survey, for a drive that is mounted writable, it moves a root `MOS-backups/repository`, `restore-points` and `MOS-REPOSITORY.json` into a new `archive-<8 hex>/` folder, finishing a move a power cut interrupted, and keeps the last backup date of a drive still listed in `known-drives.json`, dropping the entry once the drive is seen; a drive in a drawer waits in the file until it appears. (Drive and bucket claims were dropped 2026-10-24.)

Reason: The updater checks the target release out directly, so a server can go from 0.22 to any later version in one step; a migration tied to one release would never run for it, and a one-off script at update time cannot see a drive in a drawer. The alternative was a changelog guide asking owners to plug the drive into another computer and make a folder with a hex name, which is not a step MOS asks of anyone.

Consequences:

- **This is scoped and dated.** It serves exactly the records 0.22 shipped (`known-drives.json`, `object-destinations.json`, `primary-destination.json`, the single-store layout). `storage-drives.json` and app drives never shipped before 0.23 and are not bridged. The module is deleted at 1.0, or earlier when no 0.22 server remains; the rule that no other compatibility code exists before alpha stands.
- **The old layout is a fact until it is moved.** A drive that is read-only or not open keeps its root `repository` unlisted until a writable mount lets the move happen; the first survey after that lists the archive as this server's own under the drive the schedule still points at.

## 2026-10-20: A Drive Holds Archives, One Per Server, And Storage Alone Owns Drives

Decision: Backups are kept as **archives**: one restic repository per server under a drive's `MOS-backups/archive-<8 hex>/`, with its restore points and a descriptor naming the server that created it. A drive can carry this server's archive beside archives other servers made, so a drive with an old server's backups on it is still a place this server backs up to. A **destination** is a drive or bucket claimed for backups. The backup agent picks this server's archive there: the one its key opens, the one with the newest restore point if a takeover left two, or a new one created by the first backup. It states, per archive, whose key opens it (`own`, `borrowed` with a key entered for another server, or `locked`), whether it is this server's, and which server wrote it. Suite Manager and the screen show those facts and work nothing out themselves. Unlocking, keys, forgetting a borrowed key and erasing all name one archive, and erasing removes that archive's folder only. A bucket connection still holds one archive at `MOS-backups/repository`. Superseded 2026-10-24: there is no destination, and a bucket holds archives side by side (*Backups Look In Every Place, And Only The Default Backup Destination Is Chosen*).

The storage module alone owns drives. Only the app agent and its plug-in unit write drive claims in `storage.json`: `apps`, `backups`, and `keepOpen` for a drive opened just to browse it. Releasing a drive's last claim keeps it open rather than forgetting it, and an unplugged drive is forgotten only when the owner asks. The backup agent reads drives from the app agent's inventory, never walks `lsblk` and never writes `storage.json` drives. Its own record of drives is `last-backups.json`: when each destination last received a backup. Bucket records in `storage.json` are the backup agent's to write, since it holds their keys, except the owner's name: the storage module writes that for every entry, drive or bucket, through rename.

Reason: A drive held one store that belonged to whichever server's key made it. A drive with an old server's backups could then not take this server's, and the screen had to guess ownership from a destination flag (`foreignStore`) and a borrowed key. Both agents also wrote drive records, so a drive MOS kept for backups could be remembered by one agent and forgotten by the other. Naming the archive as the thing a key opens, and the container as the thing storage owns, let each fact live in one place.

Consequences:

- **Restoring another server's archive takes it over.** The restore adopts its key and claims its drive or bucket for backups through the storage module, so the place keeps being backed up without a second step. Since 2026-10-24 there is no claim; the place becomes the default backup destination when none is set.
- **Another server's restore points are read-only.** They can be checked and restored from, but the agent refuses a note or a deletion in an archive it only borrows a key for.
- **Stores in the old single-store layout (`MOS-backups/repository` at a drive's root) are no longer listed.** There is no compatibility reader before alpha, so lab drives carrying one are wiped. The tar bundles that came before restic are no longer read either. Superseded 2026-10-22 for the single-store layout only: the backup agent moves it into an archive folder on sight (*A 0.22 Server Carries Its Backups, Drives And Storage Online Over By Itself*); tar bundles stay unread.
- **The primary destination names its drive or bucket**, never a repository, so the schedule and the update checkpoint follow the container while this server's archive on it is chosen per backup.
- **A destination speaks the storage module's words.** The backup agent passes a drive's `state` and `reason` through exactly as the storage module states them and adds no wording of its own; when the app agent cannot be reached, the destinations this server last backed up to are listed with state `unreachable`, never as not connected.
- **An archive's descriptor is written atomically, and an undescribed repository is probed, never built beside.** An archive is listed by its folder name plus a readable descriptor or a repository, with `descriptor: null` a stated fact; health answers `empty` only when no repository exists, so a torn descriptor never starts a second archive, and a repository the key does not open is `locked` and refuses a backup with the reason.

## 2026-10-20: Files On A Drive Are Managed By MOS Itself, And The App Agent Stays The Only Writer

Decision: The owner's own files on a drive are browsed, downloaded, added, renamed, moved within the drive and deleted from a MOS screen (Settings → Storage → **Browse files**), built in Suite Manager and the app agent rather than adopted. Suite Manager reads a drive itself, since its mounts are world-readable, and streams downloads from it; every change goes through the app agent, which proves the drive is the mount before it writes. Both resolve every path through one shared module, `shared/drive-files.cjs`: no `..`, no absolute path, each step present under exactly that name, no link or junction at any depth, the same filesystem throughout. The screen shows the whole drive, but MOS changes only what is inside its `MOS-files` folder: everything else on the drive is listed to look at and download, `MOS-backups` opens only in Backups, and the folders Windows and macOS keep at a drive's top are not listed. Uploads are hand-written: the browser sends a file as sequential 16 MiB chunks, Suite Manager stages each one in its state folder, and the agent appends it to a partial on the drive and confirms the offset, so resume is asking where the drive has the file.

Reason: The original Filebrowser is archived with unfixed critical advisories, and the vetted successors (copyparty, FileBrowser Quantum) would each be a container that writes to every app's folders on every drive, a trust class only Suite Manager and the agents hold, while their own containment of links is not security-grade, so the path-safety work was MOS's either way. Owning the screen keeps it branded, calm, and within the drive states, live inventory and honesty copy the storage module already has.

Consequences:

- **The 60-second proxy cut cannot reach an upload.** Each chunk is one short request that finishes in seconds, so Caddy's cut on a silent upstream after a request body never applies, however big the file; no per-route timeout override exists and none should be added.
- **What MOS has not confirmed is not on the drive.** The agent trims a partial back to the last offset Suite Manager recorded before an upload resumes, so a write cut by a pulled cable is never kept half-done. Partials live in `MOS-files/.mos-uploads` and go after a day untouched; a finished upload is renamed into place.
- **Delete answers at once.** Deleted entries are renamed into `MOS-files/.mos-deleting` and erased behind the answer; the agent finishes any erase a restart interrupted. Deleting is permanent, and the dialog asks the owner to acknowledge that these are the only copies.
- **The app folder tree stays put while an app reads it.** `apps`, each app's folder and the folders an app on the drive mounts cannot be renamed, moved or deleted, and nothing is added beside them. The one exception: the folder of an app that does not read the drive may be deleted whole, never renamed or moved. In the apps folder such a folder is listed last, greyed like files MOS does not manage, with a pill saying the app is not installed or uses another drive.
- **Any plugged-in drive is opened on sight, and can be browsed.** A drive in a format MOS reads is mounted the moment it appears, by the same plug-in unit that reattaches claimed drives, so Storage says what it holds and Backups lists the archives other servers left on it before the owner picks it for anything. Opening on sight claims nothing: an unplugged drive simply leaves the list. The first look at its files (`POST /v1/storage/open`) is what remembers it, so it is listed while away and opens again when plugged back in.
- **Moving between drives is a later slice.** Within a drive a move is one rename; across drives it is a copy job the agent does not have yet (roadmap **L11**, GitHub #336). Previews, search, zip downloads, folder uploads and sharing are out of scope, and copyparty stays the vetted fallback if they ever become real owner demand (`.local-tools/research/2026-10-19-copyparty-fallback.md`).

## 2026-10-19: One Storage Module Owns Every Drive And Bucket, And Consumers Choose By What Storage Can Do

Decision: Every place MOS can keep files is one entry in the storage module: the system drive, each drive plugged in, and each bucket the owner connects. A drive's identity is its filesystem UUID and a bucket's is its connection record, so both survive renames, unplugs and restarts. The module's record, `/var/lib/mos/storage.json` (`system-agents/lib/storage-registry.cjs`), holds per identity the owner's name for it, what claims it (an app's folder set, backups) and, for a bucket, how to reach it. Suite Manager merges the app agent's live drive facts with the backup agent's repository facts into one list (`GET /storage`), and that list serves Settings → Storage, the start page, and the one picker used for an app's files and for backup destinations. Each entry carries capabilities, `holdsAppFolders`, `holdsBackups`, `ejectable`, `checkable` and `renamable`, and every consumer filters by them, never by kind: a bucket holds backups but not app files yet, and a picker shows it with that reason rather than hiding it.

Reason: Apps and backups each kept a registry of their own for the same drives, so a drive appeared twice, was mounted by two agents at two paths, and an owner set storage up inside the Backups screen. One inventory gives one name, one state and one place to set storage up, and the capability model is the door for later kinds, such as app folders in a bucket, without consumers learning a new type.

Consequences:

- **The backup agent keeps every repository mechanic and gives up storage identity and setup.** restic init, snapshots, keys, the recovery kit, scheduling and retention stay in it. The bucket connection record is the storage module's, still root-only, machine-local and never in a backup, read by the backup agent to build the repository string. Connecting a bucket creates no repository and makes nothing a destination.
- **A destination is a claim on storage.** Superseded 2026-10-24: there are no destinations, only places and a default backup destination. Backups → Add destination records `backups` on a drive or bucket; the first backup creates the repository as before. A drive that already carries `MOS-backups` is listed without a claim. The storage module mounts every drive it keeps something on, backups included, at `/media/mos-storage/<uuid>` and again on every plug-in; the backup agent no longer mounts drives itself. Superseded 2026-10-20: every drive in a format MOS reads is opened on sight, claimed or not (*Files On A Drive Are Managed By MOS Itself*, "Any plugged-in drive is opened on sight").
- **A backup store belongs to the server whose key made it.** MOS reads and restores from another server's store but never backs up into it, since this server's recovery key would not replace that key. A store becomes this server's own only through a restore that adopts its key. Superseded on 2026-10-20: a drive now holds one archive per server, and this server backs up into its own beside the others (*A Drive Holds Archives, One Per Server, And Storage Alone Owns Drives*).
- **Formats decide capabilities.** exFAT, NTFS and FAT32 hold app folders and backups; ext4 holds backups only, because app folders must open on any computer; anything else is named in Settings → Storage and never offered.
- **Names are MOS-side.** Renaming changes what MOS calls a drive, never the drive's own label, which other computers keep showing.
- **The install stick is recognised, never guessed.** Only a USB or removable disk with an EFI partition carrying the image's own `mos-image.json` is the stick, whatever on it is already mounted; formatting it into one exFAT drive needs the owner's confirmation and is refused for any other disk. No installer guard changed.
- **Per-folder location stays**: the picker places a whole app on one drive, but each folder still records where it lives.
- **A paused app says why at its own address.** The app agent writes one page per address of an app whose drive is ejected, away or unopenable into `/etc/caddy/mos-status/apps/`, and removes it when the drive is back; every site's `handle_errors`, app routes included, serves that page before the general status page. Caddy serves it only when the app does not answer, so it can never hide a running app.
- **Storage views are pushed changes.** `GET /storage/events` is a server-sent event stream fed by one shared poll of the app agent that runs only while a page listens, so an unplug shows without a reload.

## 2026-10-18: A Drive That Was Not Ejected Opens Read-Only, And MOS Never Forces It

Decision: When ntfs3 refuses to open an NTFS drive read-write because it was unplugged or lost power while mounted (a dirty volume, or a journal that needs replaying), the app agent mounts it read-only and restarts its apps on it, and the drive shows as needing a check, which only Windows does (2026-12-10 removed MOS's own **Check drive**). ntfs3's `force` option is never used. **Eject** stops the drive's apps and unmounts every mount of it without `--lazy`, so the volume is closed clean before "safe to unplug" is said; replugging returns through the udev attach unit, which starts them again. An owner sees one of five states per drive: working, needs a check (read-only), could not be opened (with the reason), not connected, and ejected.

Reason: A pulled cable and a power cut are the ordinary ways a home server's drive goes away, and both leave NTFS dirty, after which ntfs3 opens it only read-only. Refusing it outright stranded every file until the owner carried the drive to a Windows machine; read-only keeps every reader app whole, while writing to a dirty volume without a check is exactly how it gets corrupted.

Consequences:

- **MOS flushes a drive after it makes folders on it.** ntfs3 marks a volume dirty at the first write after it was mounted or flushed, and clean again on a flush, so a drive only ever read since then is clean when unplugged. Without the flush, the folders an install made were enough to leave a pulled drive needing a check, which is what stranded the files in the first real-world case.
- **exFAT and FAT32 have no check state.** Linux and Windows both open them after an unclean unplug, so they stay read-write, and MOS runs no automatic repair on a filesystem without a journal, where a wrong guess loses files.
- **Writer apps will be held, not started, on a read-only drive.** Every folder is mounted read-only into its app today, so nothing is held yet. The first package that writes to its folders adds the manifest notion of a written folder, and an app with one stays stopped with the reason while its drive needs a check; readers keep running.
- **A drive is remembered after its last app is uninstalled**, so it is mounted again after a restart and the folders left on it stay listed. The storage record (`storage.json`, see 2026-10-19) has several writers, the agents and the attach unit, and every write takes a lock file beside it.
- **`ntfs-3g` is a host package** on both install paths; mounting stays on the kernel driver.

## 2026-10-17: An App's Own Folders Live On A Drive The Owner Picks, And MOS Is The Only One Who Places Them

Decision: A package may declare `storage` folders (manifest field, MOS 0.23.0, enforced as the minimum). The owner picks one drive formatted as exFAT, NTFS or FAT32 that is not the system disk, at install when the app requires one and otherwise later in the app's settings, so install never asks a question most owners do not need; MOS creates `MOS-files/apps/<package>/<folder>` on it and mounts each folder read-only into the named service. These are the only host folders a container ever reaches, and the app agent builds every one of them itself from a drive id and a folder name: a package names neither a host path nor a drive. Suite Manager records one row per folder (`app_instance_folders`: folder, location kind, drive id) and projects them into the runtime request (app agent contract 13). The app agent mounts drives by filesystem UUID at `/media/mos-storage/<uuid>` with permission options set at mount time, and a udev rule plus `mos-storage-attach@.service` mounts a claimed drive again whenever it appears and restarts the containers reading it. Making the app use its folders, such as creating its library, is the package's job through the app's own API at start, never a MOS call into an app.

Reason: Getting a third-party app to see an owner's files fails on every other platform at the same two points, container permissions and host-versus-container paths, and MOS owns both the drive and the package, so it can remove both. Shared library folders across apps were declined (see the roadmap's Decided list): one app's folders are its own, and moving files between apps is the owner's act. A filesystem without Unix permissions is the one place MOS can guarantee every container reads every file without ever running chown or chmod, and it is also the filesystem that opens on the owner's laptop, which is the slice's only way in.

Consequences:

- **App folders are not app data.** They are never Docker volumes, so backups, restores, the 256 GiB cap and uninstall's volume removal do not touch them; uninstall only releases the drive. The owner is told in Settings → Storage and in the storage picker that these files are not backed up.
- **A missing drive stops the app instead of emptying it.** Binds use `--mount`, which refuses a missing source, and folders are created only after `findmnt` proves the drive is the mount, so nothing is ever written onto the system disk in a drive's place. An apply prepares folders before stopping the running app, so a drive that is away fails the apply and leaves the app as it was.
- **Location is a per-folder fact**, so a folder can later move to the MOS disk, to another drive, or onto an encrypted filesystem of its own without reshaping the data model; nothing assumes the drive is exFAT except the slice-1 rule of which drives may be picked.
- **The backup agent recognises the claim.** A drive that holds both backups and app folders is one destination, marked as also holding app files; the storage picker says when a drive also holds backups, and warns when a library would be backed up onto its own drive.
- **Packages from added sources may not declare `storage`** in this slice; the constrained-capability list refuses it. Superseded 2026-12-01: they may (*An App May Write To Its Own Folder*).
- **Storage folders are additive across package versions** (decided 2026-10-18). A version may add folders but never drop or rename one its published predecessor declared, because a folder no longer declared is no longer mounted and the owner's library looks lost. A rename adds the new folder, keeps the old one, and tells owners in the release note to move their files. `apps:version:check` enforces it against the published catalog. Mounting a dropped folder until the owner releases it was rejected: more machinery, for a path the app no longer configures.

## 2026-10-08: Two Hosting Tracks, Told Apart In One Place

Decision: `hostingTrack(frontDoor)` in `infrastructure/control-plane-runtime.cjs` puts every install on the `home-server` or the `public-server` track, and nothing else infers it from the front door. A public server (`cloud-init`, `public-vps`, the DigitalOcean harness) moves to an owned domain from the domain alone: the change first waits, in a cancellable `dns` stage that rechecks for up to 30 minutes, until `home.<domain>` and a random name under it resolve to the server, then the HTTPS agent renders the domain with no `acme_dns` global, and Caddy proves each host by answering the certificate authority directly (HTTP-01 or TLS-ALPN-01). A home server keeps Cloudflare DNS-01, the Easy Door and the restore offer's parked credential. The address status carries `track`, and Suite Manager's address panel renders one component per track instead of branching inside one.

Reason: a public server's certificate authority can reach it, so a DNS credential is a cost with nothing to buy, while a home server has no other way to prove a name. `privateHttpsAvailable` had already drifted from the front-door list and offered a curl-installed VPS the home-network Cloudflare form, while a DigitalOcean install had no way to use its own domain at all.

## 2026-10-03: The Easy Door Gets A Trusted Wildcard Through A Token-Only Responder, And The Suite Switches To HTTPS By Itself

**Superseded on 2026-10-23 in the part about the name: it now carries an install id.** See that entry. "The hostname stays shared" below is reversed, because Let's Encrypt's limits are per identical name and shared names failed at scale; the **Rate limits** and **What the lock means on a shared name** consequences describe the names without an id, still answered until 1.0. The responder, the challenge CNAME and the switch to HTTPS stand as written.

Decision: An own-hardware box orders **one** certificate, `*.<lan-ip-with-dashes>.local.myownsuite.org`, from Let's Encrypt with DNS-01, and Caddy owns issuance and renewal as it does for an owned domain. The stateless zone answers `_acme-challenge.<lan-ip>.local.myownsuite.org`, for the same three RFC1918 ranges, with a CNAME derived from the name into `<lan-ip>.acme.myownsuite.org`. That second delegated zone is served by the **ACME responder** (`infrastructure/acme-responder/`): a separate Droplet running CoreDNS over one zone file, and a dependency-free Node service that speaks the acme-dns `/update` wire shape so Caddy's stock `caddy-dns/acmedns` module is the client. It holds DNS-01 tokens for ten minutes and nothing else. It authenticates nothing, accepts only a dashed RFC1918 subdomain and a 43-character token, keeps up to eight tokens per name, and logs no source, name or token. Every Caddyfile MOS writes comes from one pure function, `renderMachineCaddyfile`, of the machine's facts: install contract, recorded address and live LAN address. Every managed update renders it, and the HTTPS agent renders it again whenever Suite Manager asks it to `ensure`, which it does every minute. Suite Manager probes the certificate with a verified handshake and, once it is held for the recorded Easy Door, moves the suite to HTTPS through the existing change-of-address transaction with no button.

Reason: H8's address half put every own-hardware install on a name a browser can reach, but over plain HTTP, so the owner password was set unencrypted and the two catalog apps that require a secure context could not be installed. A LAN box cannot be reached by the CA, so DNS-01 is the only challenge left. The Easy Door zone must stay stateless (2026-08-15), so a CNAME derived from the name moves the one name that needs state into a zone whose only job is that state. The hostname stays shared rather than gaining an install id. It is what is on video, in bookmarks and on the console banner, and every household on `192.168.1.100` is entitled to the same certificate for it. That made a credential meaningless: it would prove nothing and would be state to back up, leak and rotate. Stock acme-dns was declined because it assigns a random subdomain the stateless zone cannot CNAME to, and keeps two TXT values where several households renew independently. During development the responder shares the nameserver's Droplet, under CPU and memory caps so that abuse of its API can slow issuance and never DNS. It has its own delegation (`ns-acme.myownsuite.org`) and its own provisioner, so moving it to a box of its own is a record change and a rebuild, not a change to any install. That split is worth making before the audience grows: the nameserver going down takes every Easy Door with it, while the responder going down only delays an issuance Caddy retries on its own.

Consequences:

- **Caddy 2.11 or later is required.** In 2.10 a global `acme_dns`, which an owned domain's Caddyfile writes, overwrote every issuer's DNS provider, including the wildcard's own, so applying a domain would have pointed the Easy Door at Cloudflare. 2.11 lets a site's own provider win. The pin is 2.11.9 with `cloudflare` and `acmedns` both pinned by tag. Install and every managed update refuse a binary without either module (`CADDY_REQUIRED_MODULES`), so an update cannot land without the module. 2.11.4 and 2.11.6 also tightened request handling for every proxied app: 16 KiB request headers, one-minute stall timeouts, and header names with `_` or `.` dropped.
- **No ACME email for the Easy Door before a domain.** The box has none at first boot, and sending the owner's address to a CA is not this feature's question, so Let's Encrypt is the only issuer and ZeroSSL's fallback is out. Caddy fills an empty issuer email from the global one, so once an owned domain is applied the wildcard orders under the owner's existing Let's Encrypt account. That sends nothing new.
- **Caddy's automatic HTTP→HTTPS redirect for the home name is suppressed by naming it.** The renderer emits `http://home.<lan-ip>.local.myownsuite.org` beside the pattern-matched door, because Caddy would otherwise redirect that host to HTTPS before the certificate exists, and forever when it never arrives. App aliases and owned-domain sites keep Caddy's automatic redirects. Suite Manager redirects page loads on the home name once the certificate is held, never API calls, so a tab opened over HTTP keeps working.
- **The certificate follows the live address; the suite follows the owner.** The Caddyfile carries a wildcard for the live LAN address and one for the recorded Easy Door address while they differ, so apps still published on the old name stay covered until the owner presses Move. Only a suite recorded on the Easy Door switches by itself, and only to the certificate for its own host.
- **When no certificate comes, nothing breaks.** Quota, a responder outage, no internet or blocked outbound 443 leave the box serving HTTP exactly as before. Settings reads *HTTPS is on its way*, never *failed*, and HTTPS-only apps say the same. Caddy retries on a ramp to every 6 hours for 30 days, then waits for the next reload; any managed update or Caddyfile change restarts the clock.
- **Rate limits.** Every box on one LAN address orders the same name set, so after the first order the shared fifty-per-week budget for `myownsuite.org` is spent only by addresses no MOS box has used before. What bites on a crowded address is the five duplicate certificates per week, so the sixth household on `192.168.1.100` in a week waits on HTTP. A Let's Encrypt adjustment for `myownsuite.org` (requested 2026-10-17) raises the fifty, and **B2** makes it per LAN address; Let's Encrypt does not adjust the duplicate cap.
- **What the lock means on a shared name.** Every household on one LAN address holds a valid certificate for the same name with its own key. The lock gives encryption against passive listeners on the LAN, a secure context and no warnings. It does not prove identity the way an owned domain does: someone on your LAN who also runs a MOS box could present a valid certificate for your name, but they would still have to redirect your traffic, which they could already do against plain HTTP. Certificate Transparency logs show that some MOS box used that private address, and nothing more. The public docs say this rather than more.
- **What the responder sees:** per issuance and renewal, a few times a year, the household's public IP and a token. It keeps neither. No owner email, install id or app inventory reaches it.
- **The in-place Caddyfile patcher is gone.** A managed update renders the whole file from the facts instead of upgrading what is on disk, so the update and the agent cannot disagree about it. The "Phase 1 is HTTP only" consequence of 2026-08-15 is superseded. The Decided-list registry entry stands: this responder is the narrow version it anticipated, and it holds tokens, not records.
- The Easy Door private key lives in Caddy's store beside an owned domain's, outside the vault, as before.

## 2026-09-27: A Source Publishes One App Package Or Many, And What It Publishes Is Cached

Decision: An external app source is a repository whose `.mos/` folder holds **either one package, with its manifest at the folder root, or a catalog of them, one folder per package**. The 2026-07-15 rule that one repository is one app is retired. Discovery is unambiguous and shallow: a `manifest.json` at the `.mos/` root means the folder *is* the package, and only when there is none does MOS read each immediate subfolder holding a manifest. A catalog folder must be named for the package id its manifest declares. The two shapes converge immediately — extraction returns a list of package directories, of length one in the first case — so nothing downstream has a single-package branch. The catalog path stays `.mos` for every package a source publishes, because it identifies the *source*: `sourceId(repository, '.mos')` is what ties a repository's installed apps back to one registry record, while `namespacedPackageId` already hashes `.mos/<package id>` and therefore already gives each package in a repository its own collision-safe identity.

What each active source publishes is cached on the machine, in `external-app-sources.json` beside the official catalog's cache, as one entry per source holding its revision, its package cards, two timestamps and the last failure. The Apps list reads only that cache. Freshness is a separate, paced concern: a **probe** asks the git host which commit the source is at (one or two API calls) and is gated by a per-source interval of hours; the **archive download** happens only when that probe returns a commit the cache does not have, or when the owner presses Refresh. Consecutive failures double the wait to a ceiling, a rate-limited host's own reset time is honoured when it is the longer wait, and one sweep probes only the few most-overdue sources. Refresh is the sole thing that ignores both the interval and the back-off.

Reason: the restriction was not enforcing anything. Every security property — the constrained capability profile, non-impersonation, the digest, per-install consent — operates on a package, not a repository, so "one repository is one app" only removed legitimate shapes: an app project shipping a companion alongside its own app, and a curated catalog of the many small services that will never merit official review. Generalising it deletes a branch instead of adding one.

The cache exists because deriving a source's package list requires downloading the repository archive and reading the manifests in it. Doing that per page view would mean one archive download per source per visit, which is both absurd and unaffordable: the git host allows roughly sixty unauthenticated requests an hour per address, and the official catalog refresh already draws on that budget. Caching also gives a source the property the official catalog already has — it keeps working with no route to the host, and a source MOS cannot reach today has not retracted what it published yesterday.

Consequences:

- A source that cannot be reached keeps serving its cached packages, and the recorded failure distinguishes what the host actually answered. 401 and 404 both mean *not visible to an anonymous caller* — the host answers 404 for a private repository deliberately, so as not to leak its existence — and MOS therefore never claims the repository was deleted. A rate limit is a separate code with a separate wait, because the two need opposite responses from the owner.
- A package the source publishes but MOS refuses is listed **with its reasons** rather than dropped. Omitting it would tell the owner the app was never offered and its publisher nothing at all.
- An install must name the package whenever a source publishes more than one; MOS refuses to choose. An install whose identity depended on directory order would be a different app after the next push. The same naming makes a multi-package source updatable: an update re-resolves *that* package, and a source that no longer publishes it fails rather than reaching an update operation.
- Sources that are not installable contribute no cards at all. A card that looks installable and refuses at the last step is worse than no card.
- Adding a source and installing an app are separate acts. Adding is offered on the Apps page, where the repository's packages are already on screen; the standing list, Refresh and removal live in **Settings → App sources**. Removal stays metadata-only and still reports the installs it orphans.
- A source's status (`active`/`unavailable`/`compromised`) is never changed by a failed fetch. Status is a consent decision the owner owns; the fetch result is a fact about the network. An owner who changed nothing must not have to re-confirm a source because a host had a bad hour.

## 2026-09-20: The Suite Has One Recorded Address, A Door Is Not An Address, And Changing It Is One Transaction

Decision: The address a suite publishes is a **recorded fact with one owner**, not a value each module derives for itself. It lives in one machine-local file, `/var/lib/mos/suite-address/address.json`, as `{ kind, host, scheme }` with `kind` one of `lan-name`, `easy-door` or `domain` (a `domain` also carries `baseDomain`, `acmeEmail` and the provider, for the domain module's own use). Everything that builds a URL — Caddy's route fragments, app `${app.publicUrl}`, Homepage hrefs, Suite Manager's own links — reads that file and nothing else. Only Suite Manager writes it, at three moments: the first time it starts on a machine with no file it records the install-time name; onboarding records the `Host` and scheme the owner completed setup on, which is the moment the owner *picks a door*; and the change-of-address transaction (`SuiteAddressService.change`) writes the new address. That transaction, for a domain, has the HTTPS agent rewrite the web server, restart it and **wait for a trusted certificate for the name** inside the agent's own rollback; records the address; commits; and only then re-bakes every app and re-renders Homepage, reporting the apps that did not follow rather than failing a move the owner may already be looking at through the new name. The HTTPS apply is one caller of that transaction, not a separate path; following a moved Easy Door name is another. A **door is not an address**: the Easy Door and the install-time name are ways in that Caddy and Suite Manager's host gate answer on for Suite Manager, always, whatever the recorded address is; only apps and Homepage are single-addressed. The file is `machine-local` in `managedStateTargets`, so a restore never reaches it — the restore module restores settings and data and cannot change where the suite is, because it cannot see the thing that says where the suite is. A backup's manifest carries the domain its machine was on and the contact that issued its certificate; the restore writes them to `offered.json` beside the address — its own file, so the restore never opens the address file at all — and parks the credential, and Settings turns the offer into the same transaction, with the parked credential, when the owner asks.

Reason: The previous shape of this entry — written hours earlier, on the same branch — said the address was "answered once, in `shared/served-address.cjs`, in one order: a domain that is being served, then the Easy Door, then the install-time name". A review the same day found that module had one caller. Homepage derived the address as `settings.baseDomain || bootstrap` with no Easy Door at all; Settings showed `http://home.mos.home/` as the machine's active address; `appPublicUrlFor` used the request's Host. Three derivations, three answers, and no place anywhere that recorded which door the owner had actually come through — so "the suite adapts to the door you picked" was not implementable, only approximated. Deriving the address is the fault. Every derivation is a guess from raw inputs (a settings row, an environment variable, the live network interface, a request header), and the inputs disagree in exactly the situations that matter: a restored machine whose install-time name points at the server being replaced, an owner who came in through the Easy Door, a domain applied on a name the owner's DNS never learned. Recording it once, at the moment a request reveals it, is the only way a background job with no browser in hand — a restore, a reconcile, a scheduled backup — can know the answer at all.

The second fault was treating a door and an address as one thing. That is why applying a domain removed the Easy Door: closing a door and changing an address were the same operation. It is also why an owner who configured HTTPS while browsing through the Easy Door could be stranded on success — the apply deleted the origin their screen was retrying against. Suite Manager answering on a name is harmless and is the recovery path; *publishing* links on a name is what has to be single-valued. Once those are two concepts the Easy Door never needs closing, and the posture argument from 2026-08-16 — plain HTTP beside HTTPS — is answered by keeping the door for one page rather than for every app.

The third fault was that changing the address was a settings write with best-effort follow-ups. The HTTPS apply reported success when Caddy restarted, then reconciled app URLs in a `try` whose failure became a field in the response. Apps bake their address into their own configuration — Vaultwarden's `DOMAIN`, Paperless's `PAPERLESS_URL`, single-valued and locked at manifest generation 1 — so a change of address is a rebuild of every app that can partly fail, and partial application was the normal shape, not the exception.

Consequences:

- **A restore has no address code.** No capture, no settle, no park in the settings row. The file is not in the backup, the restore loop does not touch machine-local targets, and the suite comes back on the recorded address by construction. The nine combinations of "machine on X, backup from Y" collapse to one path with no matrix.
- **The database holds change bookkeeping only.** `https_settings` is dropped; `address_changes` holds the one change that can run at a time — its stage, its target and how it ended — and never a credential or the address. What is served is in the address file; what is offered is in the offer file beside it. The column that carried both an in-flight apply and a set-aside domain, and was nulled by a failed apply, goes.
- **The web server always answers on every door for Suite Manager.** `renderHttpsCaddyfile()` keeps the Easy Door and install-time blocks; the host gate admits the recorded host, the live Easy Door name and the install-time name, always. Apps alias the Easy Door while `kind` is not `domain`, decided from the file rather than from a marker in the live Caddyfile. The "closed by a real domain" consequence of 2026-08-16 is superseded; its reason for apps staying single-addressed is kept.
- **A change of address is fire-then-poll on the screen.** Caddy restarts under the owner's open connection, so the reply to the request that started the change is lost by design. The Settings screen uses the same poll classification the Backups screen gained on 2026-09-20 — signed out, refused at this address, unreachable, answered — and never renders a state it has no reason to believe. The apply used to paper over this with eight same-origin retries.
- **Success means the name is served with a trusted certificate.** For `kind: domain` the HTTPS agent's apply completes a verified TLS handshake for `home.<domain>` against the local web server before it answers, and rolls the web server back if none arrives in time; the change reports each stage. Whether the name *resolves* to this machine is reported on the status, never enforced — the owner creates the DNS override after the certificate exists, and MOS reads DNS without writing it. "Caddy restarted" is no longer "applied".
- **Address drift is observable.** When the recorded kind is `easy-door` and the live Easy Door name differs, the machine's address moved under it (a DHCP change); status says so and offers the same transaction. The client already asks DHCP for its previous address on every renew, so a reservation on the router remains the only prevention and MOS's job is to notice, not to prevent.
- **A machine always has an address file once Suite Manager has started on it.** The installer and `reconcile-system` create the directory, owned by the runtime user so the root agents can read what Suite Manager writes; Suite Manager records the install-time name the first time it starts with no file. Nothing reads the old settings row to seed it: a machine updated from before this entry comes up on its install-time name and its owner applies the domain again from Settings, which is the no-backwards-compatibility rule applied to Rasmus's own server. Every consumer relies on the file existing; an agent that runs before Suite Manager ever has says so rather than guessing.
- **The same transaction serves A9 and A10.** "Use the offered domain here" and "take the old server's address" are both `changeSuiteAddress` with a different `to`.
- **Everything from the earlier shape of this entry that was not about derivation still holds** and is kept below: the irreversible choice left the blind window, recovery never needs a credential inside the thing being recovered, the key follows the data, a provider name is never a predicate outside its module, state is classified by owner, only the owning module writes a file, a refused reload is reported, a restore surface shows only what it can see, and rehearsal is safe.

## 2026-09-20: A Restore Never Changes The Address Its Owner Is Standing On

Decision: A restore decides nothing about addresses, and **never changes the address the machine is on**. The address a machine serves is a property of that machine, not part of a backup's payload — and as the entry above records, it is held in one machine-local file the restore never touches. A domain carried by a backup from another machine is **set aside** as an offer, and the suite is rebuilt on whatever door the owner came in through: the Easy Door, the install-time name, or a domain this machine was already serving. Serving a name is the domain module's job and happens nowhere else; the restore module may ask what address is served, never set one. The owner is told beforehand that the carried name will not follow, and afterwards what is still pointing at the machine they came from. **MOS reads DNS and never writes it.**

Reason: The previous design asked the owner, before a restore, whether to move the address to this machine or restore as a copy, and acted on the answer in the middle of the run — the one stretch where Suite Manager is deliberately stopped and no screen can report anything. On 2026-09-19 a real restore onto new hardware took that branch and succeeded: six apps and fifteen volumes verified, no warnings. It then rewrote the machine's Caddyfile for `home.<domain>` and reloaded. The reload failed, because the running web server had started before the restore put the provider credential in place and an environment file is only read when a process starts — so the machine kept serving its pre-restore routes, while the restored Suite Manager, reading the restored settings, refused the Easy Door address its owner was on. Caddy routed only the name Suite Manager rejected; Suite Manager accepted only names Caddy did not route. A successful restore locked its owner out of their own data with no path back through the product, and the browser showed a progress spinner throughout.

The deeper fault was not the reload. It was that the last act of a blind window changed the address the owner was standing on, so any failure there was unrecoverable by definition. The network dependency makes it worse and cannot be automated away: a home setup typically points a wildcard at one machine's address through a record MOS cannot see or edit, so even a flawless move leaves every device broken until a human changes something outside MOS.

Consequences:

- **The irreversible choice moved out of the blind window.** The pre-restore dialog states what will happen; the decision that remains — serve that name here — is made afterwards, when it is visible, checkable and undoable. This generalises: MOS does not ask, inside a window where it cannot report, a question whose answer can remove the screen that would report it.
- **Recovery never requires a credential stored inside the thing being recovered.** The suite returns on an address the machine already answers on, needing nothing from DNS or a certificate authority, so the owner reaches their password manager within minutes rather than needing the token inside it first. The credential the backup carried is kept aside on the machine for the same reason. Every future recovery path is checked against this: an owner must never need something only the broken system holds.
- **The key follows the data, not the address.** A restore of another machine's backup always takes on that machine's recovery key, because this machine now holds that suite. It used to depend on the address plan, which would have left a machine holding a suite with its own key for the disk and a borrowed one for the archive — a state 2026-09-18 already rejected.
- **A provider name is never a predicate outside the module that owns it.** The restore's park filtered on `tls_mode = 'cloudflare-dns01'`; a second provider would have matched no rows, set nothing aside, and reproduced this lockout exactly. The park is gone with the settings row (see the entry above); the rule stays. Module-specific vocabulary stays inside its module; other modules ask questions, not string comparisons.
- **State is classified by who owns it, and the address is owned by the machine.** `managedStateTargets` already separated `machine-local` from `authoritative-persistent`; the address simply sat on the wrong side of that line. It is now a `machine-local` file (entry above), the `Caddyfile` is `machine-local` beside it, the two route fragments are `generated-runtime` with an `emptyContent` the restore resets them to before rebuilding them, and the provider credential has a `parkedPath` it is restored to instead of its live path. Anything a restore carries but must not install, or must reset before it rebuilds, is expressed as a field on that table, never as a special case in the restore loop.
- **Only the module that owns a file writes that file, including its secrets.** The restore used to write the live provider credential and then ask the web server to reload, which is the precise shape of the lockout: an environment file is read at process start, so the running server could not see what had just been written. It also silently replaced the credential of a machine that already had HTTPS of its own, which kept working until the next restart and then failed to renew — a fault that would have surfaced weeks later with nothing pointing back at the restore. The domain module writes that file and restarts the server when it does.
- **The install-time name is not "where this machine publishes".** It describes where a machine was born, which on restored hardware can name the server being migrated away from — on the machine this entry came from, `home.mos.home` resolved to the old server. It is one door among two; where the suite publishes is the recorded address (entry above), which onboarding sets to the door the owner actually came through.
- **A reload the web server refused is reported, not discarded.** It was an `optionalCommand`, so a machine whose routes never went live reported success. It does not fail the restore — the data is back either way — but it is recorded on the job and said in plain words, because the silent version is an unreachable suite claiming to be fine.
- **A restore surface shows only what it can currently see.** Polls no longer fail silently: the screen distinguishes signed out, refused-at-this-address, unreachable and answered, reads the progress file the web server publishes while Suite Manager is down, and says how long it has had no answer. The incident's screenshot showed step 1 of 9 while the machine was at step 7, nine minutes earlier — a page cannot be allowed to render a reading it has no reason to believe.
- **Rehearsal became safe, which is the point.** Restoring onto a spare machine no longer touches the live domain, so "try a restore onto another machine some weekend" is advice MOS can now give. Nobody practises this drill, and the old design made practising it dangerous.

## 2026-09-18: The System Disk Stays Plaintext, The Vault Opens Itself, And An Owner Can Make It Ask For Their Password

Decision: Own-hardware installs divide the disk in two. The system partition grows to a cap — 15% of the disk, floored at 12 GiB and capped at 24 GiB — and stays unencrypted, because it carries only Ubuntu, a kernel and the MOS checkout: public, identical on every install, downloadable from us. Everything past it is one LUKS2 partition, the vault, holding `/var/lib/docker`, `/var/lib/containerd` (Docker 29's image store and every container's writable layer), `/var/lib/mos` and `/etc/mos/secrets`, each bind-mounted back to its usual path so no other part of MOS knows it exists. The key is sealed to the machine's TPM at first boot and the machine opens itself unattended; when the TPM refuses, the machine still boots and serves a page that asks for the recovery key. **That key is the backup recovery key** — one secret, one card to write down, written to the backup agent's key file before the agent has ever run — and it can now be replaced.

How the vault opens is a setting of the machine, with two modes. **Automatic** is the default: the chip releases the key to the machine itself, a power cut is invisible, and a thief who takes the whole machine and knows Linux gets in. **Password-protected startup** is one switch in settings: the chip is enrolled with `--tpm2-with-pin=yes` and the owner's Suite Manager password as the PIN, so after every restart the machine's page asks for that password before anything of the owner's opens. What MOS claims is written per mode and never as a blanket.

Reason: The owner asked for BitLocker: nothing to do day to day, and a stolen machine that gives up nothing. BitLocker's two halves are a TPM-sealed key and a login screen that cannot be bypassed because the boot chain is measured. The first half ports directly. The second is what does not, and the first version of this entry got the reason wrong. Full-disk encryption was rejected because its unlock lives in an initramfs, which on a headless machine means a console visit — still true. But the entry then argued that an offline edit of the plaintext system partition only "captures the next passphrase" and that "a burglar who takes the machine never comes back to use that". That assumed the owner types the passphrase. With chip-only unlock the chip types it, on the thief's first boot: mount the system partition on a laptop, add a unit or edit the vault agent, put the disk back, boot it, and every PCR still matches because shim, GRUB, kernel, initrd and `grub.cfg` are all unchanged. **On this layout a chip that opens the vault by itself opens it for whoever holds the machine.** Measuring more of the boot chain does not touch that, because the thing being edited is not measured at all. Only two things close it: a secret that is not on the machine, or encrypting the system half as well. The owner's password is the first, costs no new secret — someone holding the stolen machine who also knew that password could sign in and download everything anyway — and is checked by a chip that locks itself after a handful of tries, which is what makes an ordinary password a strong disk key.

Consequences:

- **The claim is made per mode, and the blanket version is never made.** Automatic: a disk pulled out, moved into another machine, or sold with the machine gives up nothing; the whole machine stolen and switched on opens itself. Password mode: the stolen machine gives up nothing, and neither do the backups whose credentials are inside the vault. Site copy, changelog and the settings screen all say it this way.
- **Password-protected startup is off by default, offered in settings, and never asked at onboarding.** With it on, a power cut leaves the apps down until a human types the password, which for an owner on holiday is days without their photos — a real cost, paid only by owners who choose it with the trade stated in one sentence beside the switch. Defaulting it on would lock out the owners it was never meant for; asking during setup would be one more decision at the moment they understand least.
- **The chip's secret is an opaque PIN to the vault agent.** `enrollTpm()`, `luksOpenWithTpm()`, the descriptor and the socket route never learn that it is the owner password; only Suite Manager's hook does. A later source for that secret — a passkey's WebAuthn PRF output, say — is another caller rather than a redesign, and an owner account always has a password for it to fall back to.
- **A password change teaches the chip first and commits second, and never refuses.** A password Suite Manager accepts while the disk still wants the previous one is a machine that signs its owner in and then locks them out after a power cut. If the chip will not take the new password the change still completes — an owner may be changing it because it leaked — the chip slot is wiped so the old password stops opening the disk, the state is reported as `needs-repair`, and the next sign-in, which holds the password for a moment, repairs it. If the vault agent cannot be reached at all, MOS cannot record that state and says so instead: the change completes and the screen tells the owner a restart may still want their previous password.
- **The recovery-key keyslot is never removed except by a deliberate rotation.** Every chip path — refused, locked out, wrong password, no chip, half-finished enrollment — fails into "ask for the key". No enrollment can brick a machine, and the worst outcome anywhere in this design is an owner typing their key once.
- **Re-sealing after a recovery-key unlock is authorised by the key, not by the boot state.** Someone who has the key already has everything, so re-enrolling the chip against whatever the machine now measures gives nothing away — and it is what makes one key entry the whole cost of a firmware update rather than the start of a habit. In password mode the page has no password, so it marks the slot for repair and the next sign-in finishes it.
- **PCR 4+7+9 with MOS-owned re-sealing was designed and dropped.** It does not close the easier attack above; its window was not one reboot, because MOS installs kernels automatically and never restarts the server on its own, so a loosened slot would sit open from install until the owner clicked Restart; it excluded PCR 8, leaving the GRUB console edit open, and including 8 would re-seal on cosmetic `grub.cfg` changes; and it coupled the vault to the patch agent through a transaction whose failure is a headless lockout after a routine patch. Kernel and bootloader measurement returns inside the encrypted-system-half work, where it protects something that cannot be edited.
- **Nothing is in `/etc/crypttab` or `/etc/fstab`, including the swapfile.** Either would turn a locked disk into a failed boot, which on a headless machine is a machine with no way left to ask for anything. `mos-vault.service` opens the vault instead, and every unit holding owner data requires it: while it has not succeeded there is no dockerd, no Suite Manager and no agent, so nothing can start against the empty directories the vault mounts over. In password mode the gate does not try the chip at all — it holds no password, so it would only fail slowly — and exits into the page.
- **Swap lives inside the vault.** On the plaintext partition it would be pages of decrypted app data lying next to the thing the vault protects. A machine with no vault keeps a `/swap.img` as before.
- **Caddy's TLS private key stays on the plaintext partition, deliberately.** It is what lets the unlock page be served over HTTPS on a locked machine, and a machine with a domain serves it that way. The cost is that a thief gets the TLS key for the owner's domain; certificates are short-lived and revocable, so this is the right trade, recorded rather than left as an accident. **The unlock page is served on every door the machine has, including the plain-HTTP ones**, which on a LAN-only machine with no domain means the recovery key and, in password mode, the owner's password are typed over HTTP on the owner's own network. That is deliberate and is the lesser of the two: the alternative is a machine with no way to be unlocked at all until its owner buys a domain, and the exposure is a listener already inside the network the suite is only reachable from. Onboarding had the same shape before it. What closes it is LAN HTTPS, not withholding the form.
- **The recovery key can be replaced, and the two halves rotate differently.** A rotation generates a new key — never owner-chosen, which is what protects the entropy and the checksum — rekeys the disk, re-keys every archive MOS can reach, and issues a new kit through the same component that showed the first one. The disk half is complete: LUKS wraps one master key per passphrase, the old one is removed, and reaching the master key needs the disk in hand. The archive half is not: restic has no master key rotation, so anyone who had the old key *and* a copy of the bucket can still read the snapshots that already existed. **That sentence is shown to the owner, unhedged, on the screen that rotates.** A destination that was not attached keeps the old key until it is next plugged in; superseded keys are kept for exactly that reason, and the engine re-keys each repository the first time it sees one.
- **Rotation is affordable here because MOS is the register.** Unmanaged rotation produces the pile of BitLocker printouts nobody can tell apart — which key opens which disk cannot be verified without the disk in front of you, so discarding is unverifiable and keeping is free. The current key is in the vault and on screen, so a rotation replaces one value instead of adding to a heap. It also takes the acknowledgement back: the kit in the drawer is wrong from that moment, so the gate that stood before the first backup stands again until the owner says they have the new one.
- **Creating a vault is refused until the machine is armed.** The published image is baked by running the same bootstrap inside a VM and snapshotting the disk, so a vault created there would be written to every download with one shared key. `mos-image-finalize` writes `/etc/mos/vault-armed` as its last act and refuses to finalize a bake that has vault state or a LUKS partition on it.
- **A takeover restore rekeys the disk, and never adds a key to the archive.** Adopting another server's key for the backups alone would leave an owner holding a card that opens their archive and not their server, found out at the one moment it matters. So the takeover points the vault at the entered key first — `luksAddKey`, prove it opens, `luksRemoveKey` — and only then writes the key file. A rekey that fails abandons the whole adoption and says what still opens what, because the restore itself succeeded. The rejected alternative was adding this machine's key to the archive instead: it was tried before this release and discarded on evidence — five test restores of one production bucket left five keys able to open it for good, and stale keys on an archive are a hazard that never expires. Startup protection is a property of the machine, not of the backup, so a restored replacement starts in automatic mode.
- **The key is handed over at setup, with the server login, on a page that holds Suite Manager shut — not at the first backup, and not on a card.** Once it opens the disk, an owner whose TPM refuses before they ever took a backup would be locked out of data they were never given the chance to protect; and a card on Home that shows one secret and silently drops the other is how the first hardware install handed over the login alone. One page after the terms shows both secrets, states their opposite lifecycles — the server login exists only there and is deleted on confirmation, the recovery key stays on the machine for good because unattended backups and the disk itself need it — and nothing else in Suite Manager is reachable until the owner confirms. `GET /api/setup/status` carries `handover` for a signed-in caller, `login` as `pending`/`unreadable`/`done` and `recoveryKey` as `pending`/`unknown`/`done`. `recoveryKey` is the vault agent's own `handover`, so the page asks exactly while the escrowed copy exists, and a later key rotation is Backup & Restore's to hand over rather than this page's; a read that fails is `unknown` and holds the page, never `done`, because a handover skipped while an agent was silent is a key the owner was never shown. The recovery key is acknowledged first, because that step is reversible and deleting the only copy of a password is not. The key block is a shared component so the handover page and Backup & Restore cannot drift, and the printed kit names both jobs and both startup modes.
- **The vault has a handover state, and it can only refuse to open once its owner holds the key.** `handover` is `pending` from the vault's creation until the owner confirms on the handover page that they have saved the recovery key, and `done` after. While pending, a copy of the key is escrowed root-only on the plaintext partition and opens the vault whatever the chip does: the key is first shown after sign-in, sign-in needs an open vault, and a machine whose chip refuses before then — no chip, a missing library, a firmware change — must still reach its owner. When the escrow opens a vault whose chip is unenrolled or refused, the same key authorises teaching the chip again right there, so the first restart after the handover opens on its own. The vault agent destroys the escrow (overwrite, then unlink) the moment the backup agent's record says the owner acknowledged the key, checked at agent start and before every status answer so an acknowledgement recorded while the agent was down still lands. Until then the encryption protects nothing and the handover page says so in those words; nothing behind that page is reachable while it is pending, and the startup-password route still refuses in that state as a server-side invariant, because a forgettable password must not become the only way in before the owner holds the other one. It is the same handover shape as the server login: made on the machine, kept until the owner confirms they have it, then removed.
- **One module owns the recovery key's files.** `system-agents/lib/recovery-key-store.cjs` holds the key file, the record of its acknowledgement, adoption and rotation, and the escrow, with their paths and modes; the vault agent and the backup agent both call it and neither knows the other's paths. The backup engine keeps only its own bookkeeping of superseded repository passwords beside the key.
- **Every unit MOS renders waits for the vault gate, on every machine, unless it is listed as vault-independent with the reason.** The gate exits 0 where there is nothing to open, so the requirement is never decided per machine and never conditional on reading the disk. The list is short — the gate, the unlock-page agent, the address banner, host keys, the self-installer, the bake finalizer — and `test/unit/vault-gating.test.cjs` holds the rule over the installer, the reconciler, the autoinstall seed, the image payload and the host-patching unit. The first hardware install found three units outside it: the login generator, which set a new server login on a locked boot; the post-patch health check, which wrote a false "everything is down" report to the plaintext side; and the reconciled agents, which the first update would have started against the empty directory.
- **The console tells one truth.** The server login is its own file under `/etc/issue.d`, written by a vault-gated generator after the address banner and removed when the owner confirms it, so it is on the screen for exactly as long as it matters and can be neither hidden by the banner's clear nor stacked by a re-run. The banner says "Locked" and where to enter the key when the gate failed, and "Installed and running" only when it did not. The installer stick shows no login of its own — it would be dead the moment the disk is written — so the disk's first boot is the first time a login exists. The login's file names and the installer-media marker are declared once, in `shared/`, one installer module renders the generator, the remover and their units for both seeds, and Suite Manager reads the same names.
- **An installed machine is born with its own identity, down to its disk identifiers.** The stick is running while it copies itself, so the copy carries the stick's SSH host keys, machine-id and journal; the installer clears them on the target and the disk's first boot generates its own, as a fresh install would. The copy also carries the stick's disk GUID, partition GUIDs and filesystem UUIDs, which is everything the firmware entry, GRUB's search and the kernel's `root=` find a disk by: with the stick left in they resolved to the internal disk, the stick booted the disk, and the installer saw a fixed root and never offered to reinstall. The installer therefore gives the copy new GUIDs and UUIDs and rewrites fstab and the GRUB configs to them, checking each file afterwards, because one reference left behind is a disk that boots only while the stick is in. Two machines installed from one stick share nothing, and a stick can always reinstall over the disk it made. The one identity that is deliberately not remade with it is how the machine asks for an address: netplan sets `dhcp-identifier: mac`, because the default derives that identifier from machine-id, so every reinstall would arrive at the router as a machine it has never seen and be given a new address — and the suite is published at a name that spells that address out. The MAC is unique per machine without being remade, so an owner who cannot open their router keeps their address anyway.
- **The disk is laid out in one place, and the table is fitted before it is read.** The image is written byte for byte, so its GPT still ends where the build's disk did; on a bigger disk the layout read that as "already full" and recorded the machine as unsupported, which the release verify caught on its first run. The gate's first act at creation is `sfdisk --relocate gpt-bak-std`, which moves the backup table to the end of the disk and sets the last usable sector to match, and only then does it plan. The installer copies bytes and clears identity and does nothing to the layout: the grow-to-fill it carried from before the vault never ran on the lab machine, and had it run the gate, which never shrinks, would have had nowhere to put the vault. A stick install and a direct write to the disk now go through the same first boot.
- **The descriptor records decisions, never state.** `/etc/mos/vault.json` names the device a vault was made on and how its chip is enrolled, or the reason no vault was made. Whether the vault is open is the agent's answer, read from the mapper.
- **Ubuntu 24.04 ships systemd's TPM2 support without the libraries it loads for it.** `systemd-cryptenroll`, `systemd-cryptsetup` and the LUKS token plugin are in the `systemd` package, but the three tss2 libraries they load on demand (`esys`, `mu`, `rc`) are only Suggests, and a server install was found with two of the three: enrollment failed with "TPM2 support is not installed" and the gate, which swallowed the tool's output, logged nothing. The installer installs the three by name together with `tpm2-tools`, and a first boot whose enrollment fails prints the tool's own reason.
- **MOS builds the backup tools and never enforces the practice, but always says which copies are within reach.** Immutability is enforced by whoever holds the storage — anything MOS can undo, ransomware with root can undo — so object lock is a bonus where a provider offers it and can never be the architecture. The universal answer is the drive that is not plugged in, so MOS remembers every drive it has backed up to by filesystem UUID, lists the ones that are away with how old the copy on them is, says per destination whether something that gets into the server could erase it, and tells an owner to unplug a drive it has just written to. None of it blocks anything. The one sentence MOS must never write is a promise of protection the owner does not have.
- **There is no migration for an existing install.** A machine that grew to fill its disk under the previous layout has no room for a vault and is left exactly as it is, with a sentence saying why. The route to an encrypted machine is a fresh install and a restore, which is drill-verified. A managed update still installs the gate and the agent everywhere, because the Caddyfile it upgrades gains the route the unlock page posts to and a route pointing at an agent nobody installed is worse than either end of it. What does not follow is the Docker requirement: it is written where a vault exists and removed where one does not, since on a machine with nothing to wait for it is only a new way for a working headless server to fail to come back from a reboot. Cloud installs stay unencrypted: MOS does not own the disk layout there, and a provider that can snapshot the running machine is not a threat encryption at rest answers.
- **The release pipeline proves encryption rather than assuming it.** The verify VM is given a virtual TPM — swtpm under QEMU, `Enable-VMTPM` under Hyper-V — so the sealed-unlock path runs on every tag, and `check-target.sh` fails the build unless the third partition is `crypto_LUKS`, the system partition stopped at its cap, and no swapfile sits on the plaintext disk.

## 2026-09-13: A Backup Restores Forward Only, And A Generation Break Keeps Its Last Reader Installable

Decision: A restore point is readable by the MOS release that wrote it and by every release after it. Restore never installs an older MOS and never migrates backward: it reuses the software already on the machine together with the backup's own app packages, which carry their own pinned image digests and `minimumMosVersion`. `RESTORE_COMPATIBLE_SCHEMA_VERSIONS` therefore only ever grows — raising the written schema appends, never replaces. Removing a version from that list is a generation break, a major platform event, and it carries one obligation in place of migration code: the last release able to read the retired format stays installable for good — tag, installer and image retained — and the refusal names that release from the manifest rather than from a constant.

Reason: The owner asked what happens when a server dies and its replacement is installed months later, several versions ahead. Pinning the replacement backward to the recorded version would mean standing up an unsupported platform on the machine that now holds the only copy of the data, then performing the same version jump anyway, at the worst possible moment. Forward is safe by construction instead: a package's `minimumMosVersion` is always satisfied by a later MOS, and Suite Manager's store already applies pending migrations on start. The real defect was documentation — the restore guide instructed an owner to install "a compatible version", which the hosted installer does not produce — and a warning that described forward restore as a feature not built yet. The second question behind it was whether a future MOS 2.0 would be locked in by migration debt. It is not: the escape hatch was already exercised once, when the unencrypted bundles of schema 2 and 3 were dropped and their refusal pointed at MOS 0.19. This entry makes that precedent the rule. Supersedes roadmap item AL7.

Consequences:

- **Two promises, and only one of them is permanent.** Readability — any archive can be opened by something the owner can still install — never breaks. Continuity — a live suite carries forward in place — is per generation and may break. Keeping them apart is what lets MOS be redesigned without holding old data hostage.
- **A generation break costs retention, not engineering.** No forward-migration code crosses the boundary. What crosses is a release that stays downloadable, which is a `RELEASING.md` obligation.
- **The floor is restic, not MOS.** A destination is a plain restic repository of real directories, so the recovery key and a restic binary return the files with no MOS involved. That is why a clean break is always allowed.
- **The unsupported direction is reported, not attempted.** A backup written by a newer MOS than the machine restoring it produces a warning naming both versions and telling the owner to update first; it is never half-applied.
- **MOS does not downgrade itself.** No version argument on the installer, no restore path that fetches an older tag. Both were considered and rejected as the thing that would create the lock.

## 2026-09-10: The Backup Screen Answers One Question, And Says Per Place Which Key Opens It

Decision: **Backup & Restore** is ordered by the questions a non-technical owner asks, in that order: a status banner carrying **Back up now** (am I safe, where does it go, when was the last one), then **Where backups go**, then the schedule, then restore points grouped under the place that holds them, then activity. A closed gate — an unsaved recovery key, an unfinished restore — replaces the banner rather than stacking above it, and never more than one at a time. Each destination is one row with three fixed zones: the radio that selects it, one status line that states its condition once, and at most one contextual button plus a **More** menu. A store written by another server carries a permanent line naming which keys open it, and the recovery-key row names, in a sentence, which places this server's key covers and which still need someone else's. The recovery-key record gains `adoptedAt` so the screen can tell "your key" from "their key, which is now yours". The screen lives in `suite-manager/frontend/src/features/backups/` as `model.ts` (every sentence the page can say, as pure functions over the agent status) plus the panels and dialogs that render them.

Reason: The page had grown feature by feature into six boxes of equal weight, and the owner said "I actually don't know what's going on myself here." Two failures were specific rather than cosmetic. Status was split across a pill, a status line, a helper line and a footer line, each true and none complete. And unlocking a bucket written by another server reported the result in one sentence that disappeared on reload, while the key panel at the top never said what it covered — so with two buckets and three drives there was no way to tell which key opened which, which is exactly the question a recovery depends on. Placement of the destination choice had drifted three times in one day by patching; the order above was designed once, against the owner's mother as the test, and is recorded here so it is not patched again. Keeping the sentences in `model.ts` rather than in JSX is what makes the copy reviewable without reading the layout, and the module replaceable in isolation.

Consequences:

- **Selection is the only choice.** No separate "make default" control; the picker beside **Back up now** appears only when more than one place is ready and never changes where automatic backups go. A selected place that is currently absent stays listed and stays selected, synthesised from the primary record if it is not in the drive list, so a drive in a drawer is never silently replaced by whichever drive is plugged in.
- **One truth per row.** The coloured dot carries severity; the status line carries the condition. A row never says the same thing twice in two shapes.
- **Which key opens what is a permanent property of the place**, not a message. It comes from the restore points themselves — a store whose points name another install wrote them is that server's — so it survives reloads without a new record on the destination.
- **Only kinds MOS can actually do are offered.** The add-destination flow lists a drive you plug in and S3-compatible storage; a network share and a "second internal disk" were designed but are not built, and offering them would be a promise the backend does not keep.
- **What the screen cannot answer, it does not claim.** A drive that is unplugged is simply not listed by the agent, so rows say "Not connected" without inventing a last-seen date, and a restore point carries no per-point check result because none is stored.

## 2026-09-09: Automatic Backups Have One Destination, And A MOS Update Backs Up There First

Decision: The destination MOS writes to when it backs up without being asked is a **primary destination**, owned by `system-agents/backup/primary.cjs` and chosen by selecting the destination's row under **Where backups go**. The schedule keeps only when it fires and how many copies it keeps. A backup the owner takes by hand goes to the selected place too, unless they pick another one for that backup from a picker that appears only when there is more than one to pick from. On top of that, a platform update begins with a backup of the whole suite, always: the update job gains a phase before `checking` — stage `taking-checkpoint`, and `waiting-for-backup-destination` while it waits — carried on the job record as `checkpoint: { backupId, jobId, status, target, waiting }`. The update agent takes it by calling the backup agent's own `POST /v1/backups` with `destinationId: 'primary'`, so the checkpoint is an ordinary backup and inherits every refusal already enforced there. There is no switch and no setting. The one moment a real choice exists is while the destination is away, and that is where it is offered: **Cancel update**, or **Update without a backup**. The two agents also now ask each other what they are doing: a scheduled backup waits while an update is running, and an update refuses to start while a backup, restore, check or delete is.

Reason: The clock went beside the backup queue in the 2026-09-06 decision so a scheduled backup would not be a second kind of backup; the checkpoint goes beside the update queue for the same reason, because the update agent is what applies the update and therefore what has to hold the apply open until a restore point exists. Suite Manager could not: it is unprivileged and it restarts partway through the apply. The primary destination is the Home Assistant shape: one place everything automatic goes, and any destination for a backup taken by hand — a drive for the fire safe stays one click. The first build of this had a switch under the Update button that started off when a backup under an hour old existed. It was removed for being unpredictable: a control whose starting position depends on the clock is a rule an owner has to learn, and the cost of a redundant backup is a few minutes. Asking only while the wait is real is the same principle the 2026-09-08 restore decision landed on.

Consequences:

- **One destination answers for every automatic trigger.** `primary-destination.json` holds it, `POST /v1/destinations/primary` sets it, and a schedule cannot be turned on before one exists. Selecting a row is the choice, the way Home Assistant marks a default backup location, so the list answers "where do my backups go" at a glance; the panel below it decides only when. The two are different questions and are kept in different sections on purpose. Earlier shapes — a select inside the schedule panel, then a button under each card — were rejected for making one choice look like two. A schedule set up before this release loses its destination and must be pointed again; nothing migrates.
- **A destination that is not there is a wait, not a failure**, exactly as it is for the schedule. The update holds at `waiting-for-backup-destination`, starts by itself when the drive or bucket is back, and offers the two answers. Cancel is honoured while the job is `queued`, `taking-checkpoint` or `waiting-for-backup-destination`; going on without a backup only while it is waiting, because a backup already running is left to finish. Past the apply's start, undoing is a rollback rather than a cancel.
- **The checkpoint is followed by its own job id**, never by "the current job": an owner who clicks **Back up** the moment the checkpoint ends must not fail the update. `GET /v1/jobs/<id>` on the backup agent exists for this.
- **A checkpoint that fails fails the update, before anything is fetched, built or reconciled.** The backup agent's own sentence becomes the update's, its logs go under the existing `on-failure` panel, and it is not retried: a refusal only the owner can clear — an unsaved recovery key, an interrupted restore — is not something to retry against. A queue that is briefly busy, or an agent mid-restart, is a wait instead.
- **No primary means no checkpoint, said out loud.** A fresh install with no drive and no bucket cannot wait for a place that does not exist, so the Updates screen warns above the button and the update runs without one. Refusing until the owner sets one up was rejected as an accept-terms-style gate on an ordinary flow.
- **Retention has one rule.** Manifests record `backup.initiator: 'update'` beside `owner` and `schedule`; `update` points are automatic and count against the one `keepLast` with `schedule` points, oldest first. A "newest checkpoint is never pruned" exception was built and removed: a pre-update backup loses its value within days of living on the new version, and the exception cost a second rule. The Backups screen labels the point "Before update to `<version>`".
- **Scope is the platform update only.** A per-app update transaction is a different thing with its own rollback, so the screen, the changelog and the site all say "before a MOS update", never "before updates".
- **The module boundary is three calls.** The update module uses the backup module's status, its cheap `GET /v1/summary` (current job and primary, without listing drives or reaching buckets), and "take a backup with this initiator". The backup module knows of updates only through a function injected into the scheduler at the agent's composition root, and one sentence. An agent that does not answer the summary is never treated as busy — a backup refused because a socket was missing would be a backup that never happened.

## 2026-09-08: A Restore Onto Another Machine Asks Whose Address Wins, Before It Touches Anything

**Superseded on 2026-09-20 in the part that matters: the question is no longer asked, `move` no longer exists, and the address is no longer something a restore decides at all.** See the 2026-09-20 entry for why — it locked an owner out of a restore that had succeeded. Both branches below are gone, including `copy`'s: a restore does not force TLS off, because a machine that was already serving a domain of its own keeps it. The rest of this entry still holds and is why it is kept: install identity, a restore point naming the machine that wrote it, no address inside app data ever being rewritten, servers staying unaware of each other, the dashboard tile following the applied domain, and the handover gate in front of the whole of Suite Manager.

Decision: Only a domain travels between machines; a LAN name, an Easy Door name or a public IP is bound to the machine, so a restore without a domain has nothing to choose. A restore of a backup written by another machine that carries a domain — or is too old to say — needs the owner's answer on the restore screen before anything is stopped, and the backup agent refuses `POST /v1/restores` without it. `address: move` restores everything as before and re-renders the Caddyfile from the restored HTTPS settings for this machine's own bootstrap name, so the domain is served from here; the certificate follows from the restored Cloudflare token when Caddy starts. `address: copy` keeps this machine's own Caddy files, parks the restored domain (`base_domain` to `pending_base_domain`, TLS off) and rebuilds every app on this machine's own address; Settings names the parked domain and pre-fills the form to move it later. Neither answer writes DNS: MOS never has, and the owner points the name at the machine exactly as after any HTTPS apply.

Reason: The first replacement-machine drill (2026-09-08, `#281`) restored perfectly and ended with every app tile answering 404. Routes were rebuilt on the backup's domain, the tile redirect used the door the owner came through, and the LAN door for apps is closed once a domain is applied — each rule right on its own, unusable together, and silent. Guessing either way destroys something: moving the address on a lab restore, or dropping it on a real recovery.

Consequences:

- **A machine has an install identity, and a restore point names it.** `<agentStateDir>/install-id` is generated at the backup agent's first start, kept machine-local beside the engine key and never backed up. Manifests carry `source.installId` and `source.domain` (the applied base domain, or null), `GET /v1/status` reports `installId`, and "written by another machine" is decided by install id alone — a standby may carry the original's hostname on purpose, so the hostname is display only.
- **The question is asked exactly once, and only when it has an answer.** The same machine is never asked; a foreign backup known to carry no domain is never asked and needs only a notice that the address changed; a foreign backup with a domain cannot be restored without `move` or `copy`. Backups written before this release name no machine and no domain; they are not special-cased, so they restore as this machine's own, which is only wrong for the one pre-release server that exists. The check runs after the read-only validation and before the runtime is stopped, so a missing answer costs nothing.
- **No address inside app data is rewritten.** Share links, phone apps and browser extensions still point at the old address after a copy; the copy option says so in one sentence and MOS does nothing more.
- **Servers stay unaware of each other.** Nothing probes whether the old address still answers and nothing shuts the other machine down. Two alive at once is allowed, and an internet-isolated homelab is a first-class case.
- **A dashboard tile follows the applied domain.** With a domain applied every app route names one host under it, so `/suite-manager/open/<instance>` — and every app public URL Suite Manager derives from a request — uses the domain whatever door the request came through, instead of the request's own host.
- **Lab drills are safe by construction.** A copy touches nothing outside the machine, and a move only changes what this machine serves; production DNS is never written by either.
- **Suite Manager as a whole waits for the handover, so nothing behind it waits on its own.** The console handover and its saved marker live in the Suite Manager state directory, which a backup carries whole and a restore replaces whole: a backup taken before the owner saved the login would ship this machine's server password, and a restore over it would delete the only copy. The handover page in front of Suite Manager is what prevents both; the per-route `409 SERVER_LOGIN_UNSAVED` refusals and the Backup & Restore pointer to a Home card are gone with the card. One gate in front of everything, not one per surface.
- Manifest schema 4 is unreleased, so the new `source` fields migrate nothing.

Not yet drill-verified: the replacement-machine restore of 2026-09-08 is to be repeated with each answer once this ships to staging.

## 2026-09-07: The Recovery Key Is The Repository Password, The Owner Holds It, And Reading Someone Else’s Archive Never Changes It

Decision: The string in `RESTIC_PASSWORD` *is* the recovery key — no wrapping layer, no key-encryption key, nothing derived from the owner password. It is 140 bits of random material as `MOS-` plus eight groups of four Crockford base32 characters, the last group a 20-bit SHA-256 checksum, so a mistyped key is answered as a typo and never as a wrong key. One machine holds exactly one key, generated at agent start and kept at `<agentStateDir>/engine-key` mode `0600`, machine-local and never backed up. **A repository this machine did not write is read with the key of the server that did, held here and never added to the repository.**

Reason: Backups are encrypted with a key that lived only on the machine that wrote them. That is right for a stolen drive or a breached bucket and fatal for the one scenario off-site backup exists for — the server is gone and the bucket is all that is left. A key derived from the owner password would be worse than random: a server can rate-limit password guesses, a stolen bucket cannot.

Consequences:

- **Saving the key gates the first backup, and only the first.** On a machine with a vault the handover page in front of Suite Manager has already asked, so this gate stands where there is no vault, and again on every machine after a key rotation. `<agentStateDir>/recovery-key.json` records `acknowledgedAt`, a key fingerprint and `firstUsedAt`. Until it is acknowledged, `POST /v1/backups` and a `POST /v1/schedule` that enables the schedule refuse with a sentence and the screen opens the "Save your recovery key" dialog instead. Mounting a drive, connecting or testing a bucket, listing, validating, restoring and switching a schedule off are never gated: a replacement machine has to reach the surviving destination before it can enter the key that opens it, and it has no key of its own to save. The scheduler is not gated either — a machine migrating off the pre-release key keeps taking its nightly backups whether or not anyone has opened the screen.
- **The key can be shown again, behind the owner password.** "Shown once" is the default experience, not a security boundary — a signed-in owner already has root-equivalent power over the machine. The first showing asks for nothing; every later one verifies the owner password server-side and is not cached in the browser.
- **A wrong key is its own probe verdict.** `wrong-key` joins the probe causes and `locked` joins `absent` and `unreachable`. `openOrCreateRepository` returns a locked repository rather than throwing, a destination's `health()` reports `{ ready: false, locked: true, reason }`, and the row offers **Enter recovery key** instead of a failure. A locked repository is never cached, and never answered by creating a second one.
- **Unlocking writes nothing to the archive.** `POST /v1/destinations/unlock` checks the entered key against the destination and then keeps it in `<agentStateDir>/guest-keys.json`, `0600`, against that destination id; the destination folds it into its `repositorySpec()`, so every later command aimed there uses it and it is masked out of engine output. `POST /v1/destinations/forget-key` drops it again. A borrowed key never re-keys anything, never creates an absent repository, and never counts as this machine’s `firstUsedAt`. Passwords travel in the environment, never in argv and never in a log line.
- **Becoming the other server is the only thing that changes a key, and it happens at restore.** A restore whose manifest was written by another install id and whose address plan is not `copy` calls `identity.assumeArchiveKey(destinationId)` after verification succeeds: the borrowed key becomes this machine’s own, `recovery-key.json` records `adoptedAt`, and the borrowed copy is dropped. That is the cold-standby path, and it is deliberately not at connect time — pointing MOS at an archive is not consent to alter it. A `copy` restore stays a second machine and keeps borrowing.
- **Rejected: adding this machine’s key to an archive it does not own.** `restic key add` is additive and re-wraps nothing, so it looked free. It is not: it puts a second password on someone else’s data, once per connecting machine and again after every rebuild of that machine, with no way to see or remove the extras from MOS. `keyAdd` and `keyRemove` remain on the engine for re-keying repositories this machine already owns after a rotation.
- **Pre-release hex keys migrate lazily and are never deleted.** A 64-hex `engine-key` is renamed to `engine-key.legacy` at agent start and a recovery key generated. Every probe of a repository with this machine's key — a drive's health check, a bucket's preflight, the connection test, the open itself — goes through one engine method; when it answers `locked` and that file exists, MOS retries with the legacy key, adds the recovery key, removes the old key id, and probes again. No stored data is re-encrypted — restic wraps one data key with any number of passwords — and a drive left unplugged for months still migrates the day it is attached. Removed 2026-10-20, before alpha: a repository last opened before 0.20.0 now shows as locked.
- **Restore points name the machine that wrote them.** `source.hostname` is in manifest schema 4, which is unreleased, so nothing migrates; a manifest without it counts as this machine's. Two live servers writing to one destination is allowed and visible, not prevented. Superseded 2026-10-20: whose an archive is follows the key that opens it (`own` is this server's, anything else another's), and `writtenBy` is null rather than this server when neither descriptor nor manifest names one.

Verified 2026-09-08 by Rasmus: the home server (pre-release hex key, six apps, S3 bucket) updated, showed its recovery key, and backed up to the bucket; a fresh Hyper-V install connected the same bucket, was told the backups were written by another server, unlocked them with the entered key, listed them, and restored the whole suite — check 4.5 min, volumes 1.5 min, app runtime rebuild 11 min — with sign-in afterwards using the original owner password. One deviation, recorded as `#281`: on the replacement machine the apps were rebuilt on the backup's domain, which still pointed at the original server, so every app tile answered 404 until the domain is re-applied; nothing on screen said so.

## 2026-09-07: An Outage Answers With A Page, And Reclaiming Space Requires Proof It Is Not The Drive

Decision: Every Caddy site block that reverse-proxies Suite Manager carries a `handle_errors` handler serving `/etc/caddy/mos-status/unavailable.html` as `503` with `Retry-After: 15`. Reclaiming a mountpoint left behind on the system disk deletes only what is proved not to be a mount, by comparing the directory's device id against its parent's; every uncertain answer is "mounted", and nothing outside `/media/mos-backup` is ever considered.

Reason: Suite Manager is stopped for the whole middle of a restore, so the drills met a bare `502 Bad Gateway` at the moment the owner was most worried about their data — the one screen in recovery that explained nothing. And a drive pulled mid-backup leaves its mountpoint as an ordinary directory holding whatever was written after the drive went away, invisible again the moment the drive is plugged back in, which is why nothing ever reclaimed it.

Consequences:

- **A real error from Suite Manager still reaches the browser.** `handle_errors` catches only errors Caddy raises itself, which in a block that does nothing but reverse-proxy means an upstream it could not reach; a 404 or a 500 from Suite Manager is a response, not an error.
- **The page reaches for nothing.** No script, font, or image: anything it referenced would be a second failing request during the outage it exists to explain. It carries its own `meta refresh`, because the owner's alternative is reloading a dead tab by hand.
- **The wording never names a restore as the cause.** Caddy cannot tell a restore from an update or a crash, and a confident wrong answer is worse here than a general one.
- **The page is written by the installer and again on every reconcile**, unlike the Caddyfile beside it, which is written once because applying HTTPS replaces it. A machine updated from a release that predates the page would otherwise never receive the file its own Caddyfile points at, and a fresh install never runs the reconciler — so with only one writer a new machine served a bare `404` during a restore until its first managed update.
- **An installed Caddyfile is upgraded in place rather than re-rendered.** Re-rendering would clobber an applied HTTPS configuration, and doing nothing would have left the handler reaching new installs only — a managed update that applies half a change. `withUnavailableHandler` adds the handler to every top-level block that proxies Suite Manager and has none, found by brace depth because the installed file has been through `envsubst` and names a real host and port. It is a no-op on a file that already has them, so it runs on every reconcile. The edit is installed only after `caddy adapt` accepts it — `adapt` and not `validate`, because validate provisions the Cloudflare DNS module and fails without the token in the environment, which is exactly the machines that must not be skipped.
- **Unreferenced repository data is collected inside the job pipeline, never beside it.** Maintenance rewrites the repository with the engine's concurrency safety off, so an interrupted backup only records its destination; the collection runs at the start of the next job for that destination, which is the first moment the repository is both reachable and provably not being written to. A collection that fails is reported and cleared rather than raised — the owner asked for a backup, and refusing it over housekeeping would turn a space problem into a lost backup.
- **A whole disk with a filesystem and no partition table is a mount candidate.** It is an ordinary backup drive and the shape a whole-disk drive comes back as after a drill; a disk that has partitions stays a container whose partitions are the candidates. The system-disk guards apply to a whole disk exactly as they did to a partition.

Verified 2026-09-07: all three rendered Caddyfiles validate against the Caddy binary MOS builds, and a probe with Suite Manager absent returns `503` with the page and `Retry-After: 15` while an unmatched host still gets `404`.

## 2026-09-07: Sign-In Costs Real Work, Survives A Restart, And Records No Address

Decision: Owner passwords are hashed with scrypt at **N=2^16, r=8, p=2** — an OWASP-listed configuration — encoded as `scrypt$N=65536,r=8,p=2$<salt>$<hash>`, which records all three parameters so the next change is readable from the stored value. Verification is asynchronous and passes through a gate of two concurrent hashes with a short queue behind it. The sign-in backoff is durable, in a `login_throttle` table keyed by a SHA-256 of the account and of the client address.

Reason: The headline OWASP configuration is `N=2^17, r=8, p=1` at 128 MiB per hash. Measured on the reference machine the two are the same work — 293ms against 272ms — and MOS documents a 2 vCPU / 4 GB minimum server, so the memory is the scarce half and the 64 MiB pair buys the same security for half of it. Raising the cost eightfold is also what forces the other two halves of this entry: a 270ms hash on `crypto.scryptSync` would block the event loop for every other request, and an in-memory backoff was a budget an attacker got back by causing a restart.

Consequences:

- **Existing passwords upgrade on the next successful sign-in**, which is the only moment MOS holds the plaintext for an account it did not just create. `needsRehash` compares the stored parameters against the current ones, and the rewrite goes through `upgradeOwnerPasswordHash`, which deliberately does **not** end sessions the way `replaceOwnerPassword` does — the password did not change, so signing the owner out of their other browsers would be a cost for an upgrade they never asked for and cannot see. Hashes written before this release stay readable: an encoding naming no `r` or `p` is read with Node's defaults, which is what wrote it.
- **A wrong email now costs the same as a wrong password.** Sign-in used to short-circuit before hashing when the address did not match, which answered "is this the owner's address?" in the response time; an eightfold cost raise is exactly what would have made that audible.
- **Hashing is bounded, and says so when it is saturated.** Sign-in is unauthenticated, so anyone who can reach the port can ask for 270ms of CPU and 64 MiB. Past two concurrent hashes and a queue of eight, MOS answers `503` with `Retry-After` rather than growing a backlog that would also starve the threadpool the rest of the process needs for disk I/O.
- **The durable backoff stores keyed digests, not the address or the email.** An unsalted SHA-256 of an IPv4 address is a 2^32 guess away, so the keys are HMACs under a per-install secret kept in `login-throttle.key` beside the database and never in it: the rows alone do not reverse. Deleting the file is safe — a new one is made and the old entries age out on the one-hour TTL — which is what makes this reversible. Entries are pruned on every write, so the table stays small and needs nothing scheduled.
- **A browser the owner has signed in from before skips the account-wide backoff.** That bucket is the one that cannot tell the owner from whoever is guessing their email: one address at two wrong attempts a minute kept the owner out from every address for 70–100% of the time, for as long as it kept going. A successful sign-in now sets a random-token cookie whose hash MOS keeps (the OWASP device-cookie pattern, the same shape as a session), and a sign-in carrying a known token is judged on the address bucket alone — so a stolen cookie is worth exactly what any single address gets, and never skips the password. A known browser's success clears only its own address, because clearing the account bucket would hand the guesser a fresh budget on every owner sign-in. Changing the password forgets every known browser except the one that changed it. A browser without the cookie — a new laptop, cleared cookies — waits exactly as before, which is the accepted cost: the alternative, scoping the account bucket per address, would give a guesser with many addresses many budgets.
- **The session and known-browser cookies have one name per transport** (2026-10-22): `mos_session` and `mos_known_browser` with `Secure` over https, `mos_session_http` and `mos_known_browser_http` over http. Browsers refuse to let a plain-http response replace or clear a Secure cookie of the same name, so a browser that had used the https address could not sign in at the http one while the certificate was pending or lost: the login answered 200 and nothing stuck. The browser decides which names reach the server (both over https, never the Secure one over http) and MOS reads whichever arrives, the transport's own name first, so a session begun before the certificate arrived carries over to https. Logout over https clears both; over http it can clear only its own.
- **A throttled sign-in tells the owner, by email, once a day.** The throttle stops the guessing; the message is what makes it visible before the owner next signs in. It carries counts and the server name, never an address, and the daily window is claimed before the relay is tried, so an attacker who can provoke a throttled attempt cannot make MOS open a relay connection at will or hammer a broken one. This is the first message MOS sends on its own behalf; the relay page's "MOS never uses it for itself" narrows to "never for anything but telling you about your own server".

## 2026-09-06: A Bucket Is A Destination, Not A Subsystem — restic Speaks S3, And MOS Speaks None

Decision: An object-storage destination is a stored connection (endpoint, bucket, optional folder, key pair, optional region) that resolves to a restic repository at `s3:<endpoint>/<bucket>/<folder>/MOS-backups/repository`. **MOS implements no part of the S3 protocol.** All bucket traffic is restic's, credentials reach it through `AWS_ACCESS_KEY_ID`/`AWS_SECRET_ACCESS_KEY` in its environment and never on its command line, and they are stored root-only in the backup agent's state directory, which `managedStateTargets` classifies machine-local and never backs up.

A drive and a bucket are the same thing to everything above `system-agents/backup/destinations.cjs`: both answer whether they are there, how much room is left, open a repository, and list, read, write or remove a restore point. The pipeline, the schedule, retention and the delete job were not taught about object storage.

Reason: A request signer written here would be a second, far less exercised implementation of the one detail that must be exactly right for every provider, and it would need its own retry, redirect and error-code handling. restic's S3 backend already works across AWS, Backblaze B2, Wasabi, R2, Tigris, Garage, Ceph and MinIO. The cost of that choice is that MOS cannot put a plain file next to the repository, which is what the next decision follows from.

Consequences:

- **A restore point's manifest is a snapshot in the repository, not a file beside it.** On a drive it stays a checksummed sidecar exactly as before; in a bucket the manifest and the owner's note are stored with `restic backup --stdin`, tagged `mosrole:manifest` and `mosrole:note` alongside `mosjob:<id>`. They inherit the repository's own authentication rather than a checksum stored next to what it protects, and one `forget` removes a restore point whole. Nothing migrates: drive layouts are untouched.
- **Listing a bucket costs network, so a bucket keeps a local index.** Manifests never change once written, which is what makes the index safe between refreshes; only the snapshot listing is re-read, and a manifest whose snapshot id is unchanged is never fetched again. The index is a cache and never the authority — deleting it rebuilds it from the bucket, which is also how a replacement machine would find backups it never wrote.
- **A locator is no longer always a path.** A restore point in a bucket is named `object:<id>#<jobId>`. The wire field stays `backupPath`, because job records and the restore journal on installed machines already carry that name.
- **No free-space precheck, and no liveness proof before the manifest.** Object storage sells what is stored rather than reserving it, so there is no number to refuse a backup against; the provider refuses a write that is genuinely over a limit. A drive must be proved still mounted before its manifest is written, because the directory outlives the mount and the write would silently land on the system disk — a bucket has no such shadow, so probing again there would let one dropped packet discard a backup that had already succeeded.
- **Each destination is an independent repository.** Backing up to a drive and to a bucket is two backup runs producing two isolated copies, not a mirror; nothing replicates one into the other.
- **The key still never leaves the machine, but the owner holds a copy of it.** This was the decision's sharp edge: offsite storage is exactly the case where the server is gone. Resolved 2026-09-07 by the recovery-key decision above — the owner is shown the key once, a replacement machine enters it against the same bucket, and the connect dialog says what the copy on the server does and does not protect.

Verified 2026-09-06 against MinIO and against a real third-party provider (Tigris) from the lab VM: connect, first backup, integrity check reading every snapshot back, note edit, deduplicated second backup, delete with space reclaimed, a scheduled backup marking itself automatic, index rebuilt from the bucket after being wiped, and a **whole-suite restore from the bucket** that passed verification and removed a marker planted after the backup was taken.

## 2026-09-06: The Backup Schedule Is The Agent's Clock, And Retention Only Prunes What The Schedule Made

Decision: Automatic backups are driven by a timer inside `mos-backup-agent` (`system-agents/backup/scheduler.cjs`), not by a systemd timer unit and not by Suite Manager. The schedule is one root-owned file, `schedule.json`, in the agent state directory; the agent exposes it on `/v1/status` and takes changes on `POST /v1/schedule`. A due schedule calls the same `createJob('backup', …)` an owner's click calls, then watches the resulting job like any other caller. Times are wall-clock times in a zone stored with the schedule, and each restore point records `backup.initiator` so a scheduled backup is distinguishable from one an owner took.

Reason: The roadmap said systemd timer. It is the wrong home. An `OnCalendar=` schedule lives in a unit file, so every edit an owner makes to a setting becomes a system-file rewrite plus a `daemon-reload` in territory only reconciliation may touch. Worse, a timer firing an independent process would have to re-derive the things the agent already owns and enforces — the one-at-a-time job pipeline, mount liveness, the interrupted-restore block — or race them. Putting the clock beside the queue means a scheduled backup is not a second kind of backup: it inherits every refusal, and there is no path into the repository that skips the stop-and-quiesce sequence.

Suite Manager was never a candidate: it is the unprivileged component and the one that restarts during its own updates.

Consequences:

- **A missed window produces exactly one backup.** Due-ness is decided by comparing the most recent occurrence against `lastRunAt` and the moment the schedule was configured, not by counting elapsed time. A machine asleep at 3am backs up once shortly after it wakes; a machine off for a month does not wake up owing thirty. The `configuredAt` floor is what stops enabling a 3am schedule at noon from immediately running "today's".
- **A disconnected drive is a wait, not a failure.** The owed run stays owed until the drive returns or the next occurrence supersedes it, which is the ordinary case for a backup disk that lives in a drawer. Verified on the lab VM: the drive was unmounted before the window, the schedule reported waiting, and the backup ran within 30 s of it coming back.
- **The drive is identified by the repository on it, not by its mount path.** A reconnected drive can land on a different path; the repository id recorded with the schedule finds it. Drill-verified by remounting the lab drive at a different path and watching the owed backup run there.
- **Retention never deletes a backup an owner took.** It prunes only points whose manifest says `initiator: schedule`, oldest first, and only after a new backup has succeeded — so the suite is never left with fewer copies in exchange for nothing. A manifest without the field predates this feature and counts as the owner's, which is the answer that never deletes on a guess. Deletes go through the existing queued delete job, one at a time, because each rewrites the shared repository.
- Times are stored with an IANA zone captured from the browser that set the schedule, and preserved after that. A server in UTC and an owner who is not is the common case, and "back up at 3am" has to mean the owner's 3am. Opening MOS from a laptop in another country does not silently move the window; there is no control to change the zone afterwards short of clearing the schedule.

## 2026-09-06: The Backup Storage Engine Is restic, And It Is The Only One

Decision: MOS stores backups in a restic repository, pinned to 0.19.1 and installed into `/usr/local/libexec/mos/restic` by both host paths — the installer, which a machine that already exists never runs again, and reconciliation, which every managed update runs. Installing it in only one of them is the same rule-7 hazard as a unit written in only one: the first shape of this was reconciliation-only, and a freshly installed machine's first backup failed on a missing engine. Kopia is deleted — the module, the pinned release, the `MOS_BACKUP_ENGINE` environment variable, the `ENGINE_NAMES`/`engineNameFromEnv` selection, the base class the two implementations shared, and the comparison harness that chose between them. `system-agents/backup/engines/engine-restic.cjs` is now one file holding both the process plumbing and the CLI knowledge; `engine.cjs` keeps only the on-destination layout and a `createEngine()` that takes no engine name. Reconciliation removes a `kopia` binary it finds on a machine that carried the dual build. The engine name still travels in each destination's descriptor and each manifest, so a drive can always say what wrote it and a MOS that does not speak that format refuses it rather than writing into it.

Reason: The two were close enough that the choice had to be measured, and the measurement had to be at a scale that resembles a real machine rather than a test fixture. Both engines ran the same 15.4 GB corpus — 1,600 unique 4 MiB photo-shaped blobs, four 512 MiB videos, 3 GiB of compressible database dumps, 4,000 documents, 10,000 tiny files, a 2 GiB deliberately duplicated tree, and mixed uid/gid, setuid and symlink cases — sequentially on the 2-core, 4 GB lab VM, through the real engine modules rather than the CLIs.

| | restic | Kopia |
| --- | --- | --- |
| initial backup | 39.8 s, 144 MB peak RSS, 9.70 GB stored | 37.1 s, 241 MB, 9.76 GB |
| incremental | 1.1 s, 105 MB | 0.6 s, 153 MB |
| restore (26,149 entries) | **13.8 s, 183 MB, 0 metadata differences** | 54.4 s, 450 MB, 7 directory mtimes wrong |
| replacement-machine restore | 15.2 s, 196 MB | 56.0 s, 393 MB |
| forget + reclaim | 1.7 s, 75 MB | 0.6 s, 170 MB |
| deep verify of the whole repository | **9.2 s, 110 MB** | 118.2 s, 257 MB |
| flipped byte in the largest object | refused | refused |

Kopia wins the two backup-side wall-clock axes by small margins. restic wins restore by 4×, whole-repository verification by 13×, peak memory on every operation, and is the only one of the two that restored every directory timestamp exactly. Memory was named in advance as the axis able to overturn the standing preference for Kopia, and it did — but the decisive numbers turned out to be restore and verify, which is the right way round for a recovery feature: an owner meets those two on their worst day, and both run on the modest hardware MOS targets.

Consequences:

- The temporary seam is gone rather than kept "in case". A second engine would be a new decision with new drills, not a configuration switch, and there is no supported way to ask for another engine.
- `restoreGuarantee` is `verified` for restore points. The claim was re-earned on the encrypted repository by the machine-level drills of 2026-09-05/06 — mount-liveness refusal at job start and at completion, a drive pulled mid-backup, absence reconciliation on real Docker volumes, uid/gid and setuid fidelity, `kill -9` mid-`restoring-volumes`, and a real power cut mid-`reconciling-apps` with journal, rescue copy, acknowledgement gate and recovery restore all holding — plus the zero-difference 15.4 GB restore above.
- restic ships its Linux binaries bzip2-compressed only, so reconciliation installs `bzip2` when a host lacks it. That is a real cost of this choice and is stated where it happens.
- The second independent implementation of the format (`rustic`) is a stronger answer to **B3** than any promise MOS could make about a format only one program reads.

## 2026-09-06: A Backup MOS Cannot Read Is Listed, Never Restored, And Always Deletable

Decision: Restore accepts schema version 4 only. The tar-bundle read path of versions 2 and 3 is deleted along with everything that existed to serve it: `validateLegacyBundle`, `importBundle`, the per-backup download and upload endpoints on both the agent and Suite Manager, the file-picker upload panel in the UI, and the `extractArchive` adapter method. A pre-4 backup still sitting on a drive is still listed, marked `restorable: false`, and carries exactly one action — Delete — which removes its directory. Restore and check refuse it before a job is queued, in one sentence naming the format and the version that can still read it.

Reason: Two formats meant two of everything — two validation paths, two delete branches, two guarantee levels, and a manifest field (`storage`) whose only job was to say which. Keeping a read path alive for backups that MOS stopped writing in 0.19 is the kind of compatibility that quietly becomes permanent. Removing it is a breaking change and is logged as one.

Listing them anyway is the part worth stating: a backup MOS refuses to read still occupies real space on the drive, and an owner who cannot see it cannot reclaim that space. Hiding it would make the drive's free-space number unexplainable. So the tombstone stays, with the one operation that is still meaningful.

Consequences:

- **Breaking:** an unencrypted bundle from 0.19 or earlier cannot be restored by this release. The recovery path for one is MOS 0.19 or earlier.
- Moving a backup between machines is no longer done by downloading a file. The repository on the drive is the portable artifact: attach the drive to the replacement machine and restore from it. The replacement-machine path is drill-verified with nothing carried over but the repository and its key.
- A retired-format backup left on a drive is no longer listed at all (2026-10-20, with the archive layout); `restoreGuaranteeFor` reports `verified` for the restore points it does list.
- The validation report renamed `bundlePath` to `backupPath` and `software.bundleVersion` to `software.backupVersion`, and dropped `storage`, which now has one possible value.

## 2026-09-02: A Privileged Command That Fails Says Why, And Never What It Was Told

Decision: Every host agent runs its privileged commands through one runner, `system-agents/lib/command-output.cjs`, which keeps a bounded rolling tail of what a command writes and returns the last 60 lines (at most 8 000 characters) with a failure. The agents attach that tail to their fixed error sentence as `details`: the apps agent for `docker build`, `docker run`, network and remove steps, and for a health timeout each container's state and last log lines; the HTTPS agent for `caddy validate` and the reload, and what Cloudflare answered; the Homepage agent for validation, restart and reload, plus the unit's own journal tail read before the rollback restarts it; the update worker for each apply step, with the tail stored on the job record. Suite Manager persists these as it already persisted app failures — `app_operations.diagnostics`, `https_settings.last_apply_diagnostics`, the update job's `output` — shows them under `AdvancedPanel reveal="on-failure"` on the screen that reports the failure, and writes them into the diagnostics bundle, whose `WHAT LOOKS WRONG` summary now leads with a failed platform update or HTTPS apply.

The command line is never captured. A failure is described under a label the caller chose — `docker build for service "web"`, `npm run build:client` — and the runner does not know the argv exists. Output is masked twice, both times by exact value: the agent masks what it materialized itself (a service's secret-shaped environment values, the Cloudflare token) before the text leaves root, and Suite Manager's `redaction.cjs` masks it again against every secret it holds before the text reaches SQLite.

Reason: This amends a stated security property. `system-agents/README.md` promised that the HTTPS agent's errors "never include request values or command output", and the other agents ran everything with `stdio: 'ignore'` in the same spirit. The property protected the wrong thing. The hazard in an agent's error path is not what a command printed but what it was told: app containers are started with materialized secrets on their argv, so a single echoed command line leaks every secret of an app at once, while a build's stderr is the one thing an owner needs and almost never contains a secret. Treating output and arguments as one category meant the bundle carried every failure without its cause — a failed `docker build` was indistinguishable from any other failed `docker build` — on machines nobody can SSH into. Separating them keeps the real guarantee (no argv, ever) and drops the one that was costing the diagnosis. Masking by exact value on both sides, rather than by shape, is the same choice the logger and the bundle already made: the components involved hold the plaintext, so there is nothing to guess.

Consequences:

- The runner is the only way an agent runs a command, and unit tests on it prove that the argv never appears in a failure, that the attached tail is bounded, and that the rolling window is larger than the tail so a masked value cannot straddle its edge.
- The HTTPS agent's response contract changed: a failure now carries the agent's own `code`, `statusCode` and `details` where every failure was previously `HTTPS_AGENT_REQUEST_FAILED`/400, and Suite Manager forwards the code, so an owner sees `HTTPS_CADDY_VALIDATION_FAILED` or `HTTPS_RESTORE_FAILED` rather than one generic code. Both sides ship in the same managed update.
- The update job record gained `output`, set only on failure. Suite Manager caps it again at 20 000 characters on the way through `normalizeJob`, and the worker's full stream still reaches the transient unit's journal through the runner's `echo` mode.
- Update steps have a one-hour deadline. Previously a step that hung held the job open forever and blocked every later update; now the job fails with a reason that says which step did not finish. A command the runner stops is stopped together with the process group it started, because `npm run` and `docker build` do their work in children that inherit the output pipes, and signalling only the parent would leave the hang in place.
- `buildOperationDiagnostics` moved from `apps/` to `diagnostics/` because it now serves HTTPS failures as well as app operations; there is still one redaction implementation and one diagnostics shape.
- A Homepage apply failure's `details` are the output of `caddy` and `systemctl`, so the Customize screen keeps them under the shared disclosure rather than inline beside the validation sentences that were already there.
- Roadmap theme **I** is deleted: its gate — the bundle contains the reason for every failure class, including a privileged command that failed — is met.

## 2026-09-02: A Marketing Screenshot May Arrange Which Release A Machine Is On, And Nothing Else

Decision: The E2E capture run may photograph a screen whose API response was intercepted and rewritten, under an enforced allow-list. `test/e2e/support/screenshot-stubs.mjs` fetches the live response through Playwright's `page.route`, rewrites a named set of fields, and serves the result to the browser. Suite Manager is unchanged: no stub mode, no fixture flag, no env var, no branch. The stubbable set is version numbers, update availability, track identity, and the changelog summary that follows from them. Privacy posture, review status, permission diffs, structural change lists, package digests, compatibility verdicts, app counts, and catalog freshness are not stubbable, and every field a transform touched is diffed against the list so an unlisted path throws rather than reaching a screenshot.

Reason: Two screens the public site needs pictures of describe states the capture lab structurally cannot reach. The Hyper-V VM installs official packages from its own `staging` checkout while the catalog is read from `main`, so `staging` always leads and no installed app is ever behind its catalog entry — `app-update-review.png` has never existed in git history, and Tour entry #6 has therefore never rendered. The same VM follows a branch track, so its Updates screen reads "Staging branch" and a commit hash rather than the release numbers an owner sees. Neither is a lab misconfiguration; both follow from how the lab has to work.

The line drawn is that the **UI must be genuine and the data shape must be one the server really produces; only which release the machine happens to be on is arranged.** That is the standard a product demo is held to, and it is the standard MOS can defend: the screenshot shows the real components, the real styling, and a payload the backend genuinely emits. It is *not* acceptable for anything the screenshot asserts as a claim about MOS — a privacy grade, an app's permission diff, how many apps are reviewed. Those are the claims the site is making, and a picture of a claim MOS did not produce is a false claim however the pixels were made.

Consequences:

- The allow-list is code, checked on every stub, and asserted field-by-field in `test/unit/screenshot-stubs.test.mjs`. Widening what a screenshot may fake requires editing both, which is the point.
- The stable-track capture reads the repository's own `CHANGELOG.md` — newest released section as the target, the one before it as installed, its bullets as the release notes — so the release notes on the public site are MOS's real release notes for a real release.
- The app update review dialog shows the real comparison of the real package pair. For two identical packages that means "No structural changes detected", which is honest; the changes list is never synthesized to make the screenshot busier.
- A run that finds a genuine update photographs it without arranging anything, and says nothing. Arranged captures announce themselves in the run output, so the two are distinguishable after the fact.
- A transform whose input lacks what it needs throws, the capture logs a warning, and no file is written. A Tour entry with no screenshot does not render, so the failure mode is a missing section rather than a wrong one.
- Stubbing is scoped to one capture and unrouted immediately, and each capture reloads its screen against real responses before the run continues. No assertion in the regression may read arranged data; if one ever does, the suite is reporting on a machine that does not exist.

## 2026-09-01: One File An Owner Can Hand Over, Collected By A Root Agent That Takes No Instructions

Decision: A new root agent, `system-agents/diagnostics/`, runs on `/run/mos-diagnostics-agent/agent.sock` under `root:mos-agent` with mode `2770`. It exposes status and one `collect` operation, and that operation takes **no request body**. The collector list — MOS unit journals, `mos-*` container logs, and fixed host facts — is compiled into `agent-core.cjs`. Suite Manager merges the result with what only it knows, redacts by exact value, and serves it from `GET /suite-manager/api/support/bundle` as one `text/plain` attachment. Settings leads with a **When something is not working** panel that is deliberately not behind Developer mode. Its copy names three readers — the owner, someone they ask, an AI assistant — because an owner who can debug their own server is as likely to press it as one who cannot.

Reason: The support flow this exists for is an owner who cannot describe what is wrong being told "open Settings, click this, send me the file", and a maintainer feeding that file to an AI agent. Every part of the design falls out of those two sentences. It is one text file rather than an archive because attaching it is the fragile step and because the reader needs no unpacking step. It leads with a derived `WHAT LOOKS WRONG` summary because a raw journal dump cannot be read by a person in a hurry or by a model with a context window. Healthy units and containers contribute a status line and a forty-line tail while troubled ones get four hundred, so a bundle from a working machine is small and a bundle from a broken one spends its budget on the broken part.

The agent taking no input is the whole security argument, not an ergonomic choice. A root process that reads arbitrary host state on behalf of an unprivileged web app is an arbitrary-file-read primitive the moment a request can steer it, so the list is compiled in and a unit test asserts `collect` has no parameters. It deliberately captures command *output*, which the other agents do not — that output is the diagnostic — but still never captures command *arguments*, because app containers are started with materialized secrets on their argv.

Consequences:

- A new privileged surface exists on every install. It is read-only, unsteerable, and its socket is reachable only through `mos-agent`, but it is privileged and should be reviewed as such.
- The agent performs no redaction, by design: Suite Manager holds the plaintext of every app secret and is the only component that can mask by exact value. Nothing the agent returns reaches disk or a log line before that runs.
- This wires the `secretProvider` hook the logger left unwired. `collectRedactionSecrets` walks the secret files on disk rather than joining across config and env rows, so a secret belonging to an instance whose rows were deleted is still masked — exactly the one a stale log line carries.
- Redaction runs once over the finished text. That is safe here and would not be in the logger: plain text has escaped nothing on the way in, so an exact-value match still matches.
- The file reports how many secrets were checked for and how many values were masked. A bundle whose secret set arrived empty says so in capitals rather than implying it masked something.
- **Hostnames and local IP addresses are kept.** They are identifying but not secret, and a route failure cannot be diagnosed without them. The file states this in its own header, so an owner knows what they are sending before they send it.
- The endpoint requires a signed-in owner. An owner locked out of Suite Manager cannot produce a bundle; an unauthenticated export describing the machine would be a reconnaissance endpoint, and that trade is made deliberately in favour of the latter risk.
- Both install paths install and start the agent — the bootstrap for new machines and `reconcile-system.cjs` for every managed update — with a test asserting it, because a new unit wired into the installer alone would exist only on reflashed machines.
- The five `cloud-path-lock` digests moved again. Verified the same way: every rendered installer changed in bytes and not one `echo` line did.

## 2026-09-01: MOS Writes Down Why Something Broke, In One Bounded Machine-Readable Format

Decision: Suite Manager logs one JSON object per line to stdout and nothing else. journald captures it, so MOS owns no log files and no rotation. Every record carries `ts`, `level` and `event`, and a caller cannot overwrite those three. Fields are bounded — 2 000 characters each, 12 stack frames, 16 000 characters per record — and truncation states how much it removed rather than cutting silently. The catch-all request handler, which previously classified an internal error, returned `Internal server error.` and wrote it nowhere, now logs it with the method and the path and mints an eight-character `reference` that goes out in the response body, so a screenshot and a journal line can be matched without guessing at timestamps. A handled 5xx, such as an agent that did not answer, keeps its own message for the owner and gets no reference, but still leaves a `warn` line: the server failed either way. An error that wraps another, as every agent client wraps the socket's own error, logs that `cause` with it. The query string is never logged, because it carries claim tokens.

A failed app operation is written to `app_operations` with its stage-specific error code and bounded free-text diagnostics, redacted **on the way in**. Suite Manager holds the plaintext of every app secret, so redaction is by exact value rather than by guessing at token shapes; values under six characters are skipped, because masking them would shred the surrounding text and prove nothing. An owner is shown one plain sentence about what happened and what to do; the code, the operation and the agent's own output sit under `AdvancedPanel reveal="on-failure"`. A failure stops being reported the moment any later operation on that app succeeds.

App containers are created with `--log-opt max-size=10m --log-opt max-file=3`, and journald is pinned to `Storage=persistent` with `SystemMaxUse=200M` and `MaxRetentionSec=1month` by the bootstrap script.

Reason: The whole point of the beta window is friend-testers hitting failures on machines nobody can SSH into, and MOS was blind in a way an export button would not have fixed: the backend's entire logging surface was a boot banner, the top-level handler discarded every internal error, and `app_operations.diagnostics` had been designed, shipped, and never written to by anything. The owner saw `APP_RUNTIME_APPLY_FAILED`; so did the maintainer, the database, and any bundle that might have been exported. The bounded, machine-readable shape is chosen for three readers at once — a person tailing the journal, a diagnostics bundle small enough to hand over, and an AI asked to explain a failure — and all three are served by the same constraint, which is that no single pathological failure may dominate the output.

Redaction is at the write, not the read, because this text lands in SQLite and SQLite lands in every backup bundle: anything left in it is left in it permanently. Container logs are capped per container rather than through a daemon-wide `daemon.json` default, because changing that requires restarting dockerd, which stops every running app; existing containers pick the caps up the next time their app is applied or updated. Journald was already persistent, but by accident: Ubuntu ships `Storage=auto` and its systemd package creates `/var/log/journal`, and `auto` means persistent precisely when that directory exists. Stating it removes the dependency on a directory something else created. The cap is the half that was actually missing — upstream leaves `SystemMaxUse` unset, so the journal may grow to 10% of the filesystem, which on a small VPS is gigabytes on the same disk the apps need.

Consequences:

- A 500 response gained a `reference` field. Nothing consumes it yet; it exists to be quoted.
- `MOS_LOG_LEVEL` selects the threshold and defaults to `info`.
- Both install paths get the journald configuration from one place: the image bake embeds the same rendered bootstrap script the cloud path runs.
- The five `cloud-path-lock` digests moved. Every rendered installer changed in bytes and not one `echo` line did, so nothing the published walkthrough shows on screen changed and no re-recording was needed. That comparison — echo lines, not digests — is the bar for moving them again without re-recording.
- Redaction runs on each value before it is serialized and before it is truncated, and one module (`suite-manager/backend/src/redaction.cjs`) is the only implementation. Both orderings are load-bearing rather than incidental: redacting the finished JSON line would stop matching any secret containing a quote, a backslash or a newline, because escaping changes the bytes — silently under-redacting exactly the passwords most likely to contain punctuation — and redacting after truncation would leave a secret straddling the cut as a readable fragment. A second copy of this that disagreed about either would leak on the values the other masked.
- The logger takes a `secretProvider` hook that is deliberately left unwired. Enumerating every app secret on every log line is per-record disk I/O for a risk that what is logged today — an error message, a bounded stack, a method and a path — does not carry. Roadmap **I7** wires it, where the cost is paid once per export.
- Roadmap **I2** was left unshipped here: the host agents still ran privileged commands with `stdio: 'ignore'`, so a package's failed `docker build` still discarded its reason. It amended a stated security property in `system-agents/README.md` and was argued before it was built; see the 2026-09-02 entry above.

## 2026-08-08: Machines Carry Whether They Are Disposable, And Both Installer Doors Land On The Published Release

Decision: The installer contract carries `MOS_DISPOSABLE_LAB`, a fact about the machine, rather than flags naming the features it unlocks. It is set only by the `lab` seed profile, defaults off, and is never inferred from anything else. The lab reset endpoint — which deletes every installed app's containers, networks and volumes — is gated on it alone. That endpoint is unauthenticated and must stay so: the end-to-end suite calls it to return a machine to first-run, when no owner account exists to authenticate as. Its containment is therefore absence, not authorization, and the release build fails if a publishable seed carries it. Separately, `get.myownsuite.org` resolves GitHub's `releases/latest` — the same call the update agent makes — so the hosted one-liner and the USB image both install the published release.

Reason: The flag was previously derived from the `usb-autoinstall` front door, which is shared by the disposable Hyper-V lab VM and every downloaded image, so a front door could not tell them apart. Two independent code paths made that same inference and v0.16.0 shipped an unauthenticated wipe endpoint to anyone who flashed it. A name that describes the machine cannot be re-derived from network shape by a later reader; a name that describes a feature invites exactly that. The installer channels had the mirror-image problem: production resolved `main` HEAD, so a fresh cloud install ran unreleased commits while its `VERSION` file, and therefore its update check, still reported the last release.

Consequences:

- `MOS_DISPOSABLE_LAB` replaces `MOS_LAB_RESET_ENABLED` in `bootstrap-contract.env` and the Suite Manager unit. A machine whose contract predates the name reads as not disposable, which closes the endpoint on v0.16.0 installs when they next update, and turns lab reset off on a lab VM that is updated rather than reflashed.
- Publishing a release switches the hosted one-liner on its own. The stable Worker is not redeployed per release.
- The USB image still pins its tag at build time, because its bootstrap script is generated at build time and would otherwise run against source it was never written for. Making that image version-independent means turning its seed into a launcher, which is not decided here.

## 2026-08-07: Releases Publish A Flashable Installer Image, Built By The Pipeline And Free Of Machine Identity

Decision: Pushing a `v*` tag is the entire release. `.github/workflows/release.yml` refuses a tag that is not on `main`, re-runs `npm test` and `npm run release:check -- --release <tag>`, renders the installer seed pinned to the tag, builds the ISO, uploads it to the Cloudflare R2 bucket `mos-downloads`, and only then publishes the GitHub Release with the download link and SHA256. `npm run release:prepare -- X.Y.Z` is the one command that prepares a release: it creates `release/vX.Y.Z`, writes `VERSION` and `releases/stable.json`, rolls `## [Unreleased]` into a dated section, and runs the same strict gate the pipeline runs. The published image is served from `downloads.myownsuite.org`, not as a GitHub release asset, because the Ubuntu 24.04 base puts it at ~3.2 GiB against a 2 GiB asset cap. Two properties are enforced before the build starts and are release-stopping: the seed must pin the tag rather than a branch, and it must carry no password. Nothing about a machine's identity or credentials may originate in the image — the console login is generated on first boot and handed over once through Suite Manager, and SSH host keys are generated on the target.

Reason: One image is flashed by everyone who downloads it, so anything decided at build time is shared by every install and extractable from the file. Building it once in CI also removes Node and Docker as prerequisites for the own-hardware path, which is what made that path technical at all. Having local preparation and CI run the same gate means there is one definition of "ready to release" and no way for them to disagree.

Consequences:

- `main` is protected (PR required, CI required, no force pushes) and the repository allows merge commits only, because a squashed release PR would rewrite the commit the tag is meant to point at.
- R2's S3 credentials live in `R2_ACCESS_KEY_ID` and `R2_SECRET_ACCESS_KEY`; the S3 API is required because a multi-gigabyte upload needs multipart. `CLOUDFLARE_API_TOKEN` belongs to the site deployment and is not interchangeable.
- The workflow can be run manually to rehearse the build without publishing; those artifacts go to `dry-run/` and are never linked.
- R2's free tier holds roughly three images. Superseded releases will eventually need their notes repointed before a lifecycle rule expires their objects.
- A published image is frozen at release time, which makes the update path on first boot load-bearing for anyone flashing an older download.
- Still open, and not covered by this decision: booting the published image in CI before it publishes, and what an unattended installer may do to a stranger's disk.

## 2026-07-21: MOS Public Site Deployment Cutover To GitHub-Built Cloudflare Pages Deploys

Decision: The MOS public site (`site/`, landing page + docs) replaces the preserved MOS1 site as the deployed source for `myownsuite.org`. Deployment moves from Cloudflare Pages git-integration builds to GitHub Actions direct upload: `.github/workflows/deploy-site.yml` builds `site/` from a clean install and runs `wrangler pages deploy` on pushes to `main` (production) and `staging` (aliased preview) only. No other branch deploys, and the Pages project's own git-integration builds must stay disabled so the workflow is the single deployment path. Root `npm run build` and `wrangler.toml` (`pages_build_output_dir = "site/dist"`) now target `site/`; the MOS1 reference site is no longer built in CI and `site-mos1-reference/` remains only as frozen reference content. The workflow authenticates with the `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` repository secrets.

Reason: The rebuilt MOS site is good enough to replace the MOS1 story the live site was still telling, and building in required CI before deploying removes the failure mode where the launch surface breaks only inside Cloudflare's build environment. Restricting deploys to `main` and `staging` keeps feature branches from publishing previews of unreviewed content.

Consequences:

- This supersedes the public-site continuity part of the 2026-07-11 decision below; the MOS1 site is retired from CI and deployment.
- Rollback path: revert the deploy workflow, `wrangler.toml`, and root build script in one commit to restore the previous MOS1 deployment contract (and re-enable the Pages git integration if reverting all the way to dashboard-driven builds).
- The `MOS Site` CI job stays required on every branch; the deploy workflow additionally gates deployment on its own clean build.
- Cloudflare credentials live only in GitHub repository secrets, never in the repo.

## 2026-07-11: Post-Cutover Repo Hygiene And Public Site Continuity

Decision: `AGENTS.md` is the single tool-agnostic agent instruction file; `CLAUDE.md` exists only as a loader pointer for Claude Code, and tool-specific rule folders (`.codex/`, `.agents/`, `.clinerules/`) are removed. The deployed public site keeps building from the preserved MOS1 source: `site-mos1-reference/` embeds frozen MOS1 technical reference copies under `src/reference/` (taken from `archive/mos1-main-snapshot`) instead of reading live `apps/` packages, root `npm run build` builds it, and Cloudflare Pages output is `site-mos1-reference/dist`. Release metadata guardrails (`npm run release:check`) cover root `VERSION` and `releases/stable.json` only until MOS gains stable release-track managed updates.

Reason: The cutover left agent rules split across tool-specific folders, silently broke the public site build by making MOS1 docs import MOS package READMEs (or removed paths), and dropped the `hooks:install`/`release:check` guardrails that root docs still referenced. The public site documents the latest published release, which is still MOS1, so it must stay buildable and deployable without depending on removed MOS1 runtime paths.

Consequences:

- New hard agent rules go to `AGENTS.md`; durable working context goes to `docs/codex-notes.md`; no new tool-specific rule folders.
- The MOS1 site is content-frozen: factual fixes only, no new product docs; the MOS public site rebuild happens under `site/`.
- CI runs the MOS workspace checks, the release metadata check, and the preserved public site build; paid/destructive smoke and full E2E remain human-run.
- A Suite Manager release metadata file returns, with `release:check` coverage, when MOS stable-track managed updates land.

## 2026-07-10: MOS Replaces MOS1 As The Default Repository Layout

Decision: MOS is the default root layout. The former isolated workspace has moved to root-level `suite-manager/`, `apps/`, `system-agents/`, `infrastructure/`, `scripts/`, `shared/`, and `test/` paths. The old MOS1 root shape is preserved on `archive/mos1-main-snapshot`; the old public site source remains in `site-mos1-reference/` only as reference while the MOS public site/docs are rebuilt later.

Reason: MOS is now validated enough to replace the isolated lab shape, and there are no external MOS1 users whose migration blocks the repo default. Keeping MOS in a nested workspace would make installers, managed updates, docs, package paths, and contributor behavior keep carrying a temporary architecture.

Consequences:

- New development should target the root MOS layout and `staging` integration branch.
- Installed bootstrap/update/reconciliation paths use `/opt/mos/repo/...`.
- App runtime build contexts use `apps/<app-id>`.
- Root npm commands such as `npm test`, `npm run build:client`, and `npm run install:render` operate directly on the active workspace.
- MOS1 runtime code is not kept in the active root layout; use the archive branch for recovery or reference.
- Public landing page and end-user docs cleanup is deliberately deferred from the functional cutover.

## 2026-07-08: MOS Homepage URL Reconciliation Is Metadata-Scoped

Decision: MOS Homepage URL reconciliation is driven by MOS metadata, not by blind URL search/replace. Plain user-authored links remain untouched. MOS catalog app tiles are updated only when their stable Homepage entry ID matches an installed app instance. Non-catalog LAN/home-service tiles are updated only when they carry structured `mos.proxy` metadata, which regenerates the public URL and Caddy route from the current domain state.

Reason: Homepage can intentionally contain unrelated internet shortcuts, MOS-owned app package shortcuts, and user-managed LAN apps exposed through MOS HTTPS. DNS/domain changes should repair the two MOS-managed classes without corrupting arbitrary links that happen to use old domains or HTTP.

Consequences:

- App package routes and Homepage customization routes remain separate generated outputs.
- HTTPS/DNS-01 apply may trigger app runtime route reapply and Homepage projection reconciliation, but it must not rewrite unannotated links. Homepage/home-service reconciliation runs as its own phase, and per-app runtime failures are reported as partial reconciliation instead of silently turning HTTPS apply into a misleading success.
- Catalog app widget URLs follow the app's current public URL when the tile is MOS-owned by app instance ID.
- Home-service proxy routes follow `mos.proxy` metadata and current domain state; the source Homepage template remains the user-facing ownership document.

## 2026-07-04: MOS App Integrations Use Capability Relationships

Decision: MOS models optional app-to-app integrations as capability relationships between independently installable packages. A provider package exports a capability, a consumer package imports a compatible capability, and Suite Manager records an explicit relationship with its own lifecycle, projections, and redacted secret grants. ONLYOFFICE is an independent document-editor provider; Seafile is one compatible document-platform consumer, not the parent package.

Reason: Seafile plus ONLYOFFICE is the first concrete case, but the architecture should also fit future file platforms, SSO providers, SMTP providers, object storage, backup targets, databases, caches, and media helpers. Bundling ONLYOFFICE into Seafile would make Seafile heavier and would hardcode one app pair into the product model.

Consequences:

- Suite Manager may render generic compatibility and "connect" actions, but production core must not hardcode Seafile/ONLYOFFICE-specific environment names or app pair logic.
- Integration state must be separate from each app's install state so one provider can serve multiple consumers and one consumer can degrade cleanly if a provider is disabled.
- Shared integration secrets are grants, not arbitrary cross-app secret reads. They must stay out of public APIs, logs, projections, and broad SQLite rows.
- Provider or consumer route/secret changes must make affected relationships require reapply or revalidation.
- Provider/consumer lifecycle actions must update relationship state truthfully and reapply or revalidate compatible active relationships where safe.
- Capability-provider and companion packages may omit Homepage contributions; Suite Manager should present them as integration services rather than ordinary app destinations.
- Complex pair-specific glue may be introduced later only through a reviewed package-owned contract, not arbitrary frontend code or broad shell hooks.

## 2026-07-05: MOS Managed Updates Use A Narrow Host Agent And Reconciliation Script

Decision: MOS managed updates are requested from Suite Manager but applied by a root-owned `mos-update-agent` over a local Unix socket. The first supported apply path is branch-track updates for MOS lab and Hyper-V validation. The update worker fetches and fast-forwards the configured branch, installs MOS dependencies, rebuilds Suite Manager frontend assets, and runs `scripts/reconcile-system.cjs` to refresh repo-owned systemd units, host agents, Caddy override/binary wiring, socket directories, and control-plane service restarts.

Reason: This preserves the successful V1 model where the web app communicates intent while a host-owned updater applies infrastructure changes. MOS has more separated agents than V1, so the refresh path must reconcile all repo-owned host services instead of only recreating a Compose stack.

Consequences:

- Suite Manager must not run git, npm, Docker, Caddy, or systemctl update commands itself.
- The update agent API stays narrow: status, start update job, read job state, and configure track.
- The update result may report core reconciliation success while installed app runtimes are preserved and marked for manual reapply/restart after package Dockerfile or manifest changes.
- A later updater slice should add package-aware runtime reconciliation so changed installed app packages can be rebuilt/reapplied automatically without weakening app data that still belongs to installed or stopped apps.
- Stable release-track polish can reuse the same agent boundary, but branch-track updates remain the practical validation path until MOS release metadata is finalized.

## 2026-07-03: MOS App Packages Own Runtime Shape And Lifecycle

Decision: MOS app packages are self-contained folders under `apps/<app-id>/` that declare metadata, setup fields, services, routes, Homepage projections, health checks, widgets, onboarding, and capabilities. Suite Manager persists app instance/config/projection/operation state in SQLite and asks a narrow app agent to apply Docker, Caddy, and health changes. Runtime state supports health refresh, disable, re-enable, restart, and destructive uninstall.

Reason: V1 scattered app-specific behavior across Compose files, env generation, Caddy generation, onboarding, doctor scripts, and Suite Manager UI. MOS needs adding an app to mostly mean adding a package folder, while keeping privileged host actions out of the web process.

Consequences:

- App-specific code and Dockerfiles belong in the package folder; Suite Manager core and host agents operate on validated generic projections.
- Generated infrastructure must be reproducible from package manifests plus persisted app/relationship state.
- Secrets use redacted references in normal state and are materialized only for narrow runtime apply operations.
- App routes remain separate from Homepage customization routes.
- Stop/disable is the non-destructive pause action: it removes runtime containers but keeps app routes, Homepage shortcuts, volumes, config, and secrets so the app can be started again.
- Uninstall is the destructive removal action: it removes runtime containers, package routes, MOS-owned Homepage shortcuts, package Docker volumes, Suite Manager app instance/config/projection state, app secrets, and app integration rows so the catalog returns to a fresh installable state.
- If MOS later needs an archive-data workflow, it should be a separately named action instead of overloading uninstall.

## 2026-07-02: MOS App Setup Guides Are Declarative And App-Scoped

Decision: MOS app packages may declare post-install setup guides in their manifest `onboarding` metadata. Suite Manager renders those guides generically from declarative sections such as copyable non-secret values, notes/warnings, device/client choice guides, ordered steps, and manual completion actions. Guide state is stored per app instance in SQLite as viewed, completed, or skipped, and completed/skipped guides stay quiet while remaining available from the app detail view.

Reason: Some apps are technically running after install but still need human setup in an external client or device. Radicale is the proving case: Suite Manager can show CalDAV/CardDAV server details and device instructions without hardcoding a Radicale React page or trying to automate each client. This keeps app-specific help attached to the installed app instead of polluting global owner onboarding.

Consequences:

- Package guide metadata must remain declarative; package manifests must not include arbitrary JavaScript, shell commands, database queries, or app-specific React components.
- Guide values may interpolate app public URLs and non-secret config values. They must not reveal or copy raw secrets; secret fields should be explained as user-entered or app-native values.
- Suite Manager persists guide state per app instance, not in the old global onboarding state.
- App-native onboarding remains app-owned when it is good enough. Suite Manager should guide the owner only where MOS can add clear contextual value.
- Richer guide capabilities such as per-section progress, secret reveal, app-specific observers, or custom components require a separate reviewed contract.

## 2026-06-20: MOS HTTPS Is Applied By A Narrow Host Agent

Decision: MOS configures post-install HTTPS from authenticated Suite Manager Settings, but a dedicated root system agent owns Cloudflare token storage and Caddy mutation. MOS builds a pinned Caddy binary with `caddy-dns/cloudflare`, stores only non-secret HTTPS state in SQLite, retains the installer-created HTTP Home host for recovery, and uses `home.<base-domain>` as the configured HTTPS origin.

Reason: Stock Caddy packages do not contain the external Cloudflare DNS provider, while the web process must not gain general host privileges or persist DNS credentials in ordinary application state. Keeping the existing origin live during a transactional apply also lets Suite Manager report the new URL without restarting itself mid-request.

Consequences:

- Bootstrap and managed updates must reproducibly rebuild, verify, install, and select the MOS-owned Caddy binary.
- The HTTPS agent exposes only structured status/apply/commit/rollback operations over a restricted Unix socket; it is not a general host shell or DNS manager.
- Cloudflare credentials live only in a root-owned secret environment file and must never appear in SQLite, generated Caddy text, public APIs, logs, or diagnostics.
- Candidate Caddy configuration is validated, atomically installed, reloaded, and rolled back on failure before Suite Manager records it as active.
- The configured HTTP Home host redirects to HTTPS, while the original authenticated HTTP bootstrap host remains available for transition and recovery.
- Host-only sessions are not transferred between origins; users sign in again and HTTPS responses set `Secure` cookies.

## 2026-06-19: MOS Homepage Is Authenticated Through Suite Manager

Decision: MOS exposes one `home.<domain>` control-plane origin through Caddy. Suite Manager owns `/suite-manager/`, authenticates the shared origin, and proxies all other authenticated paths to the private loopback Homepage service. Sessions remain host-only; MOS does not share a parent-domain session cookie across app subdomains.

Reason: Suite Manager already owns owner identity and sessions. Keeping Homepage behind it avoids duplicating session validation in Caddy and prevents a direct public bypass, while host-only cookies keep MOS credentials away from future independently authenticated apps.

Consequences:

- Home serves Suite Manager onboarding/login/account controls at `/suite-manager/` and the authenticated Homepage dashboard at `/`.
- Caddy has no direct Homepage upstream; Homepage binds only to loopback.
- Dashboard and Suite Manager share one browser session without exposing that credential to future app subdomains.
- Suite Manager must preserve streaming, redirects, forwarded headers, and WebSocket upgrades while removing its session cookie before proxying Homepage.
- Homepage runtime files are seeded into durable state; `services.template.yaml` is the future editor-owned source and `services.yaml` is its generated stock-Homepage projection.

## 2026-06-18: MOS Restarts From A Suite Manager-First Lab

Decision: The MOS app platform work restarts from a clean branch based on `staging`, with new implementation isolated in a temporary workspace. The first milestone is not app catalog expansion; it is a reliable control-plane install and Suite Manager browser-based owner creation flow. The existing repo code and the previous app catalog prototype branch remain reference material for lessons and selective future extraction, not code to run through or merge wholesale.

Reason: The prototype proved important concepts, but it also mixed old preloaded-suite assumptions with new launch-platform behavior across many files. Starting with a narrow Suite Manager-first lab lets MOS design the new platform around first-run ownership, testability, and clean package boundaries before optional app lifecycle code biases the foundation.

Consequences:

- Installer and DigitalOcean validation work should prove that owner credentials can move from installer input to browser setup.
- Optional app package work waits until the Suite Manager install and first-run owner flow are trustworthy.
- Existing Suite Manager UI primitives should be reused for the owner setup experience.
- The temporary workspace is the home for new platform code until MOS is proven; existing `apps/`, `scripts/`, `deploy/`, and `agents/` code should be treated as old-system reference material unless explicitly copied or rebuilt into MOS.
- The MOS workspace may keep temporary planning docs while active, but durable architecture belongs here and task state should move to GitHub Issues before merge.

## 2026-06-11: Alpha Moves Toward Control-Plane-First App Catalog Installs

Decision: Fresh MOS own-infra installs should move toward installing only the control plane by default: Suite Manager, Homepage, Caddy, and required host agents. The owner should create the MOS account in Suite Manager on first browser visit, then choose apps from a Suite Manager-managed catalog. App installation should update the repo-owned Compose generation, Homepage YAML, Caddy generated config, env files, and app-specific setup helpers as needed.

Reason: The current preloaded-suite model forces installer-time owner credentials because some apps need user seeding during bootstrap. That makes USB and cloud installers harder to align and makes fresh installs feel more opinionated than necessary. A catalog model lets MOS install the machine runtime first, then let the owner decide which apps to add and what credentials each app should use.

Consequences:

- Installer front doors should stop requiring owner email/password once Suite Manager first-run owner creation and app catalog provisioning are ready.
- Suite Manager becomes the friendly control plane for Homepage YAML, generated Caddy config, selected app services, app env files, and app-specific setup flows.
- Existing onboarding logic should be split into suite-level owner setup and app-specific install/setup helpers.
- Fresh installs can become lean by default, while existing installs should be migrated conservatively and never have apps removed automatically.
- The catalog needs a repo-owned manifest/contract for app metadata, Compose participation, routes, Homepage defaults, volumes, provisioning mode, backup behavior, and lifecycle actions.
- The old alpha plan has been superseded by the compact MOS lab plan and durable MOS decisions in this file; task state should move to GitHub Issues before merge or release.

## 2026-06-08: Own-Infra Is One Self-Hosted Runtime

Decision: MOS will treat VPS/cloud-machine installs and own-hardware installs as one self-hosted own-infra runtime. The supported runtime target is Ubuntu Server 24.04 LTS plus the repo-owned Docker Compose stack, host agents, Caddy routing, managed updates, backups, restore, and customization workflows. USB and cloud-machine setup are installer front doors for the same runtime, not separate deployment systems.

Reason: Maintaining separate VPS, local, and USB/self-host paths creates painful testing overhead without matching user value. The existing USB bootstrap already delegates env generation, validation, and stack startup to the shared Compose tooling, while host-only features are capability-gated through local agents. A single own-infra standard lets the project spend effort on one robust path.

Consequences:

- Public deployment choices should collapse toward Platform and Self-hosted.
- Platform deployments currently mean Railway and remain useful for simple trials, referral/commission revenue, and hosted exposure, but they should not drive host-owned backup/update feature design.
- Self-hosted installs should behave the same on own hardware and cloud machines after first boot.
- Cloud-machine support should use provider-agnostic Ubuntu 24.04 cloud-init/user-data, not source changes per hosting provider.
- The existing `deploy/vps` tooling is best understood as the local/development and own-infra Compose substrate until filenames can be renamed safely.
- The abandoned Cloudflared tunnel direction should be deprecated unless a future issue reopens it with a clear need.

## 2026-06-06: Local HTTPS Uses Caddy DNS-01 And Explicit Homepage URLs

Decision: Self-host local HTTPS uses Caddy-owned ACME DNS-01 automation with scoped DNS-provider credentials in Caddy env, while Suite Manager owns validation, status, and narrow apply orchestration. Homepage external-service `href` values remain concrete browser URLs. MOS may regenerate those URLs only for Suite Manager-managed tiles that carry structured `mos.public.mode: app-subdomain` metadata, or after an explicit user-confirmed conversion.

Reason: Real install testing confirmed that Cloudflare DNS-01 works for private LAN hostnames without public app A/AAAA records, and that built-in MOS routes can move from `mos.home` to a real domain cleanly. The same test also showed that manually authored Homepage links can intentionally contain any domain, so blindly replacing `*.mos.home` or `http` strings would risk corrupting user-owned config.

Consequences:

- Caddy owns certificate issuance and renewal; Suite Manager and host agents do not run renewal jobs.
- The self-host service agent may expose a narrow local HTTPS apply capability, but it must not become a general host shell, DNS manager, or certificate manager.
- `href` and `mos.proxy.upstream` must stay visually and conceptually distinct in Suite Manager UI.
- Explicit/user-authored Homepage links are not automatic migration targets when `DOMAIN` or `PUBLIC_URL_SCHEME` changes.
- Clean-install UX should make the correct first-time path easy instead of accumulating migrations for one historical development server.

## 2026-06-01: Homepage YAML Is The Service Layout Source

Decision: Homepage YAML remains the user-facing source of truth for dashboard layout, service grouping, tile order, names, descriptions, icons, widgets, and visibility. MOS will not introduce a separate full service-registry document as the first source of truth for service/dashboard/proxy configuration. Instead, MOS may add small optional `mos` annotations to Homepage service tiles for metadata that Homepage does not model, starting with external-service proxy details for generated Caddy config.

Reason: Homepage and Caddy are established, documented tools that technical users can already configure directly. A new proprietary registry would be easier for MOS internals but harder for users to recognize, search, copy, and ask tools for help with. Keeping Homepage YAML as the layout document lets Suite Manager build friendly add/edit flows later without rebuilding the whole Homepage dashboard editor.

Consequences:

- Homepage owns advanced dashboard layout.
- Suite Manager should manage common service workflows and safe subsets of config, not become a full interactive Homepage layout clone.
- Caddy generation should read explicit `mos.proxy` annotations from Homepage tiles instead of raw Caddy snippets or a separate MOS registry.
- External services are metadata-only from MOS's perspective; integrated apps remain distinct because MOS owns their lifecycle.
- Generated Caddy config must be previewed and validated before any future apply/reload path.
- Existing static Caddy routes and default domain behavior must remain compatible during migration.

## 2026-05-29: Homepage Config Is Suite Manager-Owned

Decision: Homepage remains YAML-first, but persisted runtime customization is owned by Suite Manager. Homepage fetches an allow-listed config export from Suite Manager during container startup, writes it into its local config directory, then runs the existing `services.template.yaml` to `services.yaml` generator before starting the stock Homepage server.

Reason: Railway does not support sharing one persistent volume between services, and build-time fetching cannot rely on private service networking or persist generated files into runtime state. Startup sync keeps Homepage close to stock, avoids dirty source checkouts, and lets Suite Manager own the editor, storage, reset, and export API.

Consequences:

- Suite Manager stores editable Homepage YAML/CSS/JS under its own persistent state directory.
- Homepage does not require a persistent config volume for customization.
- `services.yaml` remains generated output and is not user-editable.
- Runtime config changes apply after Homepage restarts and fetches the latest Suite Manager export.
- The Homepage-to-Suite-Manager export uses a shared private bearer token.

## 2026-05-30: Self-Host Host Agents Are Repo-Reconciled

Decision: USB self-host installs should keep first-boot responsibilities small and let the repo reconcile host-side agents after checkout. Host agents live under `system-agents/`, and `scripts/reconcile-system.cjs` installs or refreshes them as part of every managed update.

Reason: New service, backup, restore, monitoring, update, and proxy-management capabilities should not require reflashing the USB installer. The installer should install the OS, baseline tools, repo checkout, and initial settings; the repo should own ongoing app and agent setup.

Consequences:

- Existing self-host machines can gain new host agents through managed updates or a root-run repo migration path.
- Suite Manager should prefer capability detection from reachable agents over broad platform-mode flags.
- Agent APIs must stay narrow, local-only, and token-protected because they perform host-level actions.
- Fresh bootstrap and managed updates should share the same host-agent reconciliation path.

## 2026-05-30: Offline Backups Are Host-Owned

Decision: Offline suite backups use a host-owned `mos-backup-agent`. Suite Manager talks to it over a token-protected local Unix socket, and the container only receives the socket and token file mounts.

Reason: Whole-suite snapshots need host visibility into mounted external drives and, later, Docker volumes and stack lifecycle. That control should stay in a narrow host agent instead of broadening Suite Manager container privileges.

Consequences:

- Suite Manager enables backup actions only when the backup agent is reachable and advertises the needed capability.
- External backup destinations are detected by the host agent, initially under `/media`, `/mnt`, and `/run/media`.
- Restore remains version-paired and conservative until the backup bundle format is validated on real self-host hardware.

## 2026-04-28: Self-Host Updates Are Host-Managed

Decision: The Suite Manager container must not update the host directly. Self-host installs use a host-owned `mos-update-agent` systemd service, and Suite Manager talks to it through a controlled local API.

Reason: This matches the Railway and Home Assistant Supervisor pattern: the app can request an update, but infrastructure applies it. It keeps host control out of the web container while still enabling a friendly in-app update action.

Consequences:

- Hosted or agent-less deployments show manual/notify guidance.
- Self-host deployments expose managed update actions only when the update agent is installed, reachable, and advertises the needed capability.
- Host-side updater changes need an explicit self-refresh path so future systemd/agent improvements do not require reflashing.

## 2026-04-28: Update Agent API Is Local-Only

Decision: Managed self-host updater actions use a Unix socket plus shared bearer token. They must not expose an HTTP port on the LAN or internet.

Reason: The updater has host-level effects. Keeping the transport local-only sharply reduces accidental exposure while still allowing Suite Manager to request controlled actions through a mounted socket.

Consequences:

- Self-host Compose mounts `/run/mos-update-agent` into Suite Manager.
- Suite Manager only enables managed apply actions when the configured local agent is reachable.
- Any future remote-management feature needs a separate security design.

## 2026-04-28: Branch Tracks Are For Hardware Testing

Decision: Stable installs should follow releases. Non-main self-host installs can follow a configured branch track, especially `staging`, for hardware testing before release.

Reason: The project needs real-machine validation without publishing official releases just to test branch work.

Consequences:

- USB installer config supports `REPO_REF`, `UPDATE_TRACK`, and `UPDATE_REF`.
- Test machines can subscribe to `staging`.
- The Updates UI should clearly show the active track.

## 2026-04-28: GitHub Issues Hold Task State

Decision: GitHub Issues are the source of truth for task-level work, backlog, and roadmap-like planning. Repo docs hold durable architecture decisions, project workflow rules, and working context that should still matter after an issue is closed.

Reason: Issues and PRs are where Codex, humans, code review, and status all meet. Repo docs are better for context that should survive issue closure.

Consequences:

- Do not keep long-lived task lists or roadmap documents in repo docs.
- Temporary branch plans are allowed only while actively useful and should be removed or replaced before merge.
- Use `.github/ISSUE_TEMPLATE/codex-task.yml` for Codex-ready tasks.
- Use `docs/decisions.md` for architecture decisions and `docs/codex-notes.md` for durable working context.
## 2026-07-13: App Packages Are Independently Versioned Source Snapshots

Decision: MOS platform releases, MOS app-package releases, and upstream app versions are independent. The repository contains the latest official package source, while each installation preserves the exact package snapshot it installed or last updated: manifest/setup schema, runtime assets, source revision and digest, component identities, and privacy review. Normal management renders from the installed snapshot; a fetched candidate is used for update comparison until successfully applied. Official and external sources share this source-addressed package contract with explicit trust levels.

Reason: Apps need frequent security and feature updates without forcing MOS platform releases. Installed settings and privacy claims must continue to match the running package even after the source publishes a newer candidate. Preserving a bounded local snapshot provides that truth without maintaining a permanent public archive of every historical package. The same source contract also enables future manually added community packages without confusing structural validity with MOS review.

Consequences:

- App-package versions advance independently and declare their minimum compatible MOS platform version.
- Installed settings, lifecycle, backup metadata, and privacy posture come from the installed snapshot, not the moving repository checkout.
- Update discovery periodically fetches a small source catalog, resolves a candidate through an immutable revision, verifies its digest, and compares it with installed state before apply.
- Unknown or stale privacy evidence leaves a package unreviewed (`privacy.status: review-required`) rather than producing a posture; assessments bind to exact package/component identities and configuration is not described as proof of network silence.
- A lightweight advisory can invalidate installed assessments without retaining complete historical packages in the source repository.
- Unverified packages must remain visibly unverified and operate under a constrained capability contract because installing package code is a privileged action.
- Installed, candidate, and bounded previous package snapshots live under `/var/lib/mos/app-packages` (or `<MOS_STATE_ROOT>/app-packages`). The root app agent owns writes; Suite Manager receives read access through `mos-agent`. The root is provisioned as `root:mos-agent` mode `2750`, while snapshot transaction directories may be stricter. Group read is load-bearing rather than incidental: Suite Manager re-verifies snapshot identity and digest on every read, so it reads these files directly and a snapshot it cannot read is an unusable app. The group is therefore established twice — the root carries setgid so anything created below inherits it, and the agent sets it explicitly on each snapshot tree rather than relying on inherited state, because a root recreated by a restore carries neither the bit nor the group. Directories a privileged process creates do not otherwise inherit the parent's group, so provisioning only the root leaves every snapshot below it unreadable.
- Initial snapshot creation accepts only an instance UUID, package id, and expected digest. The app agent derives the official source and destination from configured roots, copies only contract-approved regular files into a sibling transaction directory, verifies the copied digest, and atomically promotes it without replacing an existing installed snapshot. Update staging additionally accepts Suite Manager's candidate path, but only beneath the agent's separately configured private candidate root; it binds the expected installed digest and candidate digest, independently re-verifies both trees, then copies the candidate into the agent-owned instance directory. Arbitrary host paths remain outside the capability.
- New installs must complete that validated snapshot operation before writing setup secrets, configuration rows, or runtime projections. Until catalog fetching supplies a resolved Git commit, the canonical package digest is also stored as the immutable content revision; later fetches may store the verified Git commit while retaining the package digest as the content identity.
- Runtime apply identifies the installed package only by instance UUID, package id, and package digest. Suite Manager validates and renders from its recorded snapshot, while the root agent independently derives the snapshot directory beneath its configured root and re-verifies the manifest id and digest before building. Runtime requests never provide a host build-context path.
- Locally built images and running containers carry exact package-version, package-digest, and source-revision labels. Their deterministic image tags include the package version plus short digest and source-revision fragments for operator readability; the full labels remain authoritative.
- Once an instance has an installed snapshot, catalog details, setup guides, icons, lifecycle projections, and integration declarations are read from that verified snapshot. Repository discovery contributes only not-yet-installed candidates; removing or advancing the checkout does not reshape an installed app.
- Every app row is written together with its verified snapshot. The startup migration that gave pre-snapshot rows one was removed on 2026-10-07, so no code path reads `snapshot_state`; the column stays only because dropping it would need a table rebuild.
- Whole-suite backups include the installed package-snapshot root and enumerate each instance's source identity plus every snapshot file's size and SHA-256 hash. Restore verifies the manifest, state archive, volume archives, package identity, and snapshot payloads before stopping services, restores snapshots with Suite Manager state, and only then reconciles runtimes from those snapshots.
- A valid package snapshot preserves MOS configuration and build instructions, not third-party registry availability. If an immutable upstream base image has disappeared, restore keeps the recovered state and restarts the control plane but reports the app-runtime reconciliation failure; MOS does not silently substitute a newer artifact.
- Package source trust is derived by MOS from the configured source and verification path. Package-controlled metadata cannot promote an external source to `mos-reviewed`.
- Official catalog refresh defaults to every six hours with 10% jitter; advisories refresh hourly. Failures use exponential backoff from five minutes to six hours and preserve the last-known-good cache, which is labelled stale after 24 hours rather than deleted. Manual Refresh may bypass freshness/backoff but is rate-limited to one attempt per 30 seconds and never clears usable cached data on failure.
- Official catalog reads resolve the configured GitHub branch through the GitHub API, validate its full commit SHA, and fetch `apps/catalog.json` from the raw-content URL for that exact commit. Redirects, credentials in source URLs, non-GitHub official origins, oversized responses, invalid catalogs, and same-version/different-digest candidates fail closed. Cache and API status may report fetch failure while continuing to serve the last verified catalog and all installed snapshots.
- Update preparation is a read-only transaction. Suite Manager downloads only revision-bound GitHub package entries into a private bounded candidate directory, verifies the full canonical package digest before parsing runtime/build inputs, compares it with the installed snapshot, and deletes the candidate after producing the preview. Structural breaking changes require matching manifest declarations; newly required secrets remain browser-local until a later confirmed apply transaction.
- The app-agent package-update contract includes staging. Staging does not replace the installed snapshot or touch running containers; it establishes the agent-owned, digest-bound candidate required for a later transactional build/apply operation and fails with an identity-changed conflict when either side no longer matches the previewed identities.
- Confirmation is not authorization to apply an arbitrary previously downloaded directory. Suite Manager re-downloads the immutable candidate, repeats structural/privacy/compatibility comparison, and requires the resulting digest-pair token to match before asking the agent to stage it. SQLite records one active update operation per app with the expected installed digest, candidate digest, and latest durable stage; interrupted `candidate-staged` and `candidate-built` operations are therefore distinguishable from both an installed update and an unverified download after restart. The app agent builds all candidate images from its own re-verified candidate snapshot before any container, route, volume, or installed identity is changed. Build requests remain structured runtime projections, are bound to both installed and candidate digests, and are never persisted because their materialized environment can contain secrets.
- **The app agent's contract is one number, shared with Suite Manager and checked for equality.** Both ends ship in a single managed update, so a disagreement is that update applied half of itself (rule 7) rather than a tier to negotiate: `shared/app-agent-contract.cjs` holds the number, the agent reports it, and installing or updating an app is refused with a 503 naming both numbers. The update preview reports the same thing on the app card, and the diagnostics file names both numbers whether or not they agree. Nothing probes for capabilities; nothing tolerates a peer on another version in either direction. A package may still declare `update.minimumAppAgentVersion` and is refused when it exceeds the contract this MOS ships — that one is an external manifest contract and compares against the same constant. **MOS refuses to add an app through an agent it does not recognise, and never refuses to remove one.** Installing and updating are acquiring actions: refusing them costs the owner nothing they already had, and running them through an agent of unknown request shapes risks an app applied halfway. Starting, stopping, re-applying and uninstalling are containment actions — what an owner reaches for when something is already wrong — so none of them is gated. Uninstall in particular must stay available: removing a broken app and installing it fresh is a recovery path, and a handshake that has to succeed first would close it in exactly the state that needs it. An agent that genuinely cannot serve one of these fails it with its own message, on a screen already reporting a failure, which is strictly better than MOS refusing an operation the agent would have completed.
- **The update transaction the contract covers**, established over app-agent contract versions 3 to 6 and now stated as one shape: Suite Manager advances an update through candidate build, candidate activation, cross-app network reconciliation, conditional Homepage reconciliation, agent-owned snapshot promotion, and one SQLite identity/projection commit. Activation accepts only a pair of fully validated structured runtimes whose instance, package and installed digest identities agree, re-verifies both agent-owned snapshots, reuses deterministic named volumes, and changes the package Caddy block only after the candidate is healthy. Promotion uses same-filesystem renames, re-verifies both package digests, and retains exactly one prior snapshot only when the candidate declares rollback `safe`. Any failure after activation and before promotion asks the root agent to remove the candidate containers, restart and health-check the installed snapshot on the same named volumes, and restore its Caddy route; a rollback failure is reported separately from the failure that triggered it. Startup closes any operation left `running` and persists a recovery classification: pre-activation stages are `retry-safe`, post-activation `rollback-required`, post-promotion `commit-required`. An app that was not on Homepage stays absent; an applied stable-ID entry is atomically replaced from the candidate projection and restored if promotion or persistence later fails. Migration descriptions stay owner-visible instructions rather than executable hooks, named volumes and integration rows are preserved, displaced data is never deleted during an update, and undeclared structural breaks are blocked.

## 2026-07-12: Public Installer Uses Stable And Development Channels

Decision: One Cloudflare Worker implementation serves two public installer channels. `get.myownsuite.org` tracks `main` for released installs, while `get-dev.myownsuite.org` tracks a Worker-configured development branch. Each request resolves the branch tip through GitHub, validates a full commit SHA, and generates an installer pinned to that immutable commit. Cloud-machine smoke harnesses use the development URL by default.

Reason: Release users need a stable entry point, while Hyper-V and DigitalOcean validation need to follow active branch work without manually redeploying a Worker or maintaining a separate installer implementation.

Consequences:

- The stable Worker sets `INSTALL_BRANCH=main`; the development Worker sets it to the branch under test and can later switch to `staging`.
- The public repository requires no GitHub credential for branch resolution and no Cloudflare token at installer request time.
- A branch may move between requests, but every individual installation is pinned to and verifies one exact resolved commit.
- Stable installer validation remains a release gate after changes reach `main`; development harnesses continuously exercise the same installer contract beforehand.

## 2026-07-15: External App Packages Are Published Via A `.mos/` Folder

Decision: A third party publishes app packages to MOS by committing a `.mos/` folder (manifest, icon, Dockerfiles, declared runtime assets) to the root of a public git repository. MOS identifies the *source* by its repository URL alone, and each package id is read from that package's own downloaded manifest, never from the URL. Git hosts are restricted to an allowlist; only `github.com` is enabled to begin with, with `gitlab.com` and `codeberg.org` reserved as future descriptor entries. Package content is fetched provider-neutrally: MOS resolves the repository ref (or default branch) to an immutable commit, downloads a gzip repo archive at that commit, and extracts only `.mos/` through a hardened tar reader before the existing digest, constrained-capability, and non-impersonation gate runs.

Amended 2026-09-27: one repository is no longer one app. See *A Source Publishes One App Package Or Many* at the top of this file; the rest of this entry stands.

Reason: Publishers should not have to fit a MOS-specific catalog layout or hand MOS a fragile deep link into a subfolder; a conventional root `.mos/` folder mirrors `.github/` and makes the shareable identifier just the repository URL. A host allowlist plus revision-pinned archive download removes arbitrary/credentialed URL surface, and a single archive path keeps multi-host support to a small per-host descriptor rather than three content-API integrations.

Consequences:

- Owners preview an external app by pasting a repository URL into the Apps search; MOS resolves and validates it into an external, unverified app card (with the package's own icon) and persists nothing until the owner installs. Clearing the URL removes the card.
- External sources use the fixed `.mos` catalog path and are `unverified`; they can never be `mos-reviewed`, and the impersonation guard still blocks reuse of official ids, reserved prefixes, or self-asserted review. `publisher-signed` remains a reserved storage/schema value for a future publisher-key design but is refused until MOS can verify it.
- Archive extraction fails closed on symlinks, hard links, devices, extended headers, path traversal, absolute paths, multiple roots, missing manifests, and file/byte-count overruns, and materializes only `.mos/` as the package directory.
- The download/extract pipeline is host-agnostic; enabling GitLab or Codeberg later is one `HOST_DESCRIPTORS` entry (repo-info, ref→commit, and direct archive URL) plus tests. Nested GitLab subgroups and non-allowlisted hosts are rejected at URL parse time.

## 2026-07-15: External App Installs Are Isolated By A Namespaced Package Identity

Decision: An external package is installed under `x-<source-namespace>-<manifest id>`, not the id its manifest claims, and every MOS-side name derived from the package keys off that installed id: the `app_instances` row, the build context, loopback ports, container/volume/network names, and the Caddy route block. The app agent gains one narrow primitive for this, which snapshots a downloaded candidate rather than a repository folder. It accepts a candidate only from inside the host-owned candidate root, only at the package digest Suite Manager already validated, and only under a namespaced id whose suffix equals the candidate's own manifest id. External candidates therefore download into the same `app-candidates` root the official update flow uses. Route hosts stay first-come: an install is refused if a declared web address is already served by an installed app.

Reason: `app_instances.package_id` is unique and every runtime name is derived from it, so a bare manifest id would let two repositories publishing the same id collide, and would let an external package occupy an official app's runtime identity. Namespacing at install makes isolation structural rather than a validation rule that has to be remembered at each call site. Enforcing the namespacing rule inside the agent as well means the boundary holds even if Suite Manager asks for the wrong thing, which is the same reason the agent independently verifies digests and path confinement.

Consequences:

- An external app is addressed by its namespaced id everywhere the Apps API and UI touch it; the manifest id survives only inside the snapshot. Installed identity wins over claimed identity in package listings.
- Trust and privacy posture are read from the recorded source, never the package: an external instance is stored `review-required`, and a `privacy-review.json` shipped by an external package is never presented as a MOS review. Installed external apps carry a visible "External · Unverified" badge and an unverified notice.
- Suite Manager and the app agent must be updated together, as with the earlier snapshot-root change: an agent on another contract version fails the install closed rather than falling back to a repository build.
- External updates reuse this identity end to end (see the entry below).

## 2026-07-15: An App Updates From The Source It Was Installed From

Decision: Where an update candidate comes from is decided by the instance's recorded source, not by the caller. `AppPackageService.downloadUpdateCandidate` sends official instances to the reviewed catalog and external instances back to their own registered source, re-resolving the commit and re-running the constrained gate on every call. Both then run the identical update transaction, so external apps add no second update path and no new HTTP surface: the existing `POST /apps/packages/:id/prepare-update` and `/update-job` routes serve both. The app agent resolves the manifest id it expects from the package id it is given (`x-<namespace>-<id>` resolves to `<id>`, a bare id to itself), which lets a namespaced package stage, build, promote, and roll back while still making it impossible to move a package into an identity that is not its own.

Reason: An external app that could not update would be a trap: owners would install apps that silently rot. Keeping one transaction means the durable operation stages, rollback, health checks, Homepage reconciliation, and identity commits are exercised by both kinds of source rather than a weaker copy being written for the less trusted one. Deciding the source from the instance row rather than a parameter means a caller cannot ask for an external app to be updated from the official catalog, or the reverse.

Consequences:

- MOS cannot report an external app's update availability from cached catalog metadata, because only that repository knows what it publishes. External instances report `catalogUpdate.status: 'external-source'` and the owner checks on demand; official instances keep their cached badge.
- An update is refused, with the installed version left running, when the source is unregistered, not active (unavailable/key-rotated/compromised/removed), or has started publishing a different package id.
- A permission increase from a non-MOS-reviewed candidate is `operator-action-required`, so it forces explicit owner consent; the same increase from the reviewed catalog is reported but not gated, because the review covered it. Route hosts are re-checked at update for non-reviewed candidates, as at install.
- A candidate that reuses the installed version number is never applied as a silent update. It was originally reported as `updateStatus: 'integrity-error'`; see the 2026-07-24 entry for why that was reduced to `current`.
- Setup values a candidate newly requires are collected in the update dialog and committed with the update. Only keys the instance does not already hold are created, so an update cannot rotate a generated secret or overwrite an owner's value, and values collected for an update that never commits are removed rather than left on disk.
- Updating an external app requires the app agent's current contract, the same as installing one.
- An external update follows the repository's default branch. A source record stores the normalized repository URL and its last resolved commit, not the ref it was installed from, so an owner who installed from a `/tree/<tag>` link is offered the default branch's package when they check for updates. This is safe (same repository, same gate, same consent and permission diff each time) but not obvious; persisting the ref needs an `app_sources` column and is left as follow-up.

## 2026-07-17: An App's Web Address Is Its Route Host, And External Hosts Are Reserved

Decision: An app's public host is derived from its projected primary route host, never from its package id. `applyPackageRuntime` derives `appHost` and `publicUrl` from the caddy projection it is about to apply, rather than accepting them from the caller, and the HTTP layer resolves an installed app's host label through `AppPackageService.publicRouteHostFor`. External packages are placed under a reserved `ext-` route host prefix at projection time — the single point a host enters the runtime — so `notes` from an external repository is served as `ext-notes.<domain>`. `npm run apps:catalog:check` refuses any official package that claims an `ext-` route host or a `x-<8 hex>-` id.

Reason: MOS derived the same value two ways. Suite Manager built `appHost` as `<packageId>.<baseHost>` while the app agent required it to begin with the manifest's route host, rebuilding every Caddy site from that host and discarding `appHost`'s first label. The two agreed only because every official package names its route host after its id. External package ids are namespaced (`x-<hash>-<id>`) for collision safety and therefore can never equal their route host, so every external package with a route installed successfully and then failed to apply with `INVALID_APP_RUNTIME_REQUEST: appHost is invalid`. Route host was already the real identity elsewhere — `assertRouteHostsAvailable` reserves it installation-wide and `linkEntryForHomepage` already built its URL from it — so the id-based derivation was the outlier, not the contract.

The reserved prefix answers a question a denylist cannot: MOS cannot enumerate the names of its own future apps, so it cannot protect them by listing them. Confining external hosts to a prefix MOS promises never to ship inverts that, and covers `home` and every name MOS has not thought of yet.

Consequences:

- No migration. External apply had never succeeded, so no external app was serving any address under the previous scheme. Official apps are unaffected: their id and route host are identical, which `test/unit/app-runtime-host-contract.test.cjs` now asserts so that a future official package cannot silently move its own public address by breaking the convention.
- The prefix does not make external apps unique to each other. Two packages claiming `notes` still contend for `ext-notes`, and the second install fails `APP_ROUTE_HOST_TAKEN`, which is what a route host being global to the installation means. It does make it impossible for an external package to take, shadow, or collide with an official app's address — the case the collision check previously had to refuse.
- The collision check compares effective hosts. Comparing a manifest's raw host against a stored projection would compare `notes` to `ext-notes` and find no clash.
- An external route host is limited to 59 characters, because it is served with a 4-character prefix inside a 63-character DNS label. It is rejected at the candidate gate rather than at apply.
- The permission surface shown for consent names the address that will really be served (`route:ext-notes`). Both sides of an update comparison are described with the same namespace, so a namespace difference can never be read as an app widening its access.
- The two sides of this contract are tested together. Suite Manager's tests inject a stub agent and the agent's tests hand-write their own requests, so nothing ran a real Suite Manager request through the real agent validation and the two were free to drift. `test/unit/app-runtime-host-contract.test.cjs` closes that boundary and keeps the id-based derivation as an explicit regression.

## 2026-07-19: Recovery Separates Portable State From Reinstallable Software And Optional Local Snapshots

Decision: MOS recovery uses an appliance-style layered model. Portable backups contain the complete inventory and opaque contents of authoritative MOS-owned persistent state, plus identities needed to recreate compatible software. Containers, networks, images, routes, Homepage entries, and generated runtime configuration are disposable projections rebuilt from that state. A successful full restore reconciles both presence and absence: persistent resources not in the backup cannot remain active or be silently reused. VM, filesystem, and provider snapshots may later provide fast local rollback, but remain supplementary and are not portable replacement-machine backups.

Reason: A Hyper-V drill restored Suite Manager and Homepage to a Stirling-only checkpoint but left post-checkpoint Seafile volumes on disk. Reinstalling Seafile generated new database credentials and reused the old MySQL state, proving that metadata rollback without exact resource reconciliation is unsafe. The backup engine must stay independent of daily feature and app changes, while a hibernation/disk image alone is too substrate-specific for replacement-machine recovery. Home Assistant demonstrates the intended separation: reinstall the managed software/apps and restore stable configuration and app data.

Consequences:

- Every MOS-created persistent resource needs authoritative ownership and stable logical identity; resource name prefixes alone are not sufficient authority for destructive restore.
- New apps participate by declaring MOS-owned persistent resources and reproducible package identity, not by adding app-specific backup code.
- Backup manifests describe the complete authoritative persistent-state target. Absence is part of full-restore semantics; ephemeral runtime is reconstructed and semantically verified rather than preserved by identity.
- Restore validates before mutation, preserves one recoverable previous state, records interruption durably, restores into an inactive target where practical, and verifies before activation. Automatic rollback is later hardening.
- Generation-based persistent storage is the preferred simplification to investigate, not an adopted implementation. It must first prove safe mounts, bounded disk use, migration, and deterministic interruption behavior.
- Portable restore remains the primary disk-loss and replacement-machine path. Local snapshots are a separate optional capability with clearly stated consistency and portability limits.
- Until these guarantees pass destructive and replacement-machine drills, MOS must describe full restore as experimental rather than an exact machine rollback.

## 2026-07-19: Restore Uses A Journaled Rescue Generation, Not A Generation-Switched Store

Decision: MOS restore does not adopt the `/var/lib/mos/generations` switched-store layout. The investigated criteria ruled it out for the data that matters: Docker named volumes are created and mounted by name inside `/var/lib/docker/volumes`, so a generation switch of MOS-managed paths cannot cover app data without either migrating every app to bind mounts (a breaking change to existing installations and to Dockerfile/Compose deploy compatibility) or manipulating Docker's internal storage, which the reliability plan forbids. A generation tree limited to the control-plane directories would switch only a small fraction of persistent state and could not make activation of the whole recovery point atomic, which was the layout's only advantage. Instead, restore preserves safety with the smallest mechanism that meets the plan's fallback requirement: a durable restore journal, exactly one complete rescue generation (control-plane state plus every MOS-owned volume, archived and readability-checked before any deletion), absence-reconciled volume replacement, and post-restore verification that gates the success report.

Reason: The generation layout's proof obligations failed at the first two gates (Docker mounts without touching Docker internals; migration safety for existing installations), and its remaining benefits — bounded disk use, deterministic interruption behavior, one recoverable previous state — are achievable with archives and a journal at a fraction of the migration risk. A restore that fails or is interrupted now leaves a machine that says so: the journal survives until verification passes, new backup/restore work is refused until the owner explicitly acknowledges the incomplete restore, and the rescue generation is retired only after its replacement is complete and proven readable.

Consequences:

- `infrastructure/persistent-state.cjs` is the single contract for state classification, volume naming, ownership labels (`mos.owned`, `mos.package`, `mos.instance`, `mos.resource`), backup schema versions, and the beta size ceiling. The apps agent creates volumes explicitly with these labels before `docker run` can create them unlabeled, and refuses a volume still bound to a different installation instead of silently adopting its data.
- The backup engine (`system-agents/backup/agent-core.cjs`) runs behind injected system adapters, so the rescue, reconciliation, journal, and verification guarantees are enforced by unit regressions — including the Stirling-then-Seafile false-restore drill — rather than only by Hyper-V runs.
- Restore selects volumes by ownership evidence (label first, per-package name derivation second); a volume wearing the `mos-app-` prefix that matches no known package is reported and left untouched, never destructively claimed.
- Bundles are schema version 3 (owned-resource inventory, ownership evidence, raw-size accounting, consistent `VACUUM INTO` database snapshot); restore accepts versions 2-3 and re-derives ownership for version 2 from the bundle's own package inventory.
- The first safe failure mode requires explicit operator action by design: interrupted or failed restores block new jobs until acknowledged, and manual rollback from the rescue generation is the documented recovery path until automatic rollback is proven.

## 2026-07-24: App Update Availability Is Decided By Version, And Package Digests Are Verified Where They Are Downloaded

Decision: `OfficialCatalogService.updateFor` and `compareAppPackages` classify an update from the package version alone — newer is `update-available`, older is `installed-newer`, equal is `current`. The `integrity-error` status is removed, along with the Apps-screen pill and notice that surfaced it. Candidate contents are still verified against the signed catalog digest, at the point MOS downloads them to apply (`downloadCandidate`, `CANDIDATE_DIGEST_MISMATCH`), which is unchanged.

Reason: the removed check compared two digests that were never contracted to match. An official app is installed from the git checkout on the box, not downloaded from the catalog — `installPackage` hashes the local package directory, and records the digest as the source revision precisely because that path has no resolved commit of its own. So the installed digest describes whatever contents that checkout held, while the catalog digest describes the tip of the catalog branch. They are equal only when the checkout sits exactly on that tip: false for every box pinned to a release tag, and false for every box tracking `staging`. Treating their inequality as tampering reported the ordinary case as a fault, in a warning box, on a freshly installed app. It was also self-inflicted at scale — adding a privacy review to all six catalog apps under unchanged version numbers put every installed box one merge to `main` away from seeing it on every app, with `unsupported` blocking the update that would have resolved it.

The digest remains the right check in the one place there is something real to compare against: bytes MOS just downloaded, against the digest a signed catalog declared for them.

Consequences:

- Same-version-different-contents is `current`. It is not offered as an update and cannot be applied, which is the outcome `integrity-error` already produced — without describing the normal case as a fault.
- Publishing a package change now requires a version bump to be reachable at all, since availability is decided by version. `npm run apps:version:check` (`scripts/app-version-guard.cjs`) enforces this in CI by comparing the generated catalog against the one published on `main`, and also refuses a version that moves backwards. `npm run apps:catalog:check` cannot catch this class on its own: it only proves catalog.json matches the working tree.
- Bumping a package version means re-stamping its `privacy-review.json` `scope.packageVersion`, because that field is part of the hashed package contents. `scope.packageDigest` is placeholdered before hashing, so writing the new digest back does not move it.
- The app catalog branch was fixed at `main` for every update track, on the grounds that the checkout channel below reached the same outcome without a second signing surface. **Reversed on 2026-09-14** — see that entry: the catalog ref now follows the track, because a box on a branch ahead of `main` could not read the published catalog at all, and an app update without a platform update could not be tested before it shipped.

## 2026-09-14: The App Catalog Is Read From The Ref This Box's Own Code Came From

Decision: the catalog ref follows the update track. A branch track reads that branch's `apps/catalog.json`; a release tag reads `main`. `MOS_APP_CATALOG_BRANCH` remains an explicit override for a lab. This reverses the 2026-07-24 consequence that fixed the ref at `main` for every track.

Reason: `main` is at or ahead of a release tag, so a stable box can only ever read a catalog newer than its own code — which is the safe direction, because `validateCatalog` ignores fields it does not know and `minimumMosVersion` filters what the box cannot run. It is behind `staging`, so a staging box read a catalog *older* than its own validator, and a release that adds a required catalog field could not read the published catalog at all until its own reached `main`. That happened: `appVersion` became required, every refresh on the staging track failed, and the only way to clear it was to merge a branch's worth of unrelated work to `main`.

The rejected reading held that the checkout channel reaches the same outcome. It does not. The checkout channel lets a box run a package it is already carrying, but only by updating MOS to carry it — so on a branch track every app-version test is entangled with a platform update, and the product feature that matters, an app updating *without* one, could be exercised for the first time only on the stable track. That is testing in production.

Consequences:

- Publishing an app version to a branch is enough to offer it to boxes following that branch. No merge to `main`, no platform update.
- `apps/catalog.json` must be signed on any branch a box follows, or its refresh fails the same way an unsigned `main` would. This is the cost the 2026-07-24 entry called a second signing surface, accepted: it moves the signing ceremony to where a bad catalog is caught rather than to the release that ships it.
- No branch is named in the logic. The track answers with its own ref, a release tag answers `main`, and a new track needs no new code — the same property the 2026-09-13 local channel has.
- A ref that cannot be resolved refuses the fetch (`CATALOG_REF_UNRESOLVED`) rather than falling back to `main`. The track is read from the update agent's cheap `/v1/summary`, which touches nothing off the machine; an unreachable agent is a permanent state, and guessing `main` there would read the wrong branch on every box that follows another one.
- A cache records the ref it was fetched for and is discarded when the ref changes, so a track change cannot serve the other branch's app versions or reuse its etag against a document this ref never fetched.
- A catalog that a release cannot read now reports `CATALOG_VERSION_SKEW` rather than `CATALOG_INVALID`, reaches the log once per change of state, appears in the diagnostics file beside the update check, and is readable under **Advanced details** on the Apps screen. The condition is self-healing and apps keep updating from the checkout while it lasts, which is why it is not a banner.

## 2026-09-13: An App Update May Come From The Catalog Or From This Box's Own Checkout, Newest Wins

Decision: update discovery reads two channels and offers the newer. The published catalog on `main` says what has been released since this MOS version; the packages in this box's own `apps/` say what shipped with it. Ties go to the catalog.

An official app has always installed from `apps/<id>` in the checkout, never from the catalog, so the checkout was already the trust root for what gets installed. Only update discovery ignored it, reading the fetched catalog alone. Two consequences followed, and both were wrong:

- A box tracking any branch other than `main` could not update to the packages it was itself carrying. That is precisely what a staging box exists to do, so a new app version could not be tested on the track built for testing. The only route to running it was uninstall and reinstall, which is destructive and does not exercise the update path at all.
- A box that had never successfully fetched the catalog was offered nothing, because the cache starts empty. The fallback everyone assumed existed - "if the network is down, use what is on disk" - did not.

Consequences:

- The local channel reads `apps/<id>/manifest.json` directly, not the local `apps/catalog.json`, which Suite Manager does not read at all. Manifests cannot drift from the packages they describe, whereas a catalog beside them can; and verifying a signature over a file in the same checkout as the verifier would prove nothing anyway.
- A checkout package whose manifest does not validate is offered by neither channel. It is already surfaced in the app list as broken, and proposing it would mean replacing a working app with one MOS has said it cannot read.
- Ties going to the catalog is what keeps the `main` and `stable` tracks on the path they already had: the checkout wins only when strictly newer, so a box whose checkout matches the published catalog downloads exactly as before.
- When the checkout wins, nothing is downloaded. The bytes are copied out of `apps/<id>` into a candidate directory first, so a platform update landing mid-transaction cannot move them under a digest the operation has already recorded. `source.revision` stands in as the package digest, matching the install path that reads the same directory.
- `available.sourceChannel` (`catalog` or `checkout`) names which channel answered, so an update that the published catalog does not list is never unexplained.
- No branch is named anywhere in the logic. The local channel is whatever `apps/` holds, so every track - `staging`, a `dev/*` branch, a detached release tag - behaves the same way for the same reason, and a new track needs no new code.

## 2026-07-24: A Privacy Review Binds To Package Contents, Not To The Commit That Contains It

Decision: `validatePrivacyBinding` no longer requires `privacy-review.json`'s declared `scope.source.revision` to equal the resolved source revision. `kind`, `repository`, `path`, and `trust` are still compared exactly, and the declared revision is still shape-checked by `validateSourceIdentity`; it is provenance, not identity. `packageDigest` remains the binding that ties a review to the exact package it describes.

Reason: the comparison was unsatisfiable by construction. A review is a file inside the commit a resolved revision names, so the commit it declares can never be the commit that contains it. That made the check mean two different things in the two places it ran. On install there is no resolved commit, so `installPackage` adopts the review's own declared revision and the check compared a value to itself. On update there is a real one — the commit the catalog refresh resolved the catalog branch to — so the check could never pass, and every official candidate shipping a review was refused with `APP_PRIVACY_REVIEW_INVALID` before it could be staged. Neither outcome discriminated between a good package and a bad one. The gap survived because all seven successful-update tests deleted the candidate's `privacy-review.json` first, and the one test that keeps a review only exercises install, where the check is vacuous.

Consequences:

- Official apps that ship a privacy review can be updated through the catalog. This path had never run: the reviewed posture was not degraded on update, the update was refused outright.
- No protection is given up. Content substitution is caught by `packageDigest`, which on the update path is verified twice — once against the signed catalog entry when the candidate is downloaded (`CANDIDATE_DIGEST_MISMATCH`), and again in the binding itself. A review still cannot describe a package other than the one it ships with.
- `suite-manager/backend/test/app-package-service.test.cjs` covers a reviewed official candidate updating and keeping its posture, with a candidate source revision that differs from the review's declared one — the only shape the catalog can produce.
- Authoring a review no longer needs to guess a future commit. Record the commit the assessment was made against and leave it; it is read as provenance.

## 2026-07-30: The Backup And Restore Guarantee Is Verified, With Three Recorded Deviations

Decision: the recovery contract proven by the July 2026 drills is the durable one, and the three
architectural deviations from the original plan are accepted rather than open work. Recorded here
because `docs/backup-restore-reliability-plan.md` was retired into `docs/roadmap.md` and
`docs/decisions.md` on 2026-07-30, and the evidence behind a `verified` guarantee must outlive the
document that gathered it.

The contract:

> After a successful full restore, MOS authoritative persistent state and installed-package state
> match the validated backup. No MOS-owned persistent resource created after that backup remains
> active or can be silently reused. Runtime projections are freshly reconstructed and verified.

Invariants that must not regress:

1. MOS enumerates all persistent state it owns without an app allowlist.
2. Full restore reconciles presence **and absence**. The July 19, 2026 drill that started this work
   was a false restore: the control plane rolled back to a Stirling-only backup while Seafile's
   post-backup volumes survived, so reinstalling Seafile generated new credentials against old MySQL
   data and authentication failed.
3. Non-MOS resources are never selected by guesswork or broad name prefixes; ambiguity is reported
   (`ambiguousVolumes`), never claimed.
4. Bundles are portable to a clean compatible MOS installation.
5. Stateful workloads are stopped or quiesced at the consistency boundary.
6. Bundle integrity, compatibility, paths, and required space are validated **before any mutation**.
7. An interrupted restore can never be reported as successful.
8. A recoverable previous state is preserved until the new state is verified.
9. A newly packaged app only declares persistent resources and a reproducible package identity — it
   never implements backup orchestration.

Accepted deviations from the original plan, all deliberate:

- **Restore is validated-then-in-place after a complete rescue copy**, not a swap onto an inactive
  target. Generation-switched storage was rejected on 2026-07-19 (see the decision below): Docker
  named volumes cannot be re-pointed without bind-mount migration or touching Docker internals, and a
  control-plane-only generation tree cannot make whole-state activation atomic.
- **Restore reuses the installed MOS software** with the bundle's validated package snapshots rather
  than recreating the recorded MOS version. A recorded-vs-current version mismatch is surfaced as a
  validation warning on both the read-only check and the restore job.
- **Activation is in-place**, so verification gates the success *report* rather than the activation.
  The safe-failure half holds: failure leaves a journal, a rescue generation, and a blocked agent
  requiring typed acknowledgment. Automatic rollback is roadmap item **D3**.

Drill evidence behind the `verified` guarantee (owner-run, Hyper-V, July 20-21 2026):

- Three restore points (Stirling-only; Stirling + Seafile + Immich with data; + Radicale) restored in
  both directions with apps, users, files, and credentials intact, and absence reconciled each time.
- Replacement-machine recovery onto a fresh VM using only the downloaded bundle plus the owner
  password, uploaded through the Backups screen: 3 apps / 11 volumes verified matched.
- Database-backed multi-service (Seafile/MySQL, Immich/Postgres) and a ~6 GiB Seafile workload.
- Refusals all correct: stream-level and checksum-level corruption, out-of-window schema version,
  insufficient destination space, disconnected destination.
- Power-loss interruption at major boundaries, including a sysrq hard reset during app reconciliation
  mid-restore: the journal survived, new jobs were blocked, the dead worker's job reconciled to
  failed, typed ACKNOWLEDGE unblocked, and re-restoring the same bundle converged to a verified state.

Two bugs the drills found are the reason these invariants are written down:

- **A backup to a detached drive succeeded.** The mountpoint directory outlives the mount, so 13 GiB
  landed on the system disk and the job reported success while the bundle was invisible in the list.
  Fixed at both ends — jobs refuse a destination that is not a live mount at start
  (`assertMountedDestination`), and the engine refuses to write the COMPLETE marker if the destination
  is no longer mounted at completion. **New destination types must preserve both checks.**
- **A job whose detached worker died pre-journal reported running forever** and blocked new jobs.
  Fixed by reconciling the current job against the live worker process (`reconcileCurrentJob`).

## 2026-07-30: Beta Cutover Audit Invariants

Decision: the regression checks established by the July 2026 beta-cutover audit are durable
contracts, not release-specific checklist rows. Recorded here because
`docs/beta-main-cutover-checklist.md` was retired on 2026-07-30 once every blocker and high-priority
item in it had shipped (v0.13.0 through v0.15.0).

Must not regress:

- **Platform updates never claim to have updated installed apps.** Installed apps run from validated
  package snapshots and are deliberately outside a platform update's scope; app rebuilds from changed
  package files flow only through the per-app update transaction, never a silent core-update rebuild.
- **No UI or documentation surface presents an update track as installable before it is.** The
  service-level refusal stays ahead of the agent's own rejection.
- **Owner credentials and session cookies are never sent over public HTTP.** A new cloud install
  cannot be claimed by an unauthorised visitor; the smoke harness may read the claim token over SSH
  only to print the one-time URL, and must never persist it in smoke state or log files.
- **The stable and development installer Workers stay separate**, both configured in the repository,
  and the DigitalOcean and Hyper-V harnesses consume the public development endpoint rather than
  maintaining an alternate installation path.
- **Installer input and generated seed never contain Suite Manager owner credentials.** Only the
  machine login and legitimate host settings are installer inputs.
- **Bundles gain no payload type that escapes per-archive hashing**; restore preflight keeps running
  every integrity and compatibility check before the first destructive step; restore success stays
  gated on inventory verification and is never inferred from job completion.
- **The site keeps building from a clean install in required CI**, and deployment happens only from
  `main` and `staging` through the deploy workflow.
- **Platform behaviour, upstream-package assessments, external-package claims, and public-site
  analytics are described separately.** A new or updated app stays unrated until an assessment bound
  to its exact package identity passes the repository checks.
- **Every supported installation path names a destination the server can actually mount**, and new
  destination types are not advertised before backup *and* restore support exists.
- **Login throttling stays bounded** — it must not enable trivial permanent denial of service — and
  security events stay secret-free, with forwarded addresses trusted only from the loopback Caddy
  boundary.
- **Any new create, export, or download surface warns before a bundle leaves MOS-managed storage** and
  never implies an unencrypted browser or cloud copy is safe.
- **Active documentation describes current paths.** Historical names appear only in archive,
  migration, rollback, or compatibility context, and no numbered MOS generation label is reintroduced;
  upstream API and dependency version strings are not generation labels and must not be rewritten.
- **Follow-up fixes in the same release area update an existing changelog outcome bullet** unless they
  add a distinct user-visible, operational, security, or compatibility result.

Properties verified as already strong, which the audit flagged as regression-sensitive: app packages
stay manifest-driven with digest-pinned base images and root-level Dockerfile paths; Stop stays
non-destructive and Uninstall stays explicitly destructive with a confirmation that spells out what is
deleted; Suite Manager stays unprivileged and delegates bounded host work to narrow Unix-socket
agents; Cloudflare tokens stay in root-only storage and are never returned by the API or logged; owner
passwords stay scrypt-hashed and only session-token hashes persist; Homepage stays loopback-only
behind the Suite Manager session boundary; app secrets stay redacted from public projections; and
MOS-owned Homepage links are reconciled without rewriting arbitrary user-authored links.

**Claim discipline.** Approved framing, at the confidence level the product can support:

> My Own Suite is an open-source, self-hosted app launcher for running private apps on hardware you
> control. MOS is currently beta: installation and recovery still require some technical comfort, but
> everyday app management happens in one browser interface.

Avoid until the corresponding capability exists: "one-click updates" without precise
runtime-reconciliation scope; "everything included" backups without recovery prerequisites; "only you
hold the keys" for rented cloud servers; any claim that MOS universally removes upstream app
analytics; and "safe to use" without the intended beta risk profile.

## 2026-08-08: The App Manifest Is A Locked, Versioned, Open-World Contract

Decision: the app package manifest shape is manifest generation 1, a locked public contract. Manifests declare `manifestVersion: 1`. The canonical structural contract is the published JSON Schema at `apps/manifest.schema.json`, which the backend validator interprets directly (no hand-written twin), plus a semantic pass covering cross-references, package files, and the template grammar. `npm run apps:manifest:check` validates packages without running MOS.

Reason: the manifest is the only MOS contract whose other side is package authors outside this repository, so the day an external package ships against it, its shape stops being ours to change. Locking before the contributor app wave lands is the cheap moment. Hand-written validation had accidentally inverted the compatibility rule in places (`update` and `catalog.links` rejected unknown keys), which is precisely the failure that would strand packages on older platforms.

Consequences:

- Unknown manifest fields are ignored, never fatal, at every level, and projections copy known fields only, so unknown fields can never leak into runtime projections. A unit test fails if a closed allow-list is reintroduced.
- Contract amendments are optional additive fields gated by `minimumMosVersion`; changing an existing field's meaning requires a new manifest generation. The amendment policy binds agents via `AGENTS.md`.
- The template grammar is part of the contract: `${config.*}`, `${secret.*}`, `${app.host|scheme|publicUrl}`, `${owner.name|email}` (setup defaults only), `${import.*}`/`${export.*}` (capability areas only). Every reference is validated against declared fields; unknown namespaces are errors and the namespace space is reserved for future providers. Two have been added since, both resolved only in service env at materialize time: `${smtp.*}` (the owner's email relay) and `${ai.*}` (the AI service the owner chose for that app, where a variable reading a value MOS does not have is left out). Strings not shaped like a lowercase `${namespace.path}` reference pass through as literals.
- The capability system (`role`, `exports`, `integrations`, `configTargets`, `usefulness`), `homepage.widget`, and `routes[].internalIcalBridge` are declared provisional and sit outside the locked baseline until more real relationships shape them.
- Locked-shape corrections shipped with the lock: `catalog.replaces` is an array of product names; `catalog.complexity` is removed entirely — rating apps on a complexity scale contradicts the "everything is simple" story the platform exists to deliver, and `resourceHint` plus install-duration copy carry the factual remainder; `routes[].port`, service `depends_on`, top-level `onboarding.steps`, the unused `select` field type, and other dead metadata are out of the contract; catalog screenshots must ship inside the package (no third-party fetches while browsing); official packages get the same named-volume-only enforcement external packages always had; the health probe hostname must name a declared service.
- Bind mounts, host networking, device passthrough, privileged containers, raw proxy directives, scripted guides, and SSO wiring stay out of the manifest permanently; a free-form uninterpreted manifest object was considered and rejected because the open-world rule already provides the escape hatch with versioned semantics.
- **First amendment, 2026-08-16: `resources.services.<id>.requires`.** Optional, additive, and display-only, so it exercised the amendment path rather than the generation path — the lock's promise is that existing fields keep their meaning and unknown fields are ignored, and neither is touched by adding one. Two gaps surfaced a week after the lock; both were absorbed without a generation 2, which is the evidence the amendment path works. Amendments are batched to a release rather than dripped, so package authors track one `minimumMosVersion` step instead of several.

## 2026-08-12: A Privacy Posture Answers Two Questions Of Fact, And Never Says "Unreviewed"

Decision: the posture is derived from exactly two dimensions — `defaultEgress` (installed as MOS ships it and used normally, does anything leave the owner's server?) and `control` (who decided that, and can the owner change it?). Their four legal pairs map one-to-one onto four postures: `private-by-default`, `privacy-configured`, `owner-disableable`, `external-dependency`. Every other pair is a contradiction and fails validation. `review-required` is removed from the posture vocabulary and exists only as `catalog.privacy.status`, and no dimension may be `unknown`.

Reason: the old six-dimension derivation ended in a fallthrough to `review-required`, so a completed review could publish "MOS has not reviewed this app" about an app MOS had reviewed. That was not hypothetical — the frontend carried an `isRated()` helper whose only purpose was to paper over the state. Worse, the vocabulary had no slot for "something leaves, and MOS decided the owner should choose", so reviewers reached the defensible badge by bending a descriptive dimension instead: Vaultwarden's favicon fetches were filed as `externalServices: optional` and rendered as "Privacy configured", which claims MOS configured something away when MOS configured nothing; Immich's map tiles were filed as `telemetry: unavoidable` when Immich's actual telemetry is disabled and map tiles are not telemetry. Each classification cost an hour of argument because the argument was about which dimension to bend, not about the app.

Consequences:

- The derivation is total over legal pairs with no fallthrough, so it cannot publish a verdict nobody chose. An impossible pair is a validation error.
- `owner-disableable` ("Your choice") exists for a real trade-off the owner should own. The line is whether the app offers a control the owner can reach: an in-app setting is theirs to make, while a value reachable only by editing packaging MOS owns is MOS's decision and is recorded as MOS's. Vaultwarden's icon downloading is the worked example — the Bitwarden web vault has a per-account "Show website icons" preference, and MOS leaves it on because the exposure is an anonymous request from the server's address to sites the owner already has accounts with.
- `accountDependency`, `dataProcessing`, `policyExposure` and `confidence` remain published facts and feed the 0–10 grade, but do not steer the posture. Nothing a reviewer might argue about can move the badge.
- Migration changed two published postures and no letter grade: Seafile rose to `private-by-default` (every integration is off at upstream default and MOS sets nothing), Vaultwarden became `owner-disableable`. Immich stays `external-dependency` because `IMMICH_CONFIG_FILE` makes Immich reject system-configuration changes, so the owner genuinely cannot turn the map off.
- An unreviewed package carries `posture: null`, not a posture string. `isRated()` is now `status === 'reviewed'`.

## 2026-08-15: MOS Operates A Stateless Nameserver, And It Answers Only For Private Addresses

Decision: MOS runs an authoritative nameserver for `local.myownsuite.org` that synthesises answers from the query name itself — `seafile.192-168-123-45.local.myownsuite.org` resolves to `192.168.123.45` — and refuses to answer for any address outside `10.0.0.0/8`, `172.16.0.0/12` and `192.168.0.0/16`. It is CoreDNS with the `template` plugin, one $6/mo DigitalOcean Droplet in AMS3 behind a Reserved IP, provisioned from `infrastructure/nameserver/` by `scripts/nameserver.cjs`. The parent zone receives exactly two records, added once by hand, and nothing ever writes to it again.

Reason: MOS serves each app on its own subdomain because that is a browser-origin isolation boundary, and nothing on an ordinary LAN resolves those names, so a non-technical owner finished an install with no way to reach it. The alternatives were each rejected on their own terms: path and port routing collapse every app into one cookie jar; `.local` is unreachable from Android browsers and can never hold a trusted certificate; a bare-IP catch-all fixes first contact and nothing after it, because `seafile.192.168.123.45` cannot exist. A stateful registry — a Worker holding a zone-editing token and writing a record per install — gives stable names, but it is security-sensitive code holding a credential that can edit a DNS zone, where the stateless design has no code to audit and no credential to lose.

Consequences:

- MOS now operates infrastructure that owner installs depend on at runtime, which is new. The mitigation is structural rather than promised: the door that needs it is the *second* door. The first — a wildcard `*.mos.home` rule in the owner's own resolver — never touches MOS infrastructure and keeps working if this project disappears. Every install keeps both for its lifetime.
- **This door is LAN-only, and that is the design rather than a limitation to lift later.** The name resolves to a private address, so a browser reaches the suite across the owner's own network and nothing arrives from the internet — no port forwarding, no NAT traversal, no inbound path. Away from the house the name still resolves and simply does not connect, which is the correct outcome. Exposing a self-hosted suite to the internet is a decision only its owner can make, with their own hardware and their own understanding of the risk; MOS must never make an install reachable from outside as a side effect of making it reachable at all. Remote access is a separate feature with a separate threat model and is not this one growing.
- The RFC1918 restriction is a security control, not tidiness. Software in this category resolves any encoded address, which under a brand domain is an open redirector: an attacker serves phishing from `login.203-0-113-9.local.myownsuite.org`, a URL that passes the "does this domain look right?" check. It is cheap now and awkward to retrofit after the first abuse report, and the acceptance checks assert it at both edges of the `172.16/12` range.
- The zone is a subdomain of the brand domain, not a separate one. Users cannot verify a domain they have never seen, and spreading a brand across domains trains people to trust lookalikes. Nothing writes to the Cloudflare zone in this design, so the usual argument for separating it does not apply.
- Query logging is off and is a stated commitment. Because every app is a distinct name, query logs would reveal an install's app inventory and usage pattern — an exposure that cannot be engineered away while public DNS is the mechanism. It belongs in the privacy policy and the sovereignty document as a no-log commitment.
- The box holds no state, so recovery is recreation: `destroy` then `apply`, with the Reserved IP keeping the address the NS record points at. A second nameserver is a byte-identical copy in a different region, purely additive, and changes no existing install or URL.
- Authoritative DNS cannot be hosted on Railway, Cloudflare Workers, or any PaaS. Recursive resolvers query authoritative servers over plain UDP/53 and need a static inbound address; DNS-over-HTTPS is a stub-to-resolver protocol and does not substitute. This is why the feature costs a Droplet rather than nothing.
- *Superseded 2026-10-03: the Easy Door now gets a trusted wildcard through the ACME responder; see that entry.* Phase 1 is HTTP only, which is not a regression — own-hardware installs serve plain HTTP at `home.mos.home` today. Trusted certificates need a Public Suffix List entry to escape Let's Encrypt's 50-certificates-per-registered-domain limit, and the PSL guidelines decline beta-stage projects, so that remains the long pole in **B2**.

## 2026-08-16: The Box Answers On Its Easy Door Name, Matched By Pattern And Closed By A Real Domain

Decision: An own-hardware install serves Suite Manager and every installed app on the Easy Door name as well as on `home.mos.home`. Caddy's local Caddyfile carries a second site block that matches `home.<lan-ip-with-dashes>.local.myownsuite.org` by regular expression rather than binding one host, Suite Manager's host gate admits the name derived from this machine's own RFC1918 address, and the app agent gives each generated route a second site under the same base. `shared/easy-door.cjs` is the single definition of the name's shape, of which address it encodes, and of whether the door is open. Both doors are always live; neither is a mode the owner picks, and nothing about the Easy Door is stored.

Reason: DNS already pointed a browser at the machine — the machine refused the name, which made the nameserver useless on its own. Two properties decided the shape. The Caddyfile is written once by the installer and baked into the published disk image, which cannot know the address the machine it boots on will be given, so Suite Manager's door has to match a pattern rather than name a host; that also makes it survive a DHCP move. An app route names one exact upstream port and therefore one exact host, so it must be re-derived on every apply, which is what makes closing it a live decision rather than a teardown step.

Consequences:

- **The Easy Door closes when a real domain with DNS-01 is applied, and nothing has to close it.** The HTTPS agent replaces the whole Caddyfile, so the marker comment `# mos-easy-door` disappears from the live file; the app agent reads that file and stops emitting aliases, and Suite Manager's host gate drops the name on `tlsMode`. Plain HTTP on a globally resolvable name is a downgrade path beside an HTTPS install, not a dormant door.
- The existing recovery door is not the same thing and stays open. `http://home.mos.home` after DNS-01 is reachable only to someone who already controls the network's DNS; the Easy Door resolves globally.
- No new exposure boundary. Anyone already on the LAN could always reach Caddy and supply any Host header by hand, and the name resolves into private space, so this changes convenience and not reach. There is no opt-out setting: a box that serves a name nobody queries discloses nothing, and an owner who does not want it uses the other door.
- `mos.home` stays the configured `baseDomain` and the Easy Door is never written to disk, so an owner who later runs their own resolver reconfigures nothing.
- Caddy matches any RFC1918-encoded home name while Suite Manager admits only the one derived from this machine's primary address. On a multi-homed machine the secondary address therefore returns 421 rather than silently handing out app links nothing routes.
- **The name encodes the LAN IP, so a DHCP move breaks saved bookmarks and every generated app route.** Suite Manager's own door survives it, because it is matched by pattern. Re-rendering app routes on an address change is deliberately not built here; until it is, a DHCP reservation is a step in the install rather than advice after it.
- An app installed while the owner is on the Easy Door bakes an Easy Door `${app.publicUrl}` into its environment, as it already did for whichever host the request arrived on. Applying a real domain re-bakes them through the existing reconcile; a DHCP move does not, which is part of the limitation above.
- Owner-added Homepage proxy entries stay Stealth-only. Their hrefs are generated from `domainState.baseDomain`, so a Caddy alias alone would route a name nothing links to; making them work on both doors is href derivation, not routing.

## 2026-08-16: A Managed Dashboard Tile Links Through Suite Manager, Which Resolves The App's Own Address

Decision: an installed app's dashboard tile links to `/suite-manager/open/<instanceId>`, and Suite Manager answers that with a 302 to the app's address derived from the request's own `Host` plus the instance's projected route host. The path is derived from the entry id inside the Homepage agent's `system-agents/homepage/document.cjs` and never from anything a caller supplies; `reconcileManagedUrls` accepts no href at all. Owner-entered link tiles are unchanged and still require an absolute `http`/`https` URL. Widget endpoints stay absolute.

Reason: a tile's href used to be a snapshot of the `Host` header from the single request that installed the app. Homepage is a separate container serving one rendered file to every visitor, so it cannot vary a link per request — install apps across two doors and the dashboard points at two domains, and arriving through the door that did not install them gives a page of dead tiles. Relative hrefs are the only mechanism that fixes this, because resolution then happens in the visitor's browser against the origin it already reached.

Consequences:

- **Nothing about where an app is served changed.** Each app still answers on its own subdomain, `<route.host>.<baseDomain>`, and the browser still ends up on that origin — the redirect is a 302 to the same absolute URL a stamped tile used to carry. Caddy routing, cookie scope, secure context and WebAuthn RP ID are all untouched. No app is served under a path, and no two apps share an origin.
- One href is correct on every door, survives a DHCP move and survives a domain change with nothing to re-stamp. That is a strictly larger property than the two doors this slice was written for.
- **This makes the dashboard door-agnostic and does not make apps multi-address.** `${app.publicUrl}` is still single-valued and locked at manifest generation 1 — Vaultwarden's `DOMAIN` is origin-bound for WebAuthn and Paperless's `PAPERLESS_URL` feeds Django CSRF — so an app remains correct on one address only. The redirect names whichever address the visitor arrived on, which is right for reaching the app and does not change what the app was built with.
- The endpoint is not an open redirector and cannot become one by accident: the id is resolved against installed instances, an unknown or uninstalled one is a 404, and a package with no projected route host is refused rather than falling back to its id. It sits inside the existing `allowedHosts` gate, so an unknown host still gets 421 instead of an app address.
- It is deliberately not behind sign-in. The app behind the tile does its own authentication, and a tile that only worked for a signed-in owner would be a broken tile.
- Widget URLs are untouched. Homepage fetches widget endpoints server-side from inside its own container, where a relative URL means nothing, so `reconcileUrls` still re-derives them against the current address even though it carries no href.
- Tiles written before this shape are re-stamped at Suite Manager startup, not only when a real domain is applied. Applying a domain was the only path that rewrote them and most installs never take it, so an updated install would otherwise have kept absolute tiles forever. The re-stamp is idempotent and reapplies no app runtime.
- The Homepage agent gained `managed` on its add request and `homepage.add-managed-app` in its capabilities. Suite Manager exposes it as a separate `addManagedApp` method rather than a request field, so no owner-supplied body reaching the guided add-link endpoint can claim it.

## 2026-08-16: The Own-Hardware Download Is A Prebuilt Disk Image, And The ISO Is Retired As A Download

Decision: the published own-hardware artifact is a prebuilt disk image (`my-own-suite-vX.Y.Z.img.xz`), baked by installing a machine inside a VM and snapshotting it. The ISO installer is no longer uploaded, linked from a release, or documented as a download — but it is still built, because `image-builder/bake.sh iso` runs it to produce the machine that gets snapshotted. The `publish` job now depends on the image build, so a release whose image does not boot is not published at all.

Reason: the ISO ran Ubuntu's installer on the target, which meant the partition table and bootloader were decided on a stranger's machine, mirroring whichever mode its firmware happened to boot the USB stick in. On 2026-08-14 that produced a perfect install and an unbootable machine on an HP EliteDesk 705 G3 — the stick booted legacy, curtin correctly wrote GPT plus a BIOS boot partition, HP's CSM refuses to boot GPT, and the install log ended `DONE, error: null`. A prebuilt image moves that decision to build time, where it is made once and tested. It also makes first boot offline: docker, Node, Caddy, the checkout, `npm ci` and the Homepage image are baked rather than downloaded, which was the most fragile part of the product. The download is smaller (~2 GB against 3.17 GB) and the install is minutes rather than 15–30.

Consequences:

- **UEFI only, and that is settled.** One image means one layout, and that layout is GPT + ESP; legacy/CSM-only machines are no longer supported. The MBR question is closed — an MBR image would put a 2 TB partition ceiling on every machine to rescue a few. The HP that appeared unable to UEFI-boot across four attempts turned out to be stale firmware state, cleared by **Apply Factory Defaults** with every setting already correct. Suspect NVRAM before suspecting the layout.
- **A machine with more than one internal disk picks its target from a numbered list; nothing is ever guessed.** This replaced a flat refusal, which was safe but no answer for the old desktop with an SSD and a spare HDD — exactly this theme's hardware. The contract: every disk large enough is listed in kernel-name order, so the numbers do not move if someone reboots to re-read the screen; each line states what the disk already holds (`empty - no partitions`, or `NOT EMPTY` and the filesystems and labels found), because NAME/SIZE/MODEL cannot distinguish the spare disk from the one with the family photos; the last option declines; and the `ERASE` confirmation names the chosen disk and its contents again. Listing disks without saying what is on them would have traded a safe refusal for a confident mistake, which is why the annotation is part of the contract rather than a nicety.
- **The ISO builder is a build dependency, not dead code.** `npm run installer:usb`, `scripts/selfhost-build-installer-iso.cjs` and the autoinstall tree under `infrastructure/self-host/` are all still live, and deleting them breaks the image build. It has three consumers, each passing `--output-iso`: `bake.sh iso` and `build-image.ps1` write `image-builder/.work/bake-installer.iso` and boot it to produce the image, and the Hyper-V smoke lab writes its own under `.mos-smoke/`. Run by hand it writes to `.tmp/` and prints that it is a build stage, because a 3.4 GB ISO left in a folder called `output/` was handed to the owner as the file to flash.
- **A release can now be blocked by the image build, which is a deliberate reversal.** While the image was experimental it gated only itself so that it could not hold back a release. Now that it is the download, a release with no bootable image has nothing to offer, so the dependency is the point.
- The R2 layout changed: the image is at `vX.Y.Z/my-own-suite-vX.Y.Z.img.xz`, not under a `disk-image/` sub-prefix. `SHA256SUMS` carries two lines, for the compressed and the raw image, so anything reading it must select by filename rather than by position.
- **The one step CI structurally cannot test is the one that makes the image safe.** `mos-self-install` acts only when it is running from removable media, and neither QEMU nor Hyper-V presents a disk as removable — so the guard that stops the image erasing a daily driver is exercised by a person, on the release checklist, and by nothing else. `AGENTS.md` rules out adding a bypass to make it testable.
- The install-time interaction changed shape rather than disappearing: the GRUB menu choice is replaced by the machine naming the disk it found and offering two numbered choices — install onto it, or run from the stick — with a separate `ERASE` confirmation behind the first. **Unrecognised input asks again rather than selecting an outcome.** The `YES`-or-cancel prompt this replaced made every answer that was not exactly `YES` mean "do not install", so a lowercase `yes` produced a suite running from the stick that looked installed on a machine that would not boot without it. A destructive prompt whose failure mode is a plausible-looking wrong outcome is not a safe prompt.
- `renderBootstrapShell` remains the single definition of a MOS machine. The image is a second way of packaging it, not a second definition, and `test/unit/cloud-path-lock.test.cjs` keeps the cloud path byte-identical.
- **The image carries its own login message, and Canonical's is deleted.** Three of the stock `/etc/update-motd.d/` scripts are wrong on a MOS machine rather than merely unwanted: they advertise Ubuntu Pro on a product that sells no subscription, print an apt update count that contradicts Suite Manager's Updates screen, and — `50-motd-news` — fetch from `motd.ubuntu.com` on a systemd timer, which is a scheduled outbound call on a suite whose claim is that nothing leaves it. The replacement does no work on login: no address lookup, no network. The news timer is disabled *and* masked *and* switched off in `/etc/default/motd-news`, because a host OS upgrade that restored the unit would otherwise restore the call silently.
- **`PRETTY_NAME` is ours; `ID` stays `ubuntu`.** apt, dpkg, unattended-upgrades and effectively every third-party install script branch on `ID`, and this *is* a stock Ubuntu base — only the human-facing name is the project's. `/etc/os-release` is a symlink into `/usr/lib` on Ubuntu, so it is replaced with a real file rather than edited through it. `VARIANT`/`VARIANT_ID` carry the MOS identity in the field meant for it.
- **The Ubuntu base is disclosed, not hidden.** The obligation runs both ways: the image must not read as a Canonical product, and an owner must be able to find out what they are running. The download page and the release notes both name the base and disclaim affiliation, and the login message repeats it next to the fact that MOS does not patch the OS.

## 2026-08-30: Owner Environment Is Instance-Owned, Renders Like Every Other Projection Input, And Is Rolled Back If It Does Not Come Back Healthy

Decision: an owner can set environment variables on an installed app, and they belong to the instance rather than to the package. They are stored in their own table (`app_instance_env`, migration 15) keyed by instance, service and name, never in `app_instance_config`, whose keys are manifest setup-field ids in a different grammar. They render through `renderInstanceProjections` alongside manifest env and integration env, so stored projections stay a pure function of manifest + config + relationships + owner env and an app update re-renders rather than drops them. Projections carry `${ownerEnv.NAME}` references and never values; the reference resolves in `resolveConfigTemplate` at materialize time, reading secret files then, exactly as `${config.*}`/`${secret.*}` do. `ownerEnv` is MOS's own projection-only namespace and is deliberately absent from `KNOWN_NAMESPACES`, so an authored manifest that references it still fails validation. A name MOS manages — a manifest env key, or a key a connected integration contributes — is refused at save with the name in the message, and dropped again at render, so an owner value can never shadow one. The save holds the per-app operation key, applies, waits for the health probe within the agent's own 90-second start budget, and on failure restores the previous rows, their previous secret bytes, and the previous projections before re-applying. A rollback that also fails is reported as a failure naming both attempts.

Reason: MOS captures an app's configuration once, at install, and never again, so anything the package did not think to ask for is reachable only by editing generated compose over SSH. The manifest is a locked contract that must not grow app-specific fields for it, which makes the hatch app-agnostic by construction. Rejecting a collision rather than resolving it is the only outcome an owner can diagnose: silently losing means they set a value, nothing happens, and nothing says why. Rolling back automatically is what makes the hatch shippable rather than a warning label — the promise that you cannot break your suite has to hold for the escape hatch too.

Consequences:

- Owner env secrets live in the same per-instance secret directory as config secrets, under `env.<service>.<NAME>.secret`, so the uninstall cleanup that removes the instance directory already covers them. Roadmap **I7**'s redacted diagnostics bundle must read them through `AppPackageService.ownerEnvWithSecrets` to redact by value, not only `getAppConfig`.
- A hidden value submitted without one means "keep the stored one". Opening the dialog and pressing Save must never destroy a secret the owner cannot retype, which is why the model is rows rather than a text blob.
- The editor lives in the per-app configuration dialog, inside an `AdvancedPanel`, not in the read-only panel on the detail page: that panel is inert diagnostics owners are learning is safe to open, and a `<details>` alone cannot own a save → apply → verify → rollback state machine. The dialog's own **Settings** menu item is unconditional; only the editor within it is gated.
- A published privacy assessment describes an app as MOS ships it. An instance with owner env carries one scoped line on its posture panel saying so. It is a fact about the owner's own data, so it is not gated behind developer mode.
- The editor appears before install too, but empty and with no stored values: an OAuth redirect URI has to match a URL that does not exist until the app is running, so the values people actually reach for here cannot be collected before install even in principle.

## 2026-08-30: An App Is Configured In One Dialog, And What Was Asked For At Install Becomes A Fact Afterwards

Decision: every app in the catalog is installed through the same dialog, opened by an **Install** button that never installs on its first click. The dialog states what the package needs, the address the app will get, and whether to add a Homepage shortcut; an app that needs nothing says so rather than showing an empty form. The same dialog reopens as **Settings** once the app is running, and its menu item is not gated. After install the package's setup fields are rendered as facts and cannot be edited: a value with `generated` in the manifest sits inside the dialog's `AdvancedPanel` as "Generated by MOS", and everything else is shown in plain sight with the app's own admin page named as the place to change it. The whole dialog is built from one shared primitive, `.mos-row` in `branding/styles/mos.css` — label left, value right, hairline between — where an editable value is a boxed MOS field and a fact is plain grey text. A required field carries its own state: warning-edged while it is still empty, accent-edged once it is given, so a glance says what is blocking the primary button.

Reason: configuration used to live in two surfaces with different rules, a pre-install **Prepare** panel and a post-install technical dialog, so one app was configured in two places and a value could not be set before install at all. Making setup fields editable afterwards, which is what the roadmap originally asked for, is not safe: they are seed values that most packages read once at first boot, the manifest cannot say which, and some feed two services at once — a database password that seeds storage on first boot and is also the live credential the server connects with — so an edit would leave an app unable to reach its own data with nothing in the manifest to warn us. Apply → health probe → rollback does not catch it either, because the app comes back healthy while the value it seeded no longer matches. Facts are therefore the honest rendering, and a disabled input is the wrong control for one: a disabled field says "not yet", and these values need to say "this is how it is".

Consequences:

- The presence of a field box, not a shade of text, is what separates editable from fact. Colour alone was tried first and failed the case that matters: a borderless value cannot look unfinished, so a required-but-empty install field was invisible and the disabled button unexplained. Read-only setup values must still never be rendered as disabled inputs, and a new "almost a row" control is a sign the row should be extended instead.
- Correcting a mistyped setup value still means uninstalling and reinstalling. That is the accepted cost until a manifest can declare when a field is read; changing that is a manifest generation event, not a UI task.
- Whether the values are stored and whether the runtime is up are separate questions, and the dialog reads both. An install that stopped after creating the instance shows its stored values as facts and still offers **Install**, so the half-installed state is recoverable from the UI rather than stranded behind a **Save** button that cannot finish an install.
- The Homepage choice is offered until the app is running, because MOS has no path for taking a shortcut back off again. A running-state switch that only worked in one direction would be worse than not offering one.
- `AdvancedPanel` gained a `layout` variant so a gated disclosure can be one more row in a list rather than a differently shaped block bolted underneath it. It is a variant of the shared panel, never a hand-rolled disclosure beside it.
- A package author still has one `label` per setup field and nowhere to put an explanation, so a label that runs into its own explanation is split for display and the full text stays as the input's accessible name. A `help` field on the manifest is the real fix and is a contract change.
- The pasted-external-repository install keeps its own boxed form. That flow is deliberately more cautious than installing a reviewed catalog app, and it has no instance to show settings for afterwards.

## 2026-08-30: Technical Surface In Suite Manager Is Opt-In, Owner-Scoped, And Bounded To What MOS Already Generated

Decision: the default Suite Manager view shows nothing an ordinary owner cannot act on. Every technical surface renders through one shared `AdvancedPanel` in `suite-manager/frontend/src/components/ui.tsx`, which decides its own visibility from a required `reveal` prop: `technical-mode` renders nothing at all — no markup, nothing in the accessibility tree — unless the owner has switched on **Settings → Developer mode**, and `on-failure` renders for everyone but is legal only where the surrounding UI is already reporting that something went wrong. The preference is stored server-side per owner in `owner_preferences` and rides on the signed-in `setup/status` payload, so it is known before the first paint and does not depend on which browser the owner happens to be using. What is allowed behind the gate is bounded to facts MOS already generated and overrides the owner owns; it is never where a feature lands because its UI was not finished.

Reason: eight hand-rolled `Advanced details` disclosures put package ids, digests, ports, volume names, generated configuration and raw container logs in front of every owner, on healthy screens, with no way to tell which of it they were allowed to ignore — the TrueNAS and Proxmox failure this product exists to avoid. Gating at the component rather than at each call site is the whole design: a screen never writes `enabled ? … : null`, so a new advanced surface gets its gating for free and cannot leak because an author forgot. A device-local toggle was rejected because it would make the visibility of the escape hatch depend on the browser, which makes every support conversation ambiguous.

Consequences:

- **A unit test is the enforcement, not the convention.** `suite-manager/backend/test/technical-controls-guard.test.cjs` fails if the `suite-advanced` class appears anywhere in the frontend outside the shared component and the stylesheet.
- `owner_preferences` is a general key/value table keyed by owner, so the next preference is a row rather than migration 15. `setup-service.cjs` owns the closed set of keys, their types, and the default an absent row means; an unknown key or a value of the wrong type is a 400.
- The preference is exposed only in the `signed-in` branch of `setup/status`. A signed-out or needs-owner caller learns nothing about how the owner has configured their suite.
- **Turning the mode off hides and never deletes.** Once owner-supplied data lives behind this flag, the flag still controls visibility only. That invariant starts now, before there is any such data to lose.
- The toggle in Settings is the only discovery path, deliberately: a standing hint on app pages would reinstate the pollution this removes. The public docs name where it is.
- `on-failure` exists because `CONTRIBUTING.md` asks bug reporters to paste what is under this disclosure, and that instruction has to keep working for an owner who has never opened Settings.
- Closes roadmap theme L2 (Advanced User mode), which had been blocked on finding a first real candidate. The eight existing disclosures were the candidate all along.

## 2026-09-13: The App's Own Version Is A Manifest Fact

Decision: a package declares the version of the app it ships as `appVersion`, an optional additive field of manifest generation 1, and that is the only version an owner is shown: on the app's page, in the update summary and in the update preview. `version` remains the package version and appears only under Advanced details. The catalog carries `appVersion` so an update can be named before anything is downloaded, and the update comparison reports it on both sides so a package bump that leaves the app where it is says so in words. Every official package declares it, and `npm run apps:privacy:check` refuses a package whose `appVersion` disagrees with the privacy review's entry for the primary service's image.

Reason: the package version orders MOS's own updates and means nothing outside MOS, so it was the wrong number to lead with. Deriving the app's version from the privacy review was tried first and rejected: the review's component versions are hand-typed and are not what a re-stamp updates, so the review could not vouch for them; reading it at render time meant a second parse and a second binding check beside the privacy card; and hanging a display fact on a trust document forced a trust gate onto a label, which withheld the version from exactly the packages an owner knows least about. A manifest field is authored once, validated by the schema every consumer already enforces, and travels with the package the way its name does.

Consequences:

- Packages using `appVersion` raise `minimumMosVersion` to 0.20.0, per the amendment policy, so a 0.19.x machine reports them as requiring a platform update until it updates.
- A package with no `appVersion` shows no app version. The package version never appears outside Advanced details.
- Moving a primary image pin means updating `appVersion` and the review's matching component together; CI holds them to agree.

## 2026-09-16: Third-Party Brand Artwork Is Never Committed; The Planner Fetches A Pinned Set At Build Time And Serves It First-Party

Decision: the Digital Independence Planner (`site/planner`, deployed at `/plan/`) shows Big Tech product logos, and not one of them lives in this repository. The build stages the SVG set from the exact upstream Dashboard Icons commit pinned in `site/planner/icon-source.json`, strips every id listed in `site/planner/icon-denylist.json`, and ships the result inside the site so a visitor's browser only ever talks to myownsuite.org. A roadmap references a logo by id; the artwork is embedded on open and in exports, and an id that no longer resolves degrades to a text label. The only artwork committed is our own brand mark.

Reason: the planner's promise is that the plan never leaves the visitor's device, which rules out loading logos from a third-party CDN. Vendoring the logos instead would put other companies' trademarks in an AGPL repository and make every takedown a git history problem. Fetching a pinned commit at build time keeps the repository clean, keeps the set reproducible, and turns a rights holder's complaint into a one-line denylist entry and a redeploy.

Consequences:

- Bumping the icon set is a deliberate change to the pinned commit. The build refuses to stage a set that lacks any icon the shipped templates reference, so a template cannot silently ship with holes.
- A logo removal request has a public inbound path on the terms page and a one-line answer in the denylist; roadmaps that used the logo keep working with a text label, which is all a takedown can achieve.
- CI and the deploy cache the pinned checkout keyed on the pin, so a site deploy does not depend on GitHub serving an 80 MB fetch, and a docs-only push does not refetch.
- The planner's own analytics are the same first-party Umami page counter as the landing page, disclosed on the privacy page; the roadmap itself is never transmitted.

## 2026-09-16: MOS Applies Ubuntu's Security Patches, Pinned To The Security Pocket, And Never Restarts The Server Itself

Decision: MOS installs and configures `unattended-upgrades` on every server it installs, with `Allowed-Origins` cleared and set to `${distro_id}:${distro_codename}-security` and nothing else, automatic reboot off. The definition lives in `infrastructure/host-patching.cjs` and is applied by both writers of host state — the installer at first boot and `reconcile-system.cjs` on every managed update. Host patch state is read through the read-only diagnostics agent as a fixed source and reported on the Updates screen beside MOS and app updates. The restart a kernel patch needs is offered there, confirmed with the shared acknowledgement checkbox, and performed by the privileged update agent; MOS never schedules one. A server where the owner already runs their own unattended-upgrades policy is detected before the package is installed, left untouched, and reported as owner-managed rather than as an error.

Reason: MOS updated itself and the apps and nothing updated Ubuntu, so an install running for months was quietly behind on kernel and TLS fixes while the Updates screen said everything was current. The published image makes that worse, not better: it is frozen at release time, so a months-old download starts behind on day one. Pinning to the security pocket is what makes this low-risk rather than a standing threat to the suite — Docker and containerd come from Docker's repository, Node from NodeSource, Caddy is a binary this repo builds, and every app runs in a container carrying its own userland, so everything that could plausibly break a suite is outside the pocket by construction. The kernel is deliberately not held back: it is the scariest package and also the one where being behind gets an owner owned, because container escapes are kernel bugs.

Consequences:

- **Rollback for a host that will not boot is the previous kernel, then reinstall-and-restore.** A kernel patch does nothing until reboot and Ubuntu keeps the previous kernel installed, so GRUB's Advanced options is the recovery path, and it is documented rather than built into a UI. `Remove-Unused-Kernel-Packages` stays on because Ubuntu's autoremove rules protect the running, newest and previous kernels, and a full `/boot` is its own way to wedge a machine. Beyond that, a wedged host is reinstall-and-restore: restore needs a working installed MOS, so the operating system is outside it.
- **MOS cannot learn from the fleet that a patch is breaking servers** — it has no telemetry, by promise. The project hears it from a person. That is why the post-patch health check exists (`mos-post-patch-check.service`, at every boot and after every unattended run, using the units the diagnostics agent already collects) and why its verdict is in the diagnostics bundle: one owner's report has to be enough to act on.
- **The answer reaches everyone through the signed advisory feed, not through a release.** `apps/advisories.json` gains an optional `host.heldPackages`, refreshed hourly and cached last-known-good like the rest of it. Suite Manager is only a courier: the update agent re-verifies the signature against `trust/official-catalog.pub` before writing an `Unattended-Upgrade::Package-Blacklist`, because a privileged write whose contents an unprivileged web app could name would be a way to stop a server taking security patches at all. It is empty on day one and expected to stay empty.
- **Major release upgrades stay out of scope.** MOS does not move an owner between Ubuntu releases, and there is no scaffolding for it. The docs name Ubuntu's support window for this release rather than promising patching forever.
- The published image carries two timers of its own that fire apt's daily services shortly after boot, so a freshly flashed machine catches up within the half hour instead of waiting out apt's twelve hours of jitter; apt's own timers and their jitter are untouched. Only the image gets this; a VPS install is patched from the moment it is created.
- Stock Ubuntu ships an `APT::Periodic` file on every server, so only `Unattended-Upgrade::` keys and `APT::Periodic::Unattended-Upgrade` count as an owner's policy. The hold list is written only where MOS owns the policy; on an owner-managed server it is removed, never applied over theirs.
- **Node is patched by the managed update instead.** Every MOS service runs on the host's NodeSource Node, so `reconcile-system.cjs` upgrades `nodejs` within its pinned major line before restarting them; an unreachable NodeSource leaves the update successful and retries next time (added 2026-10-26 after the October Node security release).
- Closes roadmap AL1 (`#277`).

## 2026-10-05: An App's End-To-End Journey Lives In Its Package, And A Package's `e2e/` Folder Is Never Package Content

Decision: the lab E2E suite is core steps in `test/e2e/modules/`, composed into paths (`npm run e2e -- @full`, `@app-cycle <app>`, `@app-dr <app>`, `@update <app>`, or steps listed by hand), plus one module per app package at `apps/<id>/e2e/index.mjs` that signs in to the app, makes real data in it, and checks that data afterwards. Core test code names no app, exactly as MOS outside `apps/` does, and every catalog app ships a module; both are unit-guarded. A top-level `e2e/` folder in a package is never package content: `collectPackageFiles` skips it, so it is not digested, not copied into an installed snapshot, and not downloaded with a catalog candidate, and `packageFiles` may not list anything inside it.

Reason: the E2E suite was the one place outside `apps/` that knew app names, with every app's sign-in and quirks in one shared file, so testing an app more deeply meant editing core and each new app made the file longer. Moving the app half into the package lets an app's test grow as far as the app needs, lets the same journey serve a restore drill, a disaster-recovery drill and an update check, and lets an agent assemble a path to debug one problem. Keeping the folder out of the package is what makes that affordable: a test edit inside the digest would mean a new package version, a re-signed catalog, and an update offered to every owner for a change that touches nothing they run.

Consequences:

- Older MOS releases do not know the rule. A box before the release that adds it refuses a package carrying `e2e/`, both from its own checkout and from a catalog candidate downloaded from `main`, so the folders must reach `main` no earlier than the release that ships the rule, and a box still on an older release cannot take catalog app updates until it updates MOS.
- A package published outside the official catalog may carry the same folder under the same rule.
- What an app needs from the suite is added to core as a generic capability (a fresh browser, generated files, a named screenshot), never as a branch on an app id.
- Which app a public-site screenshot shows is volunteered by the app modules (`showcase`), so core holds no list of favourite apps either.

## 2026-11-18: AI Assistants Reach MOS Through One Gateway, And A Tool's Reviewed Kind Decides What Runs

Decision: MOS exposes MCP tools to AI assistants through a single gateway inside Suite Manager, served at `/ai/mcp` on the suite address and offered only over HTTPS. Tools come from apps that declare them under `exports` with type `mcp-server`, by service and path, never by URL, and from MOS itself as the source "Suite Manager". The reviewed manifest gives every tool a kind: `read`, `add`, `change`, `serious` or `destructive`. Each assistant has its own token and one level per app: Off, See (read tools run) or See and do (add and change tools run too). Single tools can be allowed or blocked as exceptions, and apps without a level follow the assistant's default, which starts as Off. Serious and destructive tools are never offered. Nothing waits for the owner's approval: a tool that would need it is not offered at all. Every call is decided at one point in the gateway, which answers allow or refuse today. Routes into the gateway are interchangeable: the MCP address with a bearer token first, an outbound tunnel such as OpenAI's Secure MCP Tunnel next, both landing on the same decision.

Reason: AI clients do not reliably ask before writing: ChatGPT wrote without any prompt in testing, and Claude and Gemini let users switch prompts off. App tokens such as Memos access tokens carry their owner's full power, and an MCP server's own annotations are self-declared, so the boundary has to be one MOS enforces per call, against a kind the package review fixed. A grant per tool and per assistant was rejected because its switches multiply with every app and every assistant. An approval queue was rejected for now because approvals an owner sees many times a day get clicked without reading. Running the gateway inside Suite Manager reuses its store, secrets, lifecycle and in-process access to MOS operations. A separate service would have needed a second machine-auth channel into Suite Manager and Docker network membership, which does not survive an app stop or a gateway restart.

Consequences:

- `exports` stays a provisional area: an `mcp-server` export needs no manifest generation change and no `minimumMosVersion` bump. The export holds only how MOS reaches the server; the tools and their kinds live in `ai-tools.json` beside the manifest, which the package digest and catalog signature cover. The manifest describes the app, not each of its features. An app update that starts offering tools asks consent through the `ai-tools` permission.
- The gateway reaches an app on its own loopback port, so a manifest cannot point it at another host, another app or the network.
- An app with no MCP server of its own ships one as a package service, as Paperless-ngx does. The host publishes that service on loopback for Suite Manager even though no route reaches it. Its `auth.kind` is `package-secret`: MOS presents a key it generated at install, so the owner pastes no token, and the service signs in to its app with credentials the package already holds. An app with its own sign-in and its own MCP server, like Memos, keeps `owner-token`.
- A manifest can fix arguments by path (`fixed`), so a tool cannot reach further than its kind says: Memos' new notes are always private, and its edits change text only.
- An assistant makes at most 30 changes an hour; further changes are refused and logged.
- A tool is pinned by a hash of its name, description, input schema and annotations the first time MOS sees it. A tool whose definition changes is refused for every assistant until the owner accepts the change.
- Tool results are wrapped as untrusted data. The activity log records the assistant, tool, app, outcome and duration, never arguments or content. It keeps 90 days, outlives a removed assistant and is backed up.
- Assistant token hashes and app tokens live in Suite Manager's state and are backed up, so a restored suite keeps its assistants.
- Adding an "ask the owner" verdict later means one new answer at the gateway's decision point and a queue to show it in, with no change to how levels and kinds are stored.
- ChatGPT connects through OpenAI's tunnel client (`tunnel-client-runtime`, pinned by digest), which the app agent runs as `mos-ai-tunnel.service` only while ChatGPT is connected. It polls OpenAI outbound, so nothing at home is opened. It runs with host networking, read-only, with no capabilities, so it reaches Suite Manager on loopback whatever the suite address. The gateway accepts a request without HTTPS only when Caddy did not forward it and it arrived on loopback. Its Harpoon feature is off: no OAuth discovery, no targets, only the main channel. The tunnel is one assistant whose token it presents as `X-MOS-Gateway-Key`. The tunnel ID and keys are backed up with Suite Manager, but the running copy and the enabled unit belong to the machine, so a server restored from the backup keeps the tunnel off until the owner turns it on, and two servers never answer for one tunnel.

## 2026-11-19: An AI Changes The Dashboard Through A Model, And Every Dashboard Change Is A Checkpoint

Decision: Suite Manager offers the Homepage dashboard to an AI as a model of groups and tiles, never as YAML. The AI reads it with `dashboard_get` and changes it with `dashboard_change`, a list of operations (move, edit, add or remove a link, add, rename, move or remove a group, set a group's layout, set the title) applied all or nothing. Suite Manager applies them to the files with the YAML document API and hands the result to the Homepage agent, which validates and writes the services and settings in one transaction. Every applied dashboard change, from the AI, the Customize editor, a guided add or an app install, is kept as a checkpoint of the four editable files with who made it and what it did. MOS keeps the 20 most recent; the owner restores or deletes them under Customize → History.

Reason: YAML is as fragile for an AI as for an owner, and the `mos:` metadata on a tile drives app tiles and Caddy routes, so a model that cannot express a broken file or a new public address is safer than validating free text. A batch per request makes one request one undoable step. Checkpoints of whole files were chosen over a change log or Git: the files are a few kilobytes, a restore is one validated apply, and nothing has to replay.

Consequences:

- App tiles follow the app lifecycle: an AI can move and rename them but not remove or re-point them, and a restore drops tiles of apps uninstalled since and keeps tiles of apps installed since.
- An AI cannot create, remove or re-address a home service, and a restore that would bring one back waits for the owner to confirm the addresses it reopens.
- A restore is itself a checkpoint, so it can be undone. The checkpoint that is the current dashboard cannot be deleted.
- The first recorded change keeps a checkpoint of the dashboard as it was before, so it can be undone too.
- The privacy page lists AI assistants among the destinations that exist only if the owner connects one.

## 2026-12-13: Derived State Is Never An Input, And A Platform Update Ends By Re-Applying Every App

Decision: MOS keeps three kinds of state and treats each one way. Authoritative records (owner config, placed folders, relationships, owner env, the drive registry, the OIDC subject, installed package snapshots) are facts; their shape moves only by a migration shipped in the release that changes the reader, and a versioned file is migrated in place or refused by name, never read as empty. Locked contracts (manifest generation 1, backup schema 4, the signed catalog) are read by a reader that may widen and never narrow, and `published-packages` proves before push that every package MOS ever published still reads and digests under the current code. Derived state (compose, Caddy, health and Homepage projections, containers, Caddy blocks, recovery runtimes) is rendered by the running code from authoritative state on every use and is never stored as content; `app_applied_runtime` records only the digest and the platform revision the app agent last accepted, so drift is visible. The app agent reports the platform revision it runs from and labels containers with it; at start, Suite Manager re-applies every installed app whose applied revision differs, then reconciles Homepage, reporting each app on the Updates screen and recording a failure as that app's last failure and an attention item. A platform update is finished only when this has run. An app's image is built from its package snapshot and reused by tag; re-applying recreates the container around it and never rebuilds or changes the snapshot.

Reason: Four updates failed on an owner's server in a way no test caught, each because a shape MOS itself wrote under one release was judged by the next: a release label standing in for capability, a snapshot re-read by a narrowed validator, a manifest diff standing in for breakage, and a stored compose projection replayed into an agent that no longer accepts its folder shape. The same lab showed containers created by the previous agent still running with the previous mount wiring after the update, which no digest or contract number could see. The no-compat rule and the system were in tension only because derived state was kept; once it is never read, there is no old shape to accommodate.

Consequences:

- `app_instance_projections` is replaced by `app_applied_runtime` (migration 30); the stored content is dropped, not migrated. The frontend's `projections` field is filled by the render.
- Update recovery stores identities and re-renders the candidate runtime from the agent's staged snapshot; rollback requests are always built by the running code.
- Every platform update restarts every installed app once, after Suite Manager comes back. An app paused on an absent drive is skipped with that reason.
- `release-state` in `scripts/checks.cjs` builds the previous release's state with that release's own code into the git-ignored `.cache/release-state/<tag>/` and opens it with the current code on every push; nothing is committed. `release:prepare` and `release:check --release` refuse a release without a passed `@upgrade` run from the previous release, unless `--without-upgrade-proof "<reason>"` was given, in which case the reason is written into the release notes. That flag is the hotfix path and the only bypass.
- A change to the cross-version surface (AGENTS.md rule 10) prints a notice at push naming the `@upgrade` command; the proof itself is required only at release.
- `storage.json` follows the file rule: a bumped `RECORD_VERSION` ships its migration; an unknown version refuses by name.
- The update agent's job record is written by the outgoing agent and read by the incoming Suite Manager; its shape is stated and the incoming agent rewrites it at start.

## 2026-12-19: A Dashboard Tile's Icon Is Served By The Suite, Never Looked Up By The Owner's Browser

Decision: every icon Homepage draws for a tile MOS writes is a path on the suite's own address. An app tile shows its package's own icon from the installed snapshot (`/suite-manager/api/apps/packages/<id>/icon`). Every write of Homepage's services or bookmarks goes through one translation in `HomepageService`, whoever made the change: an icon name the Dashboard Icons set knows, with or without `.png`/`.svg`/`.webp`, is stored as `/suite-manager/api/customize/icons/<id>` and served from the icon set installed on the server, and a name the set does not know is dropped, so the tile has no icon rather than one fetched from outside. Suite Manager runs that translation over both files once at every start, before it re-applies any app. `npm run build:client`, which install, every platform update and the image bake run, installs that set with `scripts/stage-dashboard-icons.mjs`: one sparse download of the files the index names, at the upstream commit pinned in `suite-manager/backend/src/homepage/dashboard-icons.json`, into the git-ignored `.cache/dashboard-icons/<commit>/`, skipped while the pin and file list are unchanged. Suite Manager never fetches an icon itself. The index holds names, aliases, categories and the file each icon is served as (raster icons as upstream's WebP), generated by `scripts/dashboard-icons-index.mjs`, and honours the planner's `icon-denylist.json`. An image path or address, and an `mdi-`, `si-` or `sh-` name, is still written as typed; the picker offers only the Dashboard Icons set, and the seeded dashboard uses no `mdi-` icon.

Reason: Homepage resolves a bare icon name, and every `mdi-`/`si-` name, on jsDelivr in the visitor's browser, so every dashboard view told a third party which apps the owner runs. Homepage draws a path as an image as it is, and the home host is served through Suite Manager, so a path is first-party with no change to the stock image. Installing the set with the platform, from the same host updates already come from, keeps third-party artwork out of the repository and means browsing, picking and every dashboard view work with GitHub down or unreachable. Fetching each picture when first shown was rejected: browsing would have reached a third party at the owner's every search.

Consequences:

- A Homepage view with only catalog apps makes no request outside the suite. The E2E `network` step fails when a suite page makes the browser ask any outside host after the platform update; the platform's own server work is reported, not held.
- A tile written before this is on the suite from the first start of the new release, in the same write and independent of the app re-apply: an app tile that still carries the bare name MOS gave it moves to its package's own icon, read from the installed snapshot, and every other icon goes through the translation, so one the owner changed keeps its set picture.
- Removing a tile deletes no artwork: the set is installed whole, not per tile, and an earlier pin's set is removed once the new one is in place.
- The set is about 70 MB on disk and is downloaded again only when the pin moves. A download that fails never fails an install or update: the picker shows names without pictures and says so, tiles still save, and the next update tries again.

## 2026-12-23: One AI Assistant May Run Commands As Root Until A Set Time, And Only The Host Holds That Grant

Decision: the owner can give one connected AI assistant terminal access for 1 hour, 24 hours or 7 days, under Settings → AI assistants with Developer mode on. Granting it needs the Suite Manager password and an acknowledgement. While it lasts, that assistant alone sees the Suite Manager tool `run_command`, which runs a bash command as root and returns its output and exit code. The tool's kind is `terminal`: no level or exception reaches it, the gateway decides it only by the grant, and it does not count towards the 30 changes an hour. An assistant that is an installed app never gets it. The grant exists only on the host: the app agent writes it as a systemd runtime drop-in under `/run` and starts `mos-terminal-agent.service`, a root agent on `/run/mos-terminal-agent/agent.sock`. The unit is never enabled, starts only while the drop-in exists, does not restart, and is stopped by `RuntimeMaxSec` at the end of the grant; the agent also refuses every command after that time on its own. Suite Manager only mirrors the grant in memory.

Reason: the owner works with an AI assistant on the server itself, and SSH access meant keys, passwords and pasting into a terminal. The assistant is already connected through the gateway with its own token, so the gateway is the shortest safe path. A command runner is root whatever its filters, so the safety lies in who may use it and for how long, not in which commands it takes. Keeping the grant on the host means no backup, restore or second machine can bring root access back, and a restart always ends it. Putting the runner in the diagnostics agent was rejected: that agent's contract is that it reads no request body.

Consequences:

- Anything that steers the assistant while the grant lasts can run commands as root, including instructions hidden in content it reads. The grant dialog says so, the grant is limited to one assistant and ends by itself, and an open grant is shown on that assistant's row whatever Developer mode says, with a button to end it.
- The activity log records each run like any tool call, never the command or its output. The terminal agent writes each command to its journal and never its output.
- Removing the assistant ends its access. A platform update restarts a running terminal agent onto the new code, and the agent keeps the end time it was given.
- There is no live session: stdin is closed, so interactive programs do not work. A command is stopped after 60 seconds unless the assistant asks for up to 300, and output keeps its last 64 KB.


## 2026-12-28: Backups And App Work Share One Lock, Held By The Backup Agent

Decision: a backup or restore and any app work that changes what a backup copies (an install, an app update or its recovery, a drive being used or ejected) never run at the same time, and one lock in the backup agent decides it (`system-agents/backup/app-work.cjs`). A backup or restore job holds it exclusively through the agent's one-at-a-time job pipeline. App work shares it: Suite Manager takes a claim (`POST /v1/app-work`) before the work starts, renews it every 15 seconds while it runs and releases it when it ends, failed or not. The agent refuses a claim while a backup or restore is queued or running, and refuses to queue a backup or restore while any claim is held, naming the work. Both answers are made synchronously inside the agent, so two starters cannot both pass. Stop, uninstall and every other containment action take no claim, and neither do checking or deleting a backup, which touch no app.

Reason: the backup agent starts scheduled backups by itself, so a lock only Suite Manager knew about could not cover them, and the checks in front of each route that it replaced were check-then-act: a backup and an install started in the same instant both passed.

Consequences:

- Claims are written to the agent's state, so an agent restart keeps them; a claim that is not renewed expires after 60 seconds, so a Suite Manager that crashed or restarted blocks backups for at most a minute.
- A scheduled backup that finds app work running waits and says so on the Backups screen, and starts on a later tick once the work has let go. The backup before a platform update waits the same way.
- When the backup agent does not answer at all, app work goes ahead without a claim: nothing can start a backup then.
