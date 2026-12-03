/** 营地返回的观战能力优先；旧接口没有能力字段时才用历史模式兜底。 */
export const WATCHABLE_GAME_TYPE = new Set([4, 14])

/** 兼容营地布尔值和字符串；字段缺失时保留未知状态。 */
export function watchFlag (value) {
  if (value === true || value === 1 || value === '1' || value === 'true') return true
  if (value === false || value === 0 || value === '0' || value === 'false') return false
  return undefined
}

export function isWatchableMode (gameType, gaming = {}) {
  if (watchFlag(gaming.canBeWatch) === true) return true
  const supported = watchFlag(gaming.gameTypeCanBeWatch)
  if (supported !== undefined) return supported
  return WATCHABLE_GAME_TYPE.has(Number(gameType))
}
