import { defineConfig } from '@playwright/test'

// E2E_PORT lets several checkouts (git worktrees) run their own dev server side by side.
const PORT = Number(process.env.E2E_PORT ?? 5173)

// End-to-end tests for the demo. They drive the real app in Chrome against a live
// Shopify store and whichever model PROVIDER in .env selects (Ollama or Claude).
export default defineConfig({
  testDir: './e2e',
  timeout: 180_000, // local models can take 20-60s per answer
  expect: { timeout: 150_000 },
  fullyParallel: false,
  workers: 1, // one conversation at a time; a local model can't serve several at once
  retries: 0,
  reporter: [['list'], ['html', { open: 'never', outputFolder: 'e2e-report' }]],
  use: {
    baseURL: `http://localhost:${PORT}`,
    channel: 'chrome', // uses your installed Google Chrome, no browser download
    viewport: { width: 1000, height: 800 },
    screenshot: 'on',
    trace: 'retain-on-failure',
  },
  webServer: {
    command: `npm run dev -- --port ${PORT} --strictPort`,
    url: `http://localhost:${PORT}`,
    reuseExistingServer: true,
    timeout: 60_000,
  },
})
