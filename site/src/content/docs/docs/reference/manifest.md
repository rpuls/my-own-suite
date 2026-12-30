---
title: The manifest contract
description: The locked generation-1 reference for apps/<app>/manifest.json — every supported field, the template grammar, the open-world rule, and how to validate a package without running MOS.
---

`manifest.json` is the one contract in My Own Suite that is a promise to people outside the project: package authors. This page is the authoritative reference for **manifest generation 1** — the first locked generation. It is written for both humans and AI agents authoring packages.

The promise, concretely:

1. **Every field documented here is supported by every MOS release that supports generation 1.** A valid generation-1 manifest will not be rejected by a future MOS release.
2. **Unknown fields are ignored, never fatal.** A manifest may carry fields this page does not describe; MOS validates what it knows, ignores the rest, and never projects an unknown field into a runtime. This is the amendment mechanism: future capabilities arrive as *optional* additions, and a package that uses one declares the `minimumMosVersion` that introduced it.
3. **Nothing beyond the required core is ever mandatory.** UI renders an absent optional field as absent, not as an error.
4. **Amendments are additive and rare.** Changing the meaning of an existing field requires a new generation (`manifestVersion: 2`), which is an event, not maintenance.

Two artifacts define the contract:

- **[`apps/manifest.schema.json`](https://github.com/rpuls/my-own-suite/blob/main/apps/manifest.schema.json)** — the machine-readable JSON Schema (draft 2020-12). Validate against it with any standard JSON Schema tool. MOS itself interprets this exact file; there is no second hand-written validator to drift from it.
- **The semantic rules** on this page — cross-references and the template grammar, which JSON Schema cannot express. In a repository checkout, `npm run apps:manifest:check` runs both passes over every package (or over folders you name) without running MOS.

## Baseline and additions

The **baseline** is generation 1 as locked in MOS 0.17.0: every package must set `minimumMosVersion` to at least `0.17.0`, and a manifest using only baseline fields works on every generation-1 release. Everything added since is optional, and a package that uses an addition raises `minimumMosVersion` to the release that introduced it, so an older MOS refuses the package instead of silently ignoring what it asked for.

| Addition | Since | What it adds |
| --- | --- | --- |
| [`resources.services.<id>.requires`](#resource-requirements-requires) | 0.18.0 | Memory and CPU a service needs at rest and at peak, shown to the owner. |
| [`${smtp.*}`](#the-smtp-relay-namespace) | 0.19.0 | The owner's outbound email relay, projected into an app that sends mail. |
| [`appVersion`](#required-fields) | 0.20.0 | The app's own version, which owners see instead of the package version. |
| [`routes[].kind`](#routes) | 0.21.0 | `api` marks an address only programs call: no Open button, no Homepage tile. |
| [`requirements`](#server-requirements-requirements) | 0.21.0 | What the app needs from the server, starting with `https`; Suite Manager disables Install and says why on a server that lacks it. |
| [`storage`](#folders-on-the-owners-drive-storage) | 0.23.0 | Folders the app reads from a drive the owner picks, created and mounted by MOS. |
| [`${ai.*}`](#the-ai-service-namespace) | 0.24.0 | The AI service the owner chose for the app, projected into an app that has AI features. |
| [`catalog.aiFeatures`](#the-ai-service-namespace) | 0.24.0 | One sentence on what the app does with that AI service, shown beside its switch and on the site. |
| [`account`](#the-first-administrator-account) | 0.24.0 | A command the package ships that makes the owner the app's administrator, with the address held until it has run. |
| [`update.retired`](#what-a-version-stops-holding-updateretired) | 0.24.0 | The setup fields and volumes a version stops declaring, each with a sentence for the owner. Replaces `update.breakingChanges`, which is ignored. |
| [`storage.folders[].access`](#folders-on-the-owners-drive-storage) | 0.25.0 | `write` lets the app create, change and delete files in its folder on the drive. |
| [`storage.folders[].additionalMounts`](#folders-on-the-owners-drive-storage) | 0.25.0 | The same folder mounted into more services of the package, each at its own path and access. |
| [`oidc`](#sign-in-with-my-own-suite-oidc) | 0.25.0 | The app can sign the owner in with their My Own Suite account over OpenID Connect. |
| [`${oidc.*}`](#the-sign-in-namespace) | 0.25.0 | The app's sign-in client, projected into it while the app is installed and running. |
| [`assistant`](#acts-as-an-ai-assistant-assistant) | 0.25.0 | The app is one of the owner's AI assistants and may use the suite's tools. |
| [`${mcp.*}`](#the-tool-server-namespace) | 0.25.0 | The suite's MCP address and the app's own token for it. |
| [`setup.fields[].ownerKey`](#setup-fields-setupfields) | 0.25.0 | A generated secret the owner makes when they need it, copies once, and can replace or remove in the app's settings. |
| [`health.page`](#health) | 0.25.0 | The page an owner lands on; the app shows Running, and opens, only once it loads. |

## A complete minimal manifest

```json
{
  "manifestVersion": 1,
  "id": "example-app",
  "name": "Example App",
  "version": "0.1.0",
  "minimumMosVersion": "0.17.0",
  "summary": "One plain-language line about what the app does.",
  "category": "tools",
  "icon": "icon.png",
  "resources": {
    "services": {
      "example-app": {
        "dockerfile": "Dockerfile",
        "internalPort": 8080,
        "env": { "PUBLIC_URL": "${app.publicUrl}" },
        "volumes": ["data:/data"]
      }
    }
  },
  "routes": [{ "host": "example-app", "service": "example-app" }],
  "health": { "type": "http", "url": "http://example-app:8080/healthz" }
}
```

That is a working package once the folder also contains the pinned `Dockerfile`, an `icon.png`, and (for the official catalog) a `privacy-review.json`.

## Required fields

| Field | Meaning |
| --- | --- |
| `manifestVersion` | Always `1`. Declares the generation this manifest targets, so a MOS release that does not know it refuses the package instead of misreading it. |
| `id` | DNS-safe lowercase package id (`^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$`), stable for the life of the package. Names the folder, namespaces containers and volumes. |
| `name` | Human-readable app name. |
| `version` | The **package** version (semver). Independent of both the MOS platform version and the upstream app version. Any content change requires a bump — installed machines are offered updates purely by comparing this value. |
| `appVersion` | Optional (MOS 0.20.0 and later). The version of the **app itself**, as it publishes it (`3.1.0`, `26.8.1`). This is the number owners see on the app's page and in an update preview; `version` above stays MOS bookkeeping. Keep it in step with the primary service's pinned base image — for official packages, CI checks it against the privacy review's component inventory. |
| `minimumMosVersion` | Oldest MOS release the package works on. Raise it when you use a field or template namespace introduced later. |
| `summary` | One-line catalog-card description. |
| `category` | Free text. Reuse an existing category when one fits (`media`, `storage`, `office`, `security`, `tools`); an unknown category renders as written with default styling. |
| `resources.services` | At least one service — see below. |
| `health` | How MOS decides the app is up — see below. |

## Services (`resources.services`)

Each key is a DNS-safe service id, which is also the container's hostname on the package-private network. A package declares at most 32 services; one with more than 8 sets `minimumMosVersion` 0.25.0 or later, since earlier MOS ran at most 8. A service no route, health check or tool server reaches is internal, such as a database or a background worker, and is never published on the host.

| Field | Required | Meaning |
| --- | --- | --- |
| `dockerfile` | yes | Package-root Dockerfile: `Dockerfile` for the primary service, `Dockerfile.<service>` for others. Base images must be pinned by immutable digest (`FROM image@sha256:…`) — floating tags are refused at review. |
| `internalPort` | yes | The one TCP port the service listens on. |
| `env` | no | Environment map: `UPPER_CASE` keys, string values, template references allowed (see the grammar below). |
| `volumes` | no | Persistent storage as `<volume-name>:<absolute-container-path>`. **Named volumes only** — host paths, bind mounts, and device paths are refused by design (they break backup, restore, and isolation). Folders the owner fills from their own drive are declared under [`storage`](#folders-on-the-owners-drive-storage) instead. Volume names are unique within the package; each volume belongs to exactly one service. |
| `requires` | no | What the service needs to run well — see below. |

MOS does not order service startup. A service must tolerate its dependencies starting later and retry — every mainstream server image already does.

### Resource requirements (`requires`)

Added in MOS 0.18.0. Optional, display-only, and advisory: MOS applies no cgroup limits from these figures. They exist so an owner can be told whether another app still fits on the server.

```json
"requires": { "cpuCores": 0.25, "memoryMb": 1024, "cpuPeakCores": 2, "memoryPeakMb": 2048 }
```

| Field | Required | Meaning |
| --- | --- | --- |
| `cpuCores` | yes | Cores the service occupies in normal use. Fractional allowed. |
| `memoryMb` | yes | RAM the service holds **at rest**. |
| `cpuPeakCores` | no | Cores it wants available during heavy work (OCR, transcoding, indexing). |
| `memoryPeakMb` | no | RAM it needs available during heavy work. |

Two rules make the arithmetic honest, so state the figures accordingly:

- **Resting figures add up; peak figures do not.** A resting figure is a running cost every installed app pays at once. A peak is headroom that only has to be free while that app is busy, so MOS keeps the largest peak rather than the sum. Within one package the services can be busy together, so a package's own peaks are summed into its total.
- **Describe the container, not the project's recommended server.** Upstream "minimum 2 GB RAM" usually means the machine, and often means the peak. `memoryMb` is what the container actually occupies idle.

Declare `requires` on every service of a package or none: a package with figures on only some of its services shows no total, because a partial sum understates it. A peak below its resting figure is rejected.

## Routes

```json
"routes": [{ "host": "example-app", "service": "example-app" }]
```

Each route publishes one HTTPS hostname (`<host>.<suite-domain>`), terminated by MOS and reverse-proxied to the service's `internalPort`. Routes are structured data — raw proxy configuration is refused. A package declares at most 32 routes; more than 8 needs `minimumMosVersion` 0.25.0 or later. Generation 1 routes are HTTP(S) only; a future contract for other protocols would arrive as a separate optional field, not a reinterpretation of `routes`.

`kind` says who the address is for: `web` (the default) is a page people open; `api` answers only programs — a webhook, a trigger, an endpoint another app calls. The **Open** button and the Homepage tile use the first route, so when it is `api` Suite Manager shows the address for copying but no **Open** button, and the package must omit `homepage`, since a tile would open nothing. `kind` was added in MOS 0.21.0; a package using it declares `minimumMosVersion` 0.21.0 or later.

```json
"routes": [{ "host": "scan-bridge", "service": "scan-bridge", "kind": "api" }]
```

## Health

```json
"health": { "type": "http", "url": "http://example-app:8080/healthz" }
```

`type` is `http` in generation 1. The URL's hostname **must be a declared service id** — the probe runs on the package network. Future probe types (`tcp`, …) arrive as new `type` values gated by `minimumMosVersion`.

Many apps answer their health URL before the page an owner uses can load. `page` closes that gap: the path, on the app's first web route, of the page the owner lands on, at most 221 characters.

```json
"health": { "type": "http", "url": "http://seafile:80/api2/ping/", "page": "/accounts/login/" }
```

With `page`, the app is ready only when the health URL answers **and** the page loads at the app's own address with a 2xx status. Redirects are followed while they stay on the app's host; a 4xx, a 5xx or a redirect elsewhere is not ready. Until then the app shows **Starting** and its **Open** button waits, after an install, a restart or a reboot, and an update does not finish. Without `page`, any answer below 500 at the address counts, as before. Pick a page that only answers 2xx once the app is really usable, and leave `page` out for an app whose first route is `api`. Added in MOS 0.25.0.

## Setup fields (`setup.fields`)

The install form, as data. Each field:

| Field | Meaning |
| --- | --- |
| `id` | camelCase id, referenced as `${config.<id>}` (non-secret) or `${secret.<id>}` (secret). |
| `type` | `text`, `email`, `password`, `url`, or `boolean`. Values are stored as strings; boolean stores `"true"` / `"false"`. |
| `label` | What the owner sees. |
| `required` | Optional boolean. |
| `secret` | Secret values are stored as redacted references and materialized only for runtime apply. A secret field must not declare a `default`. |
| `redactedLabel` | Label shown in place of a secret's value. |
| `default` | Prefill for non-secret fields. The **only** place `${owner.name}` / `${owner.email}` may appear. |
| `generated` | `{ "kind": "random", "bytes": 16–128, "encoding": "base64url" \| "hex" }` — MOS generates the value at install; the owner is never prompted. |
| `ownerKey` | Optional boolean, on a `secret` and `generated` field. The value is the owner's to hold, such as an API key. MOS makes it only when the owner asks, in the install form or later in the app's settings, and shows it once to copy; the app's settings also replace or remove it, which restarts the app. MOS never shows a stored key again. Until a key exists the app starts without it: a variable that reads it is left unset, and `required` does not apply, so the app must run without the key. Use it only for a value the app reads on every start: a value the app stores on its first start, such as a database password, would stop matching. |

## The first administrator (`account`)

Present when MOS creates the app's first administrator. The installer then asks for the sign-in with the same form for every app, the app's address answers with a "being set up" page until the account exists, and the password is never stored: it lives in the install's memory and reaches the app once, on the command's stdin.

```json
"account": {
  "service": "paperless",
  "command": ["/usr/local/bin/mos-account"],
  "username": { "field": "adminUsername" },
  "password": { "minLength": 8, "maxBytes": 72 },
  "reset": true
}
```

| Field | Meaning |
| --- | --- |
| `service` | Required. The declared service whose running container the command runs in. |
| `command` | Required. A fixed list of strings, the first an absolute path to a file the package ships. No `${...}` templates. |
| `username.field` | Optional. Id of a non-secret setup field holding the name the app signs in with; it keeps its default and its `${config.<id>}` references. Omit it for an app with a password and no sign-in name. |
| `username.pattern` | Optional. A regular expression the whole sign-in name must match, checked as the owner types and again before anything is built. |
| `password.minLength`, `password.maxBytes` | Optional. Limits the app puts on a password. MOS asks for at least 8 characters whatever the package says. |
| `reset` | Optional, default `true`. `false` when running the command again cannot change a password, so MOS offers no "Set a new password" for the app. |

The command reads one JSON line, `{"username": "...", "email": "...", "password": "..."}`, then end of input. On success it exits 0 with a last line of `{"result": "created"}` or `{"result": "updated"}`; on failure it exits non-zero with `{"error": "password-rejected" | "username-rejected" | "not-ready" | "failed", "detail": "..."}`, and the detail never contains the password. Afterwards an administrator with that sign-in name exists and has that password, and running it again with the same input changes nothing else. The password must never reach a command line, a child's environment or a file. It runs for at most two minutes, and may also do whatever needs that first administrator session, such as minting the package's own key into its volume.

## Sign in with My Own Suite (`oidc`)

Present when the app can sign the owner in with their My Own Suite account over OpenID Connect. MOS is the identity provider: it registers the app as a client, and while the app is installed and running, fills `${oidc.*}` in the app's environment so the app offers "Sign in with My Own Suite" beside its own sign-in. The app keeps its own accounts, sessions and passwords: phone and TV apps that need a password keep working, and household members keep the accounts the app gave them.

```json
"oidc": {
  "redirectPaths": ["/auth/login", "/user-settings"],
  "tokenEndpointAuthMethod": "client_secret_post"
}
```

| Field | Meaning |
| --- | --- |
| `redirectPaths` | Required. Paths on the app's own address that the sign-in may return to. MOS registers each under every name the app answers on. A custom scheme such as `app.example://` is not accepted, and no path may be a relay that forwards the code to a phone app: the owner's sign-in passes without a question, and any app on the phone can claim that scheme. Phone apps keep the password. |
| `tokenEndpointAuthMethod` | Optional. `client_secret_basic` (the default) or `client_secret_post`: how the app sends its client secret. |
| `pkce` | Optional. MOS requires PKCE (`S256`) unless this is `false`, for an app that cannot send it. |

The owner is the only person MOS signs in. The ID token and userinfo carry `sub` (a stable identifier for the owner on this suite, never their email), `email` with `email_verified: false` (MOS never confirmed the address), `name`, `preferred_username` and `groups` (`["mos-owner"]`). Configure the app so that the owner's sign-in lands on the administrator account the [`account`](#the-first-administrator-account) command made, by linking `${oidc.subject}` to that account: in that command, and once at start for an install made before the app declared `oidc`. Do not rely on matching by email, which another account in the app may claim. Never let the app create a new account from a sign-in it does not recognise.

Every package that declares `oidc` signs the owner in as soon as it is installed, whatever its source, and there is no switch. MOS offers it only while the suite's address uses HTTPS: on plain HTTP the app gets none of the `${oidc.*}` values and must start without them, showing only its own sign-in. It gets them when the suite moves to HTTPS, which re-applies every app. The app learns only that the owner is its owner, and the client MOS registers for it gives it no other power in the suite.

Sign-in with My Own Suite comes in addition to the app's own password, never instead of it. A package that declares `oidc` must keep the app's password sign-in working as a first-class way in: never redirect the app's sign-in page to MOS by itself, and never turn password sign-in off when `${oidc.*}` is present. The package still implements the [`account`](#the-first-administrator-account) command, because phone and TV apps, watches and scripts sign in with that password.

## Acts as an AI assistant (`assistant`)

Present when the app is an AI assistant that works with the owner's other apps through MOS, the way an AI chat on the owner's computer does. While the app is installed, MOS lists it under **Settings → AI assistants** as one more assistant, mints it a token, and fills `${mcp.*}` in its environment. The block is an object; `{}` is all it needs today.

```json
"assistant": {}
```

The app starts at Off for every app, MOS's own tools included, so it can reach nothing until the owner raises a level, exactly as for an assistant they added themselves. The owner can turn it off or make it a new token, which restarts the app; it cannot be removed by hand, because uninstalling the app is what removes it, with its token and its levels. A package that declares `assistant` must read `${mcp.*}` in a service's environment, since an assistant that cannot reach the tools means nothing, and must set `minimumMosVersion` to `0.25.0`.

## Catalog metadata (`catalog`)

All display-only. `description` (the fuller paragraph for the app detail view — the one-line `summary` is what catalog rows show, and neither substitutes for the other), `tags`, `related` (app ids), `features` (`{title, body?}`), `resourceHint` (`level`: `low`/`medium`/`high` + `label`/`description` — the plain-language band, shown alongside the exact figures in `resources.services.<id>.requires`), `privacy` (`summary`, `notes[]` — the plain-language summary; the bound `privacy-review.json` is the authoritative assessment), `links` (`website`/`docs`/`repository`; other keys ignored), `demoDeployTargets` (public-site deploy links), and:

- **`replaces`** — an array of product names, one per entry, ranked most-recognised first: `["Google Photos", "iCloud Photos", "Amazon Photos", "Flickr"]`. List every commercial product the app genuinely stands in for, not only the obvious two — search matches each entry, and the app's page on this site lists all of them. Space-constrained surfaces (catalog cards, the Suite Manager detail hero) name only the first two, which is why the ranking matters.
- **`screenshots`** — `{src, alt?, caption?}` where `src` is a package-relative path listed in `packageFiles`. Remote screenshot URLs are refused: browsing the catalog must never fetch third-party origins.

## Homepage tile (`homepage`)

`group` and `icon` are required when the block is present; `name` defaults to the package name and `description` to the summary. Omit the block for packages that should not appear on the dashboard (capability providers usually do), and always when the first route is an `api` route.

## Onboarding guide (`onboarding`)

Declarative post-install guidance rendered by Suite Manager: `title`, `summary`, and `sections[]`, each `{id, type, title, body?, …}` with `type` one of `note`, `warning`, `steps` (with `steps: [string]`), `values` (copyable `{label, value, copy?}` entries), `choice-guide` (per-device `choices[]`, each with its own `steps`), `manual-complete` (with `actionLabel`).

Guides are data, never behavior: no scripts, no app-specific components, no host mutations. `values[].value` may interpolate `${app.publicUrl}` and non-secret `${config.*}`; secrets never appear in a guide — write "use the password you chose during install" instead.

## Update expectations (`update`)

What updating **to** this package version means for an installed machine: `backupRequired`, `downtime` (`none`/`brief`/`extended`/`unknown`), `migrations[]`, `ownerActions[]`, `minimumAppAgentVersion`, `rollback` (`safe`/`not-guaranteed`/`unsupported`), and `retired[]`.

### What a version stops holding (`update.retired`)

MOS holds two things for an installed app that a new version can stop declaring: the stored value of a setup field, and a named volume. MOS can see that one is gone, but only you know whether the new version still works without it. A version that drops one says so:

```json
"update": {
  "retired": [
    { "setup": "adminPassword", "note": "Your sign-in in Example stays as it is." },
    { "volume": "cache", "note": "Example rebuilds its cache the first time it starts." }
  ]
}
```

Each entry names one setup field id or one volume name, with an optional sentence the owner reads in the update dialog. MOS deletes the stored value of a retired setup field once the update has applied, and leaves a retired volume and what is in it on the server.

- **An entry lives for one version**: the one that drops the item. Remove it from the next version you publish.
- **A dropped item with no entry asks the owner to agree** before the update applies, with what MOS will do stated. Packages in the official catalog are checked before the catalog is signed, so theirs is never missing.
- **A volume is its name.** Mounting the same volume at another path is not a drop.
- **A field cannot keep its id and change `secret` or `type`.** MOS stores a value by both and cannot carry it across, so the update is refused. Give the new shape a new id and retire the old one.

`update.breakingChanges`, part of the baseline, is ignored since MOS 0.24.0: it named areas rather than items, and declaring it changed nothing about what MOS did.

## Server requirements (`requirements`)

What the app needs from the server it is installed on. Suite Manager checks each one against this server: the Apps list disables **Install** and names the missing requirement, and the install, and an update that starts needing it, are refused with the same reason. A requirement Suite Manager cannot judge, for example before the suite has a recorded address, refuses nothing.

- `https` — `true` when the app does not work unless the suite is served over HTTPS: browser crypto, service workers, or clients that refuse a plain-http server. On a suite served over http, such as the Easy Door, the owner is told to serve the suite from their own domain first.

```json
"requirements": { "https": true }
```

`requirements` was added in MOS 0.21.0; a package using it declares `minimumMosVersion` 0.21.0 or later. `architectures` below predates it and is judged the same way.

## Folders on the owner's drive (`storage`)

Folders an app reads from, or saves to, on a drive or shared folder the owner picks, such as a media server's films or a recorder's takes. A `required` drive is picked in the install dialog; an optional one stays out of install and is added later in the app's settings. MOS creates each one as `MOS-files/apps/<id>/<name>` on that drive and mounts it at `path` in the named service, **read-only** unless the folder's `access` is `write`. The owner reaches the folders from any computer: the drive is the way in. The app never learns where a folder lives, only its own path.

| Field | Required | Meaning |
| --- | --- | --- |
| `folders[].name` | yes | The folder's name as the owner sees it on the drive, such as `Movies`: letters, digits, spaces, `_` and `-`. Unique within the package, ignoring case, because most drives ignore it. |
| `folders[].service` | yes | The service the folder is mounted into. |
| `folders[].path` | yes | Absolute path inside that service's container, without `:` or `,`. Must not be one of its volume paths. |
| `folders[].access` | no | `read` (the default) mounts the folder read-only, for files the owner puts there. `write` mounts it read-write, for files the app makes: recordings, exports, downloads. The service may then create, rename, move and delete files in that folder. |
| `folders[].additionalMounts` | no | The same folder in more services of this package: a list of `{ "service", "path", "access" }`, each meaning what the folder's own fields mean, for that service alone. A service gets each folder once. Use it when services hand files to each other, such as a downloader and a library manager: with one folder at the same path in both, a file is moved or hard-linked rather than copied. |
| `required` | no | `true` when the app is no use without the folders. Suite Manager then disables **Install** with "Requires an extra storage device" until a drive formatted as exFAT, NTFS or FAT32 is plugged in. Omitted or `false` lets the owner install without a drive, and the folders are simply not mounted. |
| `label` | no | What the drive choice is called where the owner picks it, such as `External photo library`. Defaults to "Drive for its files". |
| `description` | no | One or two sentences under that choice while no drive is picked, saying what a drive adds in the owner's terms. Worth writing for an optional drive: the owner meets it in the app's settings with nothing else to explain it. |

```json
"storage": {
  "required": true,
  "label": "Drive for your films",
  "folders": [
    { "name": "Movies", "service": "media", "path": "/media/movies" }
  ]
}
```

These folders are not app volumes: the suite backup does not include them, and uninstalling the app leaves them on the drive, written files included. A drive that is not plugged in keeps the app from starting rather than letting it start against an empty folder. The manifest only says where the folders appear; making the app *use* them, for example by creating a library through its own API at first start, is the package's job, typically in `entrypoint.sh`. Packages from added sources may declare `storage` too: the folders are the only host paths they get, and MOS places them.

Folders only grow across package versions. A version may add folders, but never drop or rename one a published version declared: the owner's files stay in the old folder, and a version that stops declaring it stops mounting it, so the library looks empty after the update. To rename a folder, add the new one, keep the old one, and tell owners in the release note that they can move their files across. The official catalog refuses a version that drops a folder.

A written folder works on every drive and shared folder an app can be given. Drives keep no Linux owners: MOS opens every one owned by user and group 61000, folders `0775` and files `0664`, whoever made a file, the owner's own files from another computer included. A service with a `write` folder, its own or an additional mount, runs as `61000:61000` whatever user its image names, and MOS hands that service's volumes to the same user before it first starts. So the image must run as a user it does not choose, as most do; drop `PUID`, `PGID` and similar settings. A file the Dockerfile `COPY`s in keeps the snapshot's root-only mode, so give a script that service runs `RUN chmod 0755` or it cannot start. `chmod` succeeds and changes nothing, and `chown` to any owner but 61000 may fail, so an app should not rely on either. Hard links work on NTFS and on most shared folders, and only within one mount; exFAT and FAT32 have none, so apps fall back to copying, and FAT32 holds no file of 4 GB or more. A service with only `read` folders keeps its image's user and its read-only mounts. While the drive can only be read, because it needs a check or the NAS gives MOS read-only access, an app with a `write` folder stays stopped, or is stopped about a minute after the drive turns read-only while it runs, and says why at its address, and starts again by itself once the drive can be written to. Its readers keep running.

```json
"storage": {
  "required": true,
  "label": "Where takes are saved",
  "folders": [
    { "name": "Footage", "service": "studio", "path": "/footage", "access": "write" }
  ]
}
```

```json
"storage": {
  "required": true,
  "folders": [
    {
      "name": "Media", "service": "library", "path": "/data", "access": "write",
      "additionalMounts": [
        { "service": "downloader", "path": "/data", "access": "write" },
        { "service": "player", "path": "/data", "access": "read" }
      ]
    }
  ]
}
```

`storage` was added in MOS 0.23.0, and unlike other additions the minimum is enforced: a package using it must declare `minimumMosVersion` 0.23.0 or later, because an older MOS would run the app without its folders. `access` and `additionalMounts` follow the same rule from 0.25.0: a package with a `write` folder or an additional mount must declare `minimumMosVersion` 0.25.0 or later, because an older MOS would mount the folder read-only or leave the other services without it.

## Other top-level fields

- `architectures` — `["amd64"]` and/or `["arm64"]`. Omitted means unconstrained; incompatible hosts show Install disabled with the reason and refuse the install before building.
- `packageFiles` — every extra file the package ships beyond the fixed root set (`manifest.json`, `Dockerfile*`, `README.md`, `entrypoint.sh`, `icon.*`, `privacy-review.json`, `ai-tools.json`). Undeclared files do not survive packaging. A top-level `e2e/` folder holds the package's own end-to-end tests: it never ships, never counts toward the package digest, and nothing inside it may be listed here.
- `icon` — package-relative icon path, conventionally `icon.png`.

## The template grammar

Manifest strings may reference values MOS resolves at install or runtime:

```
${namespace.path}
```

A reference is recognized only when the namespace is a lowercase word followed by a dot. Anything else — `${UPPER_CASE}`, `${no-dot}`, `$plain` — is literal text and passes through untouched, so shell-style `${VAR}` syntax in env values keeps working.

| Namespace | Resolves to | Allowed in |
| --- | --- | --- |
| `${config.<fieldId>}` | A non-secret setup field's value | Service env, onboarding `values[].value`, provisional areas |
| `${secret.<fieldId>}` | A secret setup field's value | Service env and provisional areas only — never onboarding, never catalog |
| `${app.host}` / `${app.scheme}` / `${app.publicUrl}` | The app's public hostname, scheme, and base URL — `publicUrl` always ends in `/` | Service env, onboarding `values[].value`, provisional areas |
| `${owner.name}` / `${owner.email}` | The suite owner's profile | `setup.fields[].default` only |
| `${smtp.*}` | The owner's shared outbound email relay | Service env and provisional areas |
| `${ai.*}` | The AI service the owner chose for this app | Service env only |
| `${oidc.*}` | The app's client of MOS's sign-in | Service env only |
| `${mcp.*}` | The suite's tools, for an app that is an assistant | Service env only |
| `${import.*}` / `${export.*}` | Capability wiring | The provisional capability system only |

Because `${app.publicUrl}` ends in `/`, it concatenates cleanly with a path (`${app.publicUrl}welcome/`) but is the wrong value for a variable that wants a bare origin — some servers reject an origin carrying a path and refuse to start. Compose those as `${app.scheme}://${app.host}`.

### The SMTP relay namespace

`${smtp.*}` projects the single outbound email relay an owner configures once in **Settings → Email relay** into any app that sends mail. The keys are `host`, `port`, `username`, `password`, `fromAddress`, `fromName`, and the encryption in whichever shape the app wants: `security` (the word `none` \| `starttls` \| `tls`, for an app that takes one string) or the pair `startTls` and `implicitTls` (each `true` \| `false`, for an app that takes two booleans like Django's `EMAIL_USE_TLS` / `EMAIL_USE_SSL`). All are derived from the owner's single choice, so no app's own vocabulary leaks into MOS. An app opts in simply by referencing them in its service env — MOS never sends the relay to an app that does not:

```json
"env": {
  "MAILER_HOST": "${smtp.host}",
  "MAILER_PORT": "${smtp.port}",
  "MAILER_USER": "${smtp.username}",
  "MAILER_PASS": "${smtp.password}",
  "MAILER_FROM": "${smtp.fromAddress}"
}
```

`${smtp.configured}` is `true` only when a relay is set; use it for an app with an explicit on/off switch. `${smtp.allowInvalidCert}` is `true` when the owner accepted a relay with an untrusted TLS certificate, so an app connecting to the same relay can make the same choice (its own `ignore-cert` / `accept-invalid-certs` flag) instead of failing where MOS succeeded. When no relay is configured every other key resolves to the empty string — never the literal `${smtp.host}` text — so an app that gates on a non-empty host simply stays off. An app whose settings are written by its own package entrypoint should guard on a non-empty `${smtp.host}` before writing them.

`${smtp.password}` is secret-grade: like `${secret.*}` it resolves only when a runtime is materialized, never enters a stored projection or a package digest, and is redacted from logs and diagnostics. Because the relay resolves at materialize time, changing it does not alter any app's digest — installed apps pick up a changed relay the next time they are updated or restarted. The namespace was added in **MOS 0.19.0**; a package that references it must set `minimumMosVersion` to `0.19.0`, so an older MOS refuses it rather than shipping a literal `${smtp.host}` into a container.

### The AI service namespace

`${ai.*}` projects an AI service the owner added under **Settings → AI in your apps** into an app that has AI features. Every service speaks the OpenAI-compatible format, and the owner turns it on per app, so an app receives these values only after its own switch is flipped. The keys are `enabled` (`true`), `baseUrl` (the address, such as `https://host/v1`, with no trailing slash), `chatCompletionsUrl` (the same address with `/chat/completions` appended, for an app that wants the full path), `apiKey`, `model`, and for apps that search content by meaning `embeddingModel` and `embeddingProtocol` (the word `openai`).

```json
"env": {
  "APP_AI_ENABLED": "${ai.enabled}",
  "APP_AI_URL": "${ai.baseUrl}",
  "APP_AI_KEY": "${ai.apiKey}",
  "APP_AI_MODEL": "${ai.model}",
  "APP_AI_EMBEDDING_MODEL": "${ai.embeddingModel}"
}
```

A variable that reads a value MOS does not have is left out of the container, never set to an empty string. So with no service chosen for the app, every variable above is unset and the app runs as it did before; a service with no key leaves only the key variable out; and a service with no search model leaves out the variables that read `embeddingModel` or `embeddingProtocol`. To switch on something that depends on one of these, reference it in the same value: `"${ai.embeddingProtocol}-like"` is `openai-like` when a search model is set and absent otherwise. A fixed value beside them, such as `"APP_AI_BACKEND": "openai"`, is always set, so only use one where the app ignores it while its AI is off.

`${ai.apiKey}` is secret-grade, like `${smtp.password}`: it resolves only when a runtime is materialized, never enters a stored projection or a package digest, and is redacted from logs and diagnostics. An app that references the namespace is listed under **Settings → AI in your apps** with a switch, and flipping it restarts the app so it picks the values up. The namespace was added in MOS 0.24.0; a package that references it must set `minimumMosVersion` to `0.24.0`. A package whose app can now reach an owner-chosen AI service must say so in its privacy review.

Say what the app does with the service in `catalog.aiFeatures`: one plain sentence, such as "Suggests a title, tags and who sent it for each document, from what the document says." Settings shows it beside the app's switch, and the public site lists it among the apps with AI features, so neither carries app-specific copy of its own. An app without it is still listed, with its name alone. The field was added in MOS 0.24.0, the same release as the namespace.

**Every reference is validated.** A typo like `${config.adminUserName}` fails validation instead of shipping verbatim into a container env var and failing silently on someone else's machine. An unknown namespace is an error too — a still-future namespace is reserved and arrives gated by `minimumMosVersion`.

### The sign-in namespace

`${oidc.*}` is the app's client of MOS's sign-in, in a package that declares [`oidc`](#sign-in-with-my-own-suite-oidc). The keys are `issuer` (such as `https://home.example.org/oidc`), `discoveryUrl` (the issuer's `/.well-known/openid-configuration`), `clientId`, `clientSecret`, `subject` (the owner's `sub`), and for apps that speak plain OAuth 2 and cannot read discovery, `authorizationEndpoint`, `tokenEndpoint` and `userinfoEndpoint`.

```json
"env": {
  "APP_OIDC_ISSUER": "${oidc.issuer}",
  "APP_OIDC_CLIENT_ID": "${oidc.clientId}",
  "APP_OIDC_CLIENT_SECRET": "${oidc.clientSecret}"
}
```

While the app is stopped, MOS does not sign it in, and a stopped or uninstalled app's client is revoked, so it gets a new secret when it starts again. The issuer follows the suite's address: moving to a domain re-applies the app with the new one. `${oidc.clientSecret}` is secret-grade, like `${smtp.password}`. The namespace was added in MOS 0.25.0; a package that references it must set `minimumMosVersion` to `0.25.0`.

### The tool server namespace

`${mcp.*}` is the suite's tool server, for a package that declares [`assistant`](#acts-as-an-ai-assistant-assistant). There are three keys: `url` is the suite's MCP address over HTTPS (such as `https://home.example.org/ai/mcp`), `token` is the app's own bearer token for it, and `enabled` is `true`.

```json
"env": {
  "APP_MCP_URL": "${mcp.url}",
  "APP_MCP_TOKEN": "${mcp.token}"
}
```

The values come all together or not at all. While the suite has no HTTPS address, or the owner has turned the assistant off, every variable that reads the namespace is left out of the container, so the app runs without the suite's tools. What the token may do is decided per app under **Settings → AI assistants**, starting at Off. `${mcp.token}` is secret-grade, like `${oidc.clientSecret}`: MOS mints it at install and keeps it in Suite Manager's state. The namespace was added in MOS 0.25.0; a package that references it must set `minimumMosVersion` to `0.25.0`.

## Provisional areas — outside the lock

These work today for official packages but their shape is **not** frozen; avoid them in external packages unless you accept migration later:

- `role` (`capability-provider`), `exports`, `integrations`, `configTargets`, `usefulness` — the capability system. Proven by exactly one relationship (Seafile ⇄ ONLYOFFICE); it will be locked when more relationships have shaped it.
- `homepage.widget` — only the monthly calendar widget exists; a general widget contract is future work.
- `routes[].internalIcalBridge` — a token-gated read-only proxy path, expected to be replaced by a general bridge contract.
- `exports` entries of type `mcp-server`, and the `ai-tools.json` beside the manifest — the tools an app offers to the owner's AI, described below. Proven by four apps: Memos, with its own MCP server, and Paperless-ngx, Radicale and Seafile, which ship one.

### AI tools (`mcp-server` export)

An app that serves an [MCP](https://modelcontextprotocol.io/) server can offer its tools to the AI an owner connects in **Settings → AI assistants**. The AI never reaches the app directly: it talks to Suite Manager's MCP server, which shows it only the tools the owner allowed and forwards each call to the app. The manifest says how MOS reaches the app's server, as an export:

```json
"exports": {
  "mcp": {
    "type": "mcp-server",
    "interfaceVersion": 1,
    "protocol": "mcp-streamable-http",
    "service": "memos",
    "path": "/mcp",
    "auth": {
      "kind": "owner-token",
      "hint": "In Memos, open Settings → Access Tokens, choose Create, and pick No expiration.",
      "tokenPage": "/setting#access-token",
      "verifyTool": "auth_get_current_user"
    }
  }
}
```

| Field | Meaning |
| --- | --- |
| `type` | `mcp-server`. A package declares at most one. |
| `interfaceVersion`, `protocol` | `1` and `mcp-streamable-http` today. |
| `service`, `path` | The service and the absolute path its MCP endpoint answers on. MOS calls it on the service's own port inside the server, and publishes that port for itself when no route reaches the service; a `url` is refused, so an export can never point MOS somewhere else. |
| `auth.kind` | `owner-token`: the app only answers a signed-in user, so the owner creates a token in the app once and MOS keeps it. `package-secret`: the package ships its own MCP service, and MOS presents a key it generated, so the owner does nothing. Neither is ever given to an AI. |
| `auth.secret` | With `package-secret`. The id of a generated secret setup field; MOS sends it as `Authorization: Bearer <value>`, and the package passes the same `${secret.<id>}` to its MCP service. |
| `auth.token` | Optional, for an app that needs the owner's own app token: `{ "service": "...", "issue": ["/abs/path", ...], "revoke": ["/abs/path", ...] }`, two fixed commands the package ships, run in that declared service's container. When the owner switches AI tools on for the app, MOS runs `issue` with `{"username": "..."}` on stdin and reads a last line of `{"token": "..."}`; switching off runs `revoke` with `{"username": "...", "token": "..."}` and expects `{"result": "revoked"}`, also when the token is already gone. The owner types nothing. With `owner-token`, MOS sends the token as the bearer key; with `package-secret`, as `X-MOS-App-Token` beside the key. A tool result whose `_meta` holds `"myownsuite.org/sign-in": "refused"` makes MOS drop the token, so switching AI tools on again issues a new one. |
| `auth.hint` | Optional, with `owner-token`. One sentence, at most 200 characters, telling the owner where the app makes that token. |
| `auth.tokenPage` | Optional. The path inside the app where tokens are made, starting with `/`. MOS's **Open** button lands there. |
| `auth.verifyTool` | Optional. A tool MOS calls with a pasted token before saving it, so a wrong token is refused on the spot. |

The tools it may offer are listed in `ai-tools.json`, at the package root beside the manifest. The package digest covers it, so the catalog signature does too, and changing it needs a package version bump like any other package file. An `mcp-server` export without the file, or the file without the export, fails validation.

```json
{
  "schemaVersion": 1,
  "tools": {
    "memo_list_memos": { "kind": "read", "title": "Search notes" },
    "memo_create_memo": {
      "kind": "add",
      "title": "Save a new note",
      "note": "New notes are always private.",
      "fixed": { "body.visibility": "PRIVATE" }
    },
    "memo_delete_memo": "destructive"
  }
}
```

| Field | Meaning |
| --- | --- |
| `schemaVersion` | `1`. |
| `tools` | Every tool MOS may offer, by the name the app's server uses. A tool the app serves but the file does not list is never offered. List the jobs an owner would ask an AI to do, not the app's whole API: every offered tool's description takes room in the AI's context. |
| `tools.<name>` | A kind as a string, or an object with `kind` plus optional `title` (at most 60 characters, the words owners see), `note` (at most 160, shown under the tool), and `fixed`. |
| `tools.<name>.fixed` | Arguments MOS sets on every call, whatever the AI sent, by dotted path (`body.visibility`), each a string, number or boolean. This is how a new note is kept private. |

The **kind** is the reviewed promise about what a tool does, and it decides when the tool runs:

| Kind | Meaning | Runs when the owner sets the app to |
| --- | --- | --- |
| `read` | Looks things up, changes nothing | See, or See and do |
| `add` | Creates something new | See and do |
| `change` | Edits something that exists | See and do |
| `serious` | Cannot be undone, or reaches other people | Never offered yet |
| `destructive` | Deletes or destroys | Never offered |

How Suite Manager offers, limits and records these tools: [How MOS works with AI](/docs/reference/ai/#the-mcp-server-ai-assistants). A package update that starts offering tools asks the owner's consent like any other new permission. Because `exports` is provisional, offering tools needs no `minimumMosVersion` bump. An export that declares `auth.token` is different: its commands run through the app agent's `POST /v1/apps/ai-token`, which app agent contract 15 brings, so such a package needs a MOS that ships it.

## What stays out — permanently

These are refused by design, not omissions to work around: host paths and bind mounts a package chooses itself (the only host folders an app gets are its own `storage` folders, which MOS places), cross-package shared volumes and folders, host networking, device passthrough, privileged containers, the Docker socket, raw Caddy/proxy directives, arbitrary scripts in guides, and LDAP or any user directory (MOS signs in one owner; everyone else keeps the account an app gave them). If your app cannot be expressed without one of these, that is a platform conversation — open an issue rather than bending the package.

## Validating a package

```bash
# both passes (structure + semantics), no running MOS required:
npm run apps:manifest:check                # every apps/<app>/
npm run apps:manifest:check -- path/to/pkg # specific folder(s)
```

Or validate structure alone against `apps/manifest.schema.json` with any JSON Schema validator. Semantic rules the schema cannot express (and the checker enforces): template references resolve against declared fields and namespaces; `routes[].service` and the `health` hostname name declared services; declared package files exist and none is inside `e2e/`; screenshots are declared in `packageFiles`; secret fields carry no defaults; volume names are unique per package; `storage` folders name a declared service, are unique ignoring case, never take a volume's path, a `write` folder needs `minimumMosVersion` 0.25.0; and so does a package with more than 8 services or routes.

## Amendment policy

Recorded in the repository's decision log and agent rules: a manifest change must be an **optional, additive** field, listed under [Baseline and additions](#baseline-and-additions) with the release that introduced it; the UI must render its absence as absence; a change to an existing field's meaning requires a new generation; and reintroducing a closed allow-list anywhere in the manifest shape is a regression (a unit test fails if anyone tries).
