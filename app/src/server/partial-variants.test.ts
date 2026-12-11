// npm run test:unit
// UCP returns only some of a product's variants: up to 10 per search hit and one per looked-up
// product. Cards and the comparison table must not claim more than that shows. No network.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { describe, it } from 'node:test'
import { comparisonOutput } from '../shared/tools'
import { toProductSummary, type CatalogProduct } from './catalog'
import { compareProducts } from './compare'
import { TtlCache } from './limits'
import { UcpCooldown } from './ucp'
import { createUcpCatalog, mapUcpProduct } from './ucp-catalog'

const HARNESS = { productId: 9000000000001, handle: 'cushioned-dog-harness' }
const STEP_IN = { productId: 9000000000022, handle: 'step-in-dog-harness' }

const payload = (name: string): any =>
  JSON.parse(readFileSync(new URL(`./fixtures/ucp/${name}.json`, import.meta.url), 'utf8')).result.structuredContent
/** A made-up pawpine search hit, free to edit. */
const hit = (handle: string): any => payload('pawpine-search_catalog-harness').products.find((p: any) => p.handle === handle)

/** `raw` with every variant it lists sold out. */
const allSoldOut = (raw: any) => ({ ...raw, variants: raw.variants.map((v: any) => ({ ...v, availability: { available: false } })) })
/** `raw` as lookup_catalog returns it: one variant (an in-stock one). */
const oneVariant = (raw: any) => ({ ...raw, variants: [raw.variants.find((v: any) => v.availability.available)] })
/** The recorded single-variant snowboard. */
const board = (): any => payload('test-store-sample-get_product-by-id').product

/** A UCP catalog whose search and lookup answer with `products`. */
function ucp(products: any[]) {
  const fetchImpl = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    const { catalog } = JSON.parse(String(init?.body)).params.arguments
    const found = catalog.ids ? products.filter((p) => catalog.ids.includes(p.id)) : products
    return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { structuredContent: { products: found } } }))
  }) as typeof fetch
  return createUcpCatalog('pawpine.example.com', {
    fetch: fetchImpl,
    cache: new TtlCache<unknown>(10, 60_000),
    cooldown: new UcpCooldown(),
  })
}

describe('a search card built from some of the variants', () => {
  it('is not marked sold out when only the listed variants are', async () => {
    const [card] = await ucp([allSoldOut(hit(HARNESS.handle))]).search('harness', 1)
    assert.equal(card.available, true)
  })

  it('is marked sold out when the whole variant list is sold out', async () => {
    const [card] = await ucp([allSoldOut(board())]).search('snowboard', 1)
    assert.equal(card.available, false)
  })

  it('follows the same rule for any source', () => {
    const product: CatalogProduct = mapUcpProduct('pawpine.example.com', allSoldOut(hit(HARNESS.handle)), { selected: [], complete: false })
    assert.equal(toProductSummary(product).available, true)
    assert.equal(toProductSummary({ ...product, variantsComplete: true }).available, false)
  })
})

describe('a comparison built from one variant per product', () => {
  const compare = async (first: any, second: any = oneVariant(hit(STEP_IN.handle))) =>
    comparisonOutput.parse(await compareProducts(ucp([first, second]), { products: [HARNESS, STEP_IN] }))
  const stock = (out: Awaited<ReturnType<typeof compare>>) => out.rows.find((r) => r.key === 'stock')!.cells

  it("takes the price range from the product, not from the one variant", async () => {
    const raw = oneVariant(hit(HARNESS.handle))
    raw.price_range.max.amount = 5200
    raw.variants[0].price.amount = 5200
    const [column] = (await compare(raw)).products
    assert.equal(column.price, '38.40')
    assert.equal(column.priceVaries, true)
  })

  it('lists every option value', async () => {
    const out = await compare(oneVariant(hit(HARNESS.handle)))
    assert.equal(out.rows.find((r) => r.key === 'option-color')?.cells[0].values.length, 9)
    assert.equal(out.rows.find((r) => r.key === 'option-harness size')?.cells[0].values.length, 4)
  })

  it('says in stock when the one variant is', async () => {
    const out = await compare(oneVariant(hit(HARNESS.handle)))
    assert.equal(out.products[0].available, true)
    assert.deepEqual(stock(out)[0], { values: ['In stock'], tone: 'good' })
  })

  it('does not call a product sold out because the one variant is', async () => {
    const out = await compare(allSoldOut(oneVariant(hit(HARNESS.handle))))
    assert.equal(out.products[0].available, true)
    const [cell, other] = stock(out)
    assert.deepEqual(cell.values, ['Check options'])
    assert.ok(cell.tone !== 'good' && cell.tone !== 'bad', `tone ${cell.tone}`)
    assert.deepEqual(other.values, ['In stock'])
  })

  it('says sold out when the one variant is the only one there is', async () => {
    const out = await compareProducts(ucp([allSoldOut(board()), oneVariant(hit(STEP_IN.handle))]), {
      products: [{ productId: 8206745534599, handle: 'the-hidden-snowboard' }, STEP_IN],
    })
    assert.equal(out.products[0].available, false)
    assert.deepEqual(out.rows.find((r) => r.key === 'stock')?.cells[0], { values: ['Sold out'], tone: 'bad' })
  })
})
