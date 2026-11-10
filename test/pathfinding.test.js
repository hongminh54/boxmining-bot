import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import pathfinderPkg from 'mineflayer-pathfinder'
import { configureMovements, fixPhysicsCollisionPrecision, MiningBot } from '../src/botManager.js'

const { goals } = pathfinderPkg

function position (x, y, z) {
  return {
    x, y, z,
    clone () { return position(this.x, this.y, this.z) },
    distanceTo (other) { return Math.hypot(this.x - other.x, this.y - other.y, this.z - other.z) }
  }
}

function movementFixture (flow, onGoto) {
  const start = position(0.5, 64, 0.5)
  const bot = Object.assign(new EventEmitter(), {
    _client: { ended: false },
    entity: { position: start },
    pathfinder: {
      setMovements (movements) { this.movements = movements },
      goto: onGoto,
      setGoal (goal) { this.goal = goal }
    },
    setControlState () {},
    clearControlStates () {}
  })
  const instance = Object.assign(Object.create(MiningBot.prototype), {
    bot,
    flow: { moveTimeoutMs: 2000, ...flow },
    flowGeneration: 1,
    driftStreak: 0,
    buildMovements: () => ({ configured: true }),
    log () {}
  })
  return { bot, instance }
}

test('movement settings allow sprint and configurable parkour without digging or towering', () => {
  const base = configureMovements({}, {})
  assert.equal(base.canDig, false)
  assert.equal(base.allow1by1towers, false)
  assert.equal(base.allowParkour, true)
  assert.equal(base.allowSprinting, true)
  assert.equal(base.avoidWater, false)

  assert.equal(configureMovements({}, { allowParkour: false }).allowParkour, false)
})

test('physics collision width matches the server float width and only adjusts the default', () => {
  const bot = { physics: { playerHalfWidth: 0.3, playerHeight: 1.8 } }
  assert.equal(fixPhysicsCollisionPrecision(bot), true)
  assert.equal(bot.physics.playerHalfWidth, Math.fround(0.6) / 2)
  assert.equal(bot.physics.playerHeight, 1.8)
  assert.equal(fixPhysicsCollisionPrecision(bot), false)
  assert.equal(fixPhysicsCollisionPrecision({ physics: { playerHalfWidth: 0.31 } }), false)
})

test('strict target uses an exact block goal and verifies the reached block', async () => {
  let requestedGoal
  const { bot, instance } = movementFixture({
    targetPosition: { x: 5.8, y: 64, z: 5.2 },
    verifyTolerance: 0.6
  }, async goal => {
    requestedGoal = goal
    bot.entity.position = position(5.5, 64, 5.5)
  })

  assert.equal(await instance.moveToTarget(), true)
  assert.ok(requestedGoal instanceof goals.GoalBlock)
  assert.deepEqual([requestedGoal.x, requestedGoal.y, requestedGoal.z], [5, 64, 5])
})

test('legacy target keeps the configured near radius', async () => {
  let requestedGoal
  const { bot, instance } = movementFixture({
    targetPosition: { x: 5.8, y: 64, z: 5.2 },
    targetRadius: 1.25
  }, async goal => {
    requestedGoal = goal
    bot.entity.position = position(5.5, 64, 5.5)
  })

  assert.equal(await instance.moveToTarget(), true)
  assert.ok(requestedGoal instanceof goals.GoalNear)
  assert.equal(requestedGoal.rangeSq, 1.25 ** 2)
})

test('stalled path is cancelled and recalculated once before reaching the target', async () => {
  let attempts = 0
  let rejectFirst
  const { bot, instance } = movementFixture({
    targetPosition: { x: 3, y: 64, z: 3 },
    moveTimeoutMs: 15000,
    moveStuckMs: 50
  }, () => {
    attempts++
    if (attempts === 1) return new Promise((resolve, reject) => { rejectFirst = reject })
    bot.entity.position = position(3.5, 64, 3.5)
    return Promise.resolve()
  })
  bot.pathfinder.setGoal = goal => {
    bot.pathfinder.goal = goal
    if (goal === null) rejectFirst?.(new Error('goal cancelled'))
  }

  assert.equal(await instance.moveToTarget(), true)
  assert.equal(attempts, 2)
})

test('stalled attempts log once each and leave no timer running', async () => {
  const logs = []
  const { bot, instance } = movementFixture({
    targetPosition: { x: 3, y: 64, z: 3 },
    moveTimeoutMs: 5000,
    moveStuckMs: 40
  }, () => new Promise(() => {}))
  instance.log = (message) => {
    if (String(message).includes('no progress')) logs.push(message)
  }
  // setGoal(null) không settle goto — mô phỏng lúc bot bị teardown.
  bot.pathfinder.setGoal = goal => { bot.pathfinder.goal = goal }

  assert.equal(await instance.moveToTarget(), false)
  assert.equal(logs.length, 3)
  assert.equal(instance._activeMoveCancel, null)

  const countAfter = logs.length
  await new Promise(resolve => setTimeout(resolve, 120))
  assert.equal(logs.length, countAfter)
})

test('pending move aborts when the bot generation changes', async () => {
  const logs = []
  const { bot, instance } = movementFixture({
    targetPosition: { x: 3, y: 64, z: 3 },
    moveTimeoutMs: 5000,
    moveStuckMs: 100
  }, () => new Promise(() => {}))
  instance.log = (message) => {
    if (String(message).includes('no progress')) logs.push(message)
  }
  bot.pathfinder.setGoal = goal => { bot.pathfinder.goal = goal }

  const pending = instance.moveToTarget(1)
  setTimeout(() => { instance.flowGeneration++ }, 60)

  assert.equal(await pending, false)
  assert.equal(logs.length, 0)
  assert.equal(instance._activeMoveCancel, null)
})

test('cancelMovement aborts a pending path immediately', async () => {
  const { bot, instance } = movementFixture({
    targetPosition: { x: 3, y: 64, z: 3 },
    moveTimeoutMs: 5000,
    moveStuckMs: 1000
  }, () => new Promise(() => {}))
  bot.pathfinder.setGoal = goal => { bot.pathfinder.goal = goal }

  const pending = instance.moveToTarget(1)
  setTimeout(() => instance.cancelMovement('test'), 40)

  assert.equal(await pending, false)
  assert.equal(instance._activeMoveCancel, null)
})
