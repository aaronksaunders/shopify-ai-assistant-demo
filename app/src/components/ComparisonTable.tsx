import type { ComparisonOutput } from '../shared/tools'

/** Most option values listed in one cell before "+N more". */
const MAX_VALUES = 10

/** Formats a price string in the store's currency; returns it unchanged if it isn't numeric. */
function price(amount: string, currency: string) {
  const n = Number(amount)
  if (Number.isNaN(n)) return amount
  return new Intl.NumberFormat(undefined, { style: 'currency', currency }).format(n)
}

/**
 * Side-by-side comparison of 2-4 products: one column each with photo, title, price, rows for
 * options and stock, a "Best for" row, and the assistant's pick highlighted. Scrolls sideways
 * on narrow screens. Layout and data come from the tool output, not the model.
 */
export function ComparisonTable({ data, currency }: { data: ComparisonOutput; currency: string }) {
  const { products, rows, recommended, bestFor } = data
  const hasBestFor = products.some((p) => bestFor[p.handle])
  const cols = { '--cols': products.length } as React.CSSProperties
  return (
    <div className="compare" data-compare-count={products.length} style={cols}>
      <table>
        <thead>
          <tr>
            <th scope="col" className="row-label" />
            {products.map((p) => (
              <th scope="col" key={p.handle} className={p.handle === recommended ? 'pick' : undefined} data-handle={p.handle}>
                {p.handle === recommended && <span className="pick-badge">Our pick</span>}
                <a className="c-product" href={p.url} target="_blank" rel="noreferrer">
                  {p.image && <img src={`${p.image}${p.image.includes('?') ? '&' : '?'}width=300`} alt="" loading="lazy" />}
                  <span className="p-title">{p.title}</span>
                </a>
                <span className="p-price" data-price={p.price}>
                  {p.priceVaries && <small>From</small>}
                  {price(p.price, currency)}
                  {p.compareAtPrice && <s>{price(p.compareAtPrice, currency)}</s>}
                </span>
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <tr key={row.key}>
              <th scope="row" className="row-label">
                {row.label}
              </th>
              {row.cells.map((cell, i) => (
                <td key={products[i].handle} className={products[i].handle === recommended ? 'pick' : undefined}>
                  {cell.values.length === 0 ? (
                    <span className="c-none">—</span>
                  ) : row.key === 'stock' || row.key === 'type' ? (
                    <span className={`c-text ${cell.tone ?? ''}`}>{cell.values[0]}</span>
                  ) : (
                    <ul className="c-values">
                      {cell.values.slice(0, MAX_VALUES).map((v) => (
                        <li key={v}>{v}</li>
                      ))}
                      {cell.values.length > MAX_VALUES && <li className="more">+{cell.values.length - MAX_VALUES} more</li>}
                    </ul>
                  )}
                </td>
              ))}
            </tr>
          ))}
          {hasBestFor && (
            <tr className="best-for">
              <th scope="row" className="row-label">
                Best for
              </th>
              {products.map((p) => (
                <td key={p.handle} className={p.handle === recommended ? 'pick' : undefined}>
                  {bestFor[p.handle] ?? <span className="c-none">—</span>}
                </td>
              ))}
            </tr>
          )}
          <tr className="c-links">
            <th scope="row" className="row-label" />
            {products.map((p) => (
              <td key={p.handle} className={p.handle === recommended ? 'pick' : undefined}>
                <a href={p.url} target="_blank" rel="noreferrer">
                  View product
                </a>
              </td>
            ))}
          </tr>
        </tbody>
      </table>
    </div>
  )
}
