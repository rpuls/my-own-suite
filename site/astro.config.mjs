import { defineConfig } from 'astro/config'
import starlight from '@astrojs/starlight'
import { readdirSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

// The Apps docs section is generated from the app packages in apps/:
// one sidebar link per package, read from each manifest at build time,
// so new app packages appear in the docs automatically.
const appsRoot = fileURLToPath(new URL('../apps', import.meta.url))
const appSidebarLinks = readdirSync(appsRoot, { withFileTypes: true })
  .filter((entry) => entry.isDirectory())
  .flatMap((entry) => {
    try {
      const manifest = JSON.parse(readFileSync(`${appsRoot}/${entry.name}/manifest.json`, 'utf8'))
      return manifest?.id && manifest?.name
        ? [{ label: manifest.name, link: `/docs/apps/${manifest.id}/` }]
        : []
    } catch {
      return []
    }
  })
  .sort((a, b) => a.label.localeCompare(b.label))

export default defineConfig({
  site: 'https://myownsuite.org',
  output: 'static',
  vite: {
    server: {
      fs: {
        // The app catalog on the landing page and the app docs pages import
        // manifests, icons, and READMEs straight from the repo's apps/
        // packages at build time.
        allow: ['..']
      },
      // The Digital Independence Planner is a separate Vite app that the site
      // build drops into dist/plan. In dev it runs its own server, which
      // `npm run dev` starts alongside this one (scripts/dev.mjs), so /plan/
      // works here exactly as it does on the deployed site.
      proxy: {
        '/plan': { target: 'http://127.0.0.1:5173', ws: true }
      }
    }
  },
  integrations: [
    starlight({
      title: 'My Own Suite',
      description: 'Your own private cloud, made simple.',
      favicon: '/brand/favicon.ico',
      logo: { src: './public/brand/my-own-suite-mark.svg', alt: '' },
      social: [
        { icon: 'github', label: 'GitHub', href: 'https://github.com/rpuls/my-own-suite' },
        { icon: 'discord', label: 'Community', href: 'https://discord.gg/YMpF6faBCv' }
      ],
      customCss: ['./generated/branding/mos.css', './src/styles/docs-theme.css'],
      sidebar: [
        {
          label: 'Start here',
          items: ['docs', 'docs/why-your-own-cloud', 'docs/getting-started']
        },
        {
          label: 'Install',
          items: [
            'docs/install/cloud-server',
            'docs/install/own-hardware',
            'docs/install/first-start',
            'docs/install/easy-address',
            'docs/install/cloud-address'
          ]
        },
        {
          label: 'Everyday use',
          items: [
            'docs/guides/suite-manager',
            'docs/guides/apps',
            'docs/guides/files-on-a-drive',
            'docs/guides/customize-homepage',
            'docs/guides/https-domain',
            'docs/guides/email-relay',
            'docs/guides/ai',
            'docs/guides/ai-assistants',
            'docs/guides/ai-in-your-apps',
            'docs/guides/backup-restore',
            'docs/guides/keeping-copies',
            'docs/guides/updates'
          ]
        },
        {
          label: 'Apps',
          items: [
            { label: 'App catalog', link: '/docs/apps/' },
            { label: 'Community apps', link: '/docs/community-apps/' },
            ...appSidebarLinks
          ]
        },
        {
          label: 'Under the hood',
          items: [
            'docs/reference/architecture',
            'docs/reference/host-agents',
            'docs/reference/app-packages',
            'docs/reference/manifest',
            'docs/reference/ai',
            'docs/privacy/how-we-assess'
          ]
        },
        {
          label: 'Legal',
          items: ['docs/license', 'docs/terms', 'docs/privacy']
        }
      ]
    })
  ]
})
