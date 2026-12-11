import { createApp } from './app'
import { readConfig } from './config'

const { port } = readConfig(process.env)
createApp({ env: process.env }).listen(port, (error?: Error) => {
  if (error) throw error
  console.log(`Assistant server on http://localhost:${port}`)
})
