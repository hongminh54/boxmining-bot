const COLORS = {
  info: 0x38bdf8,
  ok: 0x22c55e,
  warn: 0xf59e0b,
  error: 0xef4444,
  chat: 0x8b5cf6
}

const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms))

// Log info nào đáng báo ở notifyLevel=important (ngoài warn/error)
const IMPORTANT_PATTERNS = [
  'spawned', 'flow complete', 'daily', 'reconnect',
  'kicked', 'ended', 'fallback', 'mining', 'velocity'
]

function levelOf (entry) {
  if (entry.level === 'error') return 'error'
  if (entry.level === 'warn') return 'warn'
  return 'info'
}

function isImportantInfo (entry) {
  const text = `${entry.name} ${entry.message}`.toLowerCase()
  return IMPORTANT_PATTERNS.some(p => text.includes(p))
}

export class DiscordNotifier {
  constructor (manager) {
    this.manager = manager
    this.queue = []
    this.sending = false
    this.cooldowns = new Map()
    this.chatBuffers = new Map()
    this.attached = false
    this.onLog = (entry) => {
      try { this.handleLog(entry) } catch {}
    }
    this.onChat = (evt) => {
      try { this.handleChat(evt) } catch {}
    }
  }

  get cfg () {
    return this.manager.discordConfig()
  }

  get webhookUrl () {
    const url = this.cfg.webhookUrl
    if (!url || url === '***') return ''
    return url
  }

  get enabled () {
    return this.cfg.enabled === true && !!this.webhookUrl
  }

  attach () {
    if (this.attached) return
    this.attached = true
    this.manager.on('log', this.onLog)
    this.manager.on('chat', this.onChat)
    // Trường hợp queue còn sót khi re-attach
    void this.pump()
  }

  detach () {
    if (!this.attached) return
    this.attached = false
    try { this.manager.removeListener('log', this.onLog) } catch {}
    try { this.manager.removeListener('chat', this.onChat) } catch {}
    for (const buf of this.chatBuffers.values()) {
      try { clearTimeout(buf.timer) } catch {}
    }
    this.chatBuffers.clear()
    this.queue = []
  }

  cooled (key, ms) {
    const now = Date.now()
    const last = this.cooldowns.get(key) ?? 0
    if (now - last < ms) return false
    this.cooldowns.set(key, now)
    return true
  }

  passesLevel (level, entry) {
    const want = this.cfg.notifyLevel || 'all'
    if (want === 'all') return true
    if (want === 'error') return level === 'error'
    // important: error + warn + info đáng chú ý
    if (level !== 'info') return true
    return isImportantInfo(entry)
  }

  handleLog (entry) {
    if (!this.enabled) return
    if (!entry || !entry.message) return
    // Không forward log của chính discord để tránh loop
    if (String(entry.message).includes('discord')) return
    const level = levelOf(entry)
    if (!this.passesLevel(level, entry)) return
    // Cooldown cho warning lặp (drift/pitch/cooldown-skip): 5 phút/bot+loại
    if (level === 'warn') {
      const key = `warn:${entry.name}:${String(entry.message).slice(0, 40)}`
      if (!this.cooled(key, 5 * 60 * 1000)) return
    }
    // Reconnect attempt spam: chỉ báo lần 1 và mỗi lần thứ 5
    if (String(entry.message).startsWith('reconnecting attempt')) {
      const m = /attempt (\d+)/.exec(entry.message)
      const n = m ? Number(m[1]) : 1
      if (n !== 1 && n % 5 !== 0) return
    }
    const color = level === 'error' ? COLORS.error : level === 'warn' ? COLORS.warn : COLORS.info
    this.enqueue({
      title: level === 'error' ? '⛔ Lỗi bot' : level === 'warn' ? '⚠️ Cảnh báo' : 'ℹ️ Bot',
      description: `**${entry.name}**: ${entry.message}`.slice(0, 4000),
      color,
      footer: entry.name,
      mention: level === 'error' && /kick|ban|abort/i.test(entry.message)
    })
  }

  handleChat (evt) {
    if (!this.enabled) return
    if (!this.cfg.notifyChat) return
    if (!evt || evt.dir !== 'in' || !evt.text) return
    // Gom chat mỗi bot theo cửa sổ 5s thành 1 embed
    let buf = this.chatBuffers.get(evt.index)
    if (!buf) {
      buf = { username: evt.username, lines: [], timer: null }
      this.chatBuffers.set(evt.index, buf)
    }
    buf.username = evt.username
    buf.lines.push(evt.text)
    if (buf.lines.length > 10) buf.lines.splice(0, buf.lines.length - 10)
    if (!buf.timer) buf.timer = setTimeout(() => this.flushChat(evt.index), 5000)
    if (buf.timer.unref) buf.timer.unref()
  }

  flushChat (index) {
    const buf = this.chatBuffers.get(index)
    if (!buf) return
    this.chatBuffers.delete(index)
    if (!buf.lines.length || !this.enabled) return
    this.enqueue({
      title: `💬 Chat — ${buf.username}`,
      description: buf.lines.map(t => `• ${t}`.slice(0, 300)).join('\n').slice(0, 4000),
      color: COLORS.chat,
      footer: buf.username
    })
  }

  enqueue ({ title, description, color, footer, mention }) {
    let content = ''
    if (mention && this.cfg.mentionOnKick) {
      const id = String(this.cfg.mentionOnKick).trim()
      content = id.startsWith('<@') ? id : `<@${id}>`
    }
    this.queue.push({
      content: content || undefined,
      embeds: [{
        title: String(title).slice(0, 256),
        description: String(description || '(trống)'),
        color,
        timestamp: new Date().toISOString(),
        footer: footer ? { text: String(footer).slice(0, 100) } : undefined
      }]
    })
    if (this.queue.length > 50) this.queue.splice(0, this.queue.length - 50)
    void this.pump()
  }

  async pump () {
    if (this.sending) return
    this.sending = true
    try {
      while (this.queue.length && this.enabled) {
        const payload = this.queue.shift()
        try {
          const res = await fetch(this.webhookUrl, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(payload),
            signal: AbortSignal.timeout(10000)
          })
          if (res.status === 429) {
            const info = await res.json().catch(() => ({}))
            await sleep(Math.min(60000, Math.max(1000, Number(info.retry_after || 2) * 1000)))
            if (this.attached && this.enabled && (payload.retries ?? 0) < 3) {
              payload.retries = (payload.retries ?? 0) + 1
              this.queue.unshift(payload)
            }
          }
          if (!res.ok) console.warn(`[discord] webhook failed: ${res.status}`)
        } catch (err) {
          // Không dùng manager.log ở đây để tránh loop
          console.warn(`[discord] webhook error: ${err.message}`)
        }
        // Discord giới hạn ~30 req/phút
        await sleep(2100)
      }
    } finally {
      this.sending = false
    }
  }

  async sendTest () {
    if (!this.enabled) throw new Error('Discord chưa bật hoặc thiếu webhookUrl')
    this.enqueue({
      title: '✅ Test webhook',
      description: `BoxMining bot đã kết nối Discord lúc ${new Date().toLocaleString('vi-VN')}`,
      color: COLORS.ok,
      footer: 'boxmining-bot'
    })
    return { ok: true }
  }
}
