// Probes the public data each ranked UI component needs, per store (one JSON line each):
//   npx tsx scripts/probe-components.mts your-store.myshopify.com
import { listCategories } from '../src/server/shopify.ts'
import { safeFetch } from '../src/server/safe-fetch.ts'

type V = { id: number; price: string; compare_at_price: string | null; available: boolean; featured_image: { src: string } | null; option1: string | null }
type P = { id: number; title: string; handle: string; options: Array<{ name: string; values: string[] }>; variants: V[]; images: unknown[] }

async function json<T>(url: string): Promise<T> {
  const res = await safeFetch(url, { headers: { Accept: 'application/json', 'User-Agent': 'storefront-assistant-demo/1.0' }, signal: AbortSignal.timeout(15_000) })
  if (!res.ok) throw new Error(String(res.status))
  return (await res.json()) as T
}

for (const domain of process.argv.slice(2)) {
  const out: Record<string, unknown> = { domain }
  try {
    const { products } = await json<{ products: P[] }>(`https://${domain}/products.json?limit=250`)
    out.products = products.length
    const real = (o: P['options']) => o.filter((x) => !(x.name === 'Title' && x.values.length === 1))
    const withOptions = products.filter((p) => real(p.options).length > 0)
    out.pctWithOptions = Math.round((100 * withOptions.length) / products.length)
    out.pctWithSize = Math.round((100 * products.filter((p) => p.options.some((o) => /size|fit|length|width/i.test(o.name))).length) / products.length)
    out.pctWithColorOption = Math.round((100 * products.filter((p) => p.options.some((o) => /colou?r|shade|finish/i.test(o.name))).length) / products.length)
    const multi = products.filter((p) => p.variants.length > 1)
    out.pctMultiVariantWithVariantPhotos = multi.length
      ? Math.round((100 * multi.filter((p) => p.variants.filter((v) => v.featured_image).length > 1).length) / multi.length)
      : null
    out.onSale = products.filter((p) => p.variants.some((v) => v.compare_at_price && Number(v.compare_at_price) > Number(v.price))).length
    const prices = products.flatMap((p) => p.variants.map((v) => Number(v.price))).filter((n) => n > 0).sort((a, b) => a - b)
    out.priceRange = prices.length ? `${prices[0]}–${prices.at(-1)}` : null
    // Recommendations: try the first 3 products that have stock.
    const sample = products.filter((p) => p.variants.some((v) => v.available)).slice(0, 3)
    const recCounts: number[] = []
    for (const p of sample) {
      try {
        const r = await json<{ products: unknown[] }>(`https://${domain}/recommendations/products.json?product_id=${p.id}&limit=4`)
        recCounts.push(r.products.length)
      } catch (e) {
        recCounts.push(-1)
      }
    }
    out.recommendations = recCounts.join(',')
  } catch (e) {
    out.error = (e as Error).message
  }
  try {
    out.categories = (await listCategories(domain)).length
  } catch (e) {
    out.categories = `error: ${(e as Error).message}`
  }
  console.log(JSON.stringify(out))
}
