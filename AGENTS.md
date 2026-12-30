# Repository Agent Instructions

This file defines how AI agents should work in this repository, with special rules for documentation, app onboarding, and platform validation.

It is the single tool-agnostic source of truth for agent rules: Codex, Claude Code (via the `CLAUDE.md` pointer), and other coding agents all follow this file. Do not create tool-specific rule folders (`.codex/`, `.agents/`, `.clinerules/`, etc.); put durable rules here and durable working context in [docs/codex-notes.md](./docs/codex-notes.md).

## Mandatory Workflow (All Agent Tasks)

These rules are required for every non-trivial change (docs, config, code, infra).

1. **Never work directly on `main`.**
   - If current branch is `main`, create and switch to a new branch before editing.
   - Branch name format:
     - `docs/<topic>`
     - `fix/<topic>`
     - `feat/<topic>`
     - `chore/<topic>`
2. **Use `staging` as the default integration target for feature work.**
   - Merge feature branches into `staging` first when the goal is fast template/infrastructure testing.
   - Promote tested batches from `staging` to `main` through the release workflow in `RELEASING.md`.
3. **Maintain `CHANGELOG.md` during releasable software work, not after.**
   - Add/update an entry under `## [Unreleased]` in the same branch when the change affects Suite Manager or installed-platform behavior, operations, compatibility, or another outcome relevant to people updating MOS.
   - Touching platform-shipped code or config is necessary but not sufficient: the changelog is reserved for changes an updating operator would genuinely want to read. If a change is real but too small to matter to an updater, omit it entirely rather than writing a small bullet for it.
   - Do not log micro UI adjustments, cosmetic polish, icon/link/copy tweaks, or minor edits to seeded default content (dashboards, bookmarks, templates), even though they ship with the platform.
   - A dependency update that ships to servers, such as a Dependabot pull request on the root `package.json` or `infrastructure/`, gets one condensed bullet under `### Changed` naming the notable new versions, even when nothing visible changes, so owners can see what their server now runs. Leave test-only tooling such as Playwright out of it.
   - Do not add changelog entries for documentation-only, public-site-only, landing-page-only, repository-maintenance, or contributor-workflow changes. Those are not updater-facing software behavior.
   - If documentation or public-site copy accompanies a software behavior change, describe the behavior once; do not separately log the documentation or site edit.
   - Write each entry in the shape described at the top of `CHANGELOG.md`: owners read it on Suite Manager's update screen, which parses it, and `npm run release:check` refuses an `[Unreleased]` entry that screen would show wrongly.
   - Keep entries concise, user-relevant, and release-shaped.
   - Prefer a few broad release-note bullets over a detailed work log of small implementation changes.
   - Do not add a new changelog bullet for every follow-up fix, test tweak, or implementation step within the same area of work.
   - Fold iterative work into an existing broader bullet unless the later change introduces a distinct user-visible outcome, operational change, or compatibility note.
   - Avoid logging low-level refactors, internal cleanups, or development-only harness work on their own unless they change user-visible behavior, operations, or compatibility.
   - When in doubt, compress multiple related tweaks into one broader bullet instead of listing them separately.
4. **Release process must follow `RELEASING.md`.**
   - Do not invent ad-hoc versioning or release steps.
- Keep all release metadata files aligned when preparing a release:
     - root `VERSION`
     - root `releases/stable.json`
     - any Suite Manager release metadata file that exists in the active root layout
   - Run `npm run release:check` whenever a task changes release metadata or prepares a release branch.
5. **No direct pushes to `main` and no direct commits on `main`.**
   - Use PR workflow only.
6. **When a change affects compatibility contracts, call it out explicitly in changelog.**
   - This includes env vars, compose service/profile names, Dockerfile paths, and persistent volume semantics.
7. **Managed platform updates must fully apply all platform-owned code.**
   - A managed update must not leave Suite Manager, host agents, generated env/compose wiring, or systemd units running old code after reporting success.
   - If repo-owned host agents need new capabilities, update/restart them as part of the same managed update instead of adding UI around the partially applied state. A platform update is finished only when every installed app's runtime has been re-applied by the new code: Suite Manager does this at start for every app whose applied platform revision differs from the agent's, and reports each app on the Updates screen.
   - Treat a partially applied managed update as a regression to fix at the update mechanism level.
   - Installed app *packages* are outside a platform update's scope: each app runs from the image built from the snapshot it was installed with, and the snapshot changes only through the per-app update transaction. Re-applying an app's runtime after a platform update recreates its containers around that same image with the wiring the new platform derives; it never rebuilds the image, never touches the snapshot, and never claims to have updated the app.
8. **Booting the MOS USB stick always reaches the installer, and the installer never exits.**
   - This holds on every machine, including one already running MOS or Ubuntu: reinstalling and starting over are first-class.
   - The stick must never run MOS from itself, never exit gracefully, and never fall through to an existing install on another disk. If anything does not go to plan, it stops with the reason on screen and restarts into the installer.
   - This covers the whole boot chain, not just `image-builder/payload/mos-self-install`: firmware loader, shim, GRUB and the systemd unit. On 2026-10-03, shim's fallback (`EFI/BOOT/fbx64.efi`) restarted a stick into an existing "Ubuntu" boot entry, so the installer never ran.
   - `test/unit/usb-installer-never-exits.test.cjs` and `image-builder/check-image-payload.sh` guard this. Never weaken them; a gap here is release-blocking.
9. **Every gating check lives in `scripts/checks.cjs` and nowhere else.**
   - `npm test`, the CI workflow, the release gate and the pre-push hook all run that one file. A check that exists in one of them and not the others is the drift that lets a release tag fail on something no push was ever tested against.
   - Add a check by adding an entry to the `CHECKS` table, not by adding a `run:` step to `.github/workflows/ci.yml`. Workflow steps are for setup (checkout, Node, caches) and for reporters that never gate.
   - Pick the lane by what the check needs: `workspace` for anything that runs against a root `npm ci`, `site` for anything that needs the built site. The pre-push hook runs the `workspace` lane, so keep it around a minute.
   - Mark a check `heavy: true` only when it downloads a browser or similar. Heavy checks always run in CI and are skipped locally unless asked for, and the run prints every skip so the gap is visible rather than silent.
10. **State that outlives the code that wrote it is one of three kinds, and derived state is never an input.**
   - An authoritative record (owner config, placed folders, relationships, owner env, the drive registry, snapshots) changes shape only by a migration in the release that changes its reader. A versioned file is migrated in place or refused by name; a reader never answers an unknown version with a default or an empty record.
   - A locked contract (manifest generation 1, backup schema, catalog signature) is read by a reader that may widen and never narrow. `published-packages` in `scripts/checks.cjs` proves every published package still reads under the current code; a change that fails it is a contract change and goes through the amendment policy.
   - Derived state (projections, containers, Caddy blocks, Homepage entries, recovery runtimes) is rendered by the running code from authoritative state on use and never stored as content. Only the digest and platform revision of what was applied are recorded, to see drift.
   - `release-state` in `scripts/checks.cjs` builds the previous release's Suite Manager state with that release's own code (git-ignored cache, never committed) and opens it with the current code on every push. A release additionally needs a passed `@upgrade` lab run from the previous release; `release:prepare` refuses without one. The only bypass is `--without-upgrade-proof "<reason>"`, which writes the reason into the release notes: use it for a hotfix that cannot wait, never to save time. A push that touches the cross-version surface (`shared/`, the store, the renderer and package readers, the re-apply after an update, the app update saga, `oidc-state.cjs`, any agent core or system adapter, the app agent's `storage.cjs`, the update agent, `storage-registry.cjs`, `persistent-state.cjs`, `apps/manifest.schema.json`, `reconcile-system.cjs`) prints a notice naming the `@upgrade` command and never blocks.

## Pre-Work Checklist (Agents)

Before making edits, agents should confirm:

- Current branch is **not** `main`.
- If the change is intended for fast platform testing, target **`staging` first** rather than `main`.
- If the work changes updater-facing software behavior, `CHANGELOG.md` contains or will contain an `Unreleased` entry; docs-only and public-site-only work does not require one.
- Comments in the change are the leftovers after naming and structure, not a commentary beside them (see **Code as Documentation**).
- Any needed docs split rules (MDX vs app README) are respected.
- Local git hooks are installed (`npm run hooks:install`) so commits/pushes on `main` are blocked and every branch push runs the workspace checks first.
- If the work is release-related, confirm `VERSION`, `releases/stable.json`, and any Suite Manager release metadata will stay in sync with the intended tag.

## Documentation Ownership Workflow

Documentation must have a single source of truth. Before adding or moving Markdown files, check [docs/README.md](./docs/README.md) and update the existing owner instead of creating a competing document.

Use these locations:

- Root `README.md`: repository landing page and documentation map.
- Root `CHANGELOG.md`: updater-facing software release notes only, excluding documentation, public-site, landing-page, repository-maintenance, and contributor-workflow-only changes.
- Root `RELEASING.md`: official release workflow only.
- Root `CONTRIBUTING.md`: contributor onboarding for humans (how to report, what to work on, how to open a pull request). Points at `AGENTS.md` and `RELEASING.md` rather than restating their rules.
- Root `AGENTS.md`: agent workflow and repository rules only.
- `docs/README.md`: documentation ownership map.
- `docs/decisions.md`: durable architecture decisions and their consequences.
- `docs/roadmap.md`: the single forward-looking document — themes, "done when" gates, sequencing, open owner questions, and the decided-against list. No checkboxes, no status, no evidence.
- `docs/codex-notes.md`: durable Codex/project working context.
- `.github/ISSUE_TEMPLATE/codex-task.yml`: task template source of truth.
- `site/`: MOS public/end-user documentation source; the deployed public site. GitHub Actions builds it and deploys to Cloudflare Pages from `main` and `staging` only (`.github/workflows/deploy-site.yml`).
- `apps/<app>/README.md`: app-level technical reference.
- `scripts/README.md`: MOS operator/developer script and smoke-harness guidance.
- `infrastructure/`: shared MOS runtime and installer substrate.
- `system-agents/`: MOS host-agent implementation.

Maintenance rules:

- Do not create new long-lived roadmap, TODO, decision, or planning Markdown files. `docs/roadmap.md` is the only forward-looking document; add a theme or an item line there instead of starting a competing file.
- Use GitHub Issues for task state; do not maintain task lists, checkboxes, or progress notes in repo docs, including the roadmap. An item belongs in the roadmap as one line pointing at its issue.
- If a task changes long-term direction, capture actionable follow-up in GitHub Issues, add or move the roadmap line, and update `docs/decisions.md` only when the direction changes architecture, deployment contracts, security boundaries, or ownership model.
- When a roadmap theme's gate is met, delete the theme and record the resulting contract in `docs/decisions.md`. Do not leave completed themes in place as history.
- If a task changes architecture, deployment contracts, security boundaries, or ownership model, update `docs/decisions.md`.
- If a task changes how agents or contributors should work, update `AGENTS.md` or `docs/codex-notes.md`, depending on whether it is a hard rule or contextual note.
- If a temporary feature plan is useful during a branch, remove it or replace it with a pointer before merging.
- Keep runbooks close to the thing they operate unless they become broad project policy.
- Do not move `README.md`, `CHANGELOG.md`, `RELEASING.md`, or `AGENTS.md` into `docs/`; these are intentionally root-level convention files.

## Code as Documentation

The code is the documentation. A comment is what is left over when naming and structure cannot carry the meaning, not a running commentary beside them.

- **Write the code so it does not need the comment.** Reach for a clearer name, a named intermediate value, or a small extracted function before reaching for a comment. A comment that restates what the line already says is noise the next reader has to skip.
- **A comment earns its place only by saying something the code cannot**: why an obvious approach was rejected, a non-obvious external constraint, a contract another file depends on, or the reason something looks odd. "What it does" is the code's job.
- **Keep it to one or two lines.** Three is a maximum and needs a real reason. Nobody reads a paragraph above a one-line function, so a paragraph there is the same as no comment at all — with the cost of pushing the code off the screen.
- **Never comment a parameter, field, flag, or boolean whose name already says it.** `busy`, `disabled`, `count` need no explanation.
- **Do not narrate inside a function body.** A summary above a function is welcome; per-statement commentary is not. If a body needs narration to follow, split it.
- **Judge comment volume across the whole diff, not line by line.** If added comment lines approach a tenth of added code lines, the diff is over-commented — cut, or improve the code until they are unnecessary.
- The same applies to tests: the test name is the sentence. Add a comment only for a non-obvious fixture fact or an assertion whose point is not visible.
- Prefer modular, single-purpose functions and honest names over explanation. Long functions held together by comments are the thing to fix.

## Branding Workflow

Branding in this repo uses a single-source-of-truth workflow. Agents must follow it whenever touching shared visual identity.

- Canonical project branding lives under `branding/`.
- `branding/styles/mos.css` is the canonical shared MOS brand stylesheet.
- Canonical logo and favicon assets live in `branding/` and `branding/favicons/`.
- Do not create or maintain hand-edited duplicate brand styles inside `site/`, `suite-manager/`, or other app folders when the change is meant to affect shared MOS branding.
- App-local branding copies that exist for runtime isolation are generated artifacts or sync targets, not the source of truth.
- When changing shared branding, run `npm run branding:sync`.
- If a task changes shared branding inputs, verify the affected app-local outputs were refreshed before finalizing.
- If an app needs a one-off local style that is not part of shared MOS branding, keep it narrowly scoped and do not move shared tokens out of `branding/styles/mos.css`.

Current shared-branding sync targets include:

- `site/generated/branding/mos.css`
- `suite-manager/frontend/src/styles/mos.css`
- `infrastructure/homepage/custom.css` for the synced Homepage theme block
- public brand/favicons copied into app-local runtime folders

## Suite Manager UI Component Workflow

Suite Manager UI must stay cohesive and predictable. Agents must treat shared UI primitives as part of the design framework, not as optional convenience helpers.

- Reuse existing shared components before creating new local controls. Current shared primitives live in `suite-manager/frontend/src/components/` and include dialog frames, drawers, action menus, notices/alerts, text inputs, text areas, dropdowns (`Dropdown`, which `Select` and `RowSelect` build on), confirmation checkboxes, setting switches, tooltips, the info tip (`InfoTip`, the (i) beside a heading), and the advanced panel.
- Checkbox and switch are two controls, not one with two skins. A checkbox is a deliberate acknowledgement that gates something else and is submitted with it; a switch is a setting that takes effect the moment it is flipped. Pick the one that matches, and do not add a third control the next time neither quite fits — extend one of these.
- A control's own look — track, knob, gradient, focus ring — is shared MOS branding and belongs in `branding/styles/mos.css` under a `mos-` class, so it stays identical wherever it is used and matches the design-system project. The product stylesheet owns only where that control sits: row layout, spacing, and surrounding copy.
- **Every dialog is three sections: header, body, and optional footer actions.** Only the body scrolls, and only vertically: the title, the close button and the actions stay in view however long the content, and a dialog never scrolls sideways. Long values wrap inside their box instead. The shared `Dialog` builds this; never put a scroll container or fixed-width content around a dialog's own sections.
- **The accent bar and tint of a selected row (`PanelItem selected`) mean "this is the one chosen", as in a choice list.** An expanded row is not chosen: it opens in place with no accent, so several open rows never light up a whole page.
- Do not create one-off or near-duplicate dialogs, dropdowns, alert banners, text inputs, expand/collapse controls, or choice cards with slightly different styling or behavior.
- If a new interaction pattern is needed, first extend the shared component API or add a new shared primitive, then migrate the feature to use it.
- Keep component behavior consistent across Suite Manager: labels, helper text, disabled states, focus states, icon placement, spacing, responsive layout, and error/success/info styling should come from the shared component layer and shared CSS.
- Feature-specific components may compose shared primitives, but should not redefine their core look, spacing, or behavior locally.
- Avoid unnecessary card nesting in Suite Manager. Keep a readable outer page surface, then use dividers, grouped rows, or a small number of clear panels instead of stacking cards inside cards inside cards.
- **A panel that holds a list, or more than one region, uses the flush panel sections.** `Panel` with `PanelHead`, `PanelBand`, `PanelList`/`PanelItem` and `PanelBody` (`.mos-panel-flush` and friends in `branding/styles/mos.css`) make one surface whose sections run edge to edge and are told apart by hairlines. The inset belongs to the section, never to the panel: that is what lets a row tint its full width, and what stops a bordered list inside a padded panel inside a page surface from reading as an onion. Do not re-create the shape with a local bordered list. `--mos-panel-pad` is a root token, so the same sections work inside a dialog, a drawer, or a page on the public site.
- **A settings card's head action is `PanelHeadButton`, or `EditToggle` for a card that opens a form.** It is always the quiet secondary button, with no icon and no size variant, whether the card's list is empty or full: an empty card does not turn its button green to invite a first entry. The primary button belongs to the step that commits something, inside the form or dialog the head action opens. A unit test fails if a settings card puts a bare `<button>` or `<a>` in a head.
- **A panel whose content is still on its way holds its place with the pending outline, never a grey shimmer bar or an empty gap.** Render the same panel with `mos-pending` (`branding/styles/mos.css`): dashed edge, the icon and title it already knows, a `PendingLine` for each line of text to come, and a green glow pulsing inside. The real panel replaces it in place with `mos-arrive`, so nothing below moves. Every pending panel on a screen pulses in step, and reduced motion keeps the pulse: a still page reads as frozen, and a glow moves nothing.
- **Every wait shows the shared `Spinner`, and its `reason` says what is happening, never how lively it should look.** No reason is the default and covers most waits: loading, checking, saving, building. `network` is the suite reaching its apps over the network without restarting them, `apps` is apps going down and coming back, `restart` is the whole suite restarting. A job with steps gives each step its own. The rules and the step tables are under **Loading spinners** in `branding/README.md`.
- A flush panel clips to its own radius, so anything that pops out of a section — a menu, a popover, a tooltip — must portal to `<body>` like the shared `Dialog`, `Drawer` and `ActionMenu` already do. That is the same requirement THE FROST RULE already imposes.
- Chips and pills must stay legible on any surface, including on top of an app screenshot. Legibility comes from the primitive's own `backdrop-filter` blur plus its border and label, not from an opaque plate behind it: do not give a chip a solid fill, a sheet-coloured wash, or panel glass to make it readable over an image. The exception is a control floating on the unfaded part of a cover image, where no theme colour is safe and the chip carries its own dark glass in both themes.
- Use the shared `AdvancedPanel` for low-level technical information that is useful for support or debugging but intimidating for normal users. Preserve the details, but keep raw logs, generated config, command output, IDs, paths, and similar diagnostics inside the panel while the primary UI explains the user-facing state in plain language. Never hand-roll a disclosure with the `suite-advanced` class; a unit test fails if that class appears outside the shared component and the stylesheet.
- `AdvancedPanel` takes a required `reveal`. Use `reveal="on-failure"` only where the surrounding UI is already reporting that something went wrong, because that panel renders for every owner. Everything else is `reveal="technical-mode"`, which renders nothing at all until the owner turns on **Settings → Developer mode**; `reveal` may be computed when one panel serves both contexts.
- What may go behind the gated mode is bounded: facts MOS already generated, and overrides the owner genuinely owns. It is never where a feature lands because its UI was not finished, and never a home for a control that ordinary owners need. Gating an unfinished feature turns the mode into a junk drawer and puts the burden on exactly the owners least able to carry it.
- Reach for `useTechnicalControls()` only when an entire section rather than a disclosure is technical-only, and say in a comment why the panel was not enough. The panel gating itself is the point: a screen that writes its own `enabled ? ... : null` can leak a new advanced surface by forgetting to.
- When touching forms or dialogs, check nearby Suite Manager screens for existing component patterns and update the shared primitive if the pattern should improve everywhere.

## Goal

Use a strict split after the MOS public docs rebuild:
- End-user content lives in the active `site/` docs source
- Technical/operational content lives in `apps/*/README.md`

No duplicated content across these two sources.

## Single Source of Truth

- Technical specs must be authored in app README files only.
- App MDX pages must embed the matching README under a `Technical reference` section.
- If technical content appears in MDX body text, move it to README.
- If descriptive/end-user content appears in README, move it to MDX.

## Audience Split

### Public Site Docs Are For End Users

Include:
- Short, plain-language app description immediately under title/logo.
- Core capabilities (what users can do).
- Optional status notes if relevant.
- Links section (official website/repository/docs).
- Optional screenshots and explanatory narrative.

Do not include:
- Env var lists
- Volume mount details
- Healthcheck endpoints
- Container/runtime internals
- Deployment command runbooks
- Troubleshooting runbooks for operators
- Duplicated `Technical reference` title text
- Low-value filler sections (e.g. weak "Other relevant info")

### README (`apps/*/README.md`) is for maintainers/developers

Include only technical content that is operationally useful:
- Environment variables
- Volumes/persistence
- Healthcheck endpoint(s)
- Dependencies/integrations (technical only)
- Project-specific customizations/patching behavior
- Operational commands (only if real and useful)
- Troubleshooting (only if real and useful)

Do not include:
- Marketing copy
- End-user capabilities lists
- App description prose already present in MDX
- Official links (links belong in MDX)
- Empty/no-op sections that only say "not documented"

## Required MDX Pattern (Apps)

Use this structure:

1. Frontmatter + app logo marker div
2. Description text (no `Application description` heading)
3. `## Technical reference`
4. Embedded README content via import/render
5. `## Links`

Example:

```mdx
---
title: Example App
description: Short user-facing summary.
slug: docs/apps/example
---

import * as TechSpecs from '../../../../../apps/example/README.md';

<div className="app-page app-example" aria-hidden="true"></div>

Example app helps users do X and Y in plain language.

## Technical reference

<div className="tech-specs">
  <TechSpecs.Content />
</div>

## Links

- [Example website](https://example.com/)
```

## Heading and Noise Rules

- Avoid redundant headings:
  - Do not use `Application description`
  - Do not add `Other relevant info` unless it is genuinely useful and non-redundant
- If an `Other relevant info` section is empty or weak, remove it.
- Keep docs easy to scan; prefer fewer sections over filler.

## Quality Checklist (Before Finalizing)

For each app page:
- MDX contains only end-user content + links + embedded references.
- README contains only technical/maintenance content.
- No duplicated sentence appears in both MDX and README unless absolutely necessary.
- No empty sections.
- No redundant titles like "`<App> Technical reference`" in embedded content.

## Editing Policy

- Preserve existing facts; do not drop meaningful technical details.
- Rephrase/move content rather than delete unless it is redundant filler.
- Keep wording concise and direct.

## E2E Testing Workflow

The repo includes real black-box Playwright tests for MOS flows without test-only application bypasses.

- Run lab E2E as an agent only when a skill requires it (the `update-mos-app` evidence gate) or the user asks. Read the outcome from `test/e2e/results/<run>/` (`summary.json`, `network/report.md`, `failures/`), never from the streamed Playwright and Docker output, which floods the context window. Otherwise ask the user to run the relevant command and paste only the failure.
- The `network` step holds every app to the `outbound` list in its `privacy-review.json`, the same list owners read in Suite Manager and on the site. A host the step rejects is a privacy finding: assess it before recording it, and never add one just so the step passes.
- Create a paid cloud server for testing only when the user asks for one, and delete it when the run is done.
- Backup and restore drills on lab and cloud test servers use only the disposable lab bucket, never a personal or production bucket. Never print its keys.
- Prefer end-to-end validation for onboarding and app reachability changes before adding unit-test-only coverage.
- Keep E2E tooling isolated under `test/e2e` unless a shared repo-level script or config is genuinely needed.
- Do not add source-code-only test hooks, fake auth shortcuts, or alternate code paths just to make tests easier.
- When changing onboarding, auth, Homepage routing, or app integration behavior, consider whether `npm run e2e:full` should be rerun before finalizing.
- **E2E code outside `apps/` names no app.** The lab suite is core steps in `test/e2e/modules/` composed into paths, plus one module per app package at `apps/<id>/e2e/index.mjs` holding everything particular to that app: its sign-in, the data its journey makes, and the check that the data survived. Every catalog app ships one. `test/unit/e2e-app-modules.test.mjs` guards both rules; when an app needs something core does not offer, add a generic capability to core rather than an app branch.
- A package's `e2e/` folder is not package content (see `docs/decisions.md`), so a test change never needs a package version bump or a catalog re-sign.

Useful commands:

- `npm run e2e:install` installs Playwright browser dependencies.
- `npm run e2e:local` runs the local MOS browser suite.
- `npm run e2e:local:headed` runs the local MOS browser suite in a visible browser.
- `npm run e2e -- <steps and @paths>` runs a path against an already-running lab: `@full`, `@app-cycle <app>`, `@app-dr <app>`, `@update <app>`, or steps such as `reset owner install:<app> app:<app>`. `--list` shows every step and path, `--dry-run` resolves without a browser, `--each-app` runs a one-app path per catalog app. Results land in `test/e2e/results/<run>/` (see `test/README.md`).
- `npm run e2e:full` is `npm run e2e -- @full`: the whole platform with every catalog app. `npm run e2e:full:headed` shows the browser.

## Container and Versioning Rules

These rules are mandatory for app/service onboarding and version updates.

### Single source of truth for container versions

- Do not write runtime image tags/digests directly into generated runtime projections.
- MOS app package services must use package-owned Dockerfiles in `apps/`.
- Pin base images in Dockerfiles with immutable digests (`FROM image@sha256:...`).
- Never use floating tags like `latest` or `release` in runtime Dockerfiles.
- Every official package declares `appVersion` in its manifest: the version of the primary service's pinned image, as the app publishes it. When you move that pin, update `appVersion` and the matching component in `privacy-review.json` together; `npm run apps:privacy:check` refuses a package where they disagree.

### Required Dockerfile layout

For each app, Dockerfiles must live in the app root folder:

- Primary app service: `apps/<app>/Dockerfile`
- Additional services: `apps/<app>/Dockerfile.<service>`

Examples:

- `apps/immich/Dockerfile`
- `apps/immich/Dockerfile.machine-learning`
- `apps/immich/Dockerfile.postgres`
- `apps/immich/Dockerfile.valkey`
- `apps/seafile/Dockerfile`
- `apps/seafile/Dockerfile.mysql`
- `apps/seafile/Dockerfile.memcached`

Do not introduce new canonical Dockerfiles in nested subfolders like `apps/<app>/<service>/Dockerfile`.

### Backward compatibility for existing paths

- Dockerfile paths used by external deploy templates (Railway/Dokploy) are treated as stable API.
- If a path is already used publicly, do not remove or move it in a patch/minor change.
- If a path migration is needed:
  - Keep the old Dockerfile as a compatibility stub.
  - Add a deprecation comment pointing to the canonical root-level Dockerfile.
  - Remove old paths only in a clearly documented breaking release.

### App Manifest Runtime Rules

When adding or changing a package service, update the package manifest and keep generated runtime projections rooted at `apps/<app>`.

A package version that stops declaring a setup field or a volume its published version declares names it under `update.retired`, with a sentence for the owner, and only when the new version works without it. `npm run apps:version:check` refuses the drop otherwise, and refuses an entry kept in a later version. Never add an entry just so the check passes: if the app still needs the value or the data, keep the field or the volume.

### Manifest Contract Amendment Policy

The manifest shape (generation 1, `manifestVersion: 1`) is a locked public contract with package authors. `apps/manifest.schema.json` is the canonical schema and the published reference is `/docs/reference/manifest/`.

- A manifest contract change must be an optional, additive field. It is an emergency measure or a deliberate contract amendment, never routine maintenance, and never becomes something the UI requires.
- Unknown manifest fields are ignored, never fatal, and never projected into runtimes. Do not reintroduce closed allow-lists anywhere in manifest validation; a unit test guards this.
- Changing the meaning, type, or requiredness of an existing field requires a new manifest generation, which is a major platform event.
- A package using a newly added field must raise its `minimumMosVersion` to the release that introduced the field.
- New template namespaces (for example a future `${smtp.*}`) follow the same rule: added to the validator and schema together, gated by `minimumMosVersion`.
- Fields documented as provisional (`role`, `exports`, `integrations`, `configTargets`, `usefulness`, `homepage.widget`, `routes[].internalIcalBridge`) are outside the lock and may still change; do not present them to external authors as stable.
- `${ownerEnv.*}` is a projection-only namespace that MOS generates into runtime projections for owner-set environment variables. It is not part of the manifest contract: package authors may never reference it, it stays out of `KNOWN_NAMESPACES` and the schema, and an authored manifest using it must keep failing validation.
- Schema and validator move together: any change to `apps/manifest.schema.json` requires updating the manifest reference page, including a row in its **Baseline and additions** table for a new field or namespace, and running `npm run apps:manifest:check` plus the backend unit tests.

### App Accounts And Passwords

- **MOS never stores an owner's app password.** It may travel only on the stdin of the package's `account` command, in the install's memory. Never make it a setup field, an environment variable, a command-line argument, a file or a log line, and never read it back. Machine secrets MOS generates stay in setup fields as before.
- **MOS changes an app in four ways only:** a setting declared at start; a command the package ships, run by the app agent in the container; an API call with a key the app issued; an API call with a password the owner typed, used once. MOS's own code uses the first two; the last two belong inside a package's command. Never drive an app's web pages like a person.
- **The verbs are a closed list:** set the account (`account`), issue an AI token and revoke an AI token (`auth.token`). A package implements a verb or declares it cannot (`"reset": false`). Do not add a verb; that is a platform decision.
- **Sign-in with My Own Suite never replaces the app's password.** A package that declares `oidc` keeps password sign-in as a first-class way in: no auto-redirect to MOS, and password login never turned off when `${oidc.*}` is present. The `account` verb is still required. MOS signs in every app that declares `oidc`, whatever its source, with no owner switch; see the decision of 2026-12-18.
- `test/unit/no-stored-app-passwords.test.cjs` fails if a package asks for a password as a stored secret, and the `account-leaks` E2E step searches the whole server for the passwords a run used. See the decision of 2026-11-28 in `docs/decisions.md`.

### Catalog Privacy-Review Requirement

- No app enters the official catalog without a completed privacy posture review.
- A new `apps/<app>/` package must ship a valid `privacy-review.json`, bound to the exact package version and digest, before it gets an entry in the signed `apps/catalog.json`.
- Because of this rule, site and docs copy may claim that every catalog app carries a published assessment. Keep that claim unconditional; never hardcode an app count that goes stale.

### Docs and automation updates required with each new service

When adding/changing an app service, also update:

- `apps/<app>/README.md` technical specs (env vars, volumes, healthchecks, dependencies).
- package manifest setup fields, resources, routes, and capabilities when relevant.

Do not add app directories to `.github/dependabot.yml`. A Dependabot pull request moves an image pin without the package version, privacy review and catalog that must move with it, so app updates are Norn's.
