const velocityListeners = new WeakMap()

export function lockVelocity (bot) {
  if (!bot || !bot._client) return

  unlockVelocity(bot)

  const entityVelocityListener = (packet) => {
    try {
      if (packet.entityId === bot.entity?.id) {
        if (packet.velocity) {
          packet.velocity.x = 0
          packet.velocity.y = 0
          packet.velocity.z = 0
        } else {
          // 1.21.x variants use flat fields
          if ('velocityX' in packet) packet.velocityX = 0
          if ('velocityY' in packet) packet.velocityY = 0
          if ('velocityZ' in packet) packet.velocityZ = 0
        }
      }
    } catch {}
  }

  velocityListeners.set(bot, entityVelocityListener)
  // Chạy trước listener Mineflayer đọc packet và cập nhật entity.velocity.
  bot._client.prependListener('entity_velocity', entityVelocityListener)
}

export function unlockVelocity (bot) {
  if (!bot) return
  const listener = velocityListeners.get(bot)
  if (listener) {
    try { bot._client?.removeListener('entity_velocity', listener) } catch {}
    velocityListeners.delete(bot)
  }
}
