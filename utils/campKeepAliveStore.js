/** 宿主接线：生产账号只在此读取，维护状态不含 token、Cookie 或刷新凭据。 */
import fs from 'node:fs'
import path from 'node:path'
import { PluginData } from '#components'
import authStore from './authStore.js'
import protocol from './campSessionProtocol.js'
import { createCampKeepAlive, credentialVersion } from './campKeepAlive.js'
import { writeFileAtomic, quarantineCorrupt } from './safeStore.js'
import { hotBox } from './hotState.js'
import { sendMaster } from './masterMsg.js'
const filename = path.join(PluginData, 'CampKeepAlive.json')
const stateStore = {
  load () {
    if (!fs.existsSync(filename)) return { version: 1, accounts: {} }
    try {
      const data = JSON.parse(fs.readFileSync(filename, 'utf8'))
      if (!data || data.version !== 1 || !data.accounts || Array.isArray(data.accounts) || typeof data.accounts !== 'object') throw new Error('invalid maintenance state')
      return data
    } catch (error) { quarantineCorrupt(filename, '[营地保活]'); throw error }
  },
  save (state) { writeFileAtomic(filename, JSON.stringify(state)) }
}
export function saveSessionCredentials (id, expected, patch) {
  const current = authStore.getAccount(id)
  if (!current || credentialVersion(current) !== credentialVersion(expected)) return null
  const allowed = new Set(['token', 'userKey', 'encodeRes', 'accessToken', 'refreshToken', 'appOpenid', 'avatar', 'bigAvatar', 'icon', 'nickname', 'payToken', 'pfKey', 'snsnickname', 'uin', 'userName', 'userSig', 'pf', 'resetAuthState'])
  const safe = Object.fromEntries(Object.entries(patch).filter(([key]) => allowed.has(key)))
  return authStore.upsertAccount({ ...safe, userId: String(id) })
}
export const globalCampKeepAlive = createCampKeepAlive({
  accounts: { list: () => authStore.listAccounts(), get: id => authStore.getAccount(id) },
  protocol, stateStore, saveCredentials: saveSessionCredentials,
  markInvalid: id => authStore.markAuthFailure(id, '营地保活确认登录态已失效'),
  notify: sendMaster,
  lock: hotBox('campKeepAlive.lock', { running: false })
})
