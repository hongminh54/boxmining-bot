import test from 'node:test'
import assert from 'node:assert/strict'
import net from 'node:net'
import { probeHost } from '../src/netProbe.js'

test('probeHost resolves true for a listening server', async () => {
  const server = net.createServer()
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  assert.equal(await probeHost('127.0.0.1', port, 2000), true)
  await new Promise(resolve => server.close(resolve))
})

test('probeHost resolves false for a closed port', async () => {
  // Mở rồi đóng để chắc chắn port không còn ai nghe
  const server = net.createServer()
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  await new Promise(resolve => server.close(resolve))
  assert.equal(await probeHost('127.0.0.1', port, 2000), false)
})

test('probeHost resolves false within timeout when host is unreachable', async () => {
  // 10.255.255.1 không routable trên LAN thường -> connect treo đến timeout
  const started = Date.now()
  const ok = await probeHost('10.255.255.1', 25565, 500)
  const elapsed = Date.now() - started
  assert.equal(ok, false)
  assert.ok(elapsed < 3000, `phải kết thúc quanh timeout, thực tế ${elapsed}ms`)
})