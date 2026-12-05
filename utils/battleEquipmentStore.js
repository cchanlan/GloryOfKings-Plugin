import path from 'node:path'
import { PluginData } from '#components'
import { createBattleEquipmentService } from './battleEquipment.js'

// 查询与推送共用一份缓存；懒加载详情函数，避免与 battleDetailImage 循环初始化。
const battleEquipment = createBattleEquipmentService({
  fetchDetail: async (...args) => (await import('./battleDetailImage.js')).fetchBattleDetail(...args),
  cachePath: path.join(PluginData, 'BattleEquipmentCache.json'),
  logger: { warn: message => globalThis.logger?.warn?.(message), info: message => globalThis.logger?.info?.(message) }
})
export default battleEquipment
