import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import vm from 'node:vm'
import { pushStore } from './helpers/pushStore.mjs'
const {
  hasPendingBattle, needBattleList, summarizeOfflineSession, formatOnlineText,
  formatBattleText, diffOnlineState, resolveOnlineSince, resolveNextCheck
} = pushStore

// 12-17 反馈的真实时间线，去除身份信息；不请求营地、不发送真实消息。
const seconds = iso => Date.parse(iso) / 1000
const started = 1797498538
const ended = 1797499171
const oldSince = seconds('2026-12-17T17:08:01+08:00')
const firstOffline = seconds('2026-12-17T17:22:01+08:00')
const newSince = seconds('2026-12-17T20:38:06+08:00')
const newOffline = seconds('2026-12-17T20:46:01+08:00')
const old = { gameSeq: 'previous', dtEventTime: 1797445775, gameresult: 1 }
const battle = { gameSeq: 'delayed', dtEventTime: ended, gameresult: 2, heroId: 558, oldMasterMatchScore: 1200, newMasterMatchScore: 1196 }
const sub = { campId: 'test-camp', battle: true, online: true, lastOnlineState: '0', onlineSince: String(oldSince), lastGamingStartSnap: String(started), lastGameTime: String(old.dtEventTime) }
const offline = { gameOnline: 0, onlineTime: oldSince, offlineTime: firstOffline }
const shouldFetch = (value = sub, nowSec = firstOffline, battleOn = true) => needBattleList({ battleOn, onlineOn: true, state: offline, sub: value, nowSec })

test('反馈复现：已观察到开局，17:22 旧列表没有结算，持续离线仍继续补查', () => {
  assert.equal(hasPendingBattle(sub, { list: [old] }, firstOffline), true)
  assert.equal(shouldFetch(), true)
  assert.equal(shouldFetch(sub, firstOffline + 20 * 60), true)
  assert.equal(shouldFetch(sub, newSince), true)
})
test('已成功推送的结算游标达到开局之后即停止离线补查', () => {
  const delivered = { ...sub, lastGameTime: String(ended) }
  assert.equal(hasPendingBattle(delivered, null, newSince), false)
  assert.equal(shouldFetch(delivered, newSince), false)
})
test('本轮列表已经包含这局，即使尚未推进发送游标也不误报待结算', () => {
  assert.equal(hasPendingBattle(sub, { list: [old, battle] }, firstOffline), false)
})
test('发送失败游标未前移，后续仍补查重试，不因观测快照误吞战绩', () => {
  assert.equal(shouldFetch({ ...sub, lastBattleTimeSnap: String(ended) }), true)
})
test('补查窗口最多从开局起24小时，不无限追踪脏开局状态', () => {
  assert.equal(shouldFetch(sub, started + 24 * 3600), true)
  assert.equal(shouldFetch(sub, started + 24 * 3600 + 1), false)
})
test('无开局、未来开局、损坏时间不触发持续离线补查', () => {
  for (const value of ['', 'bad', 0, -1, firstOffline + 1]) {
    assert.equal(shouldFetch({ ...sub, lastGamingStartSnap: value }), false)
  }
  assert.equal(shouldFetch({ campId: sub.campId, lastOnlineState: '0' }), false)
})
test('两条真实开局信号取最新值，兼容只有旧发送开局游标的订阅', () => {
  assert.equal(hasPendingBattle({ lastGamingStart: String(started), lastGameTime: old.dtEventTime }, null, firstOffline), true)
  assert.equal(hasPendingBattle({ ...sub, lastGamingStart: String(started - 600) }, null, firstOffline), true)
})
test('同轮新观测的 gaming 可用于下线总结，不依赖提前写盘', () => {
  assert.equal(hasPendingBattle({}, { isGaming: true, gaming: { dtEventTime: started }, list: [old] }, firstOffline), true)
  assert.equal(hasPendingBattle({}, { isGaming: false, gaming: { dtEventTime: started }, list: [old] }, firstOffline), false)
})
test('不开战绩推送不持续补查，不承诺自动补推', () => {
  assert.equal(shouldFetch({ ...sub, battle: false }, firstOffline, false), false)
  const text = formatOnlineText('offline', { durationSec: 840, session: { count: 0 }, pendingBattle: true, catchupEnabled: false })
  assert.match(text, /战绩尚未更新/)
  assert.doesNotMatch(text, /获取后补推|没有排位/)
})
test('刚下线仍保留原有收尾请求，无开局的持续离线仍节省请求', () => {
  assert.equal(shouldFetch({ lastOnlineState: '1' }), true)
  assert.equal(shouldFetch({ lastOnlineState: '0' }), false)
})
test('profile 失败和没有在线权限时不阻断战绩拉取', () => {
  for (const state of [null, { gameOnline: 0, onlineTime: 0, offlineTime: 0 }]) {
    assert.equal(needBattleList({ battleOn: true, onlineOn: true, state, sub }), true)
  }
})
test('补查沿用原有离线退避，不把等待结算强制视为活跃', () => {
  const next = resolveNextCheck({ idleSince: String((firstOffline - 3600) * 1000) }, { active: false, nowMs: firstOffline * 1000, maxMultiplier: 8 })
  assert.ok(next.skipTicks > 0)
})
test('17:22 已打但结算未更新，零场/取数失败都不再声称没打', () => {
  for (const session of [{ count: 0 }, null]) {
    const text = formatOnlineText('offline', { durationSec: 840, session, pendingBattle: true })
    assert.match(text, /已检测到对局，战绩尚未更新/)
    assert.match(text, /获取后补推/)
    assert.doesNotMatch(text, /暂无排位|没有排位/)
  }
})
test('已有部分对局仍正常计数并单独提示剩余结算待更新', () => {
  const text = formatOnlineText('offline', { durationSec: 840, session: { count: 1, win: 1, lose: 0 }, pendingBattle: true })
  assert.match(text, /打了 1 局 · 1胜0负/)
  assert.match(text, /仍有对局等待结算更新/)
})
test('20:38 新会话不混入17:19旧局，说明限定为本次在线期间', () => {
  const session = summarizeOfflineSession([battle], newSince, [battle])
  assert.equal(session.count, 0)
  const text = formatOnlineText('offline', { durationSec: newOffline - newSince, session })
  assert.match(text, /本次在线期间暂无排位\/巅峰战绩/)
  assert.doesNotMatch(text, /1200|1196|打了 1 局/)
})
test('20:38 晚到战绩标明12/17 17:19结束，有图和纯文字都保留提示', () => {
  for (const brief of [true, false]) {
    const text = formatBattleText(battle, old, { 558: '影' }, { brief, nowSec: newSince })
    assert.match(text, /补推战绩 · 12\/17 17:19 结束/)
    assert.match(text, /1200 → 1196/)
  }
})
test('正常十分钟内战绩不加补推标签，时间恰好十分钟也不误标', () => {
  for (const delay of [0, 60, 600]) assert.doesNotMatch(formatBattleText(battle, old, {}, { nowSec: ended + delay }), /补推战绩/)
  assert.match(formatBattleText(battle, old, {}, { nowSec: ended + 601 }), /补推战绩/)
})
test('无效或未来结算时间不显示错误补推时刻', () => {
  for (const dtEventTime of [0, 'bad', newSince + 1]) assert.doesNotMatch(formatBattleText({ ...battle, dtEventTime }, old, {}, { nowSec: newSince }), /补推战绩/)
})
test('持久化字符串游标可跨重启恢复，判据不修改订阅或列表', () => {
  const saved = JSON.parse(JSON.stringify(sub)); const data = { list: [old] }
  const before = JSON.stringify([saved, data]); assert.equal(hasPendingBattle(saved, data, firstOffline), true)
  assert.equal(JSON.stringify([saved, data]), before)
})

// 执行当前宿主 checkOnline 的原始方法体，仅隔离发送和存储；不是重写业务算法。
const app = fs.readFileSync(new URL('../apps/gameRecordPush.js', import.meta.url), 'utf8')
const method = app.match(/  async checkOnline\s*\([^]*?\n  }\n/)
assert.ok(method, 'must find complete host checkOnline method')
function harness (nowSec, archive = [], sendOk = true) {
  const messages = [], patches = [], loaded = []
  class Clock extends Date { static now () { return nowSec * 1000 } }
  const host = vm.runInNewContext('({' + method[0] + '})', {
    Date: Clock, diffOnlineState, resolveOnlineSince, summarizeOfflineSession, formatOnlineText, hasPendingBattle,
    withGroupNick: name => name,
    loadArchive: camp => { loaded.push(camp); return archive },
    mergeSubState: (qq, patch) => patches.push({ qq, ...patch })
  })
  host.resolveDisplayName = async () => '测试玩家'
  host.groupNickOf = async () => ''
  host.send = async (qq, value, text) => { messages.push(text); return sendOk }
  return { host, messages, patches, loaded }
}
test('宿主真实方法：17:22待结算落盘离线；20:38旧局不串进新会话', async () => {
  const first = harness(firstOffline, [old])
  await first.host.checkOnline('test-user', { ...sub, lastOnlineState: '1' }, { list: [old] }, offline)
  assert.match(first.messages[0], /战绩尚未更新/)
  assert.equal(first.patches[0].lastOnlineState, '0')
  assert.equal(first.patches[0].onlineSince, '')
  const later = harness(newOffline, [battle, old])
  await later.host.checkOnline('test-user', { ...sub, lastGameTime: String(ended), lastOnlineState: '1', onlineSince: String(newSince) }, { list: [battle, old] }, offline)
  assert.match(later.messages[0], /本次在线期间暂无排位/)
  assert.doesNotMatch(later.messages[0], /等待结算|1200|1196/)
})
test('宿主真实方法：换营地号不加载旧归档或待结算状态', async () => {
  const h = harness(firstOffline, [battle])
  await h.host.checkOnline('test-user', { ...sub, lastOnlineState: '1' }, { list: [] }, offline, 'other-camp')
  assert.deepEqual(h.loaded, [])
  assert.doesNotMatch(h.messages[0], /等待结算|1200|1196/)
})
test('宿主真实方法：发送失败不推进上下线游标以保留重试', async () => {
  const h = harness(firstOffline, [], false)
  await h.host.checkOnline('test-user', { ...sub, lastOnlineState: '1' }, { list: [old] }, offline)
  assert.equal(h.patches.length, 0)
})
// 跑完整 collectSnapshot 调用链：mock 仅限 HTTP/归档边界，轮询、时间与账号隔离判据是真代码。
test('完整采集链：持续离线仍拉结算，送达后停查；换号不继承旧号待结算', async () => {
  const { io } = await import('./helpers/pushStore.mjs')
  io.profile = { returnCode: 0, data: { roleList: [{ roleId: 'role', ...offline }] } }
  io.battle = { returnCode: 0, data: { list: [battle, old], isGaming: false } }
  io.profiles = 0; io.battles = 0; io.archives.length = 0
  const result = await pushStore.collectSnapshot('test-user', sub.campId, sub, firstOffline * 1000)
  assert.equal(io.battles, 1)
  assert.equal(result.data.list[0].gameSeq, battle.gameSeq)
  assert.equal(io.archives.length, 1)
  const delivered = { ...sub, lastGameTime: String(ended) }
  const settled = await pushStore.collectSnapshot('test-user', sub.campId, delivered, (firstOffline + 120) * 1000)
  assert.equal(settled.data, null)
  assert.equal(io.battles, 1)
  const switched = await pushStore.collectSnapshot('test-user', 'other-camp', sub, firstOffline * 1000)
  assert.equal(switched.data, null)
  assert.equal(io.battles, 1)
  assert.equal(io.profiles, 3)
})
