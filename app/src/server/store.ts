// Server-only: store info, the store's own branding and store overrides, merged and cached.
import { getStoreInfo, type StoreInfo } from './shopify'
import { getShopInfo, storefrontConfigFor } from './storefront'
import { DEFAULTS, loadStoreOverrides, type StoreOverrides } from './store-overrides'
import { contrastText, getBranding, type Branding } from './branding'
import { TtlCache } from './limits'

/** Everything the page and the chat route need to know about one store. */
export type StoreConfig = StoreInfo &
  typeof DEFAULTS &
  StoreOverrides & {
    /** Text colour that stays readable on `brandColor` (white or near-black). */
    brandText: string
    /** True when `logoUrl` is a square icon rather than a wordmark, so the header shows the store name beside it. */
    logoIsIcon: boolean
    /** True when the suggestion chips are the generic defaults, so the page may swap in ones built from the catalog. */
    autoSuggestions: boolean
  }

/** Options for `getStoreConfig`. */
export interface StoreConfigOptions {
  /** Where the Storefront settings are read from. Default `process.env`. */
  env?: Record<string, string | undefined>
  /** Used for every store request instead of `safeFetch`; for tests. */
  fetch?: typeof fetch
}

// Bounded and expiring: any visitor can add a domain, and a store's name or theme can change.
const cache = new TtlCache<{ info: StoreInfo; branding: Branding }>(500, 60 * 60 * 1000)

/**
 * Layers a store's config: defaults, then the store's own branding, then the store file.
 * The greeting names the store unless the store file has its own.
 */
export function mergeConfig(info: StoreInfo, branding: Branding, overrides: StoreOverrides): StoreConfig {
  const merged = {
    ...info,
    ...DEFAULTS,
    greeting: `Hi! I'm the ${info.name} shopping assistant. I can help you find the right product, pick a size or colour, or answer questions about shipping and returns.`,
    ...branding,
    ...overrides,
  }
  return {
    ...merged,
    // A store file's logo replaces the store's favicon, so it is a full logo.
    logoIsIcon: overrides.logoUrl ? false : Boolean(branding.logoIsIcon),
    brandText: contrastText(merged.brandColor),
    autoSuggestions: !overrides.suggestions,
  }
}

/**
 * Store info and branding (cached per process for an hour, at most 500 stores) merged with defaults
 * and the store file's overrides. The result is sent to the browser, so it must never hold a token.
 * @throws Error if the store can't be read or its store file is invalid. Branding never throws.
 */
export async function getStoreConfig(domain: string, options: StoreConfigOptions = {}): Promise<StoreConfig> {
  let entry = cache.get(domain)
  if (!entry) {
    // With a token for this store, `shop` answers even when the store is password-protected.
    const storefront = storefrontConfigFor(domain, options.env, { fetch: options.fetch })
    const info = storefront ? await getShopInfo(storefront) : await getStoreInfo(domain, options.fetch)
    entry = { info, branding: await getBranding(domain, info.name, options.fetch) }
    cache.set(domain, entry)
  }
  const overrides = await loadStoreOverrides(domain)
  return mergeConfig(entry.info, entry.branding, overrides)
}
