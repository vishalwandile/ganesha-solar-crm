import { createApp } from './app.js'
import { config, PLACEHOLDER_JWT_SECRETS } from './config.js'

const isLocalEnv = ['development', 'test'].includes(process.env.NODE_ENV)
if (!isLocalEnv && PLACEHOLDER_JWT_SECRETS.has(config.jwtSecret)) {
  console.error('Refusing to start: set JWT_SECRET to a long random value.')
  process.exit(1)
}

const app = createApp()

app.listen(config.port, () => {
  console.log(`Ganesha Solar CRM API listening on http://localhost:${config.port}`)
  if (!config.databaseUrl) {
    console.warn('WARNING: DATABASE_URL is not set. API routes that hit Postgres will fail.')
  }
})
