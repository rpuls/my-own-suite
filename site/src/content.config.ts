import { defineCollection } from 'astro:content'
import { glob } from 'astro/loaders'
import { z } from 'astro/zod'
import { docsLoader } from '@astrojs/starlight/loaders'
import { docsSchema } from '@astrojs/starlight/schema'

const GITHUB_REPOSITORY = /^https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+(\/tree\/[A-Za-z0-9._/-]+)?$/
const HTTPS_URL = z.string().url().startsWith('https://')

export const collections = {
  docs: defineCollection({
    loader: docsLoader(),
    schema: docsSchema()
  }),
  // One file per listed app, named for its anchor, so two publishers' pull requests never conflict.
  communityApps: defineCollection({
    loader: glob({ pattern: '*.md', base: './src/content/community-apps' }),
    schema: z.object({
      title: z.string().min(1).max(60),
      description: z.string().min(20).max(300),
      repo: z.string().regex(GITHUB_REPOSITORY, 'a public GitHub repository URL, optionally /tree/<branch>'),
      // Set when the repository is a collection: the app's folder name under .mos/.
      package: z.string().regex(/^[a-z0-9]+(-[a-z0-9]+)*$/).optional(),
      website: HTTPS_URL.optional(),
      demo: HTTPS_URL.optional()
    })
  })
}
