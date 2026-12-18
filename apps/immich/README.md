# Immich

High performance self-hosted photo and video backup solution.

## Services

| Service | Image | Port |
|---|---|---|
| `immich-server` | Immich Server | 2283 |
| `immich-machine-learning` | Immich ML | 3003 |
| `immich-postgres` | Immich PostgreSQL 14 with VectorChord | 5432 |
| `immich-valkey` | Valkey 9 | 6379 |

## Volumes

| Volume | Path | Description |
|---|---|---|
| `library` | `/usr/src/app/upload` | Primary photo and video storage |
| `postgres-data` | `/var/lib/postgresql/data` | Database metadata |
| `cache` | `/usr/src/app/cache` | Thumbnails and previews |
| `model-cache` | `/cache` | Machine learning model cache |

## Environment Variables

| Variable | Source |
|---|---|
| `DB_PASSWORD` | Generated secret |
| `JWT_SECRET` | Generated secret |
| `PUBLIC_HOSTNAME` | Runtime app route |
| `POSTGRES_INITDB_ARGS` | Enables data checksums for Immich database initialization |
| `MACHINE_LEARNING_MODEL_REVISION` | `v2` on `immich-machine-learning`: Immich's optimised model exports, all from Hugging Face. They are cached under `/cache/<task>/<model>/v2`, and models cached by an earlier package stay beside them unused |
| `ORT_DISABLE_TELEMETRY` | `1`, baked into `Dockerfile.machine-learning`, so onnxruntime never sends usage telemetry to Microsoft |

## Photos Folder On The Owner's Drive

The manifest declares one optional folder under `storage`. Install never asks for it: the owner picks a drive later in the app's settings in Suite Manager, and MOS creates `MOS-files/apps/immich/Photos` on it and mounts it read-only at `/media/photos` in `immich-server`. It is not an app volume: the suite backup does not include it and uninstall leaves it on the drive. Without a drive Immich runs as before and the folder is simply not mounted.

Read-only means Immich can neither delete those photos nor write XMP sidecars beside them. From Immich 3.4 the scan does not follow symbolic links, so a link in the folder is not imported; files imported through a link before 3.4 stay. Assets whose files go missing while the drive is away are shown offline, not removed, and return when the drive does.

## First Start

Immich starts once and answers its health check with no administrator. Until one exists its address shows MOS's "being set up" page, because Immich offers its sign-up to anyone while it has none. Then the app agent runs [mos-account](./mos-account) inside `immich-server`, with the administrator email typed in the install form (`adminEmail`) and the password as one JSON line on stdin. It talks to `http://127.0.0.1:2283/api`:

1. On a server with no administrator, signs one up and clears Immich's change-password-at-first-sign-in flag.
2. Creates an API key named `MOS`, kept in `/usr/src/app/upload/.mos-api-key` (mode 0600), so later starts work without the password, also after the owner changes it.
3. Sets the password and administrator flag of that email's user through the key (creating the user if the email changed), and adds the Photos library if the folder is mounted.

Run again with a new password, the same steps are how MOS resets it: an API key with `all` permissions counts as an administrator. A start without the key logs nothing and leaves the Photos library alone.

Immich then starts on the network, and a background job uses the key: if `/media/photos` is mounted, it creates an external library named Photos over it unless one exists, and starts a scan of it. That runs on every start, and MOS restarts the container when the drive is plugged back in, so photos copied onto the drive elsewhere are found then. A failed library step is logged with a `MOS:` prefix and retried at the next start; it never holds the server back.

## Sign In With My Own Suite

The manifest declares `oidc` (redirect paths `/auth/login` and `/user-settings`, `client_secret_post`). `immich-server` gets `MOS_OIDC_ISSUER`, `MOS_OIDC_CLIENT_ID`, `MOS_OIDC_CLIENT_SECRET` and `MOS_OIDC_SUBJECT`, and [entrypoint.sh](./entrypoint.sh) writes an `oauth` block into the config file: button "Sign in with My Own Suite", `autoRegister` and `autoLaunch` off, scope `openid profile`. Password login stays on.

Immich matches a sign-in by `oauthId`, and by email when the token carries one, so the scope leaves `email` out: otherwise, once the owner unlinked, an Immich account with the owner's email would receive the owner's sign-in. At start `link_owner` sets the oldest administrator's `oauthId` to the subject once Immich answers, then records it in `/usr/src/app/upload/.mos-oidc-linked` so an unlink inside Immich is respected; the owner links again from Immich's account settings. `mobileOverrideEnabled` stays off: the provider approves the owner without a question, and Immich's `/api/oauth/mobile-redirect` relay would forward the code to any phone app that claims `app.immich://`. The phone app keeps the password.

## Health Check

Endpoint: `GET /api/server/ping` (returns `{"res":"pong"}`; the same path the upstream image's own `immich-healthcheck` uses)

## Notes

- The server and machine-learning images are pinned to the amd64 manifests for Immich v3.4.3. The database and Valkey images follow the amd64 manifests of the digests pinned by the official Immich v3.4.3 Docker Compose file (Valkey 9.1.2) rather than their moving tags, so the package runs the combination upstream tests.
- Immich database migrations are forward-only. Once a v3.4.3 instance has started and migrated, repinning the images to an earlier Immich version is not supported by upstream.
- `immich-config.json` sets `backup.beta` to `false`, so the FUTO Backups screens stay hidden. The server still loads the FUTO Backups module, adds its empty `futo_backups_*` tables to the database and logs a harmless warning that both `/data` and `/usr/src/app/upload` exist. Media stays in `/usr/src/app/upload`.
- Machine learning requires CPU with AVX2 support for optimal performance
- All services are internal except the main Immich server port
- Startup may take several minutes on first run while database is initialized

## Manageability

The best way MOS has for each need, from the four it may use: a setting declared at start, a command the package ships, an API call with a key the app issued, and an API call with a password the owner typed once (only ever inside a package command).

| Need | Best way |
| --- | --- |
| Settings | A setting declared at start, plus the generated config file |
| First account | A command the package ships, which signs in once to mint its own key |
| Storage | A setting declared at start; the Photos library through the key in the volume |
| Password reset | A command the package ships, through the key in the volume |
| AI token | None: no AI tools |
