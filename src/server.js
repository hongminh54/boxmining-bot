import http from 'node:http'
import fs from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { loadManagerFromRoot } from './botManager.js'
import { installProcessGuard } from './processGuard.js'

installProcessGuard()

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const defaultRootDir = path.join(__dirname, '..')

const mimeTypes = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml'
}

export async function createDashboardServer ({ rootDir = defaultRootDir, configPath = path.join(rootDir, 'config.json'), publicDir = path.join(rootDir, 'public'), port = 3000 } = {}) {
  const manager = loadManagerFromRoot(rootDir, { configPath })
  const clients = new Set()
  let stateTimer = null

  function pushState () {
    if (stateTimer) return
    stateTimer = setTimeout(() => {
      stateTimer = null
      const payload = `data: ${JSON.stringify(manager.getState())}\n\n`
      for (const res of clients) {
        try { res.write(payload) } catch { clients.delete(res) }
      }
    }, 100)
  }

  manager.on('state', pushState)
  manager.on('log', pushState)

  function sendJson (res, status, body) {
    const payload = JSON.stringify(body)
    res.writeHead(status, {
      'content-type': 'application/json; charset=utf-8',
      'content-length': Buffer.byteLength(payload)
    })
    res.end(payload)
  }

  async function readBody (req) {
    const chunks = []
    let bytes = 0
    for await (const chunk of req) {
      bytes += chunk.length
      if (bytes > 1_000_000) throw new Error('Request body too large')
      chunks.push(chunk)
    }
    if (!chunks.length) return {}
    return JSON.parse(Buffer.concat(chunks).toString('utf8'))
  }

  async function serveStatic (req, res) {
    const url = new URL(req.url, `http://${req.headers.host}`)
    const safePath = url.pathname === '/' ? '/index.html' : decodeURIComponent(url.pathname)
    const target = path.normalize(path.join(publicDir, safePath))
    const publicRoot = path.normalize(publicDir + path.sep)
    if (target !== path.normalize(publicDir) && !target.startsWith(publicRoot)) {
      res.writeHead(403)
      res.end('Forbidden')
      return
    }
    try {
      const content = await fs.readFile(target)
      res.writeHead(200, { 'content-type': mimeTypes[path.extname(target)] ?? 'application/octet-stream' })
      res.end(content)
    } catch {
      res.writeHead(404)
      res.end('Not found')
    }
  }

  async function handleApi (req, res) {
    try {
      const url = new URL(req.url, `http://${req.headers.host}`)

      if (req.method === 'GET' && url.pathname === '/api/state') {
        sendJson(res, 200, manager.getState())
        return
      }

      if (req.method === 'GET' && url.pathname === '/api/events') {
        res.writeHead(200, {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-cache',
          connection: 'keep-alive'
        })
        clients.add(res)
        res.write(`data: ${JSON.stringify(manager.getState())}\n\n`)
        req.on('close', () => clients.delete(res))
        return
      }

      if (req.method === 'POST' && url.pathname === '/api/bot/start') {
        const body = await readBody(req)
        sendJson(res, 200, manager.startBot(body.index))
        return
      }

      if (req.method === 'POST' && url.pathname === '/api/bot/start-all') {
        sendJson(res, 200, await manager.startAll())
        return
      }

      if (req.method === 'POST' && url.pathname === '/api/bot/stop') {
        const body = await readBody(req)
        sendJson(res, 200, manager.stopBot(body.index))
        return
      }

      if (req.method === 'POST' && url.pathname === '/api/bot/stop-all') {
        sendJson(res, 200, manager.stopAll())
        return
      }

      if (req.method === 'POST' && url.pathname === '/api/bot/command') {
        const body = await readBody(req)
        sendJson(res, 200, await manager.sendCommand(body.index, body.command))
        return
      }

      if (req.method === 'POST' && url.pathname === '/api/bot/command-all') {
        const body = await readBody(req)
        sendJson(res, 200, await manager.sendCommandAll(body.command))
        return
      }

      if (req.method === 'POST' && url.pathname === '/api/bot/toggle-velocity') {
        const body = await readBody(req)
        sendJson(res, 200, manager.toggleVelocityAll(body.enabled))
        return
      }

      if (req.method === 'POST' && url.pathname === '/api/bot/restart-flow') {
        const body = await readBody(req)
        sendJson(res, 200, await manager.restartFlow(body.index))
        return
      }

      if (req.method === 'POST' && url.pathname === '/api/bot/recalibrate') {
        const body = await readBody(req)
        sendJson(res, 200, await manager.recalibrate(body.index))
        return
      }

      if (req.method === 'POST' && url.pathname === '/api/bot/daily') {
        const body = await readBody(req)
        sendJson(res, 200, await manager.startDaily(body.index))
        return
      }

      if (req.method === 'POST' && url.pathname === '/api/discord/test') {
        sendJson(res, 200, await manager.testDiscord())
        return
      }

      if (req.method === 'POST' && url.pathname === '/api/bot/chat-clear') {
        const body = await readBody(req)
        sendJson(res, 200, manager.clearChat(body.index))
        return
      }

      if (req.method === 'POST' && url.pathname === '/api/config') {
        const body = await readBody(req)
        sendJson(res, 200, manager.saveConfig(body))
        return
      }

      if (req.method === 'POST' && url.pathname === '/api/config/reload') {
        sendJson(res, 200, manager.reloadConfig())
        return
      }

      sendJson(res, 404, { error: 'Not found' })
    } catch (error) {
      sendJson(res, 400, { error: error.message })
    }
  }

  const server = http.createServer((req, res) => {
    if (req.url?.startsWith('/api/')) {
      handleApi(req, res)
      return
    }
    serveStatic(req, res)
  })

  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, '127.0.0.1', () => {
      server.removeListener('error', reject)
      const address = server.address()
      const actualPort = typeof address === 'object' && address ? address.port : port
      console.log(`Box Mining dashboard is running at http://127.0.0.1:${actualPort}`)
      resolve()
    })
  })

  return { server, manager, port: server.address().port }
}

if (process.env.BOXMINING_NO_AUTOSTART !== 'true') {
  const runtime = await createDashboardServer({ port: Number(process.env.PORT) || 3000 })

  async function shutdown () {
    console.log('\nStopping dashboard and bots...')
    await runtime.manager.shutdown()
    // SSE là kết nối dài hạn; đóng chúng để server.close có thể hoàn tất.
    runtime.server.closeAllConnections()
    runtime.server.close(() => process.exit(0))
  }

  process.on('SIGINT', shutdown)
  process.on('SIGTERM', shutdown)
}
