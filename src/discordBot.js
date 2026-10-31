import { Client, GatewayIntentBits, REST, Routes, SlashCommandBuilder } from 'discord.js'
import { redactSecrets } from './secrets.js'

const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms))

function buildCommands (maxBots) {
  const botOpt = (cmd) => cmd.addIntegerOption((o) => o
    .setName('bot')
    .setDescription('Bot số mấy (mặc định 1)')
    .setMinValue(1)
    .setMaxValue(Math.max(1, maxBots))
    .setRequired(false))
  return [
    botOpt(new SlashCommandBuilder().setName('status').setDescription('Xem trạng thái bot mining')),
    botOpt(new SlashCommandBuilder().setName('daily').setDescription('Nhận daily (chỉ khi đang automine)')),
    botOpt(new SlashCommandBuilder().setName('flow').setDescription('Chạy lại flow boxmining')),
    botOpt(new SlashCommandBuilder().setName('start').setDescription('Start bot')),
    botOpt(new SlashCommandBuilder().setName('stop').setDescription('Stop bot')),
    botOpt(new SlashCommandBuilder().setName('recalibrate').setDescription('Lấy vị trí hiện tại làm target')),
    botOpt(new SlashCommandBuilder()
      .setName('send')
      .setDescription('Gửi lệnh chat cho bot (vd /bal) và chờ kết quả')
      .addStringOption((o) => o.setName('lenh').setDescription('Lệnh, vd /bal').setRequired(true)))
  ].map((c) => c.toJSON())
}

export class DiscordControlBot {
  constructor (manager) {
    this.manager = manager
    this.client = null
    this.ready = false
  }

  get cfg () {
    return this.manager.discordConfig()
  }

  isAllowed (interaction) {
    const cfg = this.cfg
    const allowed = cfg.allowedUserIds ?? []
    if (interaction.channelId && cfg.channelId && interaction.channelId !== String(cfg.channelId)) {
      return { ok: false, reason: `Chỉ dùng trong channel đã cấu hình (<#${cfg.channelId}>)` }
    }
    if (!allowed.length) {
      return { ok: false, reason: 'Chưa cấu hình discord.allowedUserIds — từ chối để an toàn' }
    }
    if (!allowed.map(String).includes(String(interaction.user.id))) {
      return { ok: false, reason: 'Bạn không có quyền dùng bot này' }
    }
    return { ok: true }
  }

  botIndex (interaction) {
    const n = interaction.options.getInteger('bot') ?? 1
    return Math.max(1, Math.min(n, this.manager.maxBots))
  }

  botLine (b) {
    const pos = b.position ? `${b.position.x},${b.position.y},${b.position.z}` : '-'
    return `**${b.username}** \`#${b.index}\` — ${b.status}` +
      ` | mining:${b.miningActive ? 'ON' : 'OFF'}` +
      ` | ❤${b.health ?? '-'} 🍗${b.food ?? '-'}` +
      ` | pos:${pos}` +
      (b.dailyResult ? ` | daily:${b.dailyActive ? 'ACTIVE' : b.dailyResult}` : '') +
      (b.lastError ? ` | ⚠${b.lastError.slice(0, 60)}` : '')
  }

  async handleStatus (interaction) {
    const only = interaction.options.getInteger('bot')
    const state = this.manager.getState()
    const bots = only ? state.bots.filter(b => b.index === only) : state.bots
    await interaction.reply({
      content: `🟢 Online ${state.online}/${state.maxBots} | ⛏ Mining ${state.mining}\n` +
        bots.map((b) => this.botLine(b)).join('\n').slice(0, 1900),
      ephemeral: true
    })
  }

  async handleSend (interaction) {
    const idx = this.botIndex(interaction)
    const cmd = String(interaction.options.getString('lenh') ?? '').trim()
    if (!cmd) {
      await interaction.reply({ content: 'Lệnh trống', ephemeral: true })
      return
    }
    await interaction.deferReply({ ephemeral: true })
    try {
      const fresh = []
      const onChat = event => {
        if (event.index === idx && event.dir === 'in') {
          fresh.push(event)
          if (fresh.length > 100) fresh.shift()
        }
      }
      this.manager.on('chat', onChat)
      try {
      await this.manager.sendCommand(idx, cmd)
      // Chờ server trả lời rồi gom chat mới
      await sleep(6000)
      const after = this.manager.bots.get(idx)
      const body = fresh.length
        ? fresh.map(m => `• ${m.text}`.slice(0, 300)).join('\n').slice(0, 1800)
        : '(server không trả lời trong 6s — xem Bot Chat trên dashboard)'
      await interaction.editReply(`**${after?.username ?? 'bot'}** > \`${redactSecrets(cmd)}\`\n${body}`)
      } finally {
        this.manager.removeListener('chat', onChat)
      }
    } catch (err) {
      await interaction.editReply(`❌ ${err.message}`.slice(0, 500))
    }
  }

  async handleSimple (interaction, label, fn) {
    const idx = this.botIndex(interaction)
    await interaction.deferReply({ ephemeral: true })
    try {
      await fn(idx)
      await interaction.editReply(`✅ ${label} cho bot #${idx} xong — chi tiết xem dashboard/webhook`)
    } catch (err) {
      await interaction.editReply(`❌ ${label} thất bại: ${err.message}`.slice(0, 500))
    }
  }

  async onInteraction (interaction) {
    try {
      if (!interaction.isChatInputCommand()) return
      const gate = this.isAllowed(interaction)
      if (!gate.ok) {
        await interaction.reply({ content: `⛔ ${gate.reason}`, ephemeral: true })
        return
      }
      const name = interaction.commandName
      if (name === 'status') return this.handleStatus(interaction)
      if (name === 'send') return this.handleSend(interaction)
      if (name === 'daily') return this.handleSimple(interaction, 'Daily', (i) => this.manager.startDaily(i))
      if (name === 'flow') return this.handleSimple(interaction, 'Restart flow', (i) => this.manager.restartFlow(i))
      if (name === 'start') {
        return this.handleSimple(interaction, 'Start', (i) => {
          this.manager.startBot(i)
        })
      }
      if (name === 'stop') {
        return this.handleSimple(interaction, 'Stop', (i) => {
          const b = this.manager.bots.get(Number(i))
          if (!b) throw new Error(`Bot ${i} chưa start`)
          b.stop()
        })
      }
      if (name === 'recalibrate') return this.handleSimple(interaction, 'Recalibrate', (i) => this.manager.recalibrate(i))
      await interaction.reply({ content: 'Lệnh không rõ', ephemeral: true })
    } catch (err) {
      try {
        if (interaction.deferred) await interaction.editReply(`❌ ${err.message}`.slice(0, 500))
        else await interaction.reply({ content: `❌ ${err.message}`.slice(0, 500), ephemeral: true })
      } catch {}
    }
  }

  async registerCommands () {
    const cfg = this.cfg
    if (!cfg.clientId) throw new Error('Thiếu discord.clientId (Application ID) — lấy ở Discord Developer Portal')
    const rest = new REST({ version: '10' }).setToken(cfg.botToken)
    const body = buildCommands(this.manager.maxBots)
    if (cfg.guildId) {
      await rest.put(Routes.applicationGuildCommands(cfg.clientId, cfg.guildId), { body })
    } else {
      // Global: lan truyền tới ~1h, chỉ dùng khi đã ổn định
      await rest.put(Routes.applicationCommands(cfg.clientId), { body })
    }
  }

  async start () {
    const cfg = this.cfg
    if (!cfg.botToken) throw new Error('Thiếu discord.botToken')
    this.client = new Client({ intents: [GatewayIntentBits.Guilds] })
    this.client.on('interactionCreate', (i) => this.onInteraction(i))
    this.client.once('ready', () => {
      this.ready = true
      try { this.manager.log('system', `discord control bot online (${this.client.user.tag})`) } catch {}
    })
    await this.registerCommands()
    await this.client.login(cfg.botToken)
  }

  async destroy () {
    this.ready = false
    try { await this.client?.destroy() } catch {}
    this.client = null
  }
}
