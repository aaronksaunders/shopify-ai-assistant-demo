// Removes the parts of an assistant reply that only repeat the product cards it already shows.
// Small models often list every product again under the cards; the cards already say it.

const BULLET = /^\s*([-*•]|\d+\.)\s+/

/** Lowercase letters and digits only, so "Dark Roast Single-Serve Pods" ≈ "dark roast single serve pods". */
const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '')

/** The product name a bullet starts with: "**Dark Roast** - Bold…" → "Dark Roast". */
export function bulletName(line: string): string {
  const body = line
    .replace(BULLET, '')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1') // [text](url) → text
    .replace(/\*\*/g, '')
  return body.split(/\s[-–—]\s|:\s|:$|\s\(/)[0].trim()
}

/** Lowercase words, so word order and filler words in between don't matter. */
const words = (s: string) => s.toLowerCase().match(/[a-z0-9]+/g) ?? []

/**
 * True if `name` refers to one of `titles`: either contains the other (ignoring case and
 * punctuation), or every word of a 2+ word name is in the title ("Waterproof Leash" →
 * "Waterproof Dog Leash").
 */
export function namesShownProduct(name: string, titles: string[]): boolean {
  const n = norm(name)
  if (n.length < 4) return false
  const nameWords = words(name)
  return titles.some((t) => {
    const nt = norm(t)
    if (nt.length >= 4 && (nt.includes(n) || n.includes(nt))) return true
    const titleWords = new Set(words(t))
    return nameWords.length >= 2 && nameWords.every((w) => titleWords.has(w))
  })
}

/** A line that is only a product name, like "**Cushioned Dog Harness**", "### Step-In Harness" or "Step-In Harness:". */
function headingName(line: string): string | null {
  const t = line.trim().replace(/^#+\s*/, '').replace(/\*\*/g, '').replace(/:$/, '').trim()
  if (!t || BULLET.test(line) || t.length > 80 || /[.!?]$/.test(t)) return null
  return t
}

/**
 * Drops bullet lines that name a product already shown as a card. When a list loses all its
 * items, its "Here are…:" lead-in keeps its sentence but ends with a period instead of a colon.
 * Text with no shown products, or bullets about anything else, is returned unchanged.
 */
export function stripRepeatedProducts(text: string, shownTitles: string[]): string {
  if (shownTitles.length === 0) return text
  const lines = text.split('\n')
  const out: string[] = []
  let dropped = false
  // Inside a "Product name" heading's section: its attribute bullets ("Price: …") go with it.
  let inProductSection = false
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    const heading = headingName(line)
    if (heading && namesShownProduct(heading, shownTitles)) {
      dropped = true
      inProductSection = true
      continue
    }
    if (inProductSection) {
      if (BULLET.test(line) || /^\s{2,}\S/.test(line)) continue
      inProductSection = false
    }
    if (BULLET.test(line) && namesShownProduct(bulletName(line), shownTitles)) {
      dropped = true
      continue
    }
    // A line that starts with a markdown image or link to a shown product: "![Harness](…) Harness - $36".
    const lead = line.match(/^\s*!?\[([^\]]+)\]\([^)]*\)/)
    if (lead && namesShownProduct(lead[1], shownTitles)) {
      dropped = true
      continue
    }
    // "…and more!" after a dropped list has nothing left to refer to.
    if (dropped && /^\s*(\.{3}|…)?\s*and (many )?more\b[.!]*\s*$/i.test(line)) continue
    // A continuation line of a dropped bullet (indented, not a new bullet) goes with it.
    if (dropped && out.length > 0 && /^\s{2,}\S/.test(line) && !BULLET.test(line) && BULLET.test(lines[i - 1] ?? '')) continue
    out.push(line)
  }
  if (!dropped) return text
  // Fix up lead-ins whose list is now empty: "Here are our best sellers:" → "Here are our best sellers."
  for (let i = 0; i < out.length; i++) {
    const next = out.slice(i + 1).find((l) => l.trim() !== '')
    if (out[i].trim().endsWith(':') && (next === undefined || !BULLET.test(next))) {
      out[i] = out[i].replace(/:\s*$/, '.')
    }
  }
  return out.join('\n').replace(/\n{3,}/g, '\n\n').trim()
}
