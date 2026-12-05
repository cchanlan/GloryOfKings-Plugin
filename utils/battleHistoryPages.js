/** 首页每次重新取；成功通过首页可见性检查后，短期复用同一查询者的历史页。 */
export function createBattleHistoryPages ({ fetchPage, now = Date.now, ttlMs = 5 * 60 * 1000, maxEntries = 120 } = {}) {
  const pages = new Map()
  const pending = new Map()
  const keyOf = (target, requester, option, cursor) => JSON.stringify([String(target), String(requester || ''), Number(option), String(cursor)])
  return {
    async get (target, requester, { option = 0, lastTime = 0 } = {}) {
      // 首页不能缓存：用它确认最新战绩及当前的访问权限。
      if (!lastTime) return fetchPage(target, requester, { option, lastTime })
      const key = keyOf(target, requester, option, lastTime)
      const cached = pages.get(key)
      if (cached?.expires > now()) return structuredClone(cached.value)
      if (pending.has(key)) return structuredClone(await pending.get(key))
      const request = (async () => {
        const response = await fetchPage(target, requester, { option, lastTime })
        if (Number(response?.returnCode) === 0 && response.data && response.data.invisible !== true && Array.isArray(response.data.list)) {
          pages.delete(key)
          pages.set(key, { expires: now() + ttlMs, value: structuredClone(response) })
          while (pages.size > maxEntries) pages.delete(pages.keys().next().value)
        }
        return response
      })()
      pending.set(key, request)
      try { return structuredClone(await request) } finally { pending.delete(key) }
    }
  }
}
