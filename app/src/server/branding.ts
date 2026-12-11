// Server-only: reads a store's own branding (logo and brand colour) from its homepage, so a
// store with no store file still opens looking like itself. Store files override it.
import { readTextCapped } from './limits'
import { safeFetch } from './safe-fetch'

/** Branding found on a store's homepage. Fields are absent when nothing usable was found. */
export interface Branding {
  /** Hex colour such as `#283455`. */
  brandColor?: string
  /** Absolute https URL of the logo, or of an enlarged favicon when there is no logo image. */
  logoUrl?: string
  /** True when `logoUrl` is the favicon (a square icon, not a wordmark), so the store name still needs showing. */
  logoIsIcon?: boolean
}

/** Milliseconds before the homepage request is abandoned; branding is optional, so keep it short. */
export const BRANDING_TIMEOUT_MS = 5_000
/** Most bytes read from a homepage. Real Shopify homepages measured 0.6–1.6 MB. */
export const MAX_HOMEPAGE_BYTES = 3 * 1024 * 1024

const toHex = (r: number, g: number, b: number) => `#${[r, g, b].map((n) => n.toString(16).padStart(2, '0')).join('')}`

/**
 * Parses a CSS colour as themes print it: `#rgb`, `#rrggbb`, `r,g,b`, `r g b`, `rgb(...)` or `rgba(...)`.
 * @returns Lower-case `#rrggbb`, or null for anything else (named colours, variables, out-of-range values).
 */
export function parseColor(value: string): string | null {
  const v = value.trim().toLowerCase()
  const hex = /^#([0-9a-f]{3}|[0-9a-f]{6})$/.exec(v)
  if (hex) {
    const h = hex[1].length === 3 ? [...hex[1]].map((c) => c + c).join('') : hex[1]
    return `#${h}`
  }
  // Dawn prints "225,40,39"; newer themes "0 171 132" or "rgb(0 171 132 / 1.0)".
  const inner = /^rgba?\((.*)\)$/.exec(v)?.[1] ?? v
  const parts = inner.split('/')[0].split(/[\s,]+/).filter(Boolean)
  if (parts.length < 3 || parts.length > 4) return null
  const rgb = parts.slice(0, 3).map(Number)
  if (rgb.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null
  // A 4th comma-separated part is rgba's alpha; it doesn't change the hue.
  return toHex(rgb[0], rgb[1], rgb[2])
}

/** WCAG relative luminance of a `#rrggbb` colour, 0 (black) to 1 (white). */
function luminance(hex: string): number {
  const [r, g, b] = [1, 3, 5].map((i) => {
    const c = parseInt(hex.slice(i, i + 2), 16) / 255
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4
  })
  return 0.2126 * r + 0.7152 * g + 0.0722 * b
}

/** HSL saturation of a `#rrggbb` colour, 0 (grey) to 1. */
function saturation(hex: string): number {
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255)
  const max = Math.max(r, g, b)
  const min = Math.min(r, g, b)
  const l = (max + min) / 2
  if (max === min) return 0
  return (max - min) / (1 - Math.abs(2 * l - 1))
}

const DARK_TEXT = '#111111'

/**
 * The text colour to put on a brand-coloured surface: white or near-black, whichever has more contrast.
 * @param hex A `#rrggbb` colour.
 */
export function contrastText(hex: string): string {
  const l = luminance(hex)
  const onWhite = 1.05 / (l + 0.05)
  const onDark = (l + 0.05) / (luminance(DARK_TEXT) + 0.05)
  return onWhite >= onDark ? '#ffffff' : DARK_TEXT
}

/**
 * True when a colour can carry buttons and the shopper's bubbles on a white page. Near-white
 * colours vanish against the page, so they are skipped.
 */
const usable = (hex: string) => luminance(hex) <= 0.6

/** A colour that reads as a brand colour rather than plain white, grey or black. */
const chromatic = (hex: string) => usable(hex) && saturation(hex) >= 0.25 && luminance(hex) >= 0.02

/** CSS custom properties that themes use for their main brand or button colour. */
const COLOR_VARS = /--color-(?:button|primary|accent|brand|base-accent-1)\s*:\s*([^;}"']{1,40})/gi

/** Decodes the few entities that appear in theme `src` attributes. */
const decode = (s: string) => s.replace(/&amp;/g, '&').replace(/&#x2F;|&#47;/g, '/').replace(/&quot;/g, '"')

/** Reads one attribute from a tag, with either quote style. */
function attr(tag: string, name: string): string | undefined {
  const m = new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, 'i').exec(tag)
  return m ? decode(m[1] ?? m[2] ?? '') : undefined
}

/** Makes a theme URL (`//host/...`, `/path` or absolute) absolute https, or undefined for any other scheme. */
function absoluteHttps(src: string, domain: string): string | undefined {
  const s = src.trim()
  let url: URL
  try {
    url = new URL(s.startsWith('//') ? `https:${s}` : s, `https://${domain}/`)
  } catch {
    return undefined
  }
  return url.protocol === 'https:' ? url.toString() : undefined
}

/** Asks Shopify's image CDN for a width that stays sharp in the header on high-density screens. */
function sized(url: string, width: number): string {
  const u = new URL(url)
  if (u.searchParams.has('width')) u.searchParams.set('width', String(width))
  return u.toString()
}

/**
 * Picks the header logo: an <img> whose alt is the store name, or whose class or file name says
 * "logo". Alt text that merely mentions "logo" (promo images) doesn't count. Earliest wins ties,
 * because the header comes first.
 */
function findLogo(html: string, domain: string, storeName: string): string | undefined {
  const name = storeName.trim().toLowerCase()
  let best: { score: number; url: string } | undefined
  for (const m of html.matchAll(/<img\b[^>]*>/gi)) {
    const tag = m[0]
    const src = attr(tag, 'src')
    if (!src) continue
    const file = src.split('?')[0].split('/').pop() ?? ''
    const alt = (attr(tag, 'alt') ?? '').trim().toLowerCase()
    // Press and partner logos ("As seen in…") name someone else.
    if (/\bpress\b|as seen/.test(alt)) continue
    let score = 0
    if (name && alt === name) score += 3
    if (/logo/i.test(attr(tag, 'class') ?? '')) score += 2
    if (/logo/i.test(file)) score += 2
    if (score === 0) continue
    const url = absoluteHttps(src, domain)
    if (url && (!best || score > best.score)) best = { score, url }
  }
  return best ? sized(best.url, 320) : undefined
}

/** The favicon, enlarged from the 16–32px size themes link to 96px. */
function findFavicon(html: string, domain: string): string | undefined {
  const tag = /<link\b[^>]*\brel\s*=\s*["'](?:shortcut )?icon["'][^>]*>/i.exec(html)?.[0]
  const href = tag && attr(tag, 'href')
  const url = href && absoluteHttps(href, domain)
  if (!url) return undefined
  const u = new URL(url)
  for (const k of ['width', 'height']) if (u.searchParams.has(k)) u.searchParams.set(k, '96')
  return u.toString()
}

/**
 * Picks the brand colour: the theme-color meta if it's usable, else the most common chromatic
 * button/primary colour among the theme's CSS variables. White and black buttons are common
 * defaults, so they don't count as a brand.
 */
function findColor(html: string): string | undefined {
  const meta = /<meta\b[^>]*\bname\s*=\s*["']theme-color["'][^>]*>/i.exec(html)?.[0]
  const themeColor = meta && parseColor(attr(meta, 'content') ?? '')
  if (themeColor && usable(themeColor)) return themeColor
  const counts = new Map<string, number>()
  for (const m of html.matchAll(COLOR_VARS)) {
    const c = parseColor(m[1])
    if (c && chromatic(c)) counts.set(c, (counts.get(c) ?? 0) + 1)
  }
  let best: string | undefined
  for (const [c, n] of counts) if (!best || n > (counts.get(best) ?? 0)) best = c
  return best
}

/**
 * Reads the logo and brand colour from a store's homepage HTML.
 * @param domain The store's domain, used to resolve relative URLs.
 * @param storeName The store's name from `/meta.json`, used to recognise the logo by its alt text.
 */
export function parseBranding(html: string, domain: string, storeName: string): Branding {
  const out: Branding = {}
  const brandColor = findColor(html)
  if (brandColor) out.brandColor = brandColor
  const logo = findLogo(html, domain, storeName)
  const favicon = logo ? undefined : findFavicon(html, domain)
  if (logo) out.logoUrl = logo
  else if (favicon) Object.assign(out, { logoUrl: favicon, logoIsIcon: true })
  return out
}

/**
 * Fetches the store's homepage and reads its branding. Never throws: branding is a bonus, so
 * any failure (timeout, oversized page, odd HTML) returns `{}` and the defaults apply.
 * @param fetchImpl Replaces `safeFetch`; for tests.
 */
export async function getBranding(domain: string, storeName: string, fetchImpl: typeof fetch = safeFetch): Promise<Branding> {
  try {
    // safeFetch: public addresses only, every redirect hop re-checked (see safe-fetch.ts).
    const res = await fetchImpl(`https://${domain}/`, {
      signal: AbortSignal.timeout(BRANDING_TIMEOUT_MS),
      headers: { Accept: 'text/html', 'User-Agent': 'storefront-assistant-demo/1.0' },
    })
    if (!res.ok) {
      await res.body?.cancel().catch(() => {})
      return {}
    }
    return parseBranding(await readTextCapped(res.body, MAX_HOMEPAGE_BYTES), domain, storeName)
  } catch {
    return {}
  }
}
