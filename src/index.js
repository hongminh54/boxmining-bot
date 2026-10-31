import { fileURLToPath } from 'node:url'
import path from 'node:path'
import { loadManagerFromRoot } from './botManager.js'
import { installProcessGuard } from './processGuard.js'

installProcessGuard()

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const rootDir = path.join(__dirname, '..')
const manager = loadManagerFromRoot(rootDir)

const maxBots = manager.maxBots
const requestedCount = Number.parseInt(process.env.BOT_COUNT ?? String(maxBots), 10)
const botCount = Math.max(1, Math.min(requestedCount, maxBots))
const startIndex = Math.max(1, Math.min(Number.parseInt(process.env.BOT_START_INDEX ?? '1', 10), maxBots))
const endIndex = Math.min(startIndex + botCount - 1, maxBots)

console.log(`Starting bot index ${startIndex}..${endIndex} of ${maxBots}. Set BOT_COUNT=1..${maxBots} and BOT_START_INDEX=1..${maxBots} to change.`)

await manager.startRange(startIndex, endIndex - startIndex + 1)

process.on('SIGINT', async () => {
  console.log('\nStopping bots...')
  await manager.shutdown()
  process.exit(0)
})

process.on('SIGTERM', async () => {
  console.log('\nStopping bots...')
  await manager.shutdown()
  process.exit(0)
})
