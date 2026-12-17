/** 营地 App 的真实票据刷新与 autoLogin 协议；不发扫码、不注销其他设备。 */
import crypto from 'node:crypto'
import fetch from 'node-fetch'
import { buildSpecialEncodeParam, decodeEncodeResUserKey } from './wechatLogin.js'

const MAIN = 'https://kohcamp.qq.com'
const LEGACY = 'https://ssl.kohsocialapp.qq.com:10001'
const MAX_BYTES = 1024 * 1024
export class CampSessionError extends Error {
  constructor (kind, code = '') {
    const messages = { auth_expired: '营地登录态已失效，需要重新扫码', ticket_missing: '缺少刷新凭据，需要重新扫码', ticket_invalid: '刷新凭据不可用，需要重新扫码', ticket_unavailable: '平台票据暂未更新，保留原凭据', rate_limited: '营地请求受限，稍后重试', network: '营地连接失败，稍后重试', protocol: '营地续期响应异常，稍后重试', identity: '营地续期身份不一致，已停止写入', protected: '共存或未知来源账号不自动续期' }
    super(messages[kind] || '营地续期暂未完成')
    this.name = 'CampSessionError'
    this.kind = kind
    this.code = String(code)
  }
}
function varint (value) {
  let n = BigInt(value)
  if (n < 0n) throw new CampSessionError('protocol')
  const bytes = []
  do { let byte = Number(n & 127n); n >>= 7n; if (n) byte |= 128; bytes.push(byte) } while (n)
  return Buffer.from(bytes)
}
export function encodeSessionFields (fields) {
  return Buffer.concat(fields.map(([key, value]) => {
    if (typeof value === 'number' || typeof value === 'bigint') return Buffer.concat([varint(key * 8), varint(value)])
    const bytes = Buffer.isBuffer(value) ? value : Buffer.from(String(value), 'utf8')
    return Buffer.concat([varint(key * 8 + 2), varint(bytes.length), bytes])
  }))
}
export function decodeSessionFields (input) {
  const bytes = Buffer.from(input)
  if (!bytes.length || bytes.length > MAX_BYTES) throw new CampSessionError('protocol')
  let offset = 0
  const read = () => {
    let n = 0n
    for (let i = 0; i < 10; i++) {
      if (offset >= bytes.length) throw new CampSessionError('protocol')
      const b = bytes[offset++]
      n |= BigInt(b & 127) << BigInt(i * 7)
      if (!(b & 128)) return n
    }
    throw new CampSessionError('protocol')
  }
  const result = new Map()
  let fieldCount = 0
  while (offset < bytes.length) {
    if (++fieldCount > 512) throw new CampSessionError('protocol')
    const tag = read()
    const key = Number(tag >> 3n), wire = Number(tag & 7n)
    if (!key || key > 536870911) throw new CampSessionError('protocol')
    if (wire === 0) result.set(key, read())
    else {
      const size = wire === 2 ? Number(read()) : wire === 1 ? 8 : wire === 5 ? 4 : -1
      if (size < 0 || !Number.isSafeInteger(size) || offset + size > bytes.length) throw new CampSessionError('protocol')
      result.set(key, bytes.subarray(offset, offset + size)); offset += size
    }
  }
  return result
}
const text = (map, key) => Buffer.isBuffer(map.get(key)) ? map.get(key).toString('utf8') : ''
function checkAccount (account) {
  if (!['qq', 'wechat'].includes(account?.loginPlatform)) throw new CampSessionError('protected')
  if (!/^\d+$/.test(String(account.userId)) || !account.token) throw new CampSessionError('auth_expired')
}
function checkCode (code, ticket = false) {
  const n = Number(code)
  if (!Number.isFinite(n)) throw new CampSessionError('protocol')
  if (n === 0) return
  if (n === -30003) throw new CampSessionError('auth_expired', n)
  if (n === -30107 || n === -32002 || n === 429) throw new CampSessionError('rate_limited', n)
  throw new CampSessionError(ticket && [40030, 42002].includes(n) ? 'ticket_invalid' : 'protocol', n)
}

export function createCampSessionProtocol ({ fetchImpl = fetch, sign = buildSpecialEncodeParam, decodeKey = decodeEncodeResUserKey, now = Date.now, timeoutMs = 15000 } = {}) {
  const common = account => ({
    'Content-Encrypt': '', 'Accept-Encrypt': '', NOENCRYPT: '1', 'User-Agent': 'okhttp/4.9.1', 'X-Client-Proto': 'https',
    cchannelid: '10003391', cclientversioncode: '2057971306', cclientversionname: '10.114.0826', ccurrentgameid: '20001', cgameid: '20001',
    cgzip: '1', cisarm64: 'true', crand: String(now()), csupportarm64: 'true', csystem: 'android', csystemversioncode: '35', csystemversionname: '15',
    cpuhardware: 'qcom', gameid: '20001', tinkerid: '2057971306_64_0', userid: String(account.userId), token: account.token,
    'x-log-uid': account.xLogUid || crypto.randomUUID(), specialEncodeParam: sign()
  })
  async function request (url, headers, body, protobuf, ticket = false) {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    try {
      const response = await fetchImpl(url, { method: 'POST', headers, body, signal: controller.signal, size: MAX_BYTES })
      const raw = Buffer.from(await response.arrayBuffer())
      if (raw.length > MAX_BYTES) throw new CampSessionError('protocol')
      const headerCode = response.headers.get('returncode')
      if (headerCode !== null && headerCode !== '') checkCode(headerCode, ticket)
      if (!response.ok) throw new CampSessionError(response.status === 429 ? 'rate_limited' : 'network', response.status)
      if (protobuf) {
        if (ticket && raw.length === 0) throw new CampSessionError('ticket_unavailable')
        if (!/application\/(?:x-)?proto/i.test(response.headers.get('content-type') || '')) throw new CampSessionError('protocol')
        const result = decodeSessionFields(raw)
        if (result.has(1) && typeof result.get(1) !== 'bigint') throw new CampSessionError('protocol')
        checkCode(BigInt.asIntN(32, result.get(1) || 0n), ticket)
        if (!Buffer.isBuffer(result.get(3)) || !result.get(3).length) throw new CampSessionError(ticket ? 'ticket_unavailable' : 'protocol')
        return decodeSessionFields(result.get(3))
      }
      let result
      try { result = JSON.parse(raw.toString('utf8')) } catch { throw new CampSessionError('protocol') }
      if (result?.returnCode === undefined) throw new CampSessionError('protocol')
      checkCode(result.returnCode, ticket)
      return result.data
    } catch (error) {
      if (error instanceof CampSessionError) throw error
      throw new CampSessionError('network')
    } finally { clearTimeout(timer) }
  }
  const protobuf = (endpoint, account, fields, ticket = false) => request(MAIN + endpoint, { ...common(account), istrpcrequest: 'true', 'Content-Type': 'application/proto; charset=UTF-8' }, encodeSessionFields(fields), true, ticket)
  return {
    async refreshTicket (account) {
      checkAccount(account)
      if (!account.refreshToken) throw new CampSessionError('ticket_missing')
      if (account.loginPlatform === 'qq') {
        const data = await protobuf('/sso/qqrefreshtoken', account, [[1, account.refreshToken]], true)
        const accessToken = text(data, 1)
        if (!accessToken) throw new CampSessionError('protocol')
        const expiresIn = Number(data.get(2) || 0n)
        return { accessToken, refreshToken: text(data, 3) || account.refreshToken, expiresIn: Number.isSafeInteger(expiresIn) && expiresIn > 0 && expiresIn <= 10 * 365 * 86400 ? expiresIn : 0 }
      }
      // 老网关返回以 refreshToken 为键的映射，只能取自己的条目，禁止取第一个账号。
      const fields = { cChannelId: '10003391', cClientVersionCode: '2057971306', cClientVersionName: '10.114.0826', cCurrentGameId: '20001', cGameId: '20001', cGzip: '1', cSystem: 'android', cSystemVersionCode: '35', cSystemVersionName: '15', cRand: String(now()), userId: account.userId, token: account.token, refreshToken: account.refreshToken }
      const data = await request(LEGACY + '/user/refreshweixintoken', { ...common(account), 'Content-Type': 'application/x-www-form-urlencoded' }, new URLSearchParams(fields).toString(), false, true)
      const own = data?.[account.refreshToken]
      if (!own?.accessToken || typeof own.accessToken !== 'string') throw new CampSessionError('protocol')
      return { accessToken: own.accessToken, refreshToken: typeof own.refreshToken === 'string' && own.refreshToken ? own.refreshToken : account.refreshToken, expiresIn: 0 }
    },
    async renewSession (account) {
      checkAccount(account)
      const fields = [[1, BigInt(account.userId)], [2, account.token], [3, account.loginPlatform === 'qq' ? 'qq' : 'wx'], [7, 1], [10, 0], [11, 0], [17, account.xLogUid || crypto.randomUUID()]]
      for (const [key, value] of [[6, account.accessToken], [12, account.openId || account.appOpenid], [19, account.payToken], [20, account.pf], [21, account.pfKey], [22, account.refreshToken]]) if (value) fields.push([key, value])
      const data = await protobuf('/sso/applogin', account, fields)
      if (typeof data.get(1) !== 'bigint' || String(data.get(1)) !== String(account.userId)) throw new CampSessionError('identity')
      const token = text(data, 2)
      if (!token) throw new CampSessionError('protocol')
      const patch = { token }
      const strings = { 3: 'accessToken', 4: 'appOpenid', 5: 'avatar', 6: 'bigAvatar', 9: 'encodeRes', 17: 'icon', 18: 'nickname', 19: 'payToken', 20: 'pfKey', 24: 'refreshToken', 27: 'snsnickname', 31: 'uin', 33: 'userName', 35: 'userSig', 37: 'pf' }
      for (const [number, key] of Object.entries(strings)) { const value = text(data, Number(number)); if (value) patch[key] = value }
      if (patch.encodeRes) {
        try { patch.userKey = decodeKey(patch.encodeRes) } catch { throw new CampSessionError('protocol') }
        if (!patch.userKey) throw new CampSessionError('protocol')
      }
      return patch
    }
  }
}
export default createCampSessionProtocol()
