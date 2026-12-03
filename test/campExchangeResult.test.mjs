import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { readBusinessCode, withCampResponseStatus } from '../utils/campResponse.js'
import * as exchange from '../utils/campExchange.js'
import { encrypt, decrypt } from '../utils/xxtea.js'

const { parseExchange, resolveExchangeResult } = exchange
const noop = () => {}
const logger = { debug: noop, info: noop, warn: noop, error: noop }
const rawGift = { exchangePos: '4', gameId: '20001', sPackageId: '5129095', sPackageName: '14天限时表情:一起赢', currency: '888', userLeft: 1, userLimit: 1, itemLeft: -1, userLimitType: '0' }
const snapshot = (coin = 6725, userLeft = 1, override = {}) => ({ userCurrencyCnt: coin, exchangeInfo: { exchangeId: 'test-activity', giftList: [{ ...rawGift, userLeft }], ...override } })
const before = parseExchange(snapshot())
const gift = before.gifts[0]
const queryResult = async (response, after, options = {}) => {
  let queries = 0
  const result = await resolveExchangeResult(response, { before, gift, query: async () => { queries++; return { data: after } }, ...options })
  return { result, queries }
}

test('业务码 0 / 字符串 0 有效，缺失和非法值不是成功', () => {
  for (const v of [0, '0', ' 0 ']) assert.equal(readBusinessCode(v), 0)
  for (const v of [undefined, null, '', ' ', true, false, {}, [], NaN, Infinity, 'undefined', '0x0', '1.5']) assert.equal(readBusinessCode(v), null)
  assert.equal(readBusinessCode('-10530338'), -10530338)
})
test('有响应体时仍保留响应头的成功码与原始数据', () => {
  const payload = Object.freeze({ gift: { name: '一起赢' } })
  assert.deepEqual(withCampResponseStatus(payload, '0', ''), { ...payload, returnCode: 0 })
})
test('有响应体时仍保留响应头的失败码和中文原因', () => {
  assert.deepEqual(withCampResponseStatus({ data: {} }, '-10530338', '营地币不足'), { data: {}, returnCode: -10530338, returnMsg: '营地币不足' })
})
test('响应体业务码优先，不能被响应头 0 覆盖', () => {
  assert.deepEqual(withCampResponseStatus({ returnCode: -7, returnMsg: '业务失败' }, '0', '成功'), { returnCode: -7, returnMsg: '业务失败' })
})
test('无业务头的裸数据保持原样，非法业务头不补码', () => {
  for (const value of [{ data: 1 }, null, [], 'text']) assert.equal(withCampResponseStatus(value, null, ''), value)
  assert.deepEqual(withCampResponseStatus({}, 'invalid', 'err'), {})
})
test('同一码可补文案，冲突码不挪用另一条文案', () => {
  assert.equal(withCampResponseStatus({ returnCode: 1 }, '1', '原因').returnMsg, '原因')
  assert.equal(withCampResponseStatus({ returnCode: 1 }, '0', '成功').returnMsg, undefined)
})

const apiSource = fs.readFileSync(new URL('../utils/api.js', import.meta.url), 'utf8')
const readerStart = apiSource.indexOf('class CampResponseReader {')
const readerEnd = apiSource.indexOf('/* ======================================================= 鉴权会话', readerStart)
const Reader = new Function('logger', 'decodeHeaderValue', 'parseJson', 'previewValue', 'xxteaDecrypt', 'AuthConfigError', 'withCampResponseStatus', `return ${apiSource.slice(readerStart, readerEnd).trim()}`)(logger, v => v ? decodeURIComponent(v) : '', text => text ? JSON.parse(text) : {}, v => v, decrypt, Error, withCampResponseStatus)
const reader = new Reader({ resolveUserKey: () => '1234567890123456' })
test('真实响应读取类：非空响应体加业务头 0', async () => {
  const res = await reader.read(new Response('{"giftList":[1]}', { headers: { returncode: '0' } }), {})
  assert.deepEqual(res, { giftList: [1], returnCode: 0 })
})
test('真实响应读取类：非空响应体加失败业务头', async () => {
  const res = await reader.read(new Response('{}', { headers: { returncode: '-10530338', returnmsg: encodeURIComponent('营地币不足') } }), {})
  assert.equal(res.returnCode, -10530338)
  assert.equal(res.returnMsg, '营地币不足')
})
test('真实响应读取类：空响应体的业务码原行为保留', async () => {
  assert.equal((await reader.read(new Response('', { headers: { returncode: '-30107' } }), {})).returnCode, -30107)
})
test('真实响应读取类：加密响应解密后仍合并业务头', async () => {
  const encoded = encrypt(Buffer.from('{"giftList":[1]}'), Buffer.from('1234567890123456')).toString('base64')
  assert.deepEqual(await reader.read(new Response(encoded, { headers: { returncode: '0', campencrypt: 'true' } }), {}), { giftList: [1], returnCode: 0 })
})
test('缺失、格式错误的余额/额度保持未知', () => {
  for (const invalid of [undefined, null, '', ' ', 'bad', false]) {
    const view = parseExchange(snapshot(invalid === undefined ? 'bad' : invalid, invalid === undefined ? 'bad' : invalid))
    assert.equal(view.coin, null)
    assert.equal(view.gifts[0].userLeft, null)
  }
})
test('明确成功无需额外查询', async () => {
  const { result, queries } = await queryResult({ returnCode: '0' }, snapshot())
  assert.equal(result.status, 'success'); assert.equal(queries, 0)
})
test('明确失败保留真实中文原因，不再查询或重发', async () => {
  const { result, queries } = await queryResult({ returnCode: -10530338, returnMsg: '-10530338:营地币不足' }, snapshot())
  assert.equal(result.status, 'failed'); assert.equal(result.message, '营地币不足'); assert.equal(queries, 0)
})
test('明确错误码无文案有可读兜底', async () => {
  const result = await resolveExchangeResult({ returnCode: 1 })
  assert.match(result.message, /错误码 1/); assert.doesNotMatch(result.message, /undefined/)
})
test('缺码：同礼包额度少一份且余额少 888 才成功', async () => {
  const { result, queries } = await queryResult({ giftList: [{}] }, snapshot(5837, 0))
  assert.equal(result.status, 'success'); assert.equal(result.verified, true); assert.equal(queries, 1)
})
test('超时无响应：只读核对能识别已扣币的成功', async () => {
  assert.equal((await queryResult(undefined, snapshot(5837, 0))).result.status, 'success')
})
for (const [name, data] of [
  ['余额和额度均未变化', snapshot()],
  ['只有余额减少', snapshot(5837, 1)],
  ['只有额度减少', snapshot(6725, 0)],
  ['扣币金额不同', snapshot(5525, 0)],
  ['同位置已换成别的礼包', snapshot(5837, 0, { giftList: [{ ...rawGift, userLeft: 0, sPackageId: 'other' }] })],
  ['跨活动', snapshot(5837, 0, { exchangeId: 'other' })],
  ['缺失余额', snapshot('bad', 0)],
  ['缺失额度', snapshot(5837, null)],
  ['服务端核对失败', { returnCode: 1 }]
]) test(`缺码：${name}不能猜成功或失败`, async () => {
  const { result, queries } = await queryResult({}, data)
  assert.equal(result.status, 'unknown'); assert.equal(queries, 1)
  assert.match(result.message, /不要重复确认/); assert.doesNotMatch(result.message, /undefined|没换成/)
})
test('核对请求失败保留未知状态，不再次兑换', async () => {
  const error = Error('network timeout')
  const result = await resolveExchangeResult({}, { before, gift, query: async () => { throw error } })
  assert.equal(result.status, 'unknown'); assert.equal(result.verificationError, error)
})

const appSource = fs.readFileSync(new URL('../apps/campCoin.js', import.meta.url), 'utf8')
const appClass = appSource.replace(/^import .*\n/gm, '').replace('export class CampCoin', 'class CampCoin').replace(/export default CampCoin;?/, '')
async function runCommand ({ response, after = snapshot(), confirmed = true, thrown } = {}) {
  let exchanges = 0, queries = 0
  const replies = []
  const account = { userId: '100001', nickname: 'test' }
  const apiService = {
    getCampExchange: async id => { assert.equal(id, '100001'); queries++; return { data: queries === 1 ? snapshot() : after } },
    getRoleList: async () => ({ gameList: [{ gameId: '20001', roles: [{ roleId: 'role', roleName: '测试角色', isMain: true }] }] }),
    exchangeCampGift: async (id, body) => { assert.equal(id, '100001'); assert.equal(body.exchangePos, '0'); exchanges++; if (thrown) throw thrown; return response },
    formatUserFacingError: e => e.message
  }
  const deps = { ...exchange, logger, apiService,
    plugin: class {}, Plugin: class {},
    authStore: { listGlobalAccountsByOwner: () => [account], getCurrentCampUserId: () => '100001' },
    shouldQuote: () => false, AT_HEAD: '^', AT_TAIL: '$', isBlockedEvent: () => false
  }
  const App = new Function(...Object.keys(deps), `${appClass}; return CampCoin`)(...Object.values(deps))
  await new App().exchange({ user_id: 'owner', userId: 'owner', msg: `#营地兑换 1${confirmed ? ' 确认' : ''}`, reply: async text => replies.push(text) })
  return { replies, exchanges, queries }
}
test('实际指令入口：缺码但扣币核对成功，只发一次兑换', async () => {
  const run = await runCommand({ response: { giftList: [] }, after: snapshot(5837, 0) })
  assert.equal(run.exchanges, 1); assert.equal(run.queries, 2); assert.match(run.replies[0], /换好了/)
})
test('实际指令入口：缺码且状态未变，明确提示核对、不报 undefined', async () => {
  const run = await runCommand({ response: {} })
  assert.equal(run.exchanges, 1); assert.match(run.replies[0], /无法确认/); assert.doesNotMatch(run.replies[0], /undefined|没换成|换好了/)
})
test('实际指令入口：业务失败仍显示原始中文原因', async () => {
  const run = await runCommand({ response: { returnCode: -10530338, returnMsg: '-10530338:营地币不足' } })
  assert.equal(run.exchanges, 1); assert.equal(run.queries, 1); assert.equal(run.replies[0], '没换成：营地币不足')
})
test('实际指令入口：网络超时后核对，绝不重发写请求', async () => {
  const run = await runCommand({ thrown: Error('timeout'), after: snapshot(5837, 0) })
  assert.equal(run.exchanges, 1); assert.match(run.replies[0], /换好了/)
})
test('实际指令入口：未确认只显示提示，不兑换', async () => {
  const run = await runCommand({ confirmed: false })
  assert.equal(run.exchanges, 0); assert.equal(run.queries, 1); assert.match(run.replies[0], /确定就发/)
})
test('核对接口明确报错时不能使用其中的残留数据判断成功', async () => {
  const result = await resolveExchangeResult({}, { before, gift, query: async () => ({ returnCode: 1, data: snapshot(5837, 0) }) })
  assert.equal(result.status, 'unknown')
})
test('实际指令入口：核对仍未知时保留可操作的请求错误提示', async () => {
  const run = await runCommand({ thrown: Error('登录已失效，请重新登录') })
  assert.equal(run.exchanges, 1); assert.match(run.replies[0], /请重新登录/); assert.match(run.replies[0], /不要重复确认/)
})
