import net from 'node:net'

/**
 * Thử mở TCP connect tới host:port để biết mạng/đường truyền có sống không,
 * trước khi lãng phí một attempt reconnect Minecraft (AggregateError khi
 * đường truyền WiFi chết chỉ tốn thời gian, không phải lỗi server).
 *
 * @returns {Promise<boolean>} true nếu connect được, false nếu lỗi/timeout.
 */
export function probeHost (host, port, timeoutMs = 4000) {
  return new Promise((resolve) => {
    let done = false
    const finish = (ok) => {
      if (done) return
      done = true
      clearTimeout(timer)
      try { socket.destroy() } catch {}
      resolve(ok)
    }
    const socket = net.connect({ host, port })
    const timer = setTimeout(() => finish(false), Math.max(100, timeoutMs))
    if (timer.unref) timer.unref()
    socket.once('connect', () => finish(true))
    socket.once('error', () => finish(false))
    socket.once('timeout', () => finish(false))
  })
}