import { createRouter } from '@tanstack/react-router'
import { routeTree } from './routeTree.gen'

/** Shown for any unknown URL instead of TanStack Router's bare "Not Found". */
function NotFound() {
  return (
    <div className="landing">
      <h1>Page not found</h1>
      <p>
        <a href="/">Open the demo</a> and paste a Shopify store's domain.
      </p>
    </div>
  )
}

/** Builds the app router (TanStack Start calls this once per request on the server and once in the browser). */
export function getRouter() {
  return createRouter({ routeTree, scrollRestoration: true, defaultNotFoundComponent: NotFound })
}
