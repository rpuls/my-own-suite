# MOS Branding

This is the canonical MOS branding source.

Change shared colors, fonts, spacing, radii, and shared MOS CSS tokens here first. Then run:

```powershell
npm run branding:sync
```

Generated targets:

- `site/generated/branding/mos.css`
- `suite-manager/frontend/src/styles/mos.css`
- `suite-manager/frontend/src/branding/spinners/` from `spinners/`, the loading spinners Suite Manager bundles
- `infrastructure/homepage/custom.css` inside the sync marker block
- public brand assets under future site and Suite Manager folders
- `infrastructure/homepage/images/my-own-suite-mark.png` for the local Homepage tile
- `branding/mos-wallpaper.svg` and app-local public copies of the shared wallpaper
- Navidrome's inline login wallpaper in `apps/navidrome/manifest.json`

Do not hand-edit generated copies when the change is shared branding.

## App wallpaper

`mos-wallpaper.template.svg` defines the shared dark wallpaper. The sync script fills it with the canonical logo and colors from `styles/mos.css`, then writes the self-contained `mos-wallpaper.svg`. The subdued mark sits below a centered sign-in form and remains visible when the image is cropped for a phone.

Apps can use the generated file locally or embed it as a data URL. Navidrome uses the latter, so its sign-in page needs no external image request. Updating an inline package target changes that app's package contents; refresh its package binding and catalog before publishing.

## Loading spinners

`spinners/` holds the mark at work, one SVG per kind of wait, each a single path morphing through its designed keyframes: `mos-spinner.svg` breathes (the default), `mos-spinner-apps.svg` runs a pulse round the eight apps, `mos-spinner-network.svg` grows the links out from the core and drops them again, and `mos-spinner-restart.svg` folds the mark into its core, turns it a quarter and unfolds it. They draw in `currentColor`, so one file serves both themes. Suite Manager's `Spinner` picks one by its `reason`.

### Which spinner to use

The square at the centre of the mark is the suite; the eight dots are its apps. Each spinner tells a story about them, so it is used only when that story is what is happening. When none fits, use the default: a special spinner on an ordinary wait teaches owners that it means nothing.

- **Default** (`Spinner` without a reason): work. Loading, checking, saving, signing in, downloading, building and compiling, file and storage work, and anything MOS does with the outside world, such as the catalog, update checks, email, storage connections, AI providers and the AI tunnel. Most waits are this.
- **Network** (`reason="network"`): the suite reaching its apps over the network. The links pulse out from the core while the apps stay where they are. Building, reconfiguring or restoring the network between suite and apps (web server routes, certificates, addresses), checking an app's health over the network, and API calls from the suite into an app that set, read or tell it something without restarting it: creating the sign-in, issuing or revoking a token, applying Homepage changes.
- **Apps** (`reason="apps"`): apps go down and come back. The suite pulls the apps in one at a time and puts each back. Starting, stopping, restarting, switching an app to a new version, recreating it with new settings or connections, and backups and restores that pause apps.
- **Restart** (`reason="restart"`): the whole suite goes down and comes back. Everything folds into the core, turns, and unfolds. Only a MOS update's restart and a server restart; a single app restarting is Apps.

A job with steps shows each running step's own spinner, not one for the whole job:

| Flow | Step | Spinner |
|---|---|---|
| App update | Checking the update | Default |
| | Building the new version | Default |
| | Switching over | Apps |
| | Finishing | Default |
| App install | Preparing app | Default |
| | Starting app | Apps |
| | Creating your user, Checking {app} is ready, Adding Homepage shortcut | Network |
| | Finished | Default |
| MOS update | Backing up your suite | Apps |
| | Downloading, Building the new version of MOS | Default |
| | Restarting MOS on the new version | Restart |
| | Bringing your apps onto the new version | Apps |
| Address move | Waiting for the domain | Default |
| | Configuring the web server and certificate | Network |
| | Rebuilding the apps | Apps |

## Frosted overlays

Use the shared frost tokens for translucent overlay UI so content behind the layer is softened instead of competing with foreground text and controls.

- Use `.mos-frost-backdrop` for full-screen scrims behind drawers, dialogs, and side panels.
- Use `.mos-frost` for translucent floating controls and lightweight panels.
- Use `.mos-frost-strong` for drawers, dialogs, popovers, and other elevated overlay surfaces.
- Prefer these shared classes or their `--mos-frost-*` tokens over one-off `backdrop-filter` values in app CSS.
