import test from 'node:test'
import assert from 'node:assert/strict'
import { pushStore } from './helpers/pushStore.mjs'
const { summarizeOfflineSession, formatOnlineText } = pushStore

// 反馈当晚五局的时间、胜负和分数；不带账号、昵称或凭据。
const since = 1796297880
const fields = [
  [1796303740, 1, 1596, 1612],
  [1796302552, 2, 1609, 1596],
  [1796301440, 2, 1618, 1609],
  [1796300232, 1, 1605, 1618],
  [1796298993, 1, 1590, 1605],
  [1796284366, 1, 1590, 1590]
]
const archive = fields.map(([dtEventTime, gameresult, oldMasterMatchScore, newMasterMatchScore], i) => ({
  gameSeq: String(100 + i), dtEventTime, gameresult, oldMasterMatchScore, newMasterMatchScore
}))
const render = session => formatOnlineText('offline', { name: '测试玩家', durationSec: 6180, session })

test('反馈复现：本轮取数失败，归档仍统计五局三胜两负及巅峰净增22分', () => {
  const summary = summarizeOfflineSession(undefined, since, archive)
  assert.deepEqual([summary.count, summary.win, summary.lose, summary.scoreFrom, summary.scoreTo], [5, 3, 2, 1590, 1612])
  assert.equal(summary.partial, true)
  const text = render(summary)
  assert.match(text, /已记录 5 局 · 3胜2负/)
  assert.match(text, /1590 → 1612/)
  assert.match(text, /\+22/)
  assert.doesNotMatch(text, /没有排位/)
})
test('本轮与归档重复的对局只计一次，较早的已记录对局不丢失', () => {
  const summary = summarizeOfflineSession(archive.slice(0, 2), since, archive)
  assert.equal(summary.count, 5)
  assert.equal(summary.partial, false)
  assert.match(render(summary), /打了 5 局 · 3胜2负/)
})
test('本轮修正同场胜负和分数时优先采用新数据', () => {
  const summary = summarizeOfflineSession([{ ...archive[0], gameresult: 2, newMasterMatchScore: 1580 }], since, archive)
  assert.deepEqual([summary.count, summary.win, summary.lose, summary.scoreTo], [5, 2, 3, 1580])
})
test('两路列表顺序不同，合并后仍按时间计算起止分数', () => {
  const summary = summarizeOfflineSession([archive[3], archive[0]], since, [...archive].reverse())
  assert.deepEqual([summary.count, summary.scoreFrom, summary.scoreTo], [5, 1590, 1612])
})
test('无本次缓存且本轮请求失败时保留未知，不宣称零场', () => {
  assert.equal(summarizeOfflineSession(null, since, []), null)
  assert.match(render(null), /战绩暂未获取，无法统计本次对局/)
  assert.doesNotMatch(render(null), /没有排位/)
})
test('只有上次会话的归档不能当作本次战绩', () => {
  assert.equal(summarizeOfflineSession(undefined, since, archive.slice(-1)), null)
})
test('缺失或错误格式的列表不能当作成功返回空列表', () => {
  for (const list of [undefined, null, {}, '']) assert.equal(summarizeOfflineSession(list, since), null)
})
test('成功返回空列表且没有本次归档时仍可说明没有战绩', () => {
  const summary = summarizeOfflineSession([], since, archive.slice(-1))
  assert.equal(summary.count, 0)
  assert.match(render(summary), /本次在线期间暂无排位\/巅峰战绩/)
})
test('成功返回空列表也不能抹掉本次已经归档的对局', () => {
  assert.equal(summarizeOfflineSession([], since, archive).count, 5)
})
test('没有有效上线时间时不把历史对局算进本次', () => {
  for (const time of [0, '', -1, NaN, Infinity]) assert.equal(summarizeOfflineSession(archive, time, archive), null)
})
test('时间边界包含上线时刻，排除更早场次', () => {
  const time = archive[2].dtEventTime
  assert.equal(summarizeOfflineSession(archive, time).count, 3)
})
test('合并不修改调用方列表或持久归档对象', () => {
  const before = structuredClone(archive)
  summarizeOfflineSession([archive[2], archive[0]], since, archive)
  assert.deepEqual(archive, before)
})
test('损坏或无时间的归档条目不影响其他有效场次', () => {
  const summary = summarizeOfflineSession(null, since, [null, {}, { dtEventTime: 'bad' }, ...archive])
  assert.equal(summary.count, 5)
})
test('没有归档时保留本轮真实战绩', () => {
  const summary = summarizeOfflineSession(archive.slice(0, 1), since)
  assert.deepEqual([summary.count, summary.win, summary.partial], [1, 1, false])
})
test('归档缺失或格式错误时仍可使用本轮列表', () => {
  assert.equal(summarizeOfflineSession(archive, since, null).count, 5)
})
test('缺少场次编号时按时间和英雄去重，不合并不同场次', () => {
  const list = archive.slice(0, 2).map(({ gameSeq, ...item }) => item)
  assert.equal(summarizeOfflineSession(list, since, list).count, 2)
})
test('上线提醒内容保持正常', () => {
  const text = formatOnlineText('online', { name: '测试玩家', gameOnline: 2 })
  assert.doesNotMatch(text, /无法统计|没有排位|已记录/)
})
