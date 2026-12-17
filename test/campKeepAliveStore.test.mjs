/** 执行生产 CAS 保存函数本体，只替换账号池 I/O，禁止导入宿主 Config。 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import vm from 'node:vm'
import { credentialVersion } from '../utils/campKeepAlive.js'
const code = fs.readFileSync(new URL('../utils/campKeepAliveStore.js', import.meta.url), 'utf8').match(/export function saveSessionCredentials\s*\([^]*?\n}\n/)[0].replace('export ', '')
const account = { userId: '42', token: 'camp', accessToken: 'access', refreshToken: 'refresh', userKey: 'key', loginPlatform: 'qq', isGlobalDefault: false, ownerBotUserId: 'new-owner', priority: 80, lastLoginAt: '2026-11-18T00:00:00Z' }
function harness (current) {
  let calls = 0
  const store = { getAccount: () => current, upsertAccount: patch => { calls++; return { ...current, ...patch } } }
  const save = vm.runInNewContext('(' + code + ')', { authStore: store, credentialVersion })
  return { save, calls: () => calls }
}
test('凭据保存白名单不覆盖号主、全局开关、优先级、原扫码时间或账号身份', () => {
  const h = harness(account)
  const next = h.save('42', account, { token: 'renewed', userId: 'other-user', ownerBotUserId: 'wrong-owner', isGlobalDefault: true, priority: 0, lastLoginAt: 'wrong-time', resetAuthState: true })
  assert.equal(next.token, 'renewed'); assert.equal(h.calls(), 1)
  for (const key of ['userId', 'ownerBotUserId', 'isGlobalDefault', 'priority', 'lastLoginAt']) assert.equal(next[key], account[key])
})
test('手动扫码更新过任一凭据后，旧续期响应不能覆盖新登录', () => {
  for (const key of ['token', 'accessToken', 'refreshToken', 'userKey', 'loginPlatform']) {
    const h = harness({ ...account, [key]: 'new-value' })
    assert.equal(h.save('42', account, { token: 'stale' }), null); assert.equal(h.calls(), 0)
  }
})
test('账号在续期时被删除，旧响应不能重新创建这个账号', () => {
  const h = harness(null)
  assert.equal(h.save('42', account, { token: 'stale' }), null); assert.equal(h.calls(), 0)
})
