# Stirling PDF MOS Package

## Environment Variables

- `SERVER_HOST`: Projected from the app public URL.
- `SYSTEM_ENABLEANALYTICS=false`: Disables Stirling PDF's own analytics; the web client needs a patch as well (see Privacy Controls).

## Volumes And Persistence

- `configs:/configs`: Server configuration.
- `custom-files:/customFiles`: Custom assets.
- `logs:/logs`: Application logs.
- `pipeline:/pipeline`: Saved automation pipelines.
- `training-data:/usr/share/tessdata`: OCR language data.

Disable preserves these volumes so the app can be started again. Uninstall removes the app containers, routes, Suite Manager state, and these Docker volumes so the package returns to a clean installable state.

## Setup

The image ships with login on and a published default administrator, `admin` / `stirling`. The install form asks for the owner's username (`adminUsername`, the owner's email by default) and a password, and the app's address shows MOS's "being set up" page until [mos-account](./mos-account) has replaced that default. The app agent runs it inside the container once it is healthy, with the sign-in as one JSON line on stdin. It signs in with the default, sets the owner's password through `change-password-on-login` (which also clears Stirling's set-your-password prompt), renames the account, and checks the new sign-in; afterwards the default login is refused. `adminUsername` is optional in the manifest so an install from before accounts updates without being asked for it; that install keeps the login it already has, and the account check still demands the name on a new install.

An administrator cannot change their own password without the current one, not even with their API key (`Cannot change your own password.`), so the package declares `"reset": false` and MOS offers no "Set a new password". Run again, the command only checks that the same password still signs in. Five wrong sign-ins lock an account for two hours.

## Health Check

- `http://stirling-pdf:8080/api/v1/info/status`

## Privacy Controls

MOS sets `SYSTEM_ENABLEANALYTICS=false`, the upstream-supported system-wide control for disabling Stirling PDF analytics and suppressing its analytics consent prompt. It does not reach two things the web client starts on every page: PostHog, initialised at load with `api_host: "https://eu.i.posthog.com"`, and Stripe's `@stripe/stripe-js`, which injects `https://js.stripe.com/basil/stripe.js` on import.

`patch-web-client.py` runs at build time and rewrites those two hosts in `static/assets/*.js` inside `/app/app.jar` to `/mos-blocked/posthog` and `/mos-blocked/stripe`, so the requests go to Stirling PDF's own server and fail there. The build stops unless each host occurs exactly once, so a new upstream version cannot bring them back unnoticed. Side effect: the in-app licence purchase, which uses Stripe, no longer works. Icons the interface fetches from `api.iconify.design` are left alone.

User-invoked features such as trusted timestamping can still contact an external service.

## Manageability

The best way MOS has for each need, from the four it may use: a setting declared at start, a command the package ships, an API call with a key the app issued, and an API call with a password the owner typed once (only ever inside a package command).

| Need | Best way |
| --- | --- |
| Settings | A setting declared at start |
| First account | A command the package ships, which replaces the published default login once |
| Storage | A setting declared at start |
| Password reset | None: only inside Stirling PDF (`"reset": false`) |
| AI token | None: no AI tools |
