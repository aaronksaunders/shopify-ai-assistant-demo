import { createFileRoute } from '@tanstack/react-router'
import { loadStore } from '../server/store.functions'
import { Landing, StoreDemo } from '../components/Demo'

/** `/` route: reads `?store=`, loads that store's config in the loader and picks the landing or demo view. */
export const Route = createFileRoute('/')({
  validateSearch: (search: Record<string, unknown>): { store?: string } => ({
    store: typeof search.store === 'string' && search.store ? search.store : undefined,
  }),
  loaderDeps: ({ search }) => ({ store: search.store }),
  loader: ({ deps }) => (deps.store ? loadStore({ data: { store: deps.store } }) : null),
  head: ({ loaderData }) => ({
    meta:
      loaderData && 'config' in loaderData
        ? [{ title: `${loaderData.config.assistantName} · ${loaderData.config.name}` }]
        : [],
  }),
  component: Home,
})

/** Chooses between the landing page, a load error, and the store demo. */
function Home() {
  const result = Route.useLoaderData()
  if (!result) return <Landing />
  if ('error' in result) return <Landing error={result.error} />
  // key: a new store gets a fresh chat thread and cart
  return <StoreDemo key={result.config.domain} config={result.config} />
}
