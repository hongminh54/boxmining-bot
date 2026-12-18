let state = null
let localLogs = null
let configDirty = false
let selectedChat = null
let noticeTimer
const selectedBots = new Set()
let inspectedBot = null
let drawerOpener = null
let batchRunning = false
const pendingActions = new Set()

function actionKey (button) {
  return button?.dataset.action ? `${button.dataset.action}:${button.dataset.index}` : button?.id
}
const flowSteps = {
  login: 'Đăng nhập', 'server-command': 'Vào BoxMining', 'aura-check': 'Bật aura',
  'aura-skipped': 'Bỏ qua aura',
  'hotbar-check': 'Chọn công cụ', 'warp-gui': 'Chọn khu farm',
  'settle-after-warp': 'Chờ dịch chuyển', 'move-to-target': 'Đến vị trí farm',
  'look-down': 'Chỉnh hướng nhìn', 'start-mining': 'Bật farm', done: 'Đang vận hành',
  aborted: 'Luồng đã dừng', 'death-reconnect': 'Reset sau khi chết', 'error-reconnect': 'Reset sau lỗi action'
}

function botStatus (bot) {
  if (bot.miningActive) return ['mining', 'Đang farm']
  if (bot.status === 'reconnecting') return ['warn', 'Kết nối lại']
  if (bot.status === 'connecting') return ['warn', 'Đang kết nối']
  if (bot.flowRunning) return ['online', 'Đang chạy flow']
  if (bot.online) return ['online', 'Online']
  return [bot.lastError ? 'error' : '', 'Đã dừng']
}

function visibleBots (bots) {
  const query = $('botSearch').value.trim().toLocaleLowerCase('vi')
  const filter = $('botFilter').value
  return bots.filter(bot => bot.username.toLocaleLowerCase('vi').includes(query) && (
    filter === 'all' || (filter === 'mining' && bot.miningActive) ||
    (filter === 'flow' && bot.flowRunning) ||
    (filter === 'reconnecting' && ['connecting', 'reconnecting'].includes(bot.status)) ||
    (filter === 'error' && !!bot.lastError) ||
    (filter === 'stopped' && !bot.online && !['connecting', 'reconnecting'].includes(bot.status))
  ))
}

function updateSelection () {
  const bots = state?.bots ?? []
  const visible = visibleBots(bots)
  for (const id of selectedBots) if (!bots.some(bot => String(bot.index) === id)) selectedBots.delete(id)
  $('selectionCount').textContent = selectedBots.size ? `Đã chọn ${selectedBots.size} bot` : 'Chưa chọn bot'
  $('startSelectedBtn').disabled = batchRunning || !selectedBots.size
  $('stopSelectedBtn').disabled = batchRunning || !selectedBots.size
  const count = visible.filter(bot => selectedBots.has(String(bot.index))).length
  $('selectAllBots').checked = visible.length > 0 && count === visible.length
  $('selectAllBots').indeterminate = count > 0 && count < visible.length
  $('selectAllBots').disabled = !visible.length || batchRunning
}

function renderInspector () {
  const bot = state?.bots.find(bot => String(bot.index) === inspectedBot)
  if (!bot) { if ($('botDrawer').open) $('botDrawer').close(); return }
  $('drawerTitle').textContent = bot.username
  const [badge, label] = botStatus(bot)
  const id = escapeHtml(bot.index)
  const busy = ['connecting', 'reconnecting'].includes(bot.status)
  const content = `<div class="inspector-status"><span class="badge ${badge}">${label}</span><span>${escapeHtml(bot.currentServer || 'Chưa kết nối')}</span></div>
    <div class="inspector-progress"><small>TIẾN TRÌNH HIỆN TẠI</small><h3>${escapeHtml(reconnectText(bot) || flowSteps[bot.lastFlowStep] || 'Sẵn sàng khởi chạy')}</h3></div>
    ${bot.lastError ? `<div class="bot-error"><strong>Lỗi gần nhất</strong><p>${escapeHtml(bot.lastError)}</p></div>` : ''}
    <dl class="inspector-grid"><div><dt>Máu / Thức ăn</dt><dd>${escapeHtml(bot.health ?? '—')} / ${escapeHtml(bot.food ?? '—')}</dd></div><div><dt>Death / Reconnect</dt><dd>${bot.deathCount ?? 0} / ${bot.totalReconnects ?? 0}</dd></div><div><dt>Vị trí hiện tại</dt><dd>${escapeHtml(positionText(bot.position).replace('pos:', 'XYZ'))}</dd></div><div><dt>Vị trí đích</dt><dd>${escapeHtml(positionText(bot.target).replace('pos:', 'XYZ'))}</dd></div><div><dt>Warp / Bán kính</dt><dd>${escapeHtml(bot.warpSlot ?? '—')} / ${escapeHtml(bot.targetRadius ?? '—')}</dd></div><div><dt>Velocity / Chế độ</dt><dd>${bot.velocityEnabled ? 'ON' : 'OFF'} / ${bot.strict ? 'Strict' : 'Legacy'}</dd></div><div><dt>Aura</dt><dd>${bot.autoCheckAura === false ? 'Bỏ qua' : 'Tự động'}</dd></div><div><dt>Số dư</dt><dd>${escapeHtml(bot.balance != null ? formatBalance(bot.balance) : '—')}</dd></div><div><dt>Check số dư</dt><dd>${escapeHtml(bot.balanceAt ? new Date(bot.balanceAt).toLocaleTimeString('vi-VN', { hour12: false }) : (bot.balCheckEnabled ? 'Chờ check đầu…' : 'Tắt'))}</dd></div><div><dt>Tiền kẹt</dt><dd class="${(bot.flatStreak ?? 0) >= 5 ? 'text-warn' : ''}">${bot.flatStreak ?? 0} lần</dd></div></dl>
    <div class="inspector-actions"><button data-action="${bot.online || busy ? 'stop' : 'start'}" data-index="${id}" class="${bot.online || busy ? 'danger' : ''}">${bot.online || busy ? 'Dừng bot' : 'Khởi chạy bot'}</button><button class="secondary" data-action="console" data-index="${id}">Mở console</button><button class="secondary" data-action="daily" data-index="${id}" ${!bot.miningActive || bot.dailyActive ? 'disabled' : ''}>Nhận quà</button></div>
    <section class="inspector-section"><h3>Tin nhắn gần nhất</h3><p class="last-message">${escapeHtml(bot.lastMessage || 'Chưa có tin nhắn')}</p></section>
    <section class="inspector-section"><h3>Thao tác nâng cao</h3><p class="hint">Chạy lại flow trên kết nối hiện tại. Đặt vị trí đích sẽ thay đổi cấu hình farm của bot.</p><div class="inspector-actions"><button class="secondary" data-action="restart-flow" data-index="${id}" ${!bot.online || bot.flowRunning || bot.dailyActive ? 'disabled' : ''}>Chạy lại flow</button><button class="secondary" data-action="recalibrate" data-index="${id}" ${!bot.online ? 'disabled' : ''}>Đặt vị trí đích tại đây</button></div></section>`
  patchContent($('drawerContent'), content)
}

// Preserve focused controls while updating telemetry from SSE.
function patchContent (element, html) {
  if (element.dataset.html === html) return
  const focused = element.contains(document.activeElement) ? document.activeElement : null
  const key = focused?.dataset.action
  const selectKey = focused?.dataset.selectBot
  element.innerHTML = html
  element.dataset.html = html
  element.querySelectorAll('button').forEach(button => {
    if (pendingActions.has(actionKey(button))) { button.disabled = true; button.textContent = 'Đang xử lý…' }
  })
  if (key) element.querySelector(`[data-action="${key}"]`)?.focus({ preventScroll: true })
  else if (selectKey) element.querySelector('[data-select-bot]')?.focus({ preventScroll: true })
}

function setDirty (dirty) {
  configDirty = dirty
  document.getElementById('dirtyBar').hidden = !dirty
}

const $ = (id) => document.getElementById(id)

function groupSettings (panel, groups) {
  const grid = document.querySelector(`${panel} > .config-grid`)
  if (!grid) return
  for (const [title, description, ids] of groups) {
    const fieldset = document.createElement('fieldset')
    fieldset.className = 'settings-group'
    const legend = document.createElement('legend')
    legend.textContent = title
    const hint = document.createElement('p')
    hint.className = 'settings-description'
    hint.textContent = description
    const fields = document.createElement('div')
    fields.className = 'settings-fields'
    for (const id of ids) fields.append($(id).closest('label'))
    fieldset.append(legend, hint, fields)
    grid.append(fieldset)
  }
}
groupSettings('.config-panel', [
  ['Máy chủ & kết nối', 'Thiết lập phiên kết nối Minecraft.', ['serverSelect', 'versionInput', 'velocityToggle']],
  ['Khu farm & công cụ', 'Cấu hình chung, áp dụng cho tài khoản không có tùy chỉnh riêng.', ['autoMineCmd', 'warpSlot', 'hotbarSlot', 'requiredTool', 'allowParkour']],
  ['Vị trí & hướng nhìn', 'Tọa độ chân bot tại vị trí farm. Pitch tính bằng radian.', ['targetX', 'targetY', 'targetZ', 'lookPitch']],
  ['Tự kết nối lại', 'Khi action lỗi, bot ngắt kết nối và chạy lại flow nếu tùy chọn này được bật.', ['reconnectToggle', 'reconnectDelay', 'commandDelay']],
  ['Auto-reset (chống kick-loop)', 'Quá nhiều kick/lỗi trong cửa sổ thời gian thì cooldown leo thang và reset process khi cần.', ['autoResetToggle', 'autoResetKickThreshold', 'autoResetWindowMin']],
  ['Kiểm tra số dư', 'Gửi lệnh /bal định kỳ khi đang autoclick để phát hiện bot kẹt (tiền không tăng).', ['balToggle', 'balCmd', 'balNoGain', 'balRecover']]
])
groupSettings('.discord-panel', [
  ['Kết nối Discord', 'Giá trị *** nghĩa là giữ nguyên thông tin bí mật đã lưu.', ['discordToggle', 'discordWebhook', 'discordToken']],
  ['Bot & phân quyền', 'Giới hạn máy chủ, kênh và người dùng được phép điều khiển.', ['discordClientId', 'discordGuildId', 'discordChannelId', 'discordAllowed']],
  ['Thông báo', 'Chọn mức độ và đối tượng nhận cảnh báo.', ['discordChatToggle', 'discordLevel', 'discordMention']]
])

function escapeHtml (str) {
  if (str == null) return ''
  const s = String(str)
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;')
}

async function api (path, body) {
  const res = await fetch(path, {
    method: body === undefined ? 'GET' : 'POST',
    headers: body === undefined ? undefined : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body)
  })
  const data = await res.json()
  if (!res.ok || data.error) throw new Error(data.error || 'Request failed')
  // Chỉ render khi đúng manager-state (có .bots); endpoint kiểu {ok} thì bỏ qua
  if (data && Array.isArray(data.bots)) render(data)
  else await api('/api/state').catch(() => {})
  return data
}

function showNotice (text, isError = false) {
  const notice = $('notice')
  notice.textContent = text
  notice.hidden = false
  notice.style.color = isError ? 'var(--bad)' : 'var(--good)'
  clearTimeout(noticeTimer)
  noticeTimer = setTimeout(() => {
    notice.hidden = true
  }, 3500)
}

async function runAction (fn, success) {
  const button = document.activeElement?.tagName === 'BUTTON' ? document.activeElement : null
  const key = actionKey(button)
  if (key && pendingActions.has(key)) return
  if (key) pendingActions.add(key)
  const label = button?.textContent
  if (button) { button.disabled = true; button.textContent = 'Đang xử lý…' }
  try {
    await fn()
    showNotice(success)
  } catch (error) {
    showNotice(error.message, true)
  } finally {
    if (key) pendingActions.delete(key)
    if (button?.isConnected) { button.disabled = false; button.textContent = label }
    document.querySelectorAll('[data-row], #drawerContent').forEach(element => { delete element.dataset.html })
    if (state) renderBots(state.bots)
  }
}

function positionText (position) {
  if (!position) return 'pos: -'
  return `pos: ${position.x}, ${position.y}, ${position.z}`
}

function formatBalance (value) {
  if (value == null || !Number.isFinite(Number(value))) return '—'
  return `${new Intl.NumberFormat('vi-VN').format(Number(value))} xu`
}

function reconnectText (bot) {
  if (bot.status !== 'reconnecting' || !bot.nextReconnectAt) return ''
  const remainingMs = Math.max(0, bot.nextReconnectAt - Date.now())
  return `Kết nối lại sau ${Math.ceil(remainingMs / 1000)} giây`
}

function switchView (view) {
  const titles = { overview: 'Tổng quan', accounts: 'Tài khoản', console: 'Console', config: 'Cấu hình', discord: 'Discord' }
  if (!titles[view]) view = 'overview'
  document.querySelectorAll('[data-page]').forEach(panel => { panel.hidden = panel.dataset.page !== view })
  document.querySelectorAll('[data-view]').forEach(button => {
    button.classList.toggle('active', button.dataset.view === view)
    if (button.dataset.view === view) button.setAttribute('aria-current', 'page')
    else button.removeAttribute('aria-current')
  })
  $('pageTitle').textContent = titles[view]
}

function renderChatTabs (bots) {
  if (!bots.some(bot => String(bot.index) === selectedChat)) selectedChat = bots.length ? String(bots[0].index) : null
  const signature = JSON.stringify(bots.map(bot => [bot.index, bot.username]))
  if ($('chatTabs').dataset.signature !== signature) {
    $('chatTabs').dataset.signature = signature
    $('chatTabs').innerHTML = bots.map(bot => `<button data-chat="${escapeHtml(bot.index)}">${escapeHtml(bot.username)}</button>`).join('')
  }
  $('chatTabs').querySelectorAll('button').forEach(button => {
    const active = button.dataset.chat === selectedChat
    button.classList.toggle('active', active)
    button.setAttribute('aria-pressed', String(active))
  })
  $('chatList').querySelectorAll('.chat-block').forEach(block => { block.hidden = block.dataset.index !== selectedChat })
}

async function saveConfig () {
  const payload = currentConfigPayload()
  await api('/api/config', payload)
  setDirty(false)
  delete $('discordWebhook').dataset.touched
  delete $('discordToken').dataset.touched
  if (state) render(state)
}

function renderBotOptions (bots) {
  const select = $('targetBot')
  const signature = JSON.stringify(bots.map(bot => [bot.index, bot.username]))
  if (select.dataset.signature === signature) return
  select.dataset.signature = signature
  const current = select.value
  select.innerHTML = bots.map(bot => `<option value="${escapeHtml(bot.index)}">${escapeHtml(bot.username)}</option>`).join('')
  if (current) select.value = current
}

function renderBots (bots) {
  const list = $('botList')
  const visible = visibleBots(bots)
  const ids = new Set(visible.map(bot => String(bot.index)))
  list.querySelectorAll('[data-row]').forEach(row => { if (!ids.has(row.dataset.row)) row.remove() })
  list.querySelector('.empty-state')?.remove()
  for (const bot of visible) {
    const id = String(bot.index)
    let row = [...list.children].find(row => row.dataset.row === id)
    if (!row) {
      row = document.createElement('article')
      row.className = 'fleet-row'
      row.dataset.row = id
      list.append(row)
    }
    const [badge, label] = botStatus(bot)
    const busy = ['connecting', 'reconnecting'].includes(bot.status)
    const checked = selectedBots.has(id)
    const html = `<label class="row-check"><input type="checkbox" data-select-bot="${escapeHtml(id)}" aria-label="Chọn ${escapeHtml(bot.username)}" ${checked ? 'checked' : ''}></label>
      <div class="fleet-identity"><span class="avatar" aria-hidden="true">${escapeHtml(bot.username.slice(0, 1).toUpperCase())}</span><div><button class="bot-name" data-action="inspect" data-index="${escapeHtml(id)}">${escapeHtml(bot.username)}</button><small>${escapeHtml(bot.currentServer || 'Chưa kết nối')}</small></div></div>
      <div><span class="badge ${badge}">${label}</span><small class="row-sub">${escapeHtml(bot.deathCount ?? 0)} death · ${escapeHtml(bot.totalReconnects ?? 0)} reconnect${bot.balance != null ? ` · ${escapeHtml(formatBalance(bot.balance))}` : ''}</small></div>
      <div class="fleet-progress"><span>${escapeHtml(reconnectText(bot) || flowSteps[bot.lastFlowStep] || 'Sẵn sàng khởi chạy')}</span><small class="row-sub ${bot.lastError ? 'text-error' : ''}">${escapeHtml(bot.lastError || positionText(bot.position).replace('pos:', 'XYZ'))}</small></div>
      <div class="row-actions"><button class="ghost" data-action="inspect" data-index="${escapeHtml(id)}">Chi tiết</button><button class="${bot.online || busy ? 'danger' : 'secondary'}" data-action="${bot.online || busy ? 'stop' : 'start'}" data-index="${escapeHtml(id)}">${bot.online || busy ? 'Dừng' : 'Chạy'}</button></div>`
    patchContent(row, html)
    row.classList.toggle('selected', checked)
  }
  if (!visible.length) list.innerHTML = `<p class="empty-state">${bots.length ? 'Không tìm thấy bot phù hợp. Thử đổi bộ lọc hoặc từ khóa.' : 'Chưa có bot. Thêm tài khoản trong mục Tài khoản để bắt đầu.'}</p>`
  $('botRange').textContent = `${visible.length} / ${bots.length} tài khoản`
  updateSelection()
  renderInspector()
}

function renderLogs (logs) {
  const box = $('logs')
  const follow = $('autoScroll').checked && box.scrollHeight - box.scrollTop - box.clientHeight < 40
  if (localLogs !== null) {
    $('logs').textContent = localLogs
    return
  }
  $('logs').textContent = (logs ?? []).map(log => {
    return `[${log.time}] [${log.name}] ${log.message}`
  }).join('\n')
  if (follow) box.scrollTop = box.scrollHeight
}

let chatSig = {}

function renderChat (bots) {
  const list = $('chatList')
  if (!list) return
  renderChatTabs(bots)
  // Chỉ re-render block nào có chat mới — tránh rebuild + mất scroll mỗi khi log đẩy state
  const seen = new Set()
  for (const bot of (bots ?? [])) {
    seen.add(String(bot.index))
    const sig = `${(bot.chat ?? []).length}:${bot.chat?.length ? bot.chat[bot.chat.length - 1].time : ''}:${bot.online}:${bot.miningActive}:${bot.status}`
    if (chatSig[bot.index] === sig) continue
    chatSig[bot.index] = sig
    let block = list.querySelector(`.chat-block[data-index="${bot.index}"]`)
    if (!block) {
      renderChatAll(bots)
      return
    }
    const lines = (bot.chat ?? []).map(m => {
      const t = new Date(m.time).toLocaleTimeString('vi-VN', { hour12: false })
      return m.dir === 'out' ? `[${t}] > ${m.text}` : `[${t}] ${m.text}`
    }).join('\n') || `Chưa có chat. Gửi lệnh cho ${bot.username} ở mục Controls.`
    block.querySelector('.chat-head strong').textContent = bot.username
    block.querySelector('.chat-head span').textContent = bot.online ? (bot.miningActive ? 'mining' : 'online') : bot.status
    const box = block.querySelector('.chat-box')
    const follow = $('autoScroll').checked && box.scrollHeight - box.scrollTop - box.clientHeight < 40
    box.textContent = lines
    if (follow) box.scrollTop = box.scrollHeight
  }
  // Dọn sig bot đã xóa + thêm block bot mới (đổi số account)
  for (const k of Object.keys(chatSig)) {
    if (!seen.has(k)) {
      delete chatSig[k]
      list.querySelector(`.chat-block[data-index="${k}"]`)?.remove()
    }
  }
  if (list.children.length !== (bots ?? []).length) renderChatAll(bots)
}

function renderChatAll (bots) {
  const list = $('chatList')
  if (!list) return
  chatSig = {}
  list.innerHTML = (bots ?? []).map(bot => `
    <div class="chat-block" data-index="${escapeHtml(bot.index)}">
      <div class="chat-head">
        <strong>${escapeHtml(bot.username)}</strong>
        <span>${bot.online ? (bot.miningActive ? 'mining' : 'online') : escapeHtml(bot.status)}</span>
        <button class="ghost chat-clear" data-index="${escapeHtml(bot.index)}">Clear</button>
      </div>
        <pre class="chat-box"></pre>
        <form class="console-command" data-index="${escapeHtml(bot.index)}"><input aria-label="Lệnh cho ${escapeHtml(bot.username)}" placeholder="Nhập lệnh Minecraft…" required autocomplete="off"><button>Gửi</button></form>
    </div>`).join('')
  renderChat(bots)
}

function renderConfig (config) {
  if (configDirty) return
  if (document.activeElement && ['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement.tagName)) return

  const servers = config.servers ?? []
  const serverSelect = $('serverSelect')
  const currentServer = serverSelect.value
  serverSelect.innerHTML = servers.map((s, i) => `<option value="${escapeHtml(i)}">${escapeHtml(s.host)}:${escapeHtml(s.port)}</option>`).join('')
  if (currentServer) serverSelect.value = currentServer

  $('versionInput').value = config.serverVersion ?? ''
  $('velocityToggle').value = String(config.velocity?.enabled !== false)
  $('autoMineCmd').value = config.flow?.autoMineCommand ?? '/autoclick'
  $('targetX').value = config.flow?.targetPosition?.x ?? ''
  $('targetY').value = config.flow?.targetPosition?.y ?? ''
  $('targetZ').value = config.flow?.targetPosition?.z ?? ''
  $('commandDelay').value = config.flow?.commandDelayMs ?? 2500
  $('hotbarSlot').value = config.flow?.hotbarSlot ?? 0
  $('warpSlot').value = config.flow?.warpSlot ?? 16
  $('lookPitch').value = config.flow?.lookDownPitch ?? -1.56
  $('requiredTool').value = config.flow?.requiredTool ?? 'netherite_shovel'
  $('allowParkour').value = String(config.flow?.allowParkour !== false)
  $('autoCheckAura').value = String(config.flow?.autoCheckAura !== false)
  $('reconnectToggle').value = String(config.reconnect?.enabled !== false)
  $('reconnectDelay').value = config.reconnect?.delayMs ?? 3000
  $('autoResetToggle').value = String(config.autoReset?.enabled !== false)
  $('autoResetKickThreshold').value = config.autoReset?.kickThreshold ?? 4
  $('autoResetWindowMin').value = config.autoReset?.windowMin ?? 10
  $('balToggle').value = String(config.balCheck?.enabled === true)
  $('balCmd').value = config.balCheck?.command ?? '/bal'
  $('balNoGain').value = config.balCheck?.noGainAlertAfter ?? 5
  $('balRecover').value = config.balCheck?.recoverAfterFlat ?? 0

  $('discordToggle').value = String(config.discord?.enabled === true)
  // Secret redacted '***' = giữ nguyên; user gõ đè mới đổi (giống password)
  if (document.activeElement !== $('discordWebhook')) {
    if (!$('discordWebhook').dataset.touched) $('discordWebhook').value = config.discord?.webhookUrl ?? ''
  }
  if (document.activeElement !== $('discordToken')) {
    if (!$('discordToken').dataset.touched) $('discordToken').value = config.discord?.botToken ?? ''
  }
  $('discordClientId').value = config.discord?.clientId ?? ''
  $('discordGuildId').value = config.discord?.guildId ?? ''
  $('discordChannelId').value = config.discord?.channelId ?? ''
  $('discordAllowed').value = (config.discord?.allowedUserIds ?? []).join(',')
  $('discordChatToggle').value = String(config.discord?.notifyChat !== false)
  $('discordLevel').value = config.discord?.notifyLevel ?? 'all'
  $('discordMention').value = config.discord?.mentionOnKick ?? ''

  const velOn = config.velocity?.enabled !== false
  $('toggleVelocityBtn').textContent = `Velocity: ${velOn ? 'ON' : 'OFF'}`
  $('toggleVelocityBtn').className = velOn ? 'secondary' : 'danger'
}

function renderAccounts (accounts, force = false) {
  if (configDirty && !force) return
  // Đừng rebuild form khi user đang gõ (state push liên tục theo log/SSE) —
  // nếu không ô đang nhập bị mất focus/giá trị.
  if (!force && document.activeElement?.closest('#accountsList')) return
  const signature = JSON.stringify(accounts ?? [])
  if (!force && $('accountsList').dataset.signature === signature) return
  $('accountsList').dataset.signature = signature
  // Passwords are redacted ('***') by server — keep them as-is unless user edits.
  $('accountsList').innerHTML = (accounts ?? []).map((acc, i) => {
    const isMasked = acc.password === '***'
    const fl = acc.flow ?? {}
    const tp = fl.targetPosition ?? {}
    return `
    <div class="account-block" data-index="${escapeHtml(i)}">
      <div class="account-row">
        <label>Tên tài khoản<input class="acc-user" data-index="${escapeHtml(i)}" data-original-username="${escapeHtml(acc.originalUsername ?? acc.username)}" value="${escapeHtml(acc.username)}" placeholder="Username"></label>
        <label>Mật khẩu<input class="acc-pass" data-index="${escapeHtml(i)}" value="${escapeHtml(acc.password ?? '')}" placeholder="${isMasked ? 'Giữ nguyên mật khẩu' : 'Password'}" type="password" ${isMasked ? 'data-masked="1"' : ''}></label>
        <button class="danger remove-account" data-index="${escapeHtml(i)}" aria-label="Xóa tài khoản ${escapeHtml(acc.username)}">Xóa</button>
      </div>
      <details class="account-overrides" ${!acc.username ? 'open' : ''}><summary>Cấu hình farm · ${acc.flow && Object.keys(acc.flow).length ? 'Có tùy chỉnh riêng' : 'Kế thừa cấu hình chung'}</summary><div class="account-flow">
        <label>Reset cấu hình riêng <input class="acc-reset" type="checkbox" ${acc.flow === null ? 'checked' : ''}></label>
        <label>warp <input class="acc-warp" data-index="${escapeHtml(i)}" value="${fl.warpSlot ?? ''}" placeholder="global" type="number" min="0" max="53"></label>
        <label>tool <input class="acc-tool" data-index="${escapeHtml(i)}" value="${escapeHtml(fl.requiredTool ?? '')}" placeholder="global" type="text"></label>
        <label>x <input class="acc-x" data-index="${escapeHtml(i)}" value="${tp.x ?? ''}" placeholder="global" type="number" step="0.001"></label>
        <label>y <input class="acc-y" data-index="${escapeHtml(i)}" value="${tp.y ?? ''}" placeholder="global" type="number" step="0.001"></label>
        <label>z <input class="acc-z" data-index="${escapeHtml(i)}" value="${tp.z ?? ''}" placeholder="global" type="number" step="0.001"></label>
        <label>r <input class="acc-r" data-index="${escapeHtml(i)}" value="${fl.targetRadius ?? ''}" placeholder="global" type="number" step="0.1" min="0.1"></label>
        <label>tol <input class="acc-tol" data-index="${escapeHtml(i)}" value="${fl.verifyTolerance ?? ''}" placeholder="global" type="number" step="0.1" min="0.1" title="verifyTolerance: có giá trị = strict đúng block (vd 0.6 cho OnyxWard), để trống = legacy"></label>
        <label>Parkour <select class="acc-parkour" data-index="${escapeHtml(i)}"><option value="" ${fl.allowParkour == null ? 'selected' : ''}>global</option><option value="true" ${fl.allowParkour === true ? 'selected' : ''}>bật</option><option value="false" ${fl.allowParkour === false ? 'selected' : ''}>tắt</option></select></label>
        <label title="Aura: tắt nếu tài khoản không có Hư Vô Luân, flow sẽ bỏ qua bước /aura">Auto aura <select class="acc-aura" data-index="${escapeHtml(i)}"><option value="" ${fl.autoCheckAura == null ? 'selected' : ''}>global</option><option value="true" ${fl.autoCheckAura === true ? 'selected' : ''}>bật</option><option value="false" ${fl.autoCheckAura === false ? 'selected' : ''}>tắt</option></select></label>
      </div></details>
    </div>
  `
  }).join('')
  // If user types into a masked field, unmark it so new value is saved
  document.querySelectorAll('.acc-pass[data-masked="1"]').forEach((el) => {
    el.addEventListener('input', () => el.removeAttribute('data-masked'), { once: true })
  })
}

function currentConfigPayload () {
  const accounts = []
  document.querySelectorAll('.acc-user').forEach((el, i) => {
    const passEl = document.querySelectorAll('.acc-pass')[i]
    const val = (sel) => document.querySelectorAll(sel)[i]?.value ?? ''
    const warp = val('.acc-warp').trim()
    const tool = val('.acc-tool').trim()
    const x = val('.acc-x').trim()
    const y = val('.acc-y').trim()
    const z = val('.acc-z').trim()
    const r = val('.acc-r').trim()
    const tol = val('.acc-tol').trim()
    const parkour = val('.acc-parkour').trim()
    const aura = val('.acc-aura').trim()
    const acc = {
      username: el.value.trim(),
      originalUsername: el.dataset.originalUsername,
      password: passEl?.value ?? '',
      auth: 'offline'
    }
    // Chỉ gửi flow override khi user điền ≥1 ô, còn lại server giữ nguyên
    if (warp !== '' || tool !== '' || x !== '' || y !== '' || z !== '' || r !== '' || tol !== '' || parkour !== '' || aura !== '') {
      acc.flow = {}
      if (warp !== '') acc.flow.warpSlot = Number(warp)
      if (tool !== '') acc.flow.requiredTool = tool
      if (x !== '' || y !== '' || z !== '') {
        acc.flow.targetPosition = {
          x: x === '' ? '' : Number(x),
          y: y === '' ? '' : Number(y),
          z: z === '' ? '' : Number(z)
        }
      }
      if (r !== '') acc.flow.targetRadius = Number(r)
      if (tol !== '') acc.flow.verifyTolerance = Number(tol)
      if (parkour !== '') acc.flow.allowParkour = parkour === 'true'
      if (aura !== '') acc.flow.autoCheckAura = aura === 'true'
    }
    if (document.querySelectorAll('.acc-reset')[i]?.checked) acc.flow = null
    accounts.push(acc)
  })

  return {
    serverVersion: $('versionInput').value.trim(),
    velocity: {
      enabled: $('velocityToggle').value === 'true'
    },
    flow: {
      autoMineCommand: $('autoMineCmd').value.trim(),
      targetPosition: {
        x: Number($('targetX').value),
        y: Number($('targetY').value),
        z: Number($('targetZ').value)
      },
      commandDelayMs: Number($('commandDelay').value),
      hotbarSlot: Number($('hotbarSlot').value),
      warpSlot: Number($('warpSlot').value),
      lookDownPitch: Number($('lookPitch').value),
      requiredTool: $('requiredTool').value.trim() || 'netherite_shovel',
      allowParkour: $('allowParkour').value === 'true',
      autoCheckAura: $('autoCheckAura').value === 'true'
    },
    reconnect: {
      enabled: $('reconnectToggle').value === 'true',
      delayMs: Number($('reconnectDelay').value)
    },
    autoReset: {
      enabled: $('autoResetToggle').value === 'true',
      kickThreshold: Number($('autoResetKickThreshold').value) || 4,
      windowMin: Number($('autoResetWindowMin').value) || 10
    },
    balCheck: {
      enabled: $('balToggle').value === 'true',
      command: $('balCmd').value.trim() || '/bal',
      noGainAlertAfter: Number($('balNoGain').value) || 5,
      recoverAfterFlat: Number($('balRecover').value) || 0
    },
    discord: {
      enabled: $('discordToggle').value === 'true',
      webhookUrl: $('discordWebhook').value,
      botToken: $('discordToken').value,
      clientId: $('discordClientId').value.trim(),
      guildId: $('discordGuildId').value.trim(),
      channelId: $('discordChannelId').value.trim(),
      allowedUserIds: $('discordAllowed').value.split(',').map(s => s.trim()).filter(Boolean),
      notifyChat: $('discordChatToggle').value === 'true',
      notifyLevel: $('discordLevel').value,
      mentionOnKick: $('discordMention').value.trim()
    },
    accounts
  }
}

function render (nextState) {
  state = nextState
  const config = nextState.config ?? {}
  const servers = config.servers ?? []
  const primaryServer = servers[0]
  $('serverLine').textContent = primaryServer
    ? `${primaryServer.host}:${primaryServer.port} · ${nextState.bots.length} tài khoản`
    : 'Chưa cấu hình máy chủ'
  $('onlineCount').textContent = nextState.online
  $('miningCount').textContent = nextState.mining
  $('reconnectingCount').textContent = nextState.bots.filter(bot => ['connecting', 'reconnecting'].includes(bot.status)).length
  $('attentionCount').textContent = nextState.bots.filter(bot => bot.lastError).length
  $('limitCount').textContent = nextState.maxBots
  const velOn = config.velocity?.enabled !== false
  $('velocityStatus').textContent = velOn ? 'ON' : 'OFF'
  const dc = nextState.discord ?? {}
  $('discordStatus').textContent = !dc.enabled ? 'OFF' : (dc.webhook ? 'ON' : 'NO URL')
  $('botRange').textContent = `${nextState.bots.length} tài khoản`
  renderBotOptions(nextState.bots)
  renderBots(nextState.bots)
  renderConfig(config)
  renderAccounts(config.accounts)
  renderLogs(nextState.logs)
  renderChat(nextState.bots)
  const recent = (nextState.logs ?? []).slice(-5).reverse()
  $('recentActivity').replaceChildren(...recent.map(log => {
    const item = document.createElement('div')
    item.className = `activity-item ${log.level === 'error' ? 'text-error' : ''}`
    const time = document.createElement('time')
    time.textContent = new Date(log.time).toLocaleTimeString('vi-VN', { hour12: false })
    const name = document.createElement('strong')
    name.textContent = log.name
    const text = document.createElement('span')
    text.textContent = log.message
    item.append(time, name, text)
    return item
  }))
  if (!recent.length) $('recentActivity').textContent = 'Chưa có hoạt động. Khởi chạy bot để bắt đầu theo dõi.'
}

document.addEventListener('click', (event) => {
  const button = event.target.closest('button')
  if (!button) return
  if (button.disabled || pendingActions.has(actionKey(button))) return
  const action = button.dataset.action
  const index = Number(button.dataset.index)
  if (button.dataset.view) {
    location.hash = button.dataset.view
    switchView(button.dataset.view)
  }
  if (button.dataset.chat) {
    selectedChat = button.dataset.chat
    renderChatTabs(state?.bots ?? [])
  }
  if (action === 'console') {
    if ($('botDrawer').open) $('botDrawer').close()
    selectedChat = String(index)
    location.hash = 'console'
    switchView('console')
    renderChatTabs(state?.bots ?? [])
  }
  if (action === 'inspect') {
    inspectedBot = String(index)
    drawerOpener = button
    renderInspector()
    if (!$('botDrawer').open) $('botDrawer').showModal()
  }
  if (action === 'recalibrate' && !confirm('Đặt vị trí đích bằng vị trí hiện tại của bot?')) return
  if (action === 'start') runAction(() => api('/api/bot/start', { index }), `Started bot ${index}`)
  if (action === 'stop') runAction(() => api('/api/bot/stop', { index }), `Stopped bot ${index}`)
  if (action === 'restart') runAction(() => api('/api/bot/command', { index, command: '/boxmining' }), `Restart flow for bot ${index}`)
  if (action === 'restart-flow') runAction(() => api('/api/bot/restart-flow', { index }), `Flow restarted for bot ${index}`)
  if (action === 'recalibrate') runAction(() => api('/api/bot/recalibrate', { index }), `Target set to bot ${index} position`)
  if (action === 'daily') runAction(() => api('/api/bot/daily', { index }), `Daily started for bot ${index}`)
})

$('refreshBtn').addEventListener('click', () => runAction(() => api('/api/state'), 'Refreshed'))
$('startAllBtn').addEventListener('click', () => runAction(() => api('/api/bot/start-all'), 'Started all bots'))
$('stopAllBtn').addEventListener('click', () => {
  if (confirm('Dừng tất cả bot và hủy lịch tự kết nối lại?')) runAction(() => api('/api/bot/stop-all'), 'Đã dừng tất cả bot')
})

$('sendCommandBtn').addEventListener('click', () => {
  if (!$('manualCommand').value.trim() || !$('targetBot').value) return showNotice('Chọn bot và nhập lệnh trước khi gửi.', true)
  runAction(() => api('/api/bot/command', {
  index: Number($('targetBot').value),
  command: $('manualCommand').value
  }), 'Đã gửi lệnh')
})

$('broadcastBtn').addEventListener('click', () => {
  if (!$('broadcastCommand').value.trim()) return showNotice('Hãy nhập lệnh trước khi gửi.', true)
  if (!confirm(`Gửi lệnh này cho TẤT CẢ bot?\n${$('broadcastCommand').value}`)) return
  runAction(() => api('/api/bot/command-all', {
  command: $('broadcastCommand').value
  }), 'Đã gửi lệnh cho tất cả bot')
})

$('dailyBtn').addEventListener('click', () => runAction(() => api('/api/bot/daily', {
  index: Number($('targetBot').value)
}), 'Daily started'))

$('toggleVelocityBtn').addEventListener('click', () => {
  const velOn = state?.config?.velocity?.enabled !== false
  runAction(() => api('/api/bot/toggle-velocity', { enabled: !velOn }), `Velocity ${!velOn ? 'ON' : 'OFF'}`)
})

$('saveConfigBtn').addEventListener('click', () => runAction(saveConfig, 'Đã lưu cấu hình'))

for (const id of ['saveConfigBtn2', 'saveAccountsBtn', 'saveDraftBtn']) {
  $(id).addEventListener('click', () => runAction(saveConfig, 'Đã lưu thay đổi'))
}

$('testDiscordBtn').addEventListener('click', () => runAction(() => api('/api/discord/test'), 'Test message sent — check Discord'))

$('reloadConfigBtn').addEventListener('click', () => {
  if (configDirty && !confirm('Bỏ các thay đổi chưa lưu và đọc lại cấu hình từ đĩa?')) return
  runAction(async () => {
    await api('/api/config/reload')
    setDirty(false)
    delete $('discordWebhook').dataset.touched
    delete $('discordToken').dataset.touched
    if (state) render(state)
  }, 'Đã đọc lại cấu hình')
})

$('addAccountBtn').addEventListener('click', () => {
  const accounts = currentConfigPayload().accounts
  accounts.push({ username: '', password: '', auth: 'offline' })
  renderAccounts(accounts, true)
  setDirty(true)
})

document.addEventListener('click', (event) => {
  if (event.target.closest('.remove-account')) {
    const idx = Number(event.target.closest('.remove-account').dataset.index)
    if (!confirm('Xóa tài khoản này khỏi danh sách? Thay đổi có hiệu lực sau khi lưu.')) return
    const accounts = currentConfigPayload().accounts
    accounts.splice(idx, 1)
    renderAccounts(accounts, true)
    setDirty(true)
  }
})

$('clearLogsBtn').addEventListener('click', () => {
  localLogs = ''
  renderLogs([])
})

document.addEventListener('click', (event) => {
  const clearBtn = event.target.closest('.chat-clear')
  if (clearBtn) {
    const idx = Number(clearBtn.dataset.index)
    runAction(() => api('/api/bot/chat-clear', { index: idx }), `Cleared chat for bot ${idx}`)
    return
  }
})

const events = new EventSource('/api/events')
events.onopen = () => {
  $('connectionStatus').textContent = '● Realtime đang hoạt động'
  $('connectionStatus').className = 'connection connected'
}
events.onmessage = (event) => {
  localLogs = null
  render(JSON.parse(event.data))
}
events.onerror = () => {
  $('connectionStatus').textContent = '● Mất realtime · dữ liệu có thể đã cũ'
  $('connectionStatus').className = 'connection disconnected'
}

setInterval(() => {
  if (state?.bots.some(bot => bot.status === 'reconnecting')) renderBots(state.bots)
}, 1000)

for (const id of ['botSearch', 'botFilter']) $(id).addEventListener(id === 'botSearch' ? 'input' : 'change', () => renderBots(state?.bots ?? []))
document.addEventListener('change', event => {
  const id = event.target.dataset.selectBot
  if (id == null) return
  if (event.target.checked) selectedBots.add(id)
  else selectedBots.delete(id)
  renderBots(state?.bots ?? [])
})
$('selectAllBots').addEventListener('change', event => {
  for (const bot of visibleBots(state?.bots ?? [])) {
    if (event.target.checked) selectedBots.add(String(bot.index))
    else selectedBots.delete(String(bot.index))
  }
  renderBots(state?.bots ?? [])
})
for (const action of ['start', 'stop']) $(`${action}SelectedBtn`).addEventListener('click', () => {
  const ids = [...selectedBots]
  if (action === 'stop' && !confirm(`Dừng ${ids.length} bot đã chọn và hủy lịch tự kết nối lại?`)) return
  runAction(async () => {
    batchRunning = true
    updateSelection()
    const failures = []
    try {
      for (const id of ids) {
        try { await api(`/api/bot/${action}`, { index: Number(id) }) }
        catch (error) { failures.push(`${id}: ${error.message}`) }
      }
      if (failures.length) throw new Error(`Có ${failures.length} bot chưa xử lý được: ${failures.join('; ')}`)
    } finally { batchRunning = false; updateSelection() }
  }, `Đã ${action === 'start' ? 'khởi chạy' : 'dừng'} ${ids.length} bot`)
})
$('closeDrawerBtn').addEventListener('click', () => $('botDrawer').close())
$('botDrawer').addEventListener('close', () => { inspectedBot = null; drawerOpener?.focus({ preventScroll: true }) })
$('botDrawer').addEventListener('click', event => {
  const rect = $('botDrawer').getBoundingClientRect()
  if (event.target === $('botDrawer') && (event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom)) $('botDrawer').close()
})

api('/api/state').catch(error => showNotice(error.message, true))

for (const type of ['input', 'change']) {
  document.addEventListener(type, event => {
    if (!event.target.closest('.config-panel, .discord-panel, .accounts-panel')) return
    setDirty(true)
    if (['discordWebhook', 'discordToken'].includes(event.target.id)) event.target.dataset.touched = '1'
  })
}
document.addEventListener('submit', event => {
  const form = event.target.closest('.console-command')
  if (!form) return
  event.preventDefault()
  const input = form.querySelector('input')
  const command = input.value.trim()
  if (!command) return
  runAction(async () => {
    await api('/api/bot/command', { index: Number(form.dataset.index), command })
    if (input.value.trim() === command) input.value = ''
  }, 'Đã gửi lệnh')
})
window.addEventListener('beforeunload', event => {
  if (configDirty) { event.preventDefault(); event.returnValue = '' }
})
window.addEventListener('hashchange', () => switchView(location.hash.slice(1)))
switchView(location.hash.slice(1) || 'overview')
