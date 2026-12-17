/** 每小时只检查本地到期表；每个直接扫码全局账号正常每天维护一次。 */
import { globalCampKeepAlive } from '../utils/campKeepAliveStore.js'
export class CampKeepAlive extends plugin {
  constructor () {
    super({ name: '王者全局账号保活', dsc: '按账号维护扫码登录态，保护 App 共存账号', event: 'message', priority: 5000, rule: [] })
    this.task = [{ name: '王者全局账号保活', cron: '0 17 * * * *', fnc: () => this.maintain(), log: false }]
  }
  async maintain () {
    try {
      const result = await globalCampKeepAlive.run()
      const renewed = result.results.filter(item => item.status === 'ok' && !item.skipped).length
      const partial = result.results.filter(item => item.status === 'partial' && !item.skipped).length
      if (renewed) logger.info(`[营地保活] 已维护 ${renewed} 个全局账号`)
      if (partial) logger.warn(`[营地保活] ${partial} 个账号已完成营地续期，平台票据暂未更新`)
    } catch (error) { logger.error(`[营地保活] 本轮未完成（${error?.name || 'Error'}），稍后重试`) }
  }
}
