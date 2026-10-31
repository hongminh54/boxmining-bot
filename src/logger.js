import fs from 'node:fs'
import path from 'node:path'

const FLUSH_INTERVAL_MS = 300
const MAX_BUFFER_BYTES = 1 << 20

export class FileLogger {
  constructor (rootDir, { subdir = 'logs' } = {}) {
    this.dir = path.join(rootDir || process.cwd(), subdir)
    try {
      fs.mkdirSync(this.dir, { recursive: true })
    } catch {}
    this.latestPath = path.join(this.dir, 'latest.log')
    this.maxLatestBytes = 10 * 1024 * 1024
    this.pendingDaily = []
    this.pendingLatest = []
    this.pendingBytes = 0
    this.flushing = false
    this.closed = false
    this.timer = setInterval(() => this.flush(), FLUSH_INTERVAL_MS)
    if (this.timer.unref) this.timer.unref()
  }

  dayStamp () {
    const d = new Date()
    const y = d.getFullYear()
    const m = String(d.getMonth() + 1).padStart(2, '0')
    const day = String(d.getDate()).padStart(2, '0')
    return `${y}-${m}-${day}`
  }

  write (name, message, level = 'info') {
    if (this.closed) return
    const line = `[${new Date().toISOString()}] [${level}] [${name}] ${message}\n`
    this.pendingDaily.push({ path: path.join(this.dir, `${this.dayStamp()}.log`), line })
    this.pendingLatest.push(line)
    this.pendingBytes += Buffer.byteLength(line)
    if (this.pendingBytes >= MAX_BUFFER_BYTES) this.flush()
  }

  flush () {
    if (this.flushing || this.closed) return
    const daily = this.pendingDaily.splice(0)
    const latest = this.pendingLatest.splice(0)
    this.pendingBytes = 0
    if (!daily.length && !latest.length) return

    this.flushing = true
    const tasks = []
    if (daily.length) {
      const grouped = new Map()
      for (const { path: filePath, line } of daily) {
        let lines = grouped.get(filePath)
        if (!lines) {
          lines = []
          grouped.set(filePath, lines)
        }
        lines.push(line)
      }
      for (const [filePath, lines] of grouped) {
        tasks.push(fs.promises.appendFile(filePath, lines.join(''), 'utf8'))
      }
    }
    if (latest.length) {
      tasks.push(this.appendLatest(latest.join('')))
    }
    Promise.allSettled(tasks).finally(() => { this.flushing = false })
  }

  async appendLatest (text) {
    const info = await fs.promises.stat(this.latestPath).catch(() => null)
    if (info && info.size + Buffer.byteLength(text) > this.maxLatestBytes) {
      // Archive only: không xóa log cũ của người dùng.
      await fs.promises.rename(this.latestPath, path.join(this.dir, `latest-${Date.now()}.log`))
    }
    await fs.promises.appendFile(this.latestPath, text, 'utf8')
  }

  close () {
    if (this.closed) return
    this.closed = true
    clearInterval(this.timer)
    if (!this.pendingDaily.length && !this.pendingLatest.length) return
    const grouped = new Map()
    for (const { path: filePath, line } of this.pendingDaily) {
      let lines = grouped.get(filePath)
      if (!lines) {
        lines = []
        grouped.set(filePath, lines)
      }
      lines.push(line)
    }
    for (const [filePath, lines] of grouped) {
      try { fs.appendFileSync(filePath, lines.join(''), 'utf8') } catch {}
    }
    try { fs.appendFileSync(this.latestPath, this.pendingLatest.join(''), 'utf8') } catch {}
    this.pendingDaily = []
    this.pendingLatest = []
    this.pendingBytes = 0
  }
}
