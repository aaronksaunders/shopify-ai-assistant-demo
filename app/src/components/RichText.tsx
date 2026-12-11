// Minimal, safe markdown: paragraphs, bullet lists, **bold**, [links](url). No innerHTML.
import type { ReactNode } from 'react'

/** Turns `**bold**` and `[text](https://...)` into React nodes; everything else stays plain text. */
function inline(text: string): ReactNode[] {
  const out: ReactNode[] = []
  const re = /\*\*([^*]+)\*\*|\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g
  let last = 0
  let m: RegExpExecArray | null
  while ((m = re.exec(text))) {
    if (m.index > last) out.push(text.slice(last, m.index))
    if (m[1]) out.push(<strong key={m.index}>{m[1]}</strong>)
    else
      out.push(
        <a key={m.index} href={m[3]} target="_blank" rel="noreferrer">
          {m[2]}
        </a>,
      )
    last = re.lastIndex
  }
  if (last < text.length) out.push(text.slice(last))
  return out
}

/** Renders assistant text as paragraphs and bullet lists with bold and links, never via innerHTML. */
export function RichText({ text }: { text: string }) {
  // Split into runs of bullet lines and text lines, so "Key details:" followed by
  // "- item" lines renders as a paragraph plus a real list.
  const BULLET = /^\s*([-*•]|\d+\.)\s+/
  const runs: Array<{ list: boolean; lines: string[] }> = []
  for (const line of text.trim().split('\n')) {
    if (!line.trim()) {
      runs.push({ list: false, lines: [] }) // blank line = paragraph break
      continue
    }
    const list = BULLET.test(line)
    const last = runs.at(-1)
    if (last && last.list === list && last.lines.length > 0) last.lines.push(line)
    else runs.push({ list, lines: [line] })
  }
  return (
    <>
      {runs
        .filter((r) => r.lines.length > 0)
        .map((run, i) =>
          run.list ? (
            <ul key={i}>
              {run.lines.map((l, j) => (
                <li key={j}>{inline(l.replace(BULLET, ''))}</li>
              ))}
            </ul>
          ) : (
            <p key={i}>
              {run.lines.map((l, j) => (
                <span key={j}>
                  {j > 0 && <br />}
                  {inline(l.replace(/^#+\s*/, ''))}
                </span>
              ))}
            </p>
          ),
        )}
    </>
  )
}
