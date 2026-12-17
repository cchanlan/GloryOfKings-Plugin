import test from 'node:test'
import assert from 'node:assert/strict'
import { protocolModule } from './helpers/campSessionProtocol.mjs'
const { createCampSessionProtocol, CampSessionError, encodeSessionFields: pb, decodeSessionFields: unpb } = protocolModule
import { createCampKeepAlive, credentialVersion, KEEP_ALIVE_DAY_MS, KEEP_ALIVE_RETRY_MS } from '../utils/campKeepAlive.js'

const base = { userId: '42', token: 'camp-original', userKey: 'key-original', encodeRes: 'encoded-original', accessToken: 'access-original', refreshToken: 'refresh-original', appOpenid: 'app-openid', openId: 'qq-openid', payToken: 'pay-original', loginPlatform: 'qq', isGlobalDefault: true, ownerBotUserId: 'owner', priority: 50, lastLoginAt: '2026-11-18T08:53:12.000Z' }
const copy = value => structuredClone(value)
const str = (map, n) => map.get(n)?.toString()
const reply = (data, { code = 0, headers = {}, ok = true, status = 200 } = {}) => {
  const bytes = data instanceof Buffer ? data : Buffer.from(JSON.stringify(data))
  const all = { 'content-type': data instanceof Buffer ? 'application/proto; charset=UTF-8' : 'application/json', ...headers }
  return { ok, status, headers: { get: name => all[name.toLowerCase()] ?? null }, arrayBuffer: async () => bytes, code }
}
const success = fields => pb([[1, 0], [3, pb(fields)]])
function client (fetchImpl, extra = {}) { return createCampSessionProtocol({ fetchImpl, sign: () => 'test-signature', decodeKey: () => 'decoded-key', ...extra }) }

test('QQ原生protobuf刷新：锁定本账号和正确媒体类型，取得新access/refresh及过期秒数', async () => {
  const protocol = client(async (url, opts) => {
    assert.equal(url, 'https://kohcamp.qq.com/sso/qqrefreshtoken')
    assert.equal(opts.headers.userid, '42'); assert.equal(opts.headers.token, base.token)
    assert.match(opts.headers['Content-Type'], /application\/proto/)
    assert.equal(str(unpb(opts.body), 1), base.refreshToken)
    return reply(success([[1, 'new-access'], [2, 3600], [3, 'new-refresh']]))
  })
  assert.deepEqual(await protocol.refreshTicket(base), { accessToken: 'new-access', refreshToken: 'new-refresh', expiresIn: 3600 })
})
test('微信刷新只取本账号映射，不能借用返回体里另一个账号的票据', async () => {
  const protocol = client(async (url, opts) => {
    assert.equal(url, 'https://ssl.kohsocialapp.qq.com:10001/user/refreshweixintoken')
    const form = new URLSearchParams(opts.body)
    assert.equal(form.get('userId'), '42'); assert.equal(form.get('token'), base.token)
    assert.equal(form.get('refreshToken'), base.refreshToken)
    return reply({ returnCode: 0, data: { another: { accessToken: 'wrong-access' }, [base.refreshToken]: { accessToken: 'wx-access' } } })
  })
  assert.deepEqual(await protocol.refreshTicket({ ...base, loginPlatform: 'wechat' }), { accessToken: 'wx-access', refreshToken: base.refreshToken, expiresIn: 0 })
  const wrong = client(async () => reply({ returnCode: 0, data: { another: { accessToken: 'wrong-access' } } }))
  await assert.rejects(wrong.refreshTicket({ ...base, loginPlatform: 'wechat' }), { kind: 'protocol' })
})
test('原生autoLogin携带本人的现有凭据和autoLogin=1，不带扫码code或注销旧设备标记', async () => {
  const protocol = client(async (url, opts) => {
    assert.equal(url, 'https://kohcamp.qq.com/sso/applogin')
    const request = unpb(opts.body)
    assert.equal(request.get(1), 42n); assert.equal(str(request, 2), base.token)
    assert.equal(str(request, 3), 'qq'); assert.equal(request.get(7), 1n)
    assert.equal(str(request, 12), base.openId); assert.equal(str(request, 22), base.refreshToken)
    assert.equal(request.has(13), false); assert.equal(request.has(15), false)
    return reply(success([[1, 42], [2, 'renewed-token'], [9, 'encoded-new'], [24, 'refresh-server']]))
  })
  assert.deepEqual(await protocol.renewSession(base), { token: 'renewed-token', encodeRes: 'encoded-new', refreshToken: 'refresh-server', userKey: 'decoded-key' })
})
test('微信autoLogin使用wx分支，openId缺失时才用appOpenid', async () => {
  const protocol = client(async (url, opts) => {
    const req = unpb(opts.body); assert.equal(str(req, 3), 'wx'); assert.equal(str(req, 12), base.appOpenid)
    return reply(success([[1, 42], [2, base.token]]))
  })
  await protocol.renewSession({ ...base, loginPlatform: 'wechat', openId: '' })
})
test('token没变化也允许真实自动续期，缺失字段不得清空原有凭据', async () => {
  const protocol = client(async () => reply(success([[1, 42], [2, base.token]])))
  assert.deepEqual(await protocol.renewSession(base), { token: base.token })
})
test('共存、未知来源、无刷新凭据在发请求前拒绝', async () => {
  let calls = 0; const protocol = client(async () => { calls++ })
  for (const loginPlatform of ['app', '', 'other']) {
    await assert.rejects(protocol.refreshTicket({ ...base, loginPlatform }), { kind: 'protected' })
    await assert.rejects(protocol.renewSession({ ...base, loginPlatform }), { kind: 'protected' })
  }
  await assert.rejects(protocol.refreshTicket({ ...base, refreshToken: '' }), { kind: 'ticket_missing' })
  assert.equal(calls, 0)
})
test('响应身份不一致绝不能入库，decodeRes密钥失败不报告成功', async () => {
  await assert.rejects(client(async () => reply(success([[1, 43], [2, 'wrong-person-token']]))).renewSession(base), { kind: 'identity' })
  await assert.rejects(client(async () => reply(success([[1, 42], [2, base.token], [9, 'bad-key']])), { decodeKey: () => { throw Error('sensitive decoder payload') } }).renewSession(base), { kind: 'protocol' })
})
test('0码空数据、缺token、错误媒体类型都不是成功续期', async () => {
  for (const response of [reply(pb([[1, 0]])), reply(success([[1, 42]])), reply({ returnCode: 0, data: {} })]) {
    await assert.rejects(client(async () => response).renewSession(base), { kind: 'protocol' })
  }
})
test('鉴权失效与限流来自响应头或protobuf业务码，不混为网络错误', async () => {
  for (const [code, kind] of [[-30003, 'auth_expired'], [-30107, 'rate_limited'], [-32002, 'rate_limited']]) {
    await assert.rejects(client(async () => reply(Buffer.alloc(0), { headers: { returncode: String(code) } })).renewSession(base), { kind })
  }
  const negative = (1n << 64n) - 30003n
  await assert.rejects(client(async () => reply(pb([[1, negative]]))).renewSession(base), { kind: 'auth_expired' })
})
test('未识别的刷新业务错误按可重试异常，不擅自要求重新扫码', async () => {
  await assert.rejects(client(async () => reply(pb([[1, 1]]))).refreshTicket(base), { kind: 'protocol' })
  await assert.rejects(client(async () => reply(pb([[1, 40030]]))).refreshTicket(base), { kind: 'ticket_invalid' })
})
test('读取响应体仍受超时保护，不只保护连上服务器的阶段', async () => {
  const protocol = client(async (url, opts) => ({ ok: true, status: 200, headers: { get: () => null }, arrayBuffer: () => new Promise((resolve, reject) => opts.signal.addEventListener('abort', () => reject(Error('aborted-body')), { once: true })) }), { timeoutMs: 15 })
  await assert.rejects(protocol.renewSession(base), { kind: 'network' })
})
test('损坏/截断/超大protobuf和无效字段拒绝解析，uint64身份不丢精度', () => {
  for (const bytes of [Buffer.alloc(0), Buffer.from([10, 5, 1]), Buffer.from([0]), Buffer.alloc(1024 * 1024 + 1), Buffer.from([15])]) assert.throws(() => unpb(bytes), CampSessionError)
  const large = 9007199254740993n
  assert.equal(unpb(pb([[1, large]])).get(1), large)
})

function harness ({ list = [base], refresh, renew, notifyResult = true } = {}) {
  let clock = Date.parse('2026-12-18T04:00:00Z')
  const records = new Map(list.map(a => [a.userId, copy(a)]))
  let state = { version: 1, accounts: {} }
  const events = [], notices = []
  let ticketCalls = 0, renewCalls = 0, invalidCalls = 0
  const stateStore = { load: () => copy(state), save: value => { state = copy(value); events.push('state') } }
  const protocol = {
    async refreshTicket (a) { ticketCalls++; events.push('ticket'); return refresh ? refresh(a, records) : { accessToken: 'access-rotated', refreshToken: 'refresh-rotated', expiresIn: 3600 } },
    async renewSession (a) { renewCalls++; events.push('auto'); assert.equal(records.get(a.userId).refreshToken, a.refreshToken); return renew ? renew(a, records) : { token: 'camp-renewed', userKey: 'key-renewed' } }
  }
  const deps = {
    accounts: { list: () => [...records.values()].map(copy), get: id => copy(records.get(id)) }, protocol, stateStore,
    saveCredentials (id, expected, patch) { const current = records.get(id); if (!current || credentialVersion(current) !== credentialVersion(expected)) return null; events.push(patch.token ? 'save-auto' : 'save-ticket'); const next = { ...current, ...patch }; delete next.resetAuthState; records.set(id, next); return copy(next) },
    markInvalid (id) { invalidCalls++; records.get(id).authInvalid = true },
    notify: async message => { notices.push(message); return notifyResult }, now: () => clock, pause: async () => {}, gapMs: 0
  }
  const manager = createCampKeepAlive(deps)
  return { manager, deps, records, events, notices, get state () { return state }, get calls () { return { ticketCalls, renewCalls, invalidCalls } }, advance (ms) { clock += ms } }
}
test('先落盘轮换后的票据再请求autoLogin，归属/全局/优先级/原扫码时间均保留', async () => {
  const h = harness(); await h.manager.run()
  assert.ok(h.events.indexOf('save-ticket') < h.events.indexOf('auto'))
  assert.ok(h.events.indexOf('save-auto') > h.events.indexOf('auto'))
  const a = h.records.get('42')
  for (const key of ['ownerBotUserId', 'priority', 'isGlobalDefault', 'lastLoginAt']) assert.equal(a[key], base[key])
  assert.equal(h.state.accounts['42'].status, 'ok')
  assert.equal(Date.parse(h.state.accounts['42'].nextAttemptAt) - Date.parse(h.state.accounts['42'].lastSuccessAt), KEEP_ALIVE_DAY_MS)
})
test('共存账号和非全局账号完全不发刷新/登录请求', async () => {
  const h = harness({ list: [{ ...base, loginPlatform: 'app' }, { ...base, userId: '43', isGlobalDefault: false }, { ...base, userId: '44', loginPlatform: '' }] })
  await h.manager.run(); assert.deepEqual(h.calls, { ticketCalls: 0, renewCalls: 0, invalidCalls: 0 })
  assert.equal(h.records.get('42').token, base.token)
  assert.equal(h.state.accounts['42'].status, 'protected'); assert.equal(h.state.accounts['43'], undefined)
  assert.equal(h.notices.length, 0)
})
test('已有失效标记不强制重登；提醒成功后相同状态不刷屏', async () => {
  const h = harness({ list: [{ ...base, authInvalid: true }] })
  await h.manager.run(); await h.manager.run()
  assert.equal(h.calls.ticketCalls, 0); assert.equal(h.calls.renewCalls, 0); assert.equal(h.notices.length, 1)
})
test('每天一次的记录可跨新实例/重启复用；到期后才再次刷新', async () => {
  const h = harness(); await h.manager.run()
  await createCampKeepAlive(h.deps).run(); assert.equal(h.calls.ticketCalls, 1)
  h.advance(KEEP_ALIVE_DAY_MS); await createCampKeepAlive(h.deps).run(); assert.equal(h.calls.ticketCalls, 2)
})
test('平台票据已刷新但autoLogin暂时失败，新票据保留；下一小时只重试autoLogin', async () => {
  let failing = true
  const h = harness({ renew: async () => { if (failing) throw new CampSessionError('network'); return { token: 'camp-renewed' } } })
  await h.manager.run(); assert.equal(h.records.get('42').refreshToken, 'refresh-rotated')
  assert.equal(h.state.accounts['42'].status, 'retry'); assert.equal(h.state.accounts['42'].lastSuccessAt, undefined)
  await h.manager.run(); assert.equal(h.calls.ticketCalls, 1)
  failing = false; h.advance(KEEP_ALIVE_RETRY_MS); await h.manager.run()
  assert.equal(h.calls.ticketCalls, 1); assert.equal(h.calls.renewCalls, 2); assert.equal(h.state.accounts['42'].status, 'ok')
})
test('并发扫码改变凭据后拒绝旧请求覆盖，且不能把该账号重新建回来', async () => {
  const h = harness({ refresh: async (a, records) => { records.set(a.userId, { ...a, token: 'manually-scanned', refreshToken: 'manual-refresh' }); return { accessToken: 'stale-result', refreshToken: 'stale-refresh' } } })
  await h.manager.run(); assert.equal(h.records.get('42').token, 'manually-scanned')
  assert.equal(h.records.get('42').refreshToken, 'manual-refresh'); assert.equal(h.calls.renewCalls, 0)
  assert.equal(h.state.accounts['42'].reason, 'conflict')
})
test('续期期间取消全局身份，票据写回不改标记，也不继续autoLogin', async () => {
  const h = harness({ refresh: async (a, records) => { records.get(a.userId).isGlobalDefault = false; return { accessToken: 'access-rotated', refreshToken: 'refresh-rotated' } } })
  await h.manager.run(); assert.equal(h.records.get('42').isGlobalDefault, false); assert.equal(h.calls.renewCalls, 0)
})
test('鉴权错误才标记失效，身份错配/限流/网络失败都不误伤可用账号', async () => {
  for (const kind of ['auth_expired', 'identity', 'rate_limited', 'network']) {
    const h = harness({ refresh: async () => { throw new CampSessionError(kind) } })
    await h.manager.run(); assert.equal(h.calls.invalidCalls, kind === 'auth_expired' ? 1 : 0)
    assert.equal(h.state.accounts['42'].status, ['auth_expired', 'identity'].includes(kind) ? 'needs_login' : 'retry')
  }
})
test('维护锁跨调用共享；存储读取失败也必须释放', async () => {
  let release
  const h = harness({ refresh: async () => new Promise(resolve => { release = resolve }) })
  const first = h.manager.run(); const second = await h.manager.run(); assert.equal(second.busy, true)
  release({ accessToken: 'access-rotated', refreshToken: 'refresh-rotated' }); await first
  const lock = { running: false }
  const bad = createCampKeepAlive({ ...h.deps, lock, stateStore: { load () { throw Error('bad state') } } })
  await assert.rejects(bad.run()); assert.equal(lock.running, false)
})
test('刷新后写盘失败不能继续autoLogin或报告成功，不保存异常里的敏感值', async () => {
  const h = harness(); h.deps.saveCredentials = () => { throw Error('sensitive refresh-original token') }
  await createCampKeepAlive(h.deps).run()
  assert.equal(h.calls.renewCalls, 0); assert.equal(h.state.accounts['42'].reason, 'storage')
  assert.doesNotMatch(JSON.stringify(h.state), /sensitive|refresh-original/)
})
test('通知发送失败下轮重试；静默验证不冒充已通知', async () => {
  const h = harness({ list: [{ ...base, authInvalid: true }], notifyResult: false })
  await h.manager.run(); await h.manager.run(); assert.equal(h.notices.length, 2)
  const silent = harness({ list: [{ ...base, authInvalid: true }] })
  await silent.manager.run({ sendNotice: false }); assert.equal(silent.notices.length, 0)
  await silent.manager.run(); assert.equal(silent.notices.length, 1)
})
test('重新扫码后永久失败状态可恢复，不沿用旧凭据的停止标记', async () => {
  const h = harness({ list: [{ ...base, authInvalid: true }] }); await h.manager.run()
  h.records.set('42', { ...base, token: 'manually-new-token', authInvalid: false })
  await h.manager.run(); assert.equal(h.state.accounts['42'].status, 'ok')
})
test('持久维护记录及提醒不包含token/accessToken/refreshToken或异常堆栈', async () => {
  const h = harness(); await h.manager.run()
  const serialized = JSON.stringify(h.state)
  for (const secret of [base.token, base.accessToken, base.refreshToken, 'access-rotated', 'refresh-rotated', 'camp-renewed']) assert.equal(serialized.includes(secret), false)
  assert.doesNotMatch(serialized, /"(?:token|accessToken|refreshToken|userKey|encodeRes)"/)
})


test('QQ旧授权的空刷新响应明确标记不支持，不能伪报票据刷新成功', async () => {
  await assert.rejects(client(async () => reply(Buffer.alloc(0))).refreshTicket(base), { kind: 'ticket_unavailable' })
  await assert.rejects(client(async () => reply(Buffer.alloc(0))).renewSession(base), { kind: 'protocol' })
})
test('QQ平台票据不支持刷新时，营地autoLogin仍可完成，但只能报告partial并保留旧票据', async () => {
  const h = harness({ refresh: async () => { throw new CampSessionError('ticket_unavailable') } })
  await h.manager.run()
  assert.equal(h.calls.renewCalls, 1)
  assert.equal(h.state.accounts['42'].status, 'partial')
  assert.equal(h.state.accounts['42'].lastSuccessAt, '')
  assert.ok(h.state.accounts['42'].sessionRefreshedAt)
  assert.equal(h.records.get('42').accessToken, base.accessToken)
  assert.equal(h.records.get('42').refreshToken, base.refreshToken)
  assert.match(h.notices[0], /营地自动续期已完成，平台票据暂未更新/)
  h.advance(KEEP_ALIVE_DAY_MS); await h.manager.run()
  assert.equal(h.notices.length, 1)
})
test('微信不使用QQ空响应兜底，避免错把坏微信刷新当成功维护', async () => {
  const h = harness({ list: [{ ...base, loginPlatform: 'wechat' }], refresh: async () => { throw new CampSessionError('ticket_unavailable') } })
  await h.manager.run(); assert.equal(h.calls.renewCalls, 0); assert.notEqual(h.state.accounts['42'].status, 'ok')
})
