/** 全局账号维护编排。依赖注入，不导入宿主、不读真实账号，便于隔离验证。 */
import crypto from 'node:crypto'
export const KEEP_ALIVE_DAY_MS = 24 * 60 * 60 * 1000
export const KEEP_ALIVE_RETRY_MS = 60 * 60 * 1000
export function credentialVersion (account = {}) {
  return crypto.createHash('sha256').update(JSON.stringify(['userId', 'loginPlatform', 'token', 'accessToken', 'refreshToken', 'userKey', 'encodeRes'].map(key => String(account[key] || '')))).digest('hex')
}
const iso = value => new Date(value).toISOString()
const dueAt = entry => Date.parse(entry?.nextAttemptAt) || 0
const permanent = new Set(['auth_expired', 'ticket_missing', 'ticket_invalid', 'identity'])
export function createCampKeepAlive ({ accounts, protocol, stateStore, saveCredentials, markInvalid = () => {}, notify = async () => false, now = Date.now, pause = ms => new Promise(resolve => setTimeout(resolve, ms)), lock = { running: false }, gapMs = 1500 }) {
  return {
    async run ({ sendNotice = true } = {}) {
      if (lock.running) return { busy: true, results: [] }
      lock.running = true
      try {
        const state = stateStore.load()
        state.accounts ||= {}
        const results = []
        const notices = []
        for (const snapshot of accounts.list().filter(account => account?.isGlobalDefault === true)) {
          const id = String(snapshot.userId), version = credentialVersion(snapshot)
          let account = accounts.get(id)
          if (!account?.isGlobalDefault || credentialVersion(account) !== version) continue
          const old = state.accounts[id] || {}
          let entry = old.version === version ? { ...old } : { version }
          const at = now()
          const commit = () => { state.accounts[id] = entry; stateStore.save(state) }
          const notice = () => {
            const key = entry.status === 'partial' ? 'partial:ticket_unavailable' : `${entry.version}:${entry.status}:${entry.reason || ''}:${entry.code || ''}`
            if (entry.status !== 'ok' && entry.status !== 'protected' && entry.status !== 'unsupported' && entry.noticeKey !== key) notices.push({ id, key, reason: entry.reason, status: entry.status })
          }
          if (account.loginPlatform === 'app' || !['qq', 'wechat'].includes(account.loginPlatform)) {
            const status = account.loginPlatform === 'app' ? 'protected' : 'unsupported'
            if (entry.status !== status) { entry.status = status; entry.checkedAt = iso(at); commit() }
            results.push({ id, status }); continue
          }
          if (account.authInvalid) {
            if (entry.status !== 'needs_login') { entry.status = 'needs_login'; entry.reason = 'auth_expired'; entry.checkedAt = iso(at); commit() }
            notice(); results.push({ id, status: entry.status }); continue
          }
          if (entry.status === 'needs_login' || dueAt(entry) > at) {
            notice(); results.push({ id, status: entry.status || 'skipped', skipped: true }); continue
          }
          entry.lastAttemptAt = iso(at)
          entry.nextAttemptAt = iso(at + KEEP_ALIVE_RETRY_MS)
          commit()
          try {
            let ticketUnavailable = false
            const ticketAge = at - (Date.parse(entry.ticketRefreshedAt) || 0)
            if (!entry.ticketRefreshedAt || ticketAge < 0 || ticketAge >= KEEP_ALIVE_DAY_MS) {
              let ticket
              try { ticket = await protocol.refreshTicket(account) } catch (error) {
                if (account.loginPlatform !== 'qq' || error?.kind !== 'ticket_unavailable') throw error
                // 一些旧 QQ 授权在此接口只返回空响应。不得清空票据，也不能阻断已验证的营地自动续期。
                ticketUnavailable = true
              }
              if (ticket) {
                // 刷新票据可能立即轮换：先同步写回，再发下一步，不能到整轮结束才保存。
                const next = saveCredentials(id, account, { accessToken: ticket.accessToken, refreshToken: ticket.refreshToken })
                if (!next) throw Object.assign(new Error('credential conflict'), { kind: 'conflict' })
                account = next
                entry.version = credentialVersion(account)
                entry.ticketRefreshedAt = iso(now())
                if (ticket.expiresIn > 0) entry.oauthExpiresAt = iso(now() + ticket.expiresIn * 1000)
                commit()
                }
            }
            if (!account.isGlobalDefault || !['qq', 'wechat'].includes(account.loginPlatform)) throw Object.assign(new Error('account changed'), { kind: 'conflict' })
            const patch = await protocol.renewSession(account)
            const renewed = saveCredentials(id, account, { ...patch, resetAuthState: true })
            if (!renewed) throw Object.assign(new Error('credential conflict'), { kind: 'conflict' })
            entry = { ...entry, version: credentialVersion(renewed), status: ticketUnavailable ? 'partial' : 'ok', reason: ticketUnavailable ? 'ticket_unavailable' : '', code: '', sessionRefreshedAt: iso(now()), lastSuccessAt: ticketUnavailable ? (entry.lastSuccessAt || '') : iso(now()), nextAttemptAt: iso(now() + KEEP_ALIVE_DAY_MS) }
            if (!ticketUnavailable && entry.noticeKey === 'partial:ticket_unavailable') entry.noticeKey = ''
            commit()
            if (ticketUnavailable) notice()
            results.push({ id, status: entry.status, ...(ticketUnavailable ? { reason: 'ticket_unavailable' } : {}) })
          } catch (error) {
            const kind = ['auth_expired', 'ticket_missing', 'ticket_invalid', 'rate_limited', 'network', 'protocol', 'identity', 'conflict'].includes(error?.kind) ? error.kind : 'storage'
            if (kind === 'auth_expired') markInvalid(id)
            const current = accounts.get(id)
            entry.version = credentialVersion(current || account)
            entry.status = permanent.has(kind) ? 'needs_login' : 'retry'
            entry.reason = kind
            entry.code = /^-?\d{1,12}$/.test(String(error?.code || '')) ? String(error.code) : ''
            entry.nextAttemptAt = iso(now() + KEEP_ALIVE_RETRY_MS)
            commit(); notice()
            results.push({ id, status: entry.status, reason: kind })
          }
          await pause(gapMs)
        }
        if (sendNotice && notices.length) {
          const message = ['王者全局账号保活提醒', ...notices.map(item => `• 营地 ${item.id}：${item.status === 'needs_login' ? '现有凭据无法续期，请重新扫码登录' : item.status === 'partial' ? '营地自动续期已完成，平台票据暂未更新，保留原凭据后续重试' : '本次维护未完成，稍后自动重试'}`)].join('\n')
          if (await notify(message)) {
            for (const item of notices) if (state.accounts[item.id]) state.accounts[item.id].noticeKey = item.key
            stateStore.save(state)
          }
        }
        return { busy: false, results }
      } finally { lock.running = false }
    }
  }
}
