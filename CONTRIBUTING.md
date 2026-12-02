# Contributing to My Own Suite

Thank you for being here. My Own Suite is early software, and the fastest way it gets better is people running it, breaking it, and saying so.

There is no contributor agreement to sign and no gatekeeping ceremony. Come and say hello:

- **Discord** — [discord.gg/YMpF6faBCv](https://discord.gg/YMpF6faBCv) for questions, feedback, ideas, and "is this supposed to happen?"
- **GitHub Issues** — [github.com/rpuls/my-own-suite/issues](https://github.com/rpuls/my-own-suite/issues) for bugs and concrete proposals

## The most useful thing you can do

Run it and report what happened. Genuinely. A clear bug report from a real install is worth more than most patches, because the failures that matter are the ones nobody has hit yet.

A good report has:

- what you were doing, and what you expected instead
- how MOS was installed (cloud provider, own hardware, USB installer) and whether HTTPS is configured
- the MOS version from the **Updates** screen, or the `VERSION` file
- any error text Suite Manager showed, including what is under **Advanced details** on the screen that failed — that panel is shown whenever something has gone wrong, so you always have something to paste
- the reference code, if the screen showed one. An "Internal server error." comes with a short code like `a1b2c3d4`, and it is the one thing that finds the matching line in the server's own log

Please scrub secrets before pasting: API tokens, passwords, and the one-time owner setup key.

## Ways to contribute

**Test and report.** See above. Installing on a platform we have not tried is a real contribution.

**Documentation.** The public site under [`site/`](./site/) is end-user documentation; [`apps/<app>/README.md`](./apps/) files are the technical reference for each app package. Fixing a confusing sentence is a welcome first pull request.

**App packages.** Adding an app to the catalog means writing a package under `apps/<app>/` — a manifest, a Dockerfile pinned to an image digest, and a README. Every catalog app also needs a completed privacy posture review before it ships. Read [`apps/README.md`](./apps/README.md) first, and open an issue to discuss the app before building the package.

**Your own open-source app.** You do not need the catalog to reach MOS owners: put a MOS package in your own repository and list it on the community apps page. See [List your app on myownsuite.org](#list-your-app-on-myownsuiteorg).

**Code.** Suite Manager (control plane), the host agents, and the installers are all open. Start with an issue so nobody duplicates work.

## List your app on myownsuite.org

The [community apps page](https://myownsuite.org/docs/community-apps/) lists open-source apps that publish their own MOS package, so owners can find them and install them by pasting the repository address into Suite Manager. Getting listed takes one pull request.

**Before you submit,** check that your app qualifies (the page lists the rules) and that the package installs: paste your repository URL into the Apps search on a MOS server, install it, and use it. The [example repository](https://github.com/rpuls/MOS-external-app-example) documents the package format.

**Add one file** at `site/src/content/community-apps/<your-app>.md`, named in lowercase words joined by dashes. The name becomes your app's link on the page, `myownsuite.org/docs/community-apps/#<your-app>`.

```markdown
---
title: Your App
description: One or two plain sentences on what it does for the person running it.
repo: https://github.com/you/your-app
website: https://your-app.example
demo: https://demo.your-app.example
---
```

- `title`: your app's name, up to 60 characters.
- `description`: what it does for the person running it, 20 to 300 characters, without marketing language.
- `repo`: the public GitHub repository that holds the `.mos/` package. Add `/tree/<branch>` only if the package is not on the default branch.
- `package`: only for a collection, a repository that publishes several apps from `.mos/<id>/`. Set it to the app's folder name. Each app in a collection gets its own file.
- `website` and `demo`: optional. Your project's own site and a live demo people can try, both `https://`. The page links to them under your app's description. If MOS is useful to your project, a link back from your site helps other people find it too.

Open the pull request against `main`, so your listing goes live as soon as it is merged. The "Add your app" link on the page does all of this in GitHub's editor. The site build refuses a file with a missing or malformed field.

**After the merge,** put the badge in your README. It links owners straight to your entry:

```markdown
[![Install on My Own Suite](https://myownsuite.org/brand/badges/install-on-mos.svg)](https://myownsuite.org/docs/community-apps/#your-app)
```

## Working in this repository

The full workflow rules live in [AGENTS.md](./AGENTS.md) — it is written for coding agents but applies to humans just as well. The essentials:

- Never commit directly to `main`. Branch as `feat/…`, `fix/…`, `docs/…`, or `chore/…`.
- `staging` is the integration branch; `main` holds released batches.
- Run `npm run hooks:install` once. The local hooks block accidental commits on `main`, and run the workspace checks before a branch push so CI is not where you find out.
- Update [`CHANGELOG.md`](./CHANGELOG.md) under `## [Unreleased]` when your change affects how MOS behaves for someone updating it, in the shape described at the top of that file. Documentation-only and website-only changes do not need an entry.
- Releases follow [RELEASING.md](./RELEASING.md). Do not invent version numbers.

### Getting set up

```bash
npm install
npm run dev            # builds the Suite Manager client and starts the backend
npm test               # every check CI gates on, both lanes
npm run check:workspace  # just the workspace lane (~1 min), what the pre-push hook runs
```

`npm test` runs [`scripts/checks.cjs`](./scripts/checks.cjs), which is the single
definition of the checks — CI, the release gate and the pre-push hook run the
same file, so a green run locally means a green run in CI. Re-run one failing
check with `npm run check -- --only <id>`, and list them with
`npm run check -- --list`.

Browser and infrastructure tests are run by hand because they are noisy or create paid cloud resources — see [`scripts/README.md`](./scripts/README.md) and [`test/README.md`](./test/README.md).

### What we look for in a pull request

- One change, described in plain language: what it does and why.
- Tests when the change is behavioural. Existing tests should keep passing.
- No new dependency without a reason worth stating.
- Code that reads like the code around it.

## How AI is used here

Parts of this project were written with AI assistance, and we say so openly — on the website, in the README, and in the beta notice inside Suite Manager. You are welcome to use AI tools on your contributions too. The expectation is the same either way: you understand what you are submitting and you stand behind it.

## Security

Please do **not** open a public issue for a security vulnerability. [SECURITY.md](./SECURITY.md) is the full policy: how to report privately, what to expect and when, what is in scope, and the known gaps that are already recorded so you don't spend an evening rediscovering them. This is early software run by real people on their own servers, so responsible disclosure genuinely matters here.

## License

My Own Suite is licensed under the [GNU Affero General Public License v3.0 only](./LICENSE). By contributing, you agree that your contribution is licensed under the same terms.
