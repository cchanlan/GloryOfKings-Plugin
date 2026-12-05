/** 只调整已通过归属检查的候选顺序，不新增账号、不缓存战绩或绕过隐私。 */
export function createBattleVisibilityRouter ({ now = Date.now, ttlMs = 5 * 60 * 1000, maxEntries = 500 } = {}) {
  const denied = new Map()
  const scope = (target, requester) => JSON.stringify([String(target || ''), String(requester || '')])
  const read = (target, requester) => {
    const key = scope(target, requester)
    const entries = denied.get(key)
    if (entries) {
      for (const [id, expires] of entries) if (expires <= now()) entries.delete(id)
      if (!entries.size) denied.delete(key)
    }
    return entries
  }
  return {
    order (candidates, target, requester) {
      const entries = read(target, requester)
      if (!entries?.size) return candidates
      // 本人自查优先级保持不变；账号是否可用/限流仍由原传输层判断。
      const self = String(candidates[0]?.auth?.userId || '') === String(target || '') ? candidates.slice(0, 1) : []
      const rest = candidates.slice(self.length)
      return [...self, ...rest.filter(c => !entries.has(String(c.auth?.userId))), ...rest.filter(c => entries.has(String(c.auth?.userId)))]
    },
    observe (target, requester, accountId, response) {
      if (Number(response?.returnCode) !== 0 || !response?.data) return
      const key = scope(target, requester)
      const id = String(accountId || '')
      if (!id) return
      const entries = read(target, requester) || new Map()
      if (response.data.invisible === true) entries.set(id, now() + ttlMs)
      else if (response.data.invisible === false || response.data.list?.length || response.data.isGaming) entries.delete(id)
      if (entries.size) {
        denied.delete(key)
        denied.set(key, entries)
        while (denied.size > maxEntries) denied.delete(denied.keys().next().value)
      } else denied.delete(key)
    }
  }
}
