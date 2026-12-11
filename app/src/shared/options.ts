// Pure helpers for the variant picker card, shared by the server (initial selection) and the browser (clicks).
import type { OptionsCard } from './tools'

type Variant = OptionsCard['variants'][number]

/** The variant whose option values equal `selected`, or undefined if that combination doesn't exist. */
export function findVariant(card: Pick<OptionsCard, 'variants'>, selected: string[]): Variant | undefined {
  return card.variants.find((v) => v.options.length === selected.length && v.options.every((o, i) => o === selected[i]))
}

/**
 * State of one button: `ok` can be chosen, `soldout` can't be bought, `missing` isn't offered with
 * the other current choices (clicking it moves them, see `selectValue`).
 * Later options are judged against the current choices, so an out-of-stock size is disabled for the
 * selected colour. The first option (usually colour) is judged across all variants, so a colour
 * that is out of stock in just the selected size stays clickable and the size moves instead.
 */
export function optionState(
  card: Pick<OptionsCard, 'variants'>,
  selected: string[],
  optionIndex: number,
  value: string,
): 'ok' | 'soldout' | 'missing' {
  const withValue = card.variants.filter((v) => v.options[optionIndex] === value)
  if (optionIndex === 0 && selected.length > 1) return withValue.some((v) => v.available) ? 'ok' : 'soldout'
  const exact = findVariant(card, selected.map((s, i) => (i === optionIndex ? value : s)))
  if (exact) return exact.available ? 'ok' : 'soldout'
  return withValue.some((v) => v.available) ? 'missing' : 'soldout'
}

/**
 * Selection after the shopper clicks `value` on option `optionIndex`. Keeps the other choices when
 * that exact variant is in stock; otherwise moves them to the in-stock variant with this value
 * that shares the most of them.
 */
export function selectValue(card: Pick<OptionsCard, 'variants'>, selected: string[], optionIndex: number, value: string): string[] {
  const next = selected.map((s, i) => (i === optionIndex ? value : s))
  const exact = findVariant(card, next)
  if (exact?.available) return next
  const withValue = card.variants.filter((v) => v.options[optionIndex] === value)
  const shared = (v: Variant) => v.options.filter((o, i) => o === next[i]).length
  const best = [...withValue.filter((v) => v.available)].sort((a, b) => shared(b) - shared(a))[0] ?? exact ?? withValue[0]
  return best ? [...best.options] : selected
}

/**
 * Initial selection: the first in-stock variant that has `wanted` (case-insensitive, whole value)
 * if given, else the first in-stock variant, else the first variant.
 */
export function initialSelection(variants: Variant[], wanted?: string): string[] {
  const w = wanted?.trim().toLowerCase()
  const has = (v: Variant) => !w || v.options.some((o) => o.toLowerCase() === w)
  const pick = variants.find((v) => has(v) && v.available) ?? variants.find(has) ?? variants.find((v) => v.available) ?? variants[0]
  return pick ? [...pick.options] : []
}
