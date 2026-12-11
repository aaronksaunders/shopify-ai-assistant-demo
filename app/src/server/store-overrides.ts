// Optional per-store overrides. Drop a JSON file in /stores named after the
// store domain (e.g. stores/example.com.json). Every field is optional; with no
// file at all the demo still works from the store's own data.
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod'

/** Shape of a `stores/{domain}.json` file. Every field is optional. */
export const storeOverridesSchema = z.object({
  assistantName: z.string().optional(),
  /** Hex color such as `#1f6f5c`. */
  brandColor: z.string().regex(/^#([0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/, 'must be a hex color like #1f6f5c').optional(),
  logoUrl: z.url({ protocol: /^https$/ }).optional(),
  greeting: z.string().optional(),
  suggestions: z.array(z.string().min(1)).min(1).max(6).optional(),
  /** Extra facts or tone notes added to the system prompt. */
  notes: z.string().optional(),
})
export type StoreOverrides = z.infer<typeof storeOverridesSchema>

/**
 * Used when neither the store file nor the store's own homepage (see branding.ts) provides a
 * field. Any store can be demoed, so nothing here may assume a niche.
 */
export const DEFAULTS: Required<Omit<StoreOverrides, 'logoUrl' | 'notes'>> = {
  assistantName: 'Shopping Assistant',
  // Neutral charcoal: sits with any logo, unlike a hue picked for one brand.
  brandColor: '#222222',
  greeting: "Hi! I can help you find the right product, check sizing, or answer questions about shipping and returns.",
  // Questions that fit any store; the page swaps in ones built from the catalog when it can.
  suggestions: ['What are your best sellers?', "What's on sale right now?", 'Help me find a gift', "What's your return policy?"],
}

/**
 * Parses and validates the contents of a store file.
 * @param file Name used in the error message.
 * @throws Error naming `file` if the text isn't valid JSON or doesn't match the schema.
 */
export function parseStoreOverrides(file: string, raw: string): StoreOverrides {
  let json: unknown
  try {
    json = JSON.parse(raw)
  } catch (err) {
    throw new Error(`Invalid JSON in ${file}: ${(err as Error).message}`)
  }
  const result = storeOverridesSchema.safeParse(json)
  if (!result.success) {
    const issues = result.error.issues.map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`).join('; ')
    throw new Error(`Invalid store file ${file}: ${issues}`)
  }
  return result.data
}

/**
 * Loads the optional override file for a store (tries the domain, then without `www.`).
 * @param dir Directory holding the store files; defaults to `stores/` in the working directory.
 * @returns The validated overrides, or `{}` when no file exists.
 * @throws Error naming the file if one exists but is unreadable, invalid JSON, or fails validation.
 */
export async function loadStoreOverrides(domain: string, dir = join(process.cwd(), 'stores')): Promise<StoreOverrides> {
  const candidates = [domain, domain.replace(/^www\./, '')]
  for (const name of candidates) {
    const file = join(dir, `${name}.json`)
    let raw: string
    try {
      raw = await readFile(file, 'utf8')
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') continue // no override file
      throw new Error(`Could not read ${file}: ${(err as Error).message}`)
    }
    return parseStoreOverrides(file, raw)
  }
  return {}
}
