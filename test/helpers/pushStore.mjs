/** 在内存中加载真实 pushStore 源码，只替换宿主、网络和存储边界；不读取生产配置。 */
import fs from 'node:fs'
const sourceUrl = new URL('../../utils/pushStore.js', import.meta.url)
const dataUrl = source => 'data:text/javascript;base64,' + Buffer.from(source).toString('base64')
const reject = `() => { throw new Error('test must not use production I/O') }`
const ioUrl = dataUrl(`export const io = { profile: null, battle: null, profiles: 0, battles: 0, archives: [] }`)
export const { io } = await import(ioUrl)
const silent = { debug () {}, info () {}, warn () {}, error () {}, mark () {} }
globalThis.logger ??= silent
const mocks = {
  'node:fs': `export default { existsSync: () => false, statSync: ${reject}, readFileSync: ${reject}, writeFileSync: ${reject} }`,
  'node-karin': 'export const logger = {debug(){},info(){},warn(){},error(){},mark(){}}',
  './yamlUtils.js': `export const readYamlFile = () => ({}); export const writeYamlFile = ${reject}`,
  './safeStore.js': `export const quarantineCorrupt = ${reject}`,
  './api.js': `import { io } from ${JSON.stringify(ioUrl)}; export default { async getProfile() { io.profiles++; return io.profile }, async getMoreBattleList() { io.battles++; return io.battle } }`,
  './cache.js': 'export default {get(){},set(){}}',
  './hotState.js': 'export const hotBox = (key, value) => value',
  './battleArchive.js': `import { io } from ${JSON.stringify(ioUrl)}; export const archiveBattles = (camp, list) => io.archives.push({camp, list})`,
  './rankStore.js': "export const normalizeName = name => String(name || '').trim() || '无名召唤师'",
  './groupIndex.js': 'export const detectLeftGroups = () => []',
  '#components': "export const PluginData = '/__gok_test_no_production_data__'"
}
const source = fs.readFileSync(sourceUrl, 'utf8').replace(/^import (.+?) from (['"])([^'"]+)\2;?$/gm, (line, names, quote, specifier) => {
  const target = specifier in mocks ? dataUrl(mocks[specifier]) : specifier.startsWith('.') ? new URL(specifier, sourceUrl).href : specifier
  return `import ${names} from ${JSON.stringify(target)}`
})
export const pushStore = await import(dataUrl(source))
