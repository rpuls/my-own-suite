---
name: update-mos-app
description: Update an existing MOS app or companion service safely by reviewing upstream releases and breaking changes, refreshing digest-pinned Dockerfiles and package contracts, reassessing privacy and legal-policy changes, documenting compatibility, and validating migrations and rollback. Use for version, image, dependency, manifest, or upstream policy updates to packaged apps.
---

# Update MOS App

Read `AGENTS.md`, the latest source package, its privacy assessment, every upstream release crossed, and existing compatibility contracts before editing. The package version is independent of MOS platform and upstream versions.

## Breaking-change gate

Do not rely on semver or an upstream "breaking" label. Check:

- removed, renamed, required, or behavior-changing environment variables and defaults;
- database, index, file-format, volume, ownership, permission, and migration changes;
- required intermediate versions, irreversible migrations, downgrade and rollback limits;
- APIs, routes, ports, health endpoints, authentication, sessions, clients, and integrations;
- service topology, architecture support, CPU/RAM/disk requirements, and startup behavior;
- image entrypoints, users, filesystems, base distributions, and Dockerfile contracts;
- backup consistency, restore compatibility, and large-data implications;
- licenses, Terms, privacy policies, telemetry, outbound endpoints, accounts, and acquisitions;
- removed features, changed defaults, manual actions, and deprecations.

Classify each relevant change as automatically handled, migration required, operator action required, unsupported, or unresolved. Block the update when no safe, truthful path exists.

Staying current is the default, so resolve before you block. New telemetry or a phone-home feature is switched off with the app's own supported setting (environment variable or config key) and recorded in the privacy review; a new feature MOS does not ship is pinned off the same way; something unresolved is settled by reading upstream source or running the image. Patching upstream code or blocking hosts is not a fix. Block only when no supported setting or package change gives owners a safe path.

## Workflow

1. Establish the previous and candidate app-package versions, exact upstream versions/digests, and all intervening upstream releases.
2. Complete the breaking-change gate and plan migrations before changing pins.
3. Follow the `assess-app-privacy` skill for the target version even if policy URLs look unchanged.
4. Update Dockerfiles, manifests, runtime wiring, README, and tests together; bump the package version according to the package-level compatibility impact. Manifest edits must stay inside the locked generation-1 contract (`apps/manifest.schema.json`, reference at `site/src/content/docs/docs/reference/manifest.md`); run `npm run apps:manifest:check -- apps/<app>`. A version that drops a setup field or a volume the published version declares names it in `update.retired`, only when the new version works without it, with a sentence for the owner; `npm run apps:version:check` refuses the drop otherwise, and refuses an entry left in a later version.
5. Preserve public Dockerfile paths and volume semantics; call compatibility changes out in `CHANGELOG.md`.
6. Verify that installed instances can compare their preserved installed snapshot with this candidate without replacing installed settings or privacy information before apply.
7. Run `npm run apps:bump -- <app>` after package changes: it moves the package version past the published one, sets `appVersion`, re-stamps the review's components, `scope.packageVersion` and `scope.packageDigest`, and regenerates the catalog. The version must also end above the one on `staging` (`git fetch --depth 1 origin staging`, then `git show FETCH_HEAD:apps/<app>/manifest.json`): Suite Manager offers an app update on the package version alone, so at staging's version neither a server tracking `staging` nor the lab drill is offered it. `apps:bump` compares with `main` only, so when it leaves staging's version in place, run it again with `--package-version` set to the next patch. A moved pin with no tag needs `--app-version` or `--component <image>=<version>`; it re-binds the review and never re-assesses it. Then run `npm run apps:catalog:check`, privacy/manifest tests, `npm run typecheck`, and the relevant build. Regenerating the catalog invalidates its committed Ed25519 signature; the signature half of `apps:catalog:check` fails until the key holder runs `npm run apps:catalog:sign` (prompts to paste the key). Treat that failure as expected on an update branch: the catalog is signed once, on `staging`, when updates land (see `land-app-updates`), so never sign on the branch or ask the key holder to — and never edit `.sig` files by hand.
8. Pass the E2E evidence gate below. Changes that depend on particular hardware still need the user's hardware validation.

Never refresh a digest without identifying the resolved version and reviewing the releases it crosses.

## E2E evidence gate

An app update is ready for review only with these two runs, against a lab (`test/README.md`), of the same candidate commit:

- `npm run e2e -- @update <app>`: on a lab installed from the base branch, the app's journey runs on the old version. The lab then takes the platform update to the candidate (push the candidate to the lab's branch while `platform-update:wait` waits), applies the app update from the Apps screen, and checks the journey's data on the new version.
- `npm run e2e -- @app-dr <app>` on the candidate: a fresh install's data survives a bucket backup, a wiped lab and a restore.

Both end with the `network` step, which must pass. Read each run's outcome from `test/e2e/results/<run>/`: `summary.json`, `network/report.md` and `compare/compare.json`.

The pull request's report gives, for each run, its result and run folder, every host that is new after the update, and the screens that changed. A host the network step rejects is a privacy finding. Re-assess it with `assess-app-privacy`, then record it in the review's `outbound` list with its evidence, or stop the app from contacting it. Never add a host just to make the step pass. With no lab to run against, list "E2E not run" under what was not tested: the update is not ready until both runs pass.
