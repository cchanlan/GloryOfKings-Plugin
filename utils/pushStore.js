/**
 * 战绩推送 / 开局提醒的数据层。
 *
 * 数据源只有一个：营地战绩列表 /game/morebattlelist（ApiService.getMoreBattleList）。
 * 2026-08-22 实跑测试账号完整抓到一局的开始与结束，证实一次请求就能同时喂两个功能：
 *   19:08  isGaming=true   gaming={巅峰赛 hero519 dur=7 start=1787396452}  list[0].gameSeq=1787395410
 *   19:16  isGaming=false  gaming=null                                     list[0].gameSeq=1787396363
 * isGaming 翻转与新场次进入 list 是同一时刻发生的，所以不需要两个轮询任务、不需要两次请求。
 *
 * 三个实测出来的坑（光看返回体猜不出来，改动前务必先看）：
 * 1. straightWin / straightLose 不可用：上面那局明确赢了，两个字段仍是 0/0。连胜自己从 list 连续段算。
 * 2. 列表里的 oldMasterMatchScore / newMasterMatchScore 在巅峰赛场次才有意义。
 *    排位赛场次也会带上这两个字段（实测「排位赛 三排」一局 old=new=1795），但前后相等，
 *    表示这局不影响巅峰分 —— 所以判据是 old != new，不是「字段有没有值」。
 *    真正没打过巅峰赛的号这两个字段才是 0（data/BattleList.json 那份缓存 30 场全是 0）。
 *    巅峰分拿不到时回落到 roleJobName + stars 显示段位星数变化。
 * 3. stars 的语义随段位体系变化：旧体系「最强王者」按 roleJob 小编号每 5 星一段
 *    （段内星 0~5 循环，2026-07 底赛季切换前的数据实测 roleJob=23~26）；新体系
 *    「荣耀王者」恒为 roleJob=16、stars 直接是累计星数。所以判升降优先比 roleJob
 *    编号，编号没变时星数差才是真实变动。
 * 4. **roleJobName 对历史对局返回的是「查询那一刻玩家的当前段位」，不是该局结束时的段位**
 *    （2026-10-15 查实，详见 resolvePrevRankName 的注释）。同一批请求里所有历史局名字
 *    完全相同，于是 `jobFrom` 恒等于 `jobTo`，代码里「段位 A → B」那条分支实际永远走不到，
 *    起点段位名只能靠 roleJob 编号反推。
 *
 * 纯计算逻辑（连胜、筛新场次、文案）都放在这个文件里而不是 apps/ 下，
 * 因为 apps/*.js 的 `extends plugin` 依赖 Yunzai 注入的全局，脱离 Bot 环境 import 就崩，没法单测。
 */
import fs from 'node:fs'
import path from 'path'
import { readYamlFile, writeYamlFile } from './yamlUtils.js'
import { quarantineCorrupt } from './safeStore.js'
import ApiService from './api.js'
import cache from './cache.js'
// 批内待落盘队列必须跨热重载共享，否则热重载会吞掉旧实例攒下的 patch（见 utils/hotState.js）
import { hotBox } from './hotState.js'
import { archiveBattles } from './battleArchive.js'
// 营地昵称里常有私有区图标和不可见字符，直接拼进文案会显示成豆腐块或整段空白，
// 清洗规则和排行榜是同一套，复用 rankStore 的实现。
// 再导出一次：apps/gameRecordPush.js 拼战绩文案时也要洗名字，
// 让它只依赖 pushStore 这一个数据层，不用再单独引 rankStore
import { normalizeName } from './rankStore.js'
export { normalizeName }
// ⚠️ 必须 **import 一次再 export** —— 只写 `export { x } from './y.js'` 是**转出**，
//    本文件作用域里没有 `x` 这个绑定，同文件里调用它就是 `ReferenceError: x is not defined`
//    （2026-09-20 踩过：decideHint 里调 isWatchableMode 直接炸，见文件里那处注释）
import { isWatchableMode } from './watchMode.js'
// 段位高低的判据（大段位层级）与「跳变」的判据都在段位趋势那边，同一套口径只留一份实现
import { rankBand, isRankJump } from './rankTrend.js'
// ⚠️ 依赖方向：groupIndex 只 import yamlUtils / #components，**不回头 import 本文件**，
//    所以这里反向引用它不会成环。退群判据必须用实时的 gml（见 detectLeftGroups 的注释）
import { detectLeftGroups } from './groupIndex.js'
import { PluginData } from '#components'

const PUSH_FILE = path.join(PluginData, 'GameRecordPush.yaml')

/**
 * 深拷贝。优先 `structuredClone`（Node 17+ 全局），拿不到时退回 JSON 往返 ——
 * 订阅项里只有字符串/数字/布尔，JSON 往返语义完全够。能力探测是必要的：
 * 插件会被装在各种 Node 版本上跑，这里不该成为启动即崩的那一行。
 */
const deepCopy = typeof structuredClone === 'function'
  ? structuredClone
  : (value) => JSON.parse(JSON.stringify(value))

/**
 * 订阅表的解析结果缓存：`{ mtimeNs, size, data }`。data 是整张表（qq -> 订阅项）。
 *
 * ## 为什么必须有它
 *
 * 这张表被读写得极频繁，而且**都在同步循环里**：推送轮询给每个退避中的订阅
 * 减一次 skipTicks，用户规模下是几百次「整表读 + 整表写」。实测（2026-09-26）
 * 一张 400 条记录 / 155KB 的表，单次 parse 198ms + stringify 89ms ——
 * 几百次就是**一分多钟的同步阻塞**，而那段循环里一个 await 都没有，
 * 事件循环完全停摆（表现就是「定时任务一跑，机器人整个僵住」）。
 *
 * 缓存靠**文件指纹**失效，不靠写入方主动通知：这张表的写入方有指令、日报、推送轮询
 * 好几处，逐个加失效调用一定会漏，漏一处就是「用户刚关掉的推送又自己开回来了」。
 * 指纹判定对写入方零要求。
 *
 * ⚠️ `currentList()` 返回的是**缓存本体**，只给本文件内部用，调用方不得修改。
 * 对外的 `loadPushList()` 一律返回拷贝 —— 调用方拿到的表可以随便改，
 * 而写盘失败时也不会留下「内存有、盘上没有」的脏缓存。
 */
let listCache = null

/**
 * 取文件的指纹。文件不存在或 stat 失败时返回 null。
 *
 * 用 `bigint: true` 拿**纳秒级**的 mtimeNs，而不是毫秒级的 mtimeMs：毫秒精度下同一
 * 毫秒内的两次写会得到同一个值，只能靠 size 兜底，而「改了个等长的值」（skipTicks
 * 5→4 就是）size 也不变 —— 那就漏判了。纳秒精度下这个窗口小到可以忽略。
 *
 * ⚠️ 纳秒精度的上限取决于文件系统（ext4 纳秒、NTFS 约 100 纳秒、FAT 只有 2 秒），
 *    所以它不是绝对保证。真正的保证来自写入方：`savePushList` 写完会主动把缓存
 *    对齐过去，不依赖指纹；指纹只用来接住「用户手改了文件」这类外部改动。
 */
function fingerprint () {
  try {
    const stat = fs.statSync(PUSH_FILE, { bigint: true })
    return { mtimeNs: stat.mtimeNs, size: stat.size }
  } catch {
    return null
  }
}

/** 拿缓存里的整张订阅表（**不拷贝**）。调用方不得修改返回值 */
function currentList () {
  const fp = fingerprint()
  if (!fp) {
    listCache = null
    return {}
  }
  if (listCache && listCache.mtimeNs === fp.mtimeNs && listCache.size === fp.size) return listCache.data

  try {
    const data = readYamlFile(PUSH_FILE)
    const list = data?.pushList
    const value = list && typeof list === 'object' ? list : {}
    listCache = { mtimeNs: fp.mtimeNs, size: fp.size, data: value }
    return value
  } catch (error) {
    // 解析失败要把坏文件隔离出去（留证 + 打日志），理由见 utils/safeStore.js。
    // 隔离后文件不在了，下次读会走上面 !fp 那条路返回空表
    quarantineCorrupt(PUSH_FILE, error, '[王者推送]')
    listCache = null
    return {}
  }
}

/* ------------------------------------------------------------------ 订阅存取 */

/**
 * 读取订阅表（返回**拷贝**，调用方随便改）。文件缺失或内容损坏时返回空表，不抛错——
 * 这个文件由 index.js 启动时创建成 { pushList: {} }，但用户手动编辑坏了也不该让定时任务挂掉。
 *
 * 「坏了返回空表」有个隐蔽的副作用必须堵住：轮询和指令都会在读完之后写回，
 * 空表会被 savePushList 固化下来，于是「文件坏了」变成「所有人的订阅都没了」，
 * 而且一行日志都没有。所以解析失败时把坏文件隔离出去（留证 + 打日志），
 * 详见 utils/safeStore.js。
 *
 * @returns {Record<string, object>} qq -> 订阅项
 */
export function loadPushList () {
  return deepCopy(currentList())
}

/** 整表写回。只在指令场景用（开启/关闭订阅），轮询里一律走 mergeSubState / mergeSubStates */
export function savePushList (pushList) {
  const data = { pushList: pushList || {} }
  writeYamlFile(PUSH_FILE, data)

  // 写盘之后把缓存对齐到刚写下去的内容。存的是拷贝：调用方常常是
  // `savePushList(list)` 之后就 return，但也可能顺手再改 list，存引用会让缓存跟着变。
  // ⚠️ 顺序不能反 —— 必须先写盘成功再更新缓存，写盘抛错时缓存保持旧值，
  //    下次读会因指纹对不上而重新读盘，不会出现「内存新、盘上旧」的假象
  const fp = fingerprint()
  listCache = fp ? { mtimeNs: fp.mtimeNs, size: fp.size, data: deepCopy(data.pushList) } : null
}

/**
 * 批内待落盘的 patch。null = 当前不在批里。
 * 见 beginSubBatch / endSubBatch。
 *
 * ⚠️ 跨热重载共享（`hotBox`，2026-10-06 修）。这是本轮唯一一处**真数据丢失**的模块级状态：
 *    `checkOne` 的结构是 `beginSubBatch()` → `await checkOneInner(...)` → `finally endSubBatch()`。
 *    热重载若正好落在那段 `await` 中间，模块重新求值 → `pendingPatches` 变成新的 `null`；
 *    等旧实例的 `finally` 跑到 `endSubBatch()` 时，它操作的是**新实例的** `pendingPatches`（null），
 *    于是 `return 0` —— **旧实例攒下的那一批 patch 直接丢掉**：
 *    战绩游标、上下线基准、退避计数、开播提示全没写盘。
 *    退避计数丢了后果最重（注释里写过：漏了就永远停在原地，等于把自适应节流整个关掉，
 *    每个离线号每轮都真查一次，正是 -30107 的来源）。
 *
 * 对照：同文件的 `listCache` 是**纯缓存**，热重载丢它只是重新读一次盘，无害，故不锚。
 */
const S = hotBox('pushStore.pendingPatches', { pendingPatches: null })

/**
 * 开始一个「订阅写批」。
 *
 * 一轮检查单个订阅会分好几处写同一条记录（战绩游标、上下线基准、开播提示、退避计数…），
 * 每处都整表读改写一次。用户规模下那是几百毫秒一次的同步阻塞，而它们改的是**互不重叠的
 * 字段**，没有任何一处需要读到前一处刚写的值 —— 攒起来最后写一次，结果完全等价。
 *
 * ⚠️ 批内 `mergeSubState` 的返回值是**乐观的 true**（此刻还不知道订阅在不在），
 *    所以**不要在批内靠返回值判断订阅是否存在**，那个判断请用 loadPushList()。
 * ⚠️ 不支持嵌套：已经在批里时返回 false，调用方自己保证成对。
 *
 * @returns {boolean} 是否成功开批（false = 已经在批里）
 */
export function beginSubBatch () {
  if (S.pendingPatches) return false
  S.pendingPatches = []
  return true
}

/**
 * 结束批并把攒下的 patch 一次落盘。
 * @returns {number} 实际写入的条数（订阅已被删掉的会跳过，不计入）
 */
export function endSubBatch () {
  const patches = S.pendingPatches
  S.pendingPatches = null
  if (!patches?.length) return 0
  return mergeSubStates(patches)
}

/**
 * 字段级合并写回单个订阅。
 *
 * 轮询一轮要几十秒（串行 + 800ms 间隔），期间用户完全可能开启或关闭订阅。
 * 如果拿轮询开始时的旧快照整体写回，用户这期间的改动会被静默覆盖掉，
 * 表现出来就是「刚关了推送又自己开回来了」。所以每次写之前重新读一遍再合并。
 * 订阅已被删除时不重建，直接返回 false。
 *
 * @param {string|number} qq 订阅者 QQ
 * @param {object} patch 要合并进去的字段
 * @returns {boolean} 是否写入成功（在批里时恒为 true，见 beginSubBatch 的警告）
 */
export function mergeSubState (qq, patch) {
  const key = String(qq)
  // 在批里：只攒不写，批结束时统一落盘
  if (S.pendingPatches) {
    S.pendingPatches.push([key, patch])
    return true
  }

  const list = deepCopy(currentList())
  if (!list[key]) return false

  list[key] = { ...list[key], ...patch }
  savePushList(list)
  return true
}

/**
 * 批量字段合并写回。语义与逐条调 `mergeSubState` 完全一致，只是把 N 次
 * 「整表读 + 整表写」合并成 1 次。
 *
 * 推送轮询里对**每个退避中的订阅**都要把 skipTicks 减一，用户规模下那是几百次全表
 * 读改写（155KB 的表单次约 287ms）—— 几百次就是一分多钟的同步阻塞。攒起来一次写完。
 *
 * ⚠️ 只在**批结束时**读表，所以期间用户改过订阅（文件指纹变了）会自动拿到最新那份，
 *    逐条合并进去，不会整表覆盖掉用户刚做的改动。订阅已被删除的跳过、不重建。
 *
 * @param {Array<[string|number, object]>} patches 要合并的 (qq, patch) 列表
 * @returns {number} 实际写入的条数
 */
export function mergeSubStates (patches) {
  if (!patches?.length) return 0

  const list = deepCopy(currentList())
  let count = 0
  for (const [qq, patch] of patches) {
    const key = String(qq)
    // 订阅已被删除时不重建，理由同 mergeSubState
    if (!list[key]) continue
    list[key] = { ...list[key], ...patch }
    count += 1
  }

  if (count) savePushList(list)
  return count
}

/**
 * 每个订阅之间的间隔。rankStore 用 600ms 拉 profile 能稳定跑完 20+ 账号，
 * morebattlelist 返回体比 profile 大一个量级，这里保守一档取 800ms。
 */
export const REQUEST_INTERVAL = 800

/** 对方隐藏了主页，这类账号永远拿不到战绩，不必重试 */
const CODE_PROFILE_HIDDEN = -10107

/**
 * `-30032 用户不存在`：这个营地号在营地侧取不到数据。
 *
 * ⚠️ 和 -10107 是**同一件事的两个码**（实测同一时刻 profile 端点回 -10107、
 *    战绩端点回 -30032），别只管一个 —— 原来漏了它，导致这类号永远在「每轮失败」
 *    却什么都不报（见 fetchLatest 的注释）。
 */
const CODE_USER_NOT_EXIST = -30032

/** fetchLatest 的特殊返回：账号隐藏了战绩 */
export const FETCH_HIDDEN = Symbol('hidden')

/** 一次推送最多详细列几场，多出来的只报数量，避免轮询间隔内打了好几局把群刷炸 */
export const MAX_DETAIL_BATTLES = 3

/** 英雄总表的内存缓存键与有效期（秒）。表内容几乎不变，只有新英雄上线才需要更新 */
const HERO_MAP_CACHE_KEY = 'gok:heroNameMap'
const HERO_MAP_TTL = 6 * 60 * 60

/**
 * 离线退避的档位：不活跃多久（毫秒）→ 检查间隔是 cron 的几倍。
 * `multiplier: null` 表示用配置的封顶值。
 *
 * 用**倍数**而不是绝对分钟，是因为 Yunzai 的 task cron 在 constructor 里注册就固定了、
 * 运行时改不了，所以降频只能在应用层按 tick 跳过。用倍数就不必解析 cron 表达式，
 * 而且用户把 battleResultCron 从 2 分钟改成 5 分钟时，整套策略跟着缩放。
 *
 * 档位从长到短排列，取第一个命中的。
 */
const IDLE_BACKOFF_STEPS = [
  { afterMs: 3 * 3600 * 1000, multiplier: null },
  { afterMs: 1 * 3600 * 1000, multiplier: 3 },
  { afterMs: 0, multiplier: 2 }
]

/** 离线最长退避到几倍 cron 间隔。1 = 关闭自适应，全程按 cron 轮询 */
export const DEFAULT_IDLE_BACKOFF_MAX = 5

/**
 * 「最近打过」的判定窗口（秒）。只开战绩推送、没有 profile 信号的订阅靠它判活跃：
 * 玩家真在连着打时每 15 分钟左右就有一局进列表，30 分钟没有新场次基本就是收工了。
 */
const RECENT_BATTLE_WINDOW = 30 * 60

export const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

const toInt = value => {
  const num = Number(value)
  return Number.isFinite(num) ? Math.trunc(num) : 0
}

/* --------------------------------------------------------------- 订阅开关 */

/**
 * 一条订阅上所有的推送开关。
 *
 * 这份清单必须是**全的**：`disableSubFlag` 靠它判断「还有没有别的开关开着」，
 * 漏一个就会在关掉某个开关时把整条订阅删掉，连带把漏掉那个也静默关了。
 * 加新的推送种类时记得往这里补一项。
 *
 * battle / online 在 apps/gameRecordPush.js，daily / weekly / monthly 在 apps/battleReport.js，
 * 五者共用 GameRecordPush.yaml 的同一条记录（group / campId / roleName 都是现成的）。
 * 群报的订阅不在这里——那是按群存的，见 utils/groupReportStore.js。
 *
 * ⚠️ 这份清单里**只有会播报的推送**。曾经还有一个 `onlineStatus`——它不播报，只用来标记
 *    「这是自动补建出来的影子订阅，给 `#谁在打游戏` 垫名单用」。整套影子订阅机制已在
 *    2026-09-26 废除：那份名单现在由群成员索引现算、查看时现刷（apps/whoIsPlaying.js），
 *    不需要任何订阅记录垫底。别把它加回来。
 */
export const SUB_FLAGS = ['battle', 'online', 'daily', 'weekly', 'monthly']

/**
 * 某个开关是否开着。
 * battle 要按「缺字段算开着」处理——首个版本的订阅没写这个字段，
 * 其余几个都是后加的，缺失就是没开。
 */
export function isFlagOn (sub, key) {
  if (!sub) return false
  return key === 'battle' ? sub.battle !== false : sub[key] === true
}

/** 这条订阅还有任何一路推送开着吗 */
export function hasAnyFlag (sub) {
  return SUB_FLAGS.some(key => isFlagOn(sub, key))
}

/**
 * 关掉一路推送。全部开关都关了才把整条订阅删掉，别留个空壳占着轮询名额。
 *
 * 判「是不是全关了」必须过 SUB_FLAGS 全集。早先这里只看 battle / online，
 * 于是先 #开启日报推送 再 #关闭战绩推送 会把整条记录 delete，日报跟着静默失效。
 *
 * @param {string|number} qq 订阅者 QQ
 * @param {'battle'|'online'|'daily'|'weekly'|'monthly'} key 要关掉的开关
 * @returns {{wasOn: boolean, removed: boolean}} wasOn 为假时什么都没改
 */
export function disableSubFlag (qq, key) {
  const id = String(qq)
  const list = loadPushList()
  const sub = list[id]
  if (!sub) return { wasOn: false, removed: false }

  if (!isFlagOn(sub, key)) return { wasOn: false, removed: false }

  sub[key] = false
  const removed = !hasAnyFlag(sub)

  if (removed) delete list[id]
  else list[id] = sub

  savePushList(list)
  return { wasOn: true, removed }
}

/* --------------------------------------------------------------- 推送群 */

/**
 * 这条订阅要推到哪些群。
 *
 * 历史上 `group` 是**单值**字符串（一个用户只能推一个群，换群开启就把旧群顶掉），
 * 后来加了 `groups` 数组支持多群。两个字段同时读并去重，是为了兼容老订阅：
 * 老记录只有 `group`，新记录两者都写（`group` 保留第一个群，给只认单值的旧代码兜底）。
 *
 * @param {object} sub 订阅项
 * @returns {string[]} 群号数组，已去重去空
 */
export function subGroups (sub) {
  const out = []
  const push = value => {
    // ⚠️ 排除 0 / 非正数：`String(0)` 得 `"0"`，是个**像群号的假值**，
    //    会让 `if (id)` 成立、往名单里塞一个永远不会存在的群 `"0"`。
    //    （实测 `subGroups({group:0, groups:[1,2]})` 曾返回 `["0","1","2"]`。）
    //    后果：send 会对 `"0"` 调 pickGroupSafe 白拿一次群（多一条 warn），
    //    且 `isJunkSub` 会因为 groups 非空而不判它是空壳订阅。
    const n = Number(value)
    if (Number.isFinite(n) && n <= 0) return

    const id = String(value ?? '').trim()
    if (id && !out.includes(id)) out.push(id)
  }

  push(sub?.group)
  if (Array.isArray(sub?.groups)) sub.groups.forEach(push)

  return out
}

/**
 * 这条订阅是不是「空壳」——**既没有任何一路推送开着，也没有推送目标群**。
 *
 * ⚠️ 判据不能用 `hasAnyFlag`：它对**缺失**的 `battle` 字段按「开着」算（为了兼容首个
 * 版本写下的订阅，那些记录没有这个字段），而空壳恰好也没有 `battle` 字段，会被它
 * 误判成正式订阅。所以这里要求开关**显式为 true**。
 *
 * 空壳是怎么来的：`#开启在线状态` 把隐身标记（`optedOut`）清掉之后，如果这个人本来就
 * 没开任何推送，记录里就只剩个 `{}`。留着它有害无益 —— `checkAll` 的 entries 过滤走
 * `isFlagOn(sub,'battle')`（缺字段算开着），于是这条空壳会被收进轮询名单：每轮白占
 * 一个请求预算（`MAX_REQUESTS_PER_ROUND` 才 6 个）、白等一次 800ms 错峰，
 * 而且它**永远清不掉**（`hasAnyFlag` 恒为真，`disableSubFlag` 也碰不到它）。
 *
 * ⚠️ 「有推送目标群」的订阅一律不算空壳：用户开着 battle 但还没打过、groups 是空的，
 * 那是他明确要的推送；首个版本的订阅同样没有 `battle` 字段，靠群号把它认出来。
 */
export function isJunkSub (sub) {
  if (!sub) return true
  if (subGroups(sub).length) return false
  return !SUB_FLAGS.some(key => sub[key] === true)
}

/**
 * 把群号并进订阅的推送群列表，返回要写回的字段。
 * `group` 恒等于列表第一项：只认单值 `group` 的旧代码路径至少还能推到一个群。
 * @returns {{groups:string[], group:string, added:boolean}}
 */
export function withSubGroup (sub, groupId) {
  const id = String(groupId ?? '').trim()
  const groups = subGroups(sub)
  const added = Boolean(id) && !groups.includes(id)
  if (added) groups.push(id)

  return { groups, group: groups[0] || '', added }
}

/**
 * 从订阅的推送群列表里摘掉一个群。
 * @returns {{groups:string[], group:string, removed:boolean, empty:boolean}}
 *   empty 为真表示一个群都不剩了，调用方应该顺手把开关整个关掉
 */
export function withoutSubGroup (sub, groupId) {
  const id = String(groupId ?? '').trim()
  const groups = subGroups(sub)
  const rest = id ? groups.filter(item => item !== id) : groups

  return {
    groups: rest,
    group: rest[0] || '',
    removed: rest.length !== groups.length,
    empty: rest.length === 0
  }
}

/* --------------------------------------------------- 退群清理（一次落盘） */

/**
 * 把「人已经退了的群」从订阅上处理掉，**整表只读改写一次**。
 *
 * ## 为什么要它
 *
 * 推送的投放判据从头到尾只有 `subGroups(sub)` —— 发消息时 `pickGroupSafe(group)`
 * 拿到群就发，**从来不校验订阅者本人在不在那个群里**。于是人退群之后，订阅记录还在、
 * 群号还有效，插件就永远往那个群推他的战绩。
 * （这段归属闸门在 2026-09-26「定时任务不再卡死」那笔重构里被当成影子订阅机制的一部分
 * 误删了 —— 实际上它是独立的，删完 `groupsOfMember` 就成了全仓库没人调用的死代码。）
 *
 * ## ⭐ 五路推送都是「这个人的事」，人走了就一起停
 *
 * `pushList` 是**按 QQ 存**的一张表，五路推送全都往 `subGroups(sub)` 发：
 * - `battle` / `online`：他的战绩、他的上下线
 * - `daily` / `weekly` / `monthly`：他的个人日报/周报/月报 ——
 *   出图用的是**订阅者自己的号**（`battleReport.pushOne` → `buildView(campId, qq)`），
 *   发到他订阅的那个群。**群报告是另一套**（`#王者群日报`，住 `data/GroupReportPush.yaml`），
 *   压根不读这张表。
 *
 * 所以五路一视同仁：人退群 = 这些内容在那个群没人要了。
 *   `{ battle: true, daily: true, groups: ['G1','G2'] }` + 退 G1
 *   → `{ battle: true, daily: true, groups: ['G2'] }`（G2 照旧）
 *   `{ battle: true, daily: true, groups: ['G1'] }` + 退 G1
 *   → 整条删掉（一个能发的群都不剩）
 *
 * ## 记录的去留
 *
 * - 还有群在 → 摘掉退了的那些，其余原样
 * - 群退光了 → 整条删掉。留着只会在 `entries` 里白占一个请求预算
 *   （轮询循环里的 `sent += 1` 是**无条件**的）加一次 800ms 错峰
 * - `optedOut: true` → **永远留着**（缩成只剩标记本身）。它是「别把我列进 #谁在打游戏」
 *   的隐身标记，跟群列表无关，人重新进群之后依然算数，绝不能顺手清掉
 *
 * ⚠️ 只有「**确定**退了」才动。`detectLeftGroups` 返回 `ok: false`（拿不到成员缓存）
 *    时必须原样放行 —— 冷启动/适配器没连上时把所有人判成退群，等于一次把推送全停掉。
 *
 * ⚠️ 这个函数**天然幂等**，别再加「和上一轮比有没有变」的护栏：
 *    删掉的记录下一轮 `table[qq]` 直接不存在；缩成 `{optedOut:true}` 的下一轮
 *    `subGroups` 为空、`gone` 里那几个群已经不在列表里 → 走「无事可做」那条 `continue`。
 *
 * @param {Record<string, string[]>} gone qq -> 确定已退的群号数组
 * @param {Record<string, object>} [list] 已读好的订阅表（就地改，省一次整表读）。
 *   不传就自己 loadPushList。传了的话**调用方要接着用这个对象**，它已经被改过了
 * @returns {{cleared: number, stopped: number}} cleared 摘掉的群数，stopped 整条停掉的订阅数
 */
export function dropLeftGroups (gone, list = null) {
  const ids = Object.keys(gone || {})
  if (!ids.length) return { cleared: 0, stopped: 0 }

  const table = list || loadPushList()
  let cleared = 0
  let stopped = 0
  // ⚠️ 落盘用独立的 changed：任一路径改过就写。虽然现在是「改了就一定动 counts」，
  //    但把判据绑在计数上，将来加一条不动计数的分支就会静默丢改动
  //    （内存里改了、盘上没写，下一轮读回来又是旧的）。
  let changed = false

  for (const qq of ids) {
    const sub = table[qq]
    if (!sub) continue

    const left = new Set(gone[qq].map(String))
    const all = subGroups(sub)
    const rest = all.filter(gid => !left.has(gid))
    // 退的群压根不在这条订阅的列表里 —— 无事可做（也顺便保证了幂等）
    if (rest.length === all.length) continue

    const dropped = all.length - rest.length

    // 还有别的群在 → 摘掉退了的那些，两个字段一起维护（`group` 恒为列表首项）
    if (rest.length) {
      table[qq] = { ...sub, groups: rest, group: rest[0] || '' }
      cleared += dropped
      changed = true
      logger.mark(`[王者推送] ${qq} 已退 ${dropped} 个推送群，已摘掉`)
      continue
    }

    // 群退光了。隐身标记跟群列表无关，必须留（存量记录缩成只剩标记本身）
    if (sub.optedOut === true) {
      table[qq] = { optedOut: true }
      cleared += dropped
      changed = true
      logger.mark(`[王者推送] ${qq} 已退 ${dropped} 个推送群，保留隐身标记`)
      continue
    }

    // 一个能发的群都不剩了 → 整条停掉
    delete table[qq]
    stopped += 1
    cleared += dropped
    changed = true
    logger.mark(`[王者推送] ${qq} 已退全部推送群，订阅已停`)
  }

  if (changed) savePushList(table)
  return { cleared, stopped }
}

/**
 * 退群巡检：读表 → 判定 → 清理，**一次到位**。给所有投放路径共用。
 *
 * ## 为什么必须是一个共用函数
 *
 * 退群清理只挂在 `checkAll`（战绩推送那条 cron）里是**盖不全**的：
 * `daily` / `weekly` / `monthly` 走的是 battleReport 自己注册的三个 cron task
 * （`pushAll('daily')` …），压根不经过 `checkAll`；而 admin 也可能把
 * `battleResultCron` 留空 —— 那时 `checkAll` 的 task 根本不会注册，
 * 日历推送却照跑。两条路各写一份必然漂移，所以收在这里一处。
 *
 * ## 调用时机
 *
 * 两条投放路径的开头各调一次即可（都是几十秒一次的定时任务，开销可忽略）：
 * - `checkAll`（战绩/上下线，cron 那条）
 * - `battleReport.pushAll`（日报/周报/月报，三个 cron）
 * 判定是纯内存读（`Bot.gml`）+ 一张表的读改写，**不发任何请求**。
 *
 * ⚠️ 拿不到成员缓存时 `detectLeftGroups` 返回 `ok: false`，这里直接返回全 0
 *    —— 冷启动/适配器没连上时一个人都不许动。
 *
 * @param {Record<string, object>} [list] 已读好的订阅表（就地改）。不传自己读
 * @returns {{cleared: number, stopped: number, ok: boolean}}
 */
export function sweepLeftGroups (list = null) {
  const table = list || loadPushList()
  const left = detectLeftGroups(
    Object.entries(table).map(([qq, sub]) => ({ qq, groups: subGroups(sub) }))
  )
  if (!left.ok) return { cleared: 0, stopped: 0, ok: false }

  const { cleared, stopped } = dropLeftGroups(left.gone, table)
  return { cleared, stopped, ok: true }
}

/* ------------------------------------------------------- 连胜/连败里程碑 */

/**
 * 开始额外播报的连胜/连败场次。到这个数之后**每一场**都播，文案按具体场次取。
 * 之下不播：2 连胜起战绩文案里本来就有一行 `🔥 当前 N 连胜`（见 buildBattleMessage），
 * 里程碑是在那之上单独拎出来的一条，太早喊就成了每局都在刷。
 */
export const STREAK_MIN = 3

/**
 * 1–100 连逐场专属文案，下标 0 对应第 1 场；额外播报仍从 STREAK_MIN 起。
 * 连胜逐步昂扬，连败逐步低落并逐句劝停。正文不靠替换数字凑数，也不随机回抽。
 * 不重复玩家名、不限定游戏模式；只有对应场次才能使用该句里的里程碑描述。
 */
const WIN_STREAK_TEXTS = [
  // 1–10 连
  '首战告捷，今天的开场很漂亮。',
  '好事成双，手感正在一点点升温。',
  '节奏连起来了，这股小火苗烧得正旺！',
  '攻守都踩在点上，胜利开始与你合拍！',
  '一只手已数不完这份精彩，状态渐入佳境！',
  '每次出手都更笃定，优势正在稳稳铺开！',
  '配合与操作一起发亮，这波发挥值得喝彩！',
  '锋芒藏不住了，整片战场都看见你的进步！',
  '离开场时又强了一截，掌声已经提前响起！',
  '两位数的战绩亮起来了，属于你的好戏正式开场！',
  // 11–20 连
  '热身的序章翻过，真正的攻势正在展开！',
  '脚下的节拍越来越快，胜利一路为你伴奏！',
  '这份锐气正在成形，每一次交锋都更有底气！',
  '突破口接连打开，你的节奏已经带动全场！',
  '漂亮操作串成了线，这一程走得意气风发！',
  '进攻的号角越吹越响，对手开始追不上你的步伐！',
  '优势在指尖汇聚，整场局势因你而鲜活！',
  '每一次推进都有回声，这股气势谁都看得见！',
  '锋线已被层层撕开，下一声喝彩正在路上！',
  '二十面胜旗迎风扬起，这份战绩足够让全场起立！',
  // 21–30 连
  '风开始顺着你的方向吹，攻势正一浪高过一浪！',
  '战场的节奏握在手里，每一步都踏得铿锵有力！',
  '积攒的锋芒全部亮出，这一刻你就是焦点！',
  '胜利的鼓点敲得更密，整条战线都在向前！',
  '半百征途已过半程，势如破竹的篇章正在铺展！',
  '每一场都是新的证明，锐不可当绝非偶然！',
  '你的名字开始自带回响，登场便有山呼般的喝彩！',
  '一路冲破层层阻挡，疾风也要追赶你的身影！',
  '积蓄的力量已成洪流，再高的壁垒也挡不住锋芒！',
  '三十场捷报连成战歌，今天的舞台由你领唱！',
  // 31–40 连
  '战鼓震开了沉寂，这支凯歌已经响彻峡谷！',
  '前路的阻力接连瓦解，锋刃所向尽是突破！',
  '奔涌的气势再上层楼，满场目光都追随着你！',
  '烈风卷起胜利的旗角，你正站在风头最盛处！',
  '每次交锋都写下重音，这部战歌越奏越雄浑！',
  '整片战场为你的节奏沸腾，冲锋的回响一声胜过一声！',
  '层层防线在攻势中松动，属于你的优势已经铺满全局！',
  '披着满身喝彩踏步而来，连疾风都成了你的仪仗！',
  '锋芒汇成耀眼长虹，这股冲劲已无人能够忽视！',
  '四十声捷报擂响战鼓，千军般的气魄扑面而来！',
  // 41–50 连
  '战旗掠过之处尽是欢呼，你的征程已卷起燎原之势！',
  '积累的荣光照亮整条战线，每一步都震得大地回响！',
  '攻势如雷霆接连落下，战场的高光正在由你续写！',
  '一路踏碎犹疑与阻碍，胜利的长风正托举你的锋芒！',
  '壮阔的战歌再添强音，所有喝彩此刻汇成巨浪！',
  '旗帜越过一重又一重高地，你的气势已经直冲云端！',
  '连绵捷报点燃了整座舞台，这场演出正迎来更强的高潮！',
  '雷鸣般的掌声为你开路，昂首所见皆是新的荣光！',
  '半百关口就在眼前，万千期待正凝成同一声呐喊！',
  '半百丰碑轰然立起！请让整座峡谷为这一刻欢呼！',
  // 51–60 连
  '越过丰碑仍有磅礴回响，你的征途已向更辽阔处展开！',
  '胜旗迎着烈风铺满天际，属于强者的气场正在席卷全场！',
  '每一场都像重锤落鼓，震得整片战场热血翻涌！',
  '凯旋的火光连成长龙，你正踏着雷鸣穿过重重关隘！',
  '这份战绩已自成旌旗，扬起便是全场沸腾的理由！',
  '风雷在前路汇聚，万众喝彩为你的攻势再添声威！',
  '荣光如烈日破云而出，再高的舞台也盛不下此刻锋芒！',
  '战歌冲破重重回音，你的名字已成为最响亮的那一节！',
  '气势奔腾如江河入海，这一路的精彩正在汇成壮阔史诗！',
  '六十道胜利光芒交汇，雷霆作鼓，长风为旗，为你奏凯！',
  // 61–70 连
  '史诗的卷轴迎风展开，每一次落笔都带着震撼全场的力量！',
  '汹涌攻势越过群峰，天地间仿佛只剩昂扬的凯旋之声！',
  '胜利的烈焰已映亮云海，你踏过的每一程都留下灼目荣光！',
  '万千喝彩汇作惊雷，这一刻的气魄足以让整座舞台震颤！',
  '长虹贯穿层云，属于你的战旗正在更高处猎猎作响！',
  '浩荡征程再添华章，山海般的声浪都在应和你的脚步！',
  '每一场胜利都重若千钧，叠起的荣光已高耸入云！',
  '战歌响到云端之外，谁能不为这股磅礴气势屏息！',
  '群峰在身后渐次铺开，你正带着万丈光芒逼近新的巅顶！',
  '七十场全胜连缀成史诗，擂响最雄壮的战鼓，为这征程加冕！',
  // 71–80 连
  '史诗仍在轰鸣中延伸，你的锋芒已照彻整片战场！',
  '一场胜利就是一次雷霆落笔，这卷传奇正写得天地回响！',
  '无边喝彩冲开云幕，万道光芒都朝着你的旗帜聚拢！',
  '奔涌的荣耀如星河倾落，战场为你升起最盛大的礼赞！',
  '百胜长路已过四分之三，携满身风雷，直面更高处的荣光！',
  '千重回声齐奏凯歌，这份气魄已把所有目光牢牢点燃！',
  '胜旗掀起漫天金色浪潮，你正走在传奇最耀眼的中央！',
  '层层高峰在脚下成为来路，眼前的天幕仍被你的锋芒划亮！',
  '整座峡谷的声浪合而为一，为这势不可遏的征程放声呐喊！',
  '八十连胜铸成恢宏巨碑，风雷齐鸣，万众起立，见证传奇再临！',
  // 81–90 连
  '巨碑之后再启壮阔新章，每一步都带着撼动全场的力量！',
  '烈烈战旗直指苍穹，席卷而来的欢呼已如万潮奔腾！',
  '你把一次次交锋写成惊雷，这份光芒正在照亮传奇的穹顶！',
  '星河般的荣光在此汇流，全场的热血都被这一程彻底点燃！',
  '群峰之上仍有你的旗帜，万丈声威正向更辽阔的天地铺开！',
  '凯歌震彻长空，所有赞叹都化作迎接你的盛大仪仗！',
  '一整片天幕都盛满胜利的光，这场传奇已让人难以移开目光！',
  '浩荡荣光卷起万重浪，战鼓与心跳一同奔向最震撼的终章！',
  '巅峰的回响正迎面轰鸣，让最热烈的呐喊响遍每一个角落！',
  '百胜殿堂已在眼前，举起漫天胜旗，为这不凡征程齐声喝彩！',
  // 91–100 连
  '倒数的号角已经吹响，每一场捷报都在叩响传奇殿堂的大门！',
  '万众声浪震动穹顶，距百胜更近一步的你正闪耀如烈日！',
  '所有积蓄的荣光汇成洪流，奔向那座即将点亮的百胜丰碑！',
  '凯歌与惊雷同奏，最后这段征程的每一步都足以写入传奇！',
  '只差五场便抵百胜，五道关隘之前，漫天战旗为你昂扬而立！',
  '百胜之巅只余四阶，携九十六场荣光，踏出震撼全场的脚步！',
  '三场之遥就是百胜华章，此刻万千喝彩都在为你汇聚力量！',
  '距离百胜仅剩两场，整座峡谷屏息仰望，等待传奇的最强回响！',
  '只差最后一场，战鼓擂满天地，所有目光共同见证百胜之前的璀璨瞬间！',
  '百战百捷，百面胜旗铺满苍穹！让凯歌响彻峡谷，让万众为你起立——这一刻，传奇以你为名！'
]

const LOSE_STREAK_TEXTS = [
  // 1–10 连
  '开局有些不顺，先放下手机缓一缓。',
  '手感还没找回来，暂停一下比急着再开更好。',
  '这阵逆风有点凉，先休息一会儿再说。',
  '节奏悄悄散了，退出匹配喝口水吧。',
  '屏幕上的失利有些刺眼，先停下来走动几步。',
  '心里的小火苗低了些，关掉游戏歇歇手。',
  '这一程走得不太顺，别马上点开始，先透口气。',
  '连着受挫难免扫兴，放下这一局，去窗边看看。',
  '期待又落空了一回，今天不妨先收手。',
  '两位数的失利有点沉，暂停游戏，给自己一段安静时间。',
  // 11–20 连
  '原本轻快的心情慢慢淡了，先离开匹配界面吧。',
  '胜利迟迟没有回音，别继续等在队列里了。',
  '这一页战绩看着发闷，关掉它，去做点轻松的事。',
  '开场时的兴致有些凉了，先停玩，让脑子松一松。',
  '挫败感已经攒了一小堆，今天到这里，别急着追回来。',
  '再开的念头听着都有点累，按下退出，给手指放个假。',
  '屏幕亮着，心情却暗了几分，别打了，去吃点东西。',
  '这一串失利拖慢了呼吸，停下游戏，慢慢喝完一杯水。',
  '热闹的音效也难掩失落，先把声音关掉，离线休息吧。',
  '二十场败绩压在眼前，今天真的该收工了，别再点匹配。',
  // 21–30 连
  '期待像被风吹低了一截，暂停这段逆风，出去散散步。',
  '赢一场的愿望还悬着，先别追它，关游戏歇一阵。',
  '一局接一局，兴致却越来越薄，别继续消耗这份心情了。',
  '这条下坡路走得有些久，停玩吧，让脚步在屏幕外慢下来。',
  '快乐已经有些跟不上了，今天别再开局，换件舒心的小事。',
  '原本想放松，反而添了烦闷，退出游戏，把空闲留给自己。',
  '失利的回声反复响着，先结束这轮游戏，让耳边静一静。',
  '每次结算都添一点失望，别守着它了，离开手机休息。',
  '眼前这串记录像阴着的天，今天先停，去见见外面的光。',
  '三十次失利堆成了阴云，别再往里走，关掉游戏缓一缓。',
  // 31–40 连
  '欢快的开场像隔得很远，先停下，把注意力还给身边。',
  '期待一再被按低，今天就别再试了，离线做顿好吃的。',
  '这份沉闷已经拖了太久，退出队列，给自己一个清静的下午。',
  '胜负页面翻得人发倦，关上它吧，去找一首喜欢的歌。',
  '想赢的劲头里掺进了疲惫，别勉强开下一局，先好好休息。',
  '热情像杯慢慢凉掉的茶，今天停玩，重新倒杯热水暖暖手。',
  '又一次落空让人提不起劲，别留在大厅了，起身活动一下。',
  '一路的失落已经够多，先告别游戏，给这一天换个安排。',
  '屏幕里的喧闹显得空空的，退出吧，今天不必再争一个结果。',
  '四十场逆风让心情沉了下去，认真停玩一次，别拿休息去换下一局。',
  // 41–50 连
  '刚开始的期待快看不清了，先断开游戏，把这段灰暗搁在今天。',
  '一连串结算只剩沉默，别继续排队，给自己留点安静的空间。',
  '这份低落不该继续加重，今天关机休息，胜负留在屏幕里。',
  '按下开始也找不回轻松了，先别玩，去和熟悉的人聊点别的。',
  '失望像细雨落个不停，暂停游戏，给自己找个晴朗的小角落。',
  '又输一场的声音已经发闷，别再听下去了，离线走远一点。',
  '眼前的战绩像褪了颜色，今天到此为止，让生活添回一点色彩。',
  '倔着再开也很难感到快乐，先退出，别让这一串占满剩下的时间。',
  '疲惫把期待压得很低，关掉匹配吧，今天不需要再证明什么。',
  '半百失落已足够沉重。请结束今天的游戏，好好吃饭，好好休息。',
  // 51–60 连
  '空落落的感觉又多了一层，别再续上队列，把手机放远些吧。',
  '这段游戏时间已经没有轻盈可言，今天停止匹配，让自己慢下来。',
  '一次次落空让兴致悄然退场，别追着补回，先彻底离线。',
  '结算页像一扇总不开的窗，别再等了，关游戏去外面透口气。',
  '心情被这串败绩拖得发灰，今天请收手，做一件与输赢无关的事。',
  '胜利的念头越来越远，疲倦却越来越近，别开新局，先歇够再说。',
  '屏幕还在热闹，人却只剩沉闷，退出这片喧闹，安静待一会儿。',
  '反复的失落已经磨薄兴致，今天停玩吧，别再搭上本该轻松的时间。',
  '连期待都显得有些疲惫了，结束这轮游戏，让手和心情一起放松。',
  '六十场失利像一场漫长的雨，请别继续淋着了，关闭游戏，今天不再上线。',
  // 61–70 连
  '这片低气压久久不散，先离开游戏，把接下来的时间留给现实里的温暖。',
  '每次开局都像拖着旧失落，别再负着它前进，今天就此停玩。',
  '热情落得只剩淡淡余温，先退出账号，别让下一局接着消磨它。',
  '输赢已经挤走了原本的乐趣，请停止匹配，给生活让出一点位置。',
  '这份灰心一层层叠着，今天别碰开始按钮，去做些能让自己舒服的事。',
  '大厅的光也照不暖这阵失落，关掉它，去好好洗个热水澡吧。',
  '沉默比结算音还长了，别再进入下一局，离线给自己一点照顾。',
  '这段逆风只留下越来越重的倦意，请收起手机，今天的游戏结束了。',
  '快乐早已没跟上这段队列，取消匹配吧，别再为一个结果耗着。',
  '连叹气都显得疲倦。请停下今天所有对局，别再用下一场填补失落。',
  // 71–80 连
  '眼前仿佛只剩灰色的结算页，退出游戏吧，去看看真实的天空。',
  '想挽回的心情已经很沉，先别再打，把这份执拗轻轻放一放。',
  '这一串失利让时间也变得空空的，请结束游戏，把剩余时光还给自己。',
  '屏幕上的热闹与心情隔得越来越远，今天保持离线，让耳目都歇下来。',
  '这一程走得只剩沉沉倦意，别再耗下去了，关闭游戏去好好休息。',
  '每一次重开都背着更多失望，请停在这里，暂时别回到匹配大厅。',
  '那点期待像被阴云遮住了，别靠加赛追它，离开游戏换一段心情。',
  '这段体验已沉得让人不想说话，请别再继续，把安静留给休息。',
  '连再试一次都听着无力，取消开局吧，今天到这里已经足够。',
  '八十场失利，长久的低落不该再由下一局延续。请彻底收工，今天别玩了。',
  // 81–90 连
  '一再落空的心情需要被放过，关闭客户端吧，不必守着胜利才肯休息。',
  '这串记录已经冷得没有波澜，请离开对局，让平静从游戏外慢慢回来。',
  '所有热闹都像隔着一层雾，别继续匹配，先让自己从这份疲倦里走出来。',
  '输到此刻，沉闷已经盖过了期待，今天请保持下线，做点真正能放松的事。',
  '这一程只剩拖长的叹息，别再开启新局，把手机放下，认真歇一歇。',
  '再亮的结算动画也照不回兴致，请停止游戏，别用剩下的精力硬撑。',
  '想赢的愿望已被疲惫压得很低，今天别再追分或追胜，先安心休息。',
  '这份失落已经说不出新话，退出吧，让今天的对局就停在这一场。',
  '漫长的逆风让心情像落进暮色，请关游戏，去找一点与胜负无关的暖意。',
  '只剩一声很轻的叹息。请别再开了，今晚把时间留给饭菜、热水和休息。',
  // 91–100 连
  '等待翻盘的念头也疲倦了，今天退出游戏，不要为这一串再延长在线时间。',
  '这片灰暗不需要用下一局去回答，请停止匹配，允许今天就这样结束。',
  '每多一场都像把疲惫再写一遍，关掉客户端吧，别再重复这一段失落。',
  '连不甘都慢慢安静下来了，请别硬撑，把游戏彻底放到一边。',
  '百场关口不值得用失落凑齐，今天务必停玩，别再为了一个结果熬着。',
  '这一串败绩已经沉默得太久，请离开大厅，把尚有余温的时间留给自己。',
  '只剩结算声空空地响着，别再点击开始，让今天的游戏真正结束吧。',
  '漫长的落空已经耗尽这段乐趣，请关闭游戏，今天不要重新上线。',
  '不必再凑一个整百。请现在就退出，别让最后那一点不甘拖住休息。',
  '屏幕再亮，也照不回这一程失去的兴致。今天真的别再玩了：退出游戏，放下手机，好好休息，输赢就到这里为止。'
]

/** 超过 100 连仍显示真实场次，使用独立的百场后文案，不回落到低场次。 */
function streakText (type, count) {
  const win = type === 'win'
  const texts = win ? WIN_STREAK_TEXTS : LOSE_STREAK_TEXTS
  const text = texts[count - 1] || (win
    ? '百胜之后再续壮阔新章，战旗越过旧日巅峰，漫天凯歌为新的传奇齐鸣！'
    : '百场之后仍是沉沉失落，真的别继续了。现在退出游戏，把余下时间留给休息。')
  return `${win ? '🔥' : '🌧️'} ${count} 连${win ? '胜！' : '败，'}${text}`
}

/**
 * 算这一局要不要播连胜/连败，以及播什么。
 *
 * 3 连起**每一场都播**，1–100 连各有专属文案；超过 100 连使用独立兜底，显示真实场次。
 * 去重键是「类型 + 具体场次」（`win:4`），所以 3 连之后每多赢一场就是新键、会再播一条；
 * 同一场被重复轮询到时键没变，不会重播。连胜断了（type 变或归零）返回空 key，
 * 下次从 3 连重新开始播。
 *
 * 注意一轮补推多场时只按**最新一场**的连胜数播一条（calcStreak 从最新往前数），
 * 中间跨过的档位不会逐条补喊 —— 补推本身已经是异常情况，不该把消息量放大到 N 倍。
 *
 * @param {{type:'win'|'lose'|'', count:number}} streak calcStreak 的结果
 * @param {string} [notifiedKey] 订阅项里存的上次播报键（lastStreakKey）
 * @param {string} [name] 兼容旧调用保留；文案不再重复消息开头的玩家名
 * @returns {{text:string, key:string}} text 为空表示这局不用额外播报；key 一律写回订阅项
 */
export function streakMilestone (streak, notifiedKey = '', name = '') {
  const type = streak?.type
  const count = toInt(streak?.count)

  if ((type !== 'win' && type !== 'lose') || count < STREAK_MIN) {
    return { text: '', key: '' }
  }

  const key = `${type}:${count}`
  if (key === String(notifiedKey || '')) return { text: '', key }

  return { text: streakText(type, count), key }
}

/* ------------------------------------------------------------------ 拉取 */

/**
 * 拉取单个账号的最新战绩列表。
 * 形状照 rankStore.fetchOne：成功返回响应的 data，隐藏战绩返回 FETCH_HIDDEN，其它失败返回 null。
 *
 * 频控（-30107）不在这里处理：api.js 会按账号冷却并自动换号，只有全池都限流时才抛错，
 * 落到下面的 catch 直接跳过本轮——下一次轮询自然会重试。
 *
 * @param {string} campId 营地ID
 * @param {string} qq 属主QQ，必传——authStore 按属主取鉴权候选，传空会直接报「未找到登录态」
 */
export async function fetchLatest (campId, qq) {
  try {
    const res = await ApiService.getMoreBattleList(String(campId), String(qq), { option: 0, lastTime: 0 })
    const code = Number(res?.returnCode || 0)

    /**
     * ⚠️⚠️ 「这个营地号在营地侧取不到数据」有两个码，**必须都认**（2026-10-05 修）。
     *
     * 实测同一时刻：`getProfile` 回 `-10107 隐藏主页`，`getMoreBattleList` 却回
     * `-30032 用户不存在` —— 两个端点给的码不一样，说的却是同一件事。
     * 原来这里只判 -10107，于是 -30032 掉进下面的 `code !== 0` → `return null`
     * （= 当成**临时失败**）→ 轮询每轮照发请求、每轮都失败、**永远不收敛**，
     * 而且因为 null 被当成「这轮没拿到数据」，订阅表里连个错都看不出来。
     * 主人实测就撞在这个上：推送用的营地号被隐藏，20 小时一条推送都没有，
     * 而任何地方都说不出为什么。
     *
     * 两个码统一按「拿不到」处理（`FETCH_HIDDEN`），让上层能把这件事记进订阅项、进日志。
     */
    if (code === CODE_PROFILE_HIDDEN || code === CODE_USER_NOT_EXIST) {
      logger.debug(`[王者推送] ${campId} 营地侧取不到数据（${code}: ${res?.returnMsg || ''}）`)
      return FETCH_HIDDEN
    }

    if (code !== 0) {
      logger.debug(`[王者推送] ${campId} 返回异常码 ${code}: ${res?.returnMsg || ''}`)
      return null
    }

    // 隐藏战绩时 returnCode 是 0，靠 invisible 标记判断
    if (res?.data?.invisible) return FETCH_HIDDEN

    // 顺手归档，喂日报/周报。挂在这里而不是各调用方：轮询、#开启战绩推送 初始化游标、
    // 日报补页全都走 fetchLatest，一处就覆盖所有入口。
    // 玩家在线时轮询每 2 分钟拉一次第一页，这样数据是慢慢攒全的，日报周报读库就够，
    // 不用为了「本周」现翻十几页（第二页起每页只有 10 场，详见 battleArchive 文件头）
    if (res?.data?.list?.length) {
      try {
        archiveBattles(campId, res.data.list)
      } catch (error) {
        // 归档失败绝不能影响推送本身
        logger.debug(`[王者推送] ${campId} 归档失败: ${error.message}`)
      }
    }

    return res?.data || null
  } catch (error) {
    logger.debug(`[王者推送] 拉取 ${campId} 失败: ${error.message}`)
    return null
  }
}

/**
 * heroId → 英雄名 的映射。
 *
 * 战绩列表项只给 heroId 和 heroIcon，不给英雄名，得靠官网英雄总表翻译。
 * 官网 herolist.json 的 ename 就是营地这套 heroId（实测 519=敖隐、547=卢雅那、558=影 全对得上），
 * queryGameStats.js:254 也是这么用的。表不大但每次推送都拉一遍没必要，缓存 6 小时。
 * 拉失败返回空对象，文案会退化成「英雄519」，不影响推送本身。
 * @returns {Promise<Record<string, string>>}
 */
export async function getHeroNameMap () {
  const cached = cache.get(HERO_MAP_CACHE_KEY)
  if (cached) return cached

  try {
    const list = await ApiService.getHeroList()
    if (!Array.isArray(list) || !list.length) return {}

    const map = {}
    for (const hero of list) {
      if (hero?.ename == null) continue
      map[String(hero.ename)] = String(hero.cname || '')
    }

    cache.set(HERO_MAP_CACHE_KEY, map, HERO_MAP_TTL)
    return map
  } catch (error) {
    logger.debug(`[王者推送] 拉取英雄总表失败: ${error.message}`)
    return {}
  }
}

/**
 * 拉取账号的在线状态（上下线提醒用）。
 *
 * 走 /game/koh/profile，和战绩列表是两个不同的端点，所以开了上下线提醒的订阅
 * 每轮要多花一次请求。只有订阅里 online 为真时才该调这个。
 *
 * gameOnline 三态实测（2026-08-22 采样 20 个账号 × 多轮）：
 *   0 = 离线    1 = 在线（营地/游戏客户端开着，不在对局）    2 = 游戏中
 * 关键：**gameOnline=2 不等于在对局里**。同一账号出现过 gameOnline=2 而 isGaming=false
 * （在大厅、匹配中、翻战绩都算 2），真正在打的判据是战绩列表的 isGaming。
 * 所以上下线提醒（0 ↔ 非0）和开局提醒（isGaming）是两件独立的事，不会互相顶替。
 *
 * onlineTime / offlineTime 单独看都判不了状态（见文件头注释里 523924587 那个反例），
 * 而且 **offlineTime 在刚下线时不会立刻更新**（账号 1557825900 已经 gameOnline=0 时，
 * offlineTime 19:23 仍早于 onlineTime 20:16），所以在线时长不能靠这两个相减，
 * 要用推送自己记下的上线时刻（订阅项的 onlineSince）。
 * 只有在 gameOnline 非 0 时 onlineTime 是可信的「本次上线时刻」，可作 onlineSince 的初值。
 *
 * 还有第四种情况：**营地压根不给这个号的在线状态**，三个字段全 0（判据见 hasOnlineSignal）。
 * 营地里「在线状态」和「战绩」是两个独立的隐私开关，只关前者的号战绩照旧能读，
 * 所以不能因为在线状态是空的就顺带把战绩那一路也停掉。
 *
 * @returns {Promise<{gameOnline:number, onlineTime:number, offlineTime:number, roleName:string}|null|symbol>}
 */
export async function fetchOnlineState (campId, qq) {
  try {
    // 在线状态是公开资料，不需要营地的自我豁免 —— 显式要求轮转，别把本人号
    // 全天钉在推送轮询上（2026-11-09 教训：自查自的订阅把本人号打到 -30107，静默 12 小时）。
    const res = await ApiService.getProfile(String(campId), String(qq), { selfFirst: false })
    const code = Number(res?.returnCode || 0)

    // ⚠️ 和 fetchLatest 同一口径：两个码都表示「这个号在营地侧取不到数据」
    //    （实测 profile 端点回 -10107、战绩端点回 -30032，是同一件事）
    if (code === CODE_PROFILE_HIDDEN || code === CODE_USER_NOT_EXIST) return FETCH_HIDDEN

    if (code !== 0) return null

    const data = res?.data || {}
    const roles = data.roleList || []
    // 主角色认 targetRoleId，取不到就退回第一个（多角色账号只跟主角色的状态）
    const role = roles.find(r => r.roleId === data.targetRoleId) || roles[0]
    if (!role) return null

    return {
      gameOnline: toInt(role.gameOnline),
      onlineTime: toInt(role.onlineTime),
      offlineTime: toInt(role.offlineTime),
      roleName: String(role.roleName || '')
    }
  } catch (error) {
    // 频控同 fetchLatest：api.js 按账号冷却并换号，全池限流才抛到这里，跳过本轮即可
    logger.debug(`[王者推送] 拉取 ${campId} 在线状态失败: ${error.message}`)
    return null
  }
}

/* ------------------------------------------------------------------ 纯计算 */

/**
 * 从最新一场往前数连胜/连败。
 * gameresult: 1=胜 2=负，其它值（逃跑/未结算）中断计数。
 * 服务端的 straightWin / straightLose 实测赢了一局后仍是 0，不能用，只能自己算。
 * @param {Array<object>} list 战绩列表，服务端按时间倒序，list[0] 最新
 * @returns {{ type: 'win'|'lose'|'', count: number }}
 */
export function calcStreak (list = []) {
  const first = list[0]
  if (!first || (first.gameresult !== 1 && first.gameresult !== 2)) {
    return { type: '', count: 0 }
  }

  const target = first.gameresult
  let count = 0
  for (const item of list) {
    if (item?.gameresult !== target) break
    count += 1
  }

  return { type: target === 1 ? 'win' : 'lose', count }
}

/**
 * 筛出「上次推送之后」的新场次，按时间从旧到新返回（方便顺着讲「先赢后输」）。
 *
 * 为什么不只看 list[0]：轮询间隔 2 分钟，一局王者最快 5 分钟，正常不会漏，
 * 但机器人重启、频控退避、cron 被调长都会让一轮跳过好几局，只推最新一场就丢了中间的。
 * 用时间戳而不是 gameSeq 做筛选条件，是因为 gameSeq 只能判「等不等」，判不了「谁更新」。
 *
 * @param {Array<object>} list 战绩列表（倒序）
 * @param {object} sub 订阅项，用 lastGameSeq / lastGameTime 做游标
 * @returns {Array<object>} 新场次，从旧到新
 */
export function pickNewBattles (list = [], sub = {}) {
  if (!Array.isArray(list) || !list.length) return []

  const lastSeq = String(sub.lastGameSeq || '')
  const lastTime = toInt(sub.lastGameTime)

  // 游标为空 = 刚订阅还没初始化，此时不该把历史战绩当新的推出来
  if (!lastSeq && !lastTime) return []

  // 最新一场就是上次推过的那场，没有新战绩，最常见的情况，直接短路
  if (lastSeq && String(list[0]?.gameSeq || '') === lastSeq) return []

  // ⚠️⚠️ `lastGameTime` 缺失时**不能只靠时间条件**（2026-10-06 修）。
  //    `toInt('')` 得 0，而 `dtEventTime > 0` 恒真 —— 去重只剩 gameSeq 一条，
  //    于是只要游标指向的不是最新那场（比如指向中间某场），**整页 30 场**都会被
  //    当成新战绩推出去（刷屏）。实测：`{lastGameSeq:'1010', lastGameTime:''}`
  //    → `fresh.length = 30`（期望 10）。
  //
  //    缺口来自 `toggleOnline`（只写在线字段、不写战绩游标）和手工编辑存档，
  //    所以这种记录是可能存在的。时间条件失效时退回**按 seq 定位**：
  //    找到游标那一场，只取它**之前**（更新）的场次，语义与时间条件一致。
  const bySeqFallback = () => {
    if (!lastSeq) return null
    const idx = list.findIndex(item => String(item?.gameSeq || '') === lastSeq)
    // 游标那场已经翻出列表了（列表太短）：保守地认为「都是新的」，
    // 不能返回 [] —— 那会把真新战绩也吞掉，比多推更糟
    if (idx < 0) return list.slice()
    return list.slice(0, idx)
  }

  if (!lastTime) {
    const fallback = bySeqFallback()
    // 定位不到游标（lastSeq 为空，但前面已保证 lastSeq/lastTime 至少有一个）
    // 或列表里没有它时，返回整页是唯一不丢数据的选择
    if (fallback === null) return list.slice().reverse()
    return fallback.reverse()
  }

  const fresh = list.filter(item => {
    if (String(item?.gameSeq || '') === lastSeq) return false
    return toInt(item?.dtEventTime) > lastTime
  })

  return fresh.reverse()
}

/** 小段罗马数字：下标 0 是 I（该大段最高），往后依次降低，与 roleJob 编号同向递增 */
const SMALL_RANK_ROMAN = ['I', 'II', 'III', 'IV', 'V']

/**
 * 由「终点段位名 + 编号变化」反推**变化前**那一段的段位名。
 *
 * ⚠️ 为什么非要反推（2026-10-15 主人报「升段文案读着像掉星」时查出来的）：
 * 营地对**历史对局**返回的 `roleJobName` 是「查询那一刻玩家的当前段位」，**不是该局结束时的段位**。
 * 实测主人号 campId 1580886057：13:08 那局在归档里是「至尊星耀II」（刚打完那轮记下的），
 * 两小时后的收工推送里同一局已经变成「至尊星耀I」（当轮查询时的新段位）。
 * 后果是**同一批请求里所有历史局的名字全都相同**，`jobFrom` 恒等于 `jobTo`，
 * `formatScoreChange`/`formatStarChange` 里「段位 A → B」那条分支永远走不到，
 * 起点段位名凭空丢失 —— 收工文案变成「至尊星耀I 3 → 0星（升段）」，
 * 读起来像「掉了 3 星」。全量归档复算（1974 对相邻同段记录，编号变化 69 对）：
 * 编号差 ±1（正好差一小段）42 次，其余 27 次都是 ±5 以上的大跳（跨大段/赛季重置）。
 *
 * 可靠的只有 `roleJob` 小编号：**同一大段内编号连续且与段位高度同向**
 * （实测星耀 V/IV/III/II/I = 22/23/24/25/26，永恒钻石 I = 15）。
 * 所以只差一小段时（|diff| === 1）可以由终点名进退一格拿到起点名；
 * 差得更远就不敢猜了 —— 跨大段的编号根本不连续（钻石 I 是 15、星耀 V 是 22），
 * 而「星耀 I(26) → 王者(16)」这种升大段编号反而是降的，
 * 硬推必然编出一个假段位。返回空串让调用方保持原样，宁可不写名字也不写错名字。
 *
 * @param {string} jobTo 终点段位名（当前段位，可信）
 * @param {number} jobNumFrom 起点 roleJob 编号
 * @param {number} jobNumTo 终点 roleJob 编号
 * @returns {string} 起点段位名，推不出来时返回空串
 */
export function resolvePrevRankName (jobTo, jobNumFrom, jobNumTo) {
  const diff = toInt(jobNumTo) - toInt(jobNumFrom)
  if (Math.abs(diff) !== 1) return ''

  // 「至尊星耀II」拆成前缀「至尊星耀」+ 小段「II」；「最强王者」这类没有小段的直接放弃
  const m = String(jobTo || '').trim().match(/^(.*?)(I{1,3}|IV|V)$/)
  if (!m) return ''

  const idx = SMALL_RANK_ROMAN.indexOf(m[2])
  if (idx < 0) return ''

  // 编号涨 = 段位升 = 起点比终点低一档（罗马数字更大）；编号跌则反过来
  const prevIdx = idx + diff
  if (prevIdx < 0 || prevIdx >= SMALL_RANK_ROMAN.length) return ''

  return m[1] + SMALL_RANK_ROMAN[prevIdx]
}

/** 当前赛季王者段的 roleJob 编号：最强/非凡/无双/绝世/至圣/荣耀王者统一是 16 */
const KING_ROLE_JOB = 16
/** 刚升到王者、名字还滞后的那几颗星，称号固定是「最强王者」 */
const KING_LOW_STAR_TITLE = '最强王者'
const KING_LOW_STAR_MAX = 8

/**
 * 单场战绩的段位名，修掉营地「名字比编号慢一拍」的滞后。
 *
 * 实测（2026-10-22，主人号 campId 1580886057）：22:03 那局赢了、从星耀I 4星升到王者1星，
 * 接口返回的却是 `{ roleJobName: '至尊星耀I', roleJob: 16, stars: 1 }` ——
 * 编号和星数已经是新段位，名字还停在上一段；同一局下一轮轮询才变成「最强王者」。
 * 而归档只增不改（battleArchive.mergeIntoCache 遇到同 gameSeq 直接跳过），
 * 所以推送和收工文案读到的永远是那个滞后名。
 *
 * 判据是「赢了 + 名字没变 + 星数反而少了」：段内星数不会因为赢而减少，
 * 只可能是升段（段内星重置）。这时 roleJob 已经换成新段位编号，16 是王者段；
 * 刚升上去星数很小，称号按赛季固定是「最强王者」。
 *
 * ⚠️ 不能无条件把 roleJob=16 都当王者：归档里还有「永恒钻石IV + 编号 16 + 11~14 星」
 * 的样本（切角色混桶/名字长期不对），所以只认上面那组升段信号；
 * 星数超过 KING_LOW_STAR_MAX（升段后跨了小称号）就不猜，保持原样。
 *
 * @param {object} item 场次
 * @param {object} [prev] 时间上更早的一场
 * @returns {string} 校正后的段位名，取不到或无需校正时返回原值
 */
export function resolveBattleRankName (item, prev) {
  const job = String(item?.roleJobName || '').trim()
  if (!job || rankBand(job) === 7) return job
  if (toInt(item?.gameresult) !== 1 || !prev) return job
  if (String(prev?.roleJobName || '').trim() !== job) return job
  if (toInt(item?.roleJob) !== KING_ROLE_JOB) return job
  if (toInt(item?.stars) >= toInt(prev?.stars)) return job
  if (toInt(item?.stars) > KING_LOW_STAR_MAX) return job
  return KING_LOW_STAR_TITLE
}

/** 大段全名，下标 + 1 = rankBand（1 青铜 … 7 王者） */
const RANK_BAND_NAMES = ['倔强青铜', '秩序白银', '荣耀黄金', '尊贵铂金', '永恒钻石', '至尊星耀', '最强王者']
/** 编号差多少算跨了大段。与 rankTrend.js 的 JUMP_TOLERANCE 同口径 */
const CROSS_BAND_JOB_GAP = 3

/**
 * 由营地带回来的那一个段位名 + 起止编号，还原跨大段的起止段位名。
 *
 * 营地对一批战绩只给一个名字（见 resolvePrevRankName），跨大段时另一边必然丢失。
 * 但跨大段有固定形态：**起点一定是上一大段的 I，终点一定是下一大段的 V**
 * （升王者除外，王者没有小段）。所以看名字停在哪一边就能把另一边补出来：
 *
 * - 名字是「X I」→ 名字是**起点**（该大段最高小段），终点 = 下一大段 V / 王者
 * - 名字是「Y V」且编号跨了大段 → 名字是**终点**，起点 = 上一大段 I
 * - 名字是王者 → 名字是**终点**（王者之上没有大段），起点 = 至尊星耀I
 * - 名字是 II/III/IV → 不是跨大段的端点（起点必 I、终点必 V），多半是切角色/旧体系，不猜
 *
 * 实测样本（归档 61 对「赢 + 同名 + 星降」）：至尊星耀V | 15→22 共 9 对（钻石I→星耀V，
 * 名字是终点）、至尊星耀I | 26→16 共 3 对（星耀I→王者，名字是起点）、最强王者 | 26→16
 * 共 3 对（星耀I→王者，名字是终点）。编号在账号之间并不唯一（同一编号在不同号上是
 * 不同小段），所以**不能查表**，只能靠这个形态特征反推。
 *
 * @param {string} job 营地给的段位名
 * @param {number} jobNumFrom 起点 roleJob 编号
 * @param {number} jobNumTo 终点 roleJob 编号
 * @param {number} starTo 终点星数
 * @returns {{from:string,to:string}|null} 推不出时返回 null，调用方保持原有保守文案
 */
export function describeCrossBandNames (job, jobNumFrom, jobNumTo, starTo) {
  const name = String(job || '').trim()
  const band = rankBand(name)
  if (!band) return null
  const diff = toInt(jobNumTo) - toInt(jobNumFrom)
  const stars = toInt(starTo)

  // 王者之上没有大段，名字只能是终点；16→16 是王者内换称号/星数，
  // 25→26 这类小差是旧体系王者段内循环，都不是跨大段
  if (band === 7) {
    if (Math.abs(diff) < CROSS_BAND_JOB_GAP) return null
    const to = stars > 0 && stars <= KING_LOW_STAR_MAX ? KING_LOW_STAR_TITLE : name
    return { from: `${RANK_BAND_NAMES[5]}I`, to }
  }

  const m = name.match(/^(.*?)(I{1,3}|IV|V)$/)
  if (!m) return null
  const idx = SMALL_RANK_ROMAN.indexOf(m[2])

  // 名字是该大段最高的 I。大跳才是「名字=起点名、跨大段升走」；
  // 只差一小段时名字是终点名（星耀II→星耀I），交给原逻辑反推起点
  if (idx === 0) {
    if (Math.abs(diff) < CROSS_BAND_JOB_GAP) return null
    const next = band + 1
    if (next === 7) {
      // 王者称号随星数变（9 星起换非凡王者），星数不小就不硬猜
      if (stars <= 0 || stars > KING_LOW_STAR_MAX) return null
      return { from: name, to: KING_LOW_STAR_TITLE }
    }
    return { from: name, to: `${RANK_BAND_NAMES[next - 1]}V` }
  }

  // 名字是该大段最低的 V，且编号跨了大段：名字是终点，起点是上一大段的 I
  if (idx === 4 && Math.abs(diff) >= CROSS_BAND_JOB_GAP && band > 1) {
    return { from: `${RANK_BAND_NAMES[band - 2]}I`, to: name }
  }

  return null
}

/**
 * 单场战绩里的跨大段升段文案。
 * 判据「赢了 + 名字没变 + 星数反而变少」同 resolveBattleRankName：
 * 段内星数不会因为赢而减少，只可能是升段（段内星重置）。
 *
 * @param {object} item 场次
 * @param {object} [prev] 时间上更早的一场
 * @returns {{text:string,tone:'up'}|null} 不是跨大段升段时返回 null
 */
export function describeCrossBandChange (item, prev) {
  if (toInt(item?.gameresult) !== 1 || !prev) return null
  const job = String(item?.roleJobName || '').trim()
  if (!job || String(prev?.roleJobName || '').trim() !== job) return null
  const stars = toInt(item?.stars)
  if (stars >= toInt(prev?.stars)) return null

  const cross = describeCrossBandNames(job, prev?.roleJob, item?.roleJob, stars)
  if (!cross || cross.from === cross.to) return null
  return { text: `段位 ${cross.from} → ${cross.to}（${stars}星）`, tone: 'up' }
}

/**
 * 掉大段时还原起止段位名，形态与升段镜像：
 * **起点一定是该大段的 V，终点一定是上一大段的 I**（掉出王者除外）。
 * 名字停在哪一端，就补另一端：
 *
 * - 名字是「X V」→ 名字是**起点**，终点 = 上一大段 I
 * - 名字是「Y I」→ 名字是**终点**，起点 = 下一大段 V
 * - 名字是王者 → 名字是**起点**（掉出王者），终点 = 至尊星耀V
 * - 名字是 II/III/IV → 不是掉大段的端点（多半是同段掉小段或切角色），不猜
 * - 名字是星耀I → 起点是王者，称号随星数变化且区间跨赛季重叠，不猜
 *
 * 实测样本（归档 26 对「输 + 同名 + 星数变大」）：至尊星耀V | 22→15 共 5 对
 * （星耀V→钻石I，名字是起点）、永恒钻石I | 22→15 共 1 对（名字是终点）、
 * 至尊星耀I | 16→26 共 1 对（掉出王者，名字是终点，起点称号不可考 → 不猜）。
 *
 * @param {string} job 营地给的段位名
 * @param {number} jobNumFrom 起点 roleJob 编号
 * @param {number} jobNumTo 终点 roleJob 编号
 * @param {number} starTo 终点星数
 * @returns {{from:string,to:string}|null} 推不出时返回 null
 */
export function describeCrossBandDropNames (job, jobNumFrom, jobNumTo, starTo) {
  const name = String(job || '').trim()
  const band = rankBand(name)
  if (!band) return null
  const diff = toInt(jobNumTo) - toInt(jobNumFrom)
  if (Math.abs(diff) < CROSS_BAND_JOB_GAP) return null

  // 名字是王者：掉出王者，名字是起点，终点固定星耀V
  if (band === 7) return { from: name, to: `${RANK_BAND_NAMES[5]}V` }

  const m = name.match(/^(.*?)(I{1,3}|IV|V)$/)
  if (!m) return null
  const idx = SMALL_RANK_ROMAN.indexOf(m[2])

  // 名字是该大段最低的 V。两种来源：
  // - 名字是起点（X V 再掉一局 → 下一大段 I），归档里保留的旧名多半是这种
  // - 名字是终点（从王者掉出 → 星耀V，营地名字被刷成查询时的当前段位）
  // 王者编号恒为 16（KING_ROLE_JOB），起点编号是 16 就只可能是掉出王者
  if (idx === 4 && band > 1) {
    if (band === 6 && toInt(jobNumFrom) === KING_ROLE_JOB) {
      return { from: KING_LOW_STAR_TITLE, to: name }
    }
    return { from: name, to: `${RANK_BAND_NAMES[band - 2]}I` }
  }

  // 名字是该大段最高的 I：名字是终点，起点是下一大段的 V。
  // 星耀I 的起点是王者，具体称号随星数变化且区间跨赛季重叠、不可考，
  // 只用大段名「王者」保住方向，不编一个假称号
  if (idx === 0) {
    return { from: band === 6 ? '王者' : `${RANK_BAND_NAMES[band]}V`, to: name }
  }

  return null
}

/**
 * 单场战绩里的跨大段掉段文案。
 * 判据「输了 + 名字没变 + 星数反而变多」：掉段后星数重置到 4/5 星，
 * 段内正常输一局星数是变少的，只有掉段会变大。
 *
 * @param {object} item 场次
 * @param {object} [prev] 时间上更早的一场
 * @returns {{text:string,tone:'down'}|null} 不是跨大段掉段时返回 null
 */
export function describeCrossBandDrop (item, prev) {
  if (toInt(item?.gameresult) !== 2 || !prev) return null
  const job = String(item?.roleJobName || '').trim()
  if (!job || String(prev?.roleJobName || '').trim() !== job) return null
  const stars = toInt(item?.stars)
  if (stars <= toInt(prev?.stars)) return null

  const cross = describeCrossBandDropNames(job, prev?.roleJob, item?.roleJob, stars)
  if (!cross || cross.from === cross.to) return null
  return { text: `段位 ${cross.from} → ${cross.to}（${stars}星）`, tone: 'down' }
}

/** 段位名拆成「前缀 + 小段罗马数字」；王者这类没有小段的返回 null */
function splitSmallRankName (name) {
  const m = String(name || '').trim().match(/^(.*?)(I{1,3}|IV|V)$/)
  if (!m) return null
  const idx = SMALL_RANK_ROMAN.indexOf(m[2])
  return idx < 0 ? null : { prefix: m[1], idx }
}

/**
 * 由「较新一局的名字」推「较旧一局的名字」。
 *
 * 营地一次查询只返回一个 roleJobName —— **查询时刻的当前段位**，不是每局结束时的段位
 * （见 resolvePrevRankName 的说明）。所以只有最新一局的名字可信，更早的局只能拿
 * roleJob 编号往回退。
 *
 * 编号规律（rankTrend.js 文件头实测，同一账号内）：同一大段内单调递增
 * （星耀 V/IV/III/II/I = 22~26），跨大段不连续（钻石 I = 15、王者恒 16 都比星耀小），所以：
 * - 编号相同 → 同一小段
 * - 编号差 1~2 档 → 小段降几档（补推漏掉几局时会出现差 2 档）
 * - 编号大跳 → 只能落在端点上：较新是「X V」→ 上一大段 I；较新是「X I」→ 下一大段顶端
 * - 王者往回跳 → 星耀 I（王者之上没有小段）
 *
 * @param {string} nameNew 较新一局的段位名（可信）
 * @param {number} jobNew 较新一局 roleJob 编号
 * @param {number} jobOld 较旧一局 roleJob 编号
 * @returns {string} 较旧一局的段位名，推不出来返回空串
 */
function stepRankNameBack (nameNew, jobNew, jobOld) {
  const name = String(nameNew || '').trim()
  const band = rankBand(name)
  const jn = toInt(jobNew)
  const jo = toInt(jobOld)
  if (!band || !jn || !jo) return ''
  if (jn === jo) return name

  const diff = jn - jo

  // 王者段：新体系编号恒为 16，编号一变就是跨段。旧体系王者段内还有 25→26 这种小差
  // （见 describeCrossBandNames），小差不敢判，留空让调用方走保守文案
  if (band === 7) return Math.abs(diff) >= CROSS_BAND_JOB_GAP ? `${RANK_BAND_NAMES[5]}I` : ''

  const small = splitSmallRankName(name)
  if (!small) return ''

  // 同一大段内回退：编号少几档就退几档
  if (diff > 0 && diff < CROSS_BAND_JOB_GAP) {
    if (small.idx + diff <= 4) return small.prefix + SMALL_RANK_ROMAN[small.idx + diff]
    return band > 1 ? `${RANK_BAND_NAMES[band - 2]}I` : ''
  }

  // 跨大段：较新必须停在大段端点，才能确定较旧落在哪一端
  if (small.idx === 4) {
    // 较新是「X V」，往回是升大段之前 → 上一大段 I。
    // 例外：较旧编号正好是王者 16，说明那是从王者掉下来的一局，称号不可考，只写「王者」
    if (band < 7 && jo === KING_ROLE_JOB) return '王者'
    return band > 1 ? `${RANK_BAND_NAMES[band - 2]}I` : ''
  }
  if (small.idx === 0) {
    // 较新是「X I」，往回是大段顶端掉下来 → 下一大段（星耀 I 往回是王者，王者没有小段）
    if (band === 6) return '王者'
    return band < 6 ? `${RANK_BAND_NAMES[band]}V` : ''
  }
  return ''
}

/**
 * 校正一整批（同一次查询返回、按时间倒序）对局的段位名。
 *
 * 营地一次查询只给一个 roleJobName —— 查询时刻的当前段位（见 resolvePrevRankName）。
 * 实时播报里 (item, prev) 来自同一批，名字恒等，导致：
 * - formatScoreChange 里「段位 A → B」那条分支永远走不到；
 * - 补推多局、或玩家无缝连打时，所有历史局都被写成「当前段位」——
 *   刚升王者，前面几局星耀会被播成「最强王者 3 → 4星（上了1星）」。
 *
 * 这里只信最新一局的名字（它刚打完，名字就是该局结束时的段位），更早的局用
 * stepRankNameBack 按 roleJob 编号逐级回退。推不出来就留空串，调用方保持原有保守文案：
 * 宁可少写名字，不写错名字。
 *
 * @param {Array<object>} list 同一批对局，时间倒序（和接口返回顺序一致）
 * @returns {Array<string>} 与 list 等长；取不到段位名的位置是空串
 */
export function resolveBatchRankNames (list = []) {
  const arr = Array.isArray(list) ? list : []
  const names = new Array(arr.length).fill('')

  let anchor = -1
  for (let i = 0; i < arr.length; i += 1) {
    if (String(arr[i]?.roleJobName || '').trim() && toInt(arr[i]?.roleJob)) {
      anchor = i
      break
    }
  }
  if (anchor < 0) return names

  // 最新一局的名字也可能「慢一拍」（升王者那局名字还停在星耀，见 resolveBattleRankName）
  const anchorName = resolveBattleRankName(arr[anchor], arr[anchor + 1])
  // 名字是王者、编号却不是 16：升王者那局还没进列表，这一批的锚点本身超前，
  // 任何一局的名字都不可信 —— 整批放弃校正，交给原来的保守文案
  if (rankBand(anchorName) === 7 && toInt(arr[anchor]?.roleJob) !== KING_ROLE_JOB) return names

  names[anchor] = anchorName
  let newer = anchor
  for (let i = anchor + 1; i < arr.length; i += 1) {
    const job = toInt(arr[i]?.roleJob)
    if (!job) continue
    const name = stepRankNameBack(names[newer], arr[newer]?.roleJob, job)
    names[i] = name
    if (!name) break
    newer = i
  }
  return names
}

/**
 * 一场战绩的分数变化。巅峰赛给巅峰分，排位给段位星数，都拿不到就返回空。
 *
 * 巅峰分：列表项自带 oldMasterMatchScore / newMasterMatchScore。
 *   注意**不能只看字段有没有值**：排位赛场次也会带上当前巅峰分（实测「排位赛 三排」
 *   一局 old=new=1795），只是前后相等表示这局不影响巅峰分。所以要求 old != new 才当巅峰分用，
 *   相等就回落到段位星数——否则排位赛会推出「巅峰分 1795 → 1795 (0)」这种废话。
 * 段位星数：列表项自带 roleJobName + stars，但 stars 的语义随段位变化（见文件头注释），
 *   所以要和上一场比，且只在段位名相同时才算差值。
 *
 * 返回值带 `tone`，**调用方必须用它来选涨跌图标，不能用胜负代替**：娱乐局不影响段位、
 * 王者段输了还有保星，这两种情况都是「输了但一格没动」，拿胜负配图标会推出
 * 「📉 至圣王者 41星」——读起来像掉星，其实什么都没变（实测无限乱斗两连败推了两条这样的）。
 *
 * @param {object} item 当前场次
 * @param {object} [prev] 时间上更早的一场（list 里紧邻的下一项），用于比段位星数
 * @returns {{text:string, tone:'up'|'down'|'flat'}|null} 连当前段位都取不到时返回 null
 */
export function formatScoreChange (item, prev) {
  const oldScore = toInt(item?.oldMasterMatchScore)
  const newScore = toInt(item?.newMasterMatchScore)

  if ((oldScore > 0 || newScore > 0) && oldScore !== newScore) {
    const diff = newScore - oldScore
    const sign = diff > 0 ? '+' : ''
    return {
      text: `巅峰分 ${oldScore} → ${newScore} (${sign}${diff})`,
      tone: diff > 0 ? 'up' : 'down'
    }
  }

  const crossBand = describeCrossBandChange(item, prev)
  if (crossBand) return crossBand
  const crossDrop = describeCrossBandDrop(item, prev)
  if (crossDrop) return crossDrop

  const job = resolveBattleRankName(item, prev)
  if (!job) return null

  const stars = toInt(item?.stars)
  // 比不出变化时的兜底：只报当前段位，不带方向
  const current = { text: `${job} ${stars}星`, tone: 'flat' }

  const prevJob = String(prev?.roleJobName || '').trim()
  if (!prevJob) return current

  const prevStars = toInt(prev?.stars)
  const jobNum = toInt(item?.roleJob)
  const prevJobNum = toInt(prev?.roleJob)

  // 一个营地号名下可能有多个游戏角色，而战绩列表里没有任何角色标识（详见 rankTrend.js
  // 文件头第 4 点），切了角色的两场混在一起硬减会报出「掉了 9 星」这种假结论。
  // 判据与段位趋势的断线口径共用一份 isRankJump
  if (isRankJump(
    { band: rankBand(prevJob), jobNum: prevJobNum },
    { band: rankBand(job), jobNum }
  ) && item?.gameresult !== 1) return current

  // 段位名变了：stars 两边不同口径，减出来的差没意义，只报段位变化。
  // 方向优先按大段层级判（星耀 → 王者是升）；同一大段内换小段时层级相同，
  // 再看 roleJob 编号（同一大段内编号与段位同向递增，见 rankTrend.js 文件头），
  // 不然「星耀II → 星耀I」这种升小段会被判成 flat
  if (prevJob !== job) {
    const gap = rankBand(job) - rankBand(prevJob)
    const dir = gap !== 0
      ? Math.sign(gap)
      : (jobNum && prevJobNum && jobNum !== prevJobNum ? Math.sign(jobNum - prevJobNum) : 0)
    return {
      text: `段位 ${prevJob} → ${job}（${stars}星）`,
      tone: dir > 0 ? 'up' : dir < 0 ? 'down' : 'flat'
    }
  }

  // 同名段下营地还有个小编号 roleJob：旧体系把王者按 5 星编成连续小段
  // （段内星 0~5 循环，跨小段时 stars 前后不可比），新体系（荣耀王者）恒为 16、
  // stars 直接是累计星数。编号变了说明跨了小段，按编号判升降，不算星数差
  if (jobNum && prevJobNum && jobNum !== prevJobNum) {
    if (jobNum > prevJobNum) {
      // 起点段位名自己推（营地给的历史局名字恒等于终点名，见 resolvePrevRankName）。
      // 推得出就把两边段位和星数写全，推不出退回旧的半截文案
      const prevName = resolvePrevRankName(job, prevJobNum, jobNum)
      return prevName
        ? { text: `${prevName} ${prevStars}星 → ${job} ${stars}星（升段）`, tone: 'up' }
        : { text: `${job} ${prevStars} → ${stars}星（升段）`, tone: 'up' }
    }
    // 赢了编号却降只可能是赛季切换/段位重置（实测 2026-07-26 26→16），不是掉段，
    // 前后星数不可比，只报当前
    if (item?.gameresult === 1) return current
    return { text: `${job} ${prevStars} → ${stars}星（掉段）`, tone: 'down' }
  }

  const diff = stars - prevStars
  if (diff > 0) {
    // 输了星数反而变大 = 掉段（王者以下掉段直接重置到 4 星：0/1 星输一局 → 4 星）。
    // 编号缺失或没变时会走到这里，不能按星数差报「上了 N 星」——方向正好是反的
    if (item?.gameresult === 2) {
      return { text: `${job} ${prevStars} → ${stars}星（掉段）`, tone: 'down' }
    }
    return { text: `${job} ${prevStars} → ${stars}星（上了${diff}星）`, tone: 'up' }
  }
  if (diff < 0) {
    // roleJob 缺失时的兜底：赢了星数却下降，只可能是旧体系的段内循环重置
    if (item?.gameresult === 1) {
      return { text: `${job} ${prevStars} → ${stars}星（升段）`, tone: 'up' }
    }
    return { text: `${job} ${prevStars} → ${stars}星（掉了${-diff}星）`, tone: 'down' }
  }

  // 差值为 0：王者段输了有保星机制，星数不动是真实结果，如实只报当前星数
  return current
}

/** 秒 → 「15分16秒」 */
export function formatDuration (seconds) {
  const total = toInt(seconds)
  if (total <= 0) return ''
  const min = Math.floor(total / 60)
  const sec = total % 60
  return min > 0 ? `${min}分${sec}秒` : `${sec}秒`
}

/**
 * 单场战绩的推送文案（不含 @ 和头像）。
 * 用到的字段全在列表项里，不需要再拉 battledetail。
 * @param {object} item 场次
 * @param {object} [prev] 更早的一场，用于比段位星数
 * @param {object} [heroMap] heroId -> 英雄名，列表项本身不带英雄名，只有 heroId 和 heroIcon
 * @param {object} [options]
 * @param {boolean} [options.brief=false] 精简模式：省略 KDA / 评分 / 时长 / 局评价。
 *   配详情图发送时用——那些信息图里都有，文字只留图上没有的巅峰分与段位变化。
 */
export function formatBattleText (item, prev, heroMap = {}, { brief = false, nowSec = Math.floor(Date.now() / 1000) } = {}) {
  const win = item?.gameresult === 1
  const heroName = heroMap[String(item?.heroId)] || `英雄${item?.heroId ?? '?'}`

  const lines = []
  const ended = toInt(item?.dtEventTime)
  if (ended > 0 && toInt(nowSec) - ended > 10 * 60) {
    const time = new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date(ended * 1000))
    lines.push(`🕒 补推战绩 · ${time} 结束`)
  }

  if (brief) {
    lines.push(`${win ? '🏆 胜利' : '💧 失败'} · ${heroName}`)
  } else {
    const kda = `${toInt(item?.killcnt)}/${toInt(item?.deadcnt)}/${toInt(item?.assistcnt)}`
    const grade = item?.gradeGame ? ` · 评分 ${item.gradeGame}` : ''
    lines.push(`${win ? '🏆 胜利' : '💧 失败'} · ${heroName} · ${kda}${grade}`)
  }

  // 图标看 tone 不看胜负：娱乐局不动段位、王者段输了还有保星，
  // 这两种「输了但一格没动」拿胜负配图标会推出「📉 至圣王者 41星」这种假掉星
  const change = formatScoreChange(item, prev)
  if (change) {
    const icon = change.tone === 'up' ? '📈' : change.tone === 'down' ? '📉' : '⭐'
    lines.push(`${icon} ${change.text}`)
  }

  if (!brief) {
    const parts = []
    const duration = formatDuration(item?.usedTime)
    if (duration) parts.push(`⏱ ${duration}`)
    if (item?.desc) parts.push(item.desc)
    if (parts.length) lines.push(parts.join(' · '))
  }

  return lines.join('\n')
}

/**
 * 开局提醒文案。
 * gaming 实测字段：{ isGaming, dtEventTime(开局时间戳,全程恒定), heroId, heroIcon,
 *                    mapName, duration(已进行分钟), gameNum(该英雄场次), winRate, detailUrl, watch }
 * @param {object} gaming data.gaming
 * @param {object} [heroMap] heroId -> 英雄名
 * @param {string} [name] 玩家名。开局提醒不 @ 本人（是给群友看的），
 *   所以要把名字写进文案里，否则群里没人知道是谁开打了。
 */
export function formatGamingText (gaming, heroMap = {}, name = '') {
  const mode = String(gaming?.mapName || '').trim() || '对局'
  const heroName = heroMap[String(gaming?.heroId)] || (gaming?.heroId ? `英雄${gaming.heroId}` : '')
  const who = normalizeName(name)

  const lines = [`${name ? `${who} · ` : ''}进入了${mode}`]

  if (heroName) {
    const stat = []
    const gameNum = toInt(gaming?.gameNum)
    if (gameNum > 0) stat.push(`${gameNum} 场`)
    if (gaming?.winRate) stat.push(`胜率 ${gaming.winRate}`)
    lines.push(`🎮 ${heroName}${stat.length ? `（${stat.join(' · ')}）` : ''}`)
  }

  const duration = toInt(gaming?.duration)
  if (duration > 0) lines.push(`已进行 ${duration} 分钟`)

  return lines.join('\n')
}

/**
 * 开播提示文案：开局信息 + 「要不要开一路观战」**合成一条**。
 *
 * 来龙去脉：这两条原先由两个链路各发一次 —— `checkBattle` 的开局提醒
 * （`formatGamingText`）和 `checkHint` 的开播提示，说的却是**同一局、同一个时长**，
 * 连着打时同一轮就能在群里刷出两屏（实测形态：「进入了排位赛…」紧跟着
 * 「已经开局 3 分钟了…」）。合并后满 N 分钟只发这一条。
 *
 * ⚠️⚠️ **第一行必须保持 `〈名字〉 已经开局 N 分钟了` 的原样开头**：
 *    `apps/watchBattle.js` 的 `#营地开播` 靠 `/^(.+?)\s*已经开局\s*\d+\s*分钟/`
 *    从被引用的这条提示里抠出人名，去服务端挑回「原来那一场」。改掉这句等于把
 *    「引用精确开播」弄坏 —— 群里好几个人先后开局时会开错人。
 *
 * @param {object} gaming data.gaming
 * @param {object} [heroMap] heroId -> 英雄名
 * @param {string} [name] 玩家名。这条也不 @ 本人，名字得写进文案
 * @param {number} minutes 已开局分钟数（满 N 分钟那条的判据值）
 */
export function formatGamingHintText (gaming, heroMap = {}, name = '', minutes = 0) {
  const mode = String(gaming?.mapName || '').trim() || '对局'
  const heroName = heroMap[String(gaming?.heroId)] || (gaming?.heroId ? `英雄${gaming.heroId}` : '')
  const who = normalizeName(name)

  const lines = [`${name ? `${who} ` : ''}已经开局 ${minutes} 分钟了 · 进入了${mode}`]

  if (heroName) {
    const stat = []
    const gameNum = toInt(gaming?.gameNum)
    if (gameNum > 0) stat.push(`${gameNum} 场`)
    if (gaming?.winRate) stat.push(`胜率 ${gaming.winRate}`)
    lines.push(`🎮 ${heroName}${stat.length ? `（${stat.join(' · ')}）` : ''}`)
  }

  lines.push('要不要开一路观战？发 #营地开播')

  return lines.join('\n')
}

/* ------------------------------------------------------- 开播提示（盯梢） */

/**
 * 能观战的模式 —— ⚠️ **判据本体在 `utils/watchMode.js`**（唯一一份），这里只做转出。
 *
 * 以前这里和 `server/lib/camp.js` 各写一份 `new Set([4, 14])`，靠注释提醒两边都改；
 * 漏改就会「列表说能看、盯梢说不能看」。现在服务端直接 import 同一份，
 * 改一处就够了 —— 别在这儿重新定义。
 */
export { isWatchableMode }

/**
 * 这一局已经打了多久（分钟）。算不出来返回 -1。
 *
 * `gaming.dtEventTime` 是**秒级字符串**（实测 1789641772），要 ×1000 才和 Date.now() 同量纲。
 * 服务端时间跟本地可能有偏差，负值 / 超过一天的都当「算不出来」——
 * 宁可不提示，也不能拿一个离谱的时长去判「满 3 分钟了」。
 *
 * @param {object} gaming data.gaming
 * @param {number} [now] 当前毫秒时间戳
 * @returns {number} 分钟数，-1 = 算不出来
 */
export function gamingMinutes (gaming, now = Date.now()) {
  const start = toInt(gaming?.dtEventTime) * 1000
  if (!start) return -1
  const ms = now - start
  if (ms < 0 || ms > 24 * 3600 * 1000) return -1
  return Math.floor(ms / 60000)
}

/**
 * 这条盯梢该不该发开播提示、还是该放弃。
 *
 * 盯梢的来龙去脉：订阅者上线 → 我们开始盯他进对局 → 进对局满 N 分钟且**能看**时
 * 往群里发一条「要不要开播」。三种结局：
 *
 *   `hint`   → 发提示（模式能看 + 已满 N 分钟）
 *   `wait`   → 还没进对局 / 时长还不够，继续盯
 *   `drop`   → 放弃（模式不支持、查不到战绩）
 *
 * ⚠️⚠️ **「隐私」和「还没进对局」在数据上分不出来，别以为能区分**：
 *    实测关战绩隐私的号（`choiceitem` 里看着在打）查 `morebattlelist` 拿到的是
 *    `rc=0` + `isGaming=false` + `gaming=null` —— 和「刚上线还没开打」**一模一样**。
 *    所以这里只能返回 `wait`，靠**盯梢超时**兜底（见 HINT_WATCH_MAX_MS）：
 *    隐私的号会一直 wait 到超时，白打若干次请求，但不会误报「能看」。
 *    宁可白等，也不能给一个点了开不了的提示。
 *
 * @param {object} data `fetchLatest` 的返回（含 isGaming / gaming）
 * @param {number} afterMin 满几分钟才提示
 * @returns {{action:'hint'|'wait'|'drop', minutes:number, reason:string}}
 */
export function decideHint (data, afterMin = 3) {
  // ⚠️⚠️ **「明确藏了战绩」和「接口失败」必须分开**（踩过）：
  //    · `data === FETCH_HIDDEN` → 对方关了战绩隐私，**这一局确定看不了** → 放弃；
  //    · `data === null` → 接口偶发失败（网络抖动 / 频控换号 / 营地上游超时）→
  //      **不是「看不了」**，该下轮重试。早先两者都当 drop，结果一次抖动就把这局
  //      标记成「问过了」，整局再也不问（实测踩过）。
  if (data === FETCH_HIDDEN) {
    return { action: 'drop', minutes: -1, reason: '对方关了战绩' }
  }
  if (!data) {
    return { action: 'wait', minutes: -1, reason: '接口失败，下轮重试' }
  }
  const gaming = data.gaming
  if (!gaming || !data.isGaming) {
    // 没进对局 —— 也可能是有隐私（两者数据同形，见上面的注释），靠超时兜底
    return { action: 'wait', minutes: -1, reason: '还没进对局' }
  }
  if (!isWatchableMode(gaming.gameType, gaming)) {
    return { action: 'drop', minutes: -1, reason: `模式不支持（${gaming.mapName || '未知'}）` }
  }
  const minutes = gamingMinutes(gaming)
  if (minutes < 0) return { action: 'wait', minutes: -1, reason: '开局时刻算不出来' }
  if (minutes < afterMin) return { action: 'wait', minutes, reason: `才 ${minutes} 分钟` }
  return { action: 'hint', minutes, reason: '' }
}

/* ------------------------------------------------------------------ 上下线 */

/** gameOnline 三态的展示名。实测只有这三个值，其它值按「在线」处理 */
export const ONLINE_LABEL = { 0: '离线', 1: '在线', 2: '游戏中' }

/**
 * 判断上下线是否发生了值得提醒的变化。
 *
 * 只认「离线 <-> 非离线」的跨越，不认 1<->2 的抖动：
 * 玩家在营地和游戏客户端之间来回切、打完一局退回大厅，都会让 gameOnline 在 1 和 2 之间跳，
 * 每次都提醒就是刷屏。真正想知道的是「他上线了」和「他收工了」。
 *
 * @param {number} current 本轮的 gameOnline
 * @param {number|string|undefined} previous 上一轮记录的 gameOnline，首次订阅时为空
 * @returns {'online'|'offline'|''} 空串表示不用提醒
 */
export function diffOnlineState (current, previous) {
  // 首次记录（订阅后第一轮）没有基准，只登记不提醒，否则一开启就收到一条
  if (previous === undefined || previous === null || previous === '') return ''

  const now = toInt(current)
  const before = toInt(previous)

  if (before === now) return ''
  if (before === 0 && now !== 0) return 'online'
  if (before !== 0 && now === 0) return 'offline'
  // 1 <-> 2 的抖动，不提醒
  return ''
}

/** 秒 -> 「2小时15分」/「45分钟」，用于在线时长 */
export function formatOnlineDuration (seconds) {
  const total = toInt(seconds)
  if (total <= 0) return ''
  const hours = Math.floor(total / 3600)
  const mins = Math.floor((total % 3600) / 60)
  if (hours > 0) return mins > 0 ? `${hours}小时${mins}分` : `${hours}小时`
  return mins > 0 ? `${mins}分钟` : '不到1分钟'
}

/**
 * 一次连续在线最长按多久算。超过就认为营地给的 onlineTime 是陈旧值，不是真的挂了这么久。
 * 实测账号 1630945798 明明是离线状态，onlineTime 却是四个月前的时间戳，
 * 直接拿来算时长会推出「本次在线 1427 小时」这种离谱文案。
 */
const MAX_SESSION_SECONDS = 24 * 3600

/**
 * 敲定「本次上线时刻」。
 *
 * 优先信我们自己观察到的时刻（nowSec）：上线提醒是在 0 -> 非0 那一轮检测到的，
 * 此刻的时间就是上线时刻，误差最多一个轮询间隔，比营地的 onlineTime 可靠。
 * 只有在订阅时对方已经在线、我们没观察到上线瞬间的情况下，才回退到 onlineTime，
 * 且要求它落在最近 MAX_SESSION_SECONDS 之内，否则视为陈旧值改用 nowSec。
 *
 * @param {number|string} onlineTime 营地返回的 onlineTime
 * @param {number} nowSec 当前时间戳（秒）
 * @param {boolean} [observed=false] 是否是我们亲眼看到的上线跨越
 * @returns {number} 上线时刻（秒）
 */
export function resolveOnlineSince (onlineTime, nowSec, observed = false) {
  const now = toInt(nowSec)
  if (observed) return now

  const started = toInt(onlineTime)
  if (started <= 0 || started > now) return now
  if (now - started > MAX_SESSION_SECONDS) return now

  return started
}

/**
 * 统计一段时间内打了什么，用于下线时的收工总结。
 * 用的还是同一份战绩列表，不额外发请求。
 *
 * @param {Array<object>} list 战绩列表（倒序）
 * @param {number|string} sinceTime 起始时间戳（秒），一般是本次上线时刻
 * @returns {{count:number, win:number, lose:number, scoreFrom:number, scoreTo:number,
 *            jobFrom:string, starFrom:number, jobNumFrom:number,
 *            jobTo:string, jobNumTo:number, starTo:number, jobSwitchWin:number}}
 *   jobFrom/starFrom 与 jobTo/starTo 是本次在线前后的段位与星数，全娱乐模式（无排位场次）时 jobTo 为空；
 *   jobSwitchWin 是「编号变成终点编号那一局」的胜负（1 胜 / 2 负 / 0 取不到），
 *   用来判升段还是掉段——只看首尾星数会被「升段后又赢几局」骗到
 */
export function summarizeSession (list = [], sinceTime = 0, prevSnapshot = null) {
  const since = toInt(sinceTime)
  const played = since > 0
    ? (Array.isArray(list) ? list : []).filter(item => toInt(item?.dtEventTime) >= since)
    : []

  const win = played.filter(item => item?.gameresult === 1).length
  const lose = played.filter(item => item?.gameresult === 2).length

  // 列表倒序：最后一项最早、第一项最新，巅峰分取这段区间的首尾
  const withScore = played.filter(item => toInt(item?.newMasterMatchScore) > 0)
  const earliest = withScore[withScore.length - 1]
  const newest = withScore[0]

  // 段位星数：取本次期间最早/最新一场带段位的场次（排位局才有 roleJobName）。
  // 起点要用「最早一场之前那局」的快照才是本次开始前的星数；取不到（翻页翻没了）
  // 就退回最早一场打完后的星数，差值会少算第一局的变动，但比什么都不报强。
  // jobNumFrom/To 是 roleJob 小编号：两边相等时 starFrom→starTo 的差才可信
  // （旧体系段内星 0~5 循环，跨小段直接比星数会算出荒谬的差值）
  const ranked = played.filter(item => String(item?.roleJobName || '').trim())
  const firstRanked = ranked[ranked.length - 1]
  const lastRanked = ranked[0]
  // 最新一局的名字也可能滞后（见 resolveBattleRankName），拿更早一场当判据
  const listArr = Array.isArray(list) ? list : []
  const lastIdx = lastRanked ? listArr.findIndex(x => x === lastRanked) : -1
  const lastPrev = lastIdx >= 0 ? listArr[lastIdx + 1] : undefined
  let jobFrom = ''
  let starFrom = 0
  let jobNumFrom = 0
  if (firstRanked) {
    const idx = (Array.isArray(list) ? list : []).findIndex(x => x === firstRanked)
    const prev = idx >= 0 ? list[idx + 1] : undefined
    // prev 可能是娱乐模式场次（无段位），那就没有可用的起点快照。
    // 判据只能是「有没有段位名」，不能拿 stars 真值判：**段内 0 星是真实值**
    // （实测 30 场里出现 2 次，1 星再输一局就是 0 星），用 `||` 兜会把它当成取不到，
    // 起点被顶成第一局打完后的星数，整段差值少算一颗
    // 起点快照优先用调用方给的「区间之前那一局」（collectBattles 会顺手带回来）：
    // 群报/日报传进来的 list 已经按区间裁过，list[idx+1] 必然是 undefined，
    // 不补这一条的话每个人第一局的星数变化都会漏算
    const outside = String(prevSnapshot?.roleJobName || '').trim() ? prevSnapshot : null
    const snapshot = outside ||
      (String(prev?.roleJobName || '').trim() ? prev : firstRanked)
    jobFrom = String(snapshot.roleJobName).trim()
    starFrom = toInt(snapshot.stars)
    // 回退到 firstRanked 时编号也要跟着取，漏了会让 jobNumFrom=0，
    // 下游「两边编号都有值才比编号」的判断短路，跨小段时直接相减算出 -4
    jobNumFrom = toInt(snapshot.roleJob)
  }

  // 跨段方向：找窗口内「段位编号从起点变成终点」的那一局，用它的胜负判升降。
  // 只比首尾星数会被「升段后又赢了几局、终点星数反而更大」骗到
  // （2026-10-22 实测：星耀I 3星 → 王者 4星，被误报成「最强王者 → 至尊星耀V」掉段）
  const endJobNum = toInt(lastRanked?.roleJob)
  let jobSwitchWin = 0
  if (jobNumFrom && endJobNum && jobNumFrom !== endJobNum) {
    let prevJob = 0
    for (let i = played.length - 1; i >= 0; i -= 1) {
      const job = toInt(played[i]?.roleJob)
      if (!job) continue
      if (prevJob && job !== prevJob && job === endJobNum) {
        jobSwitchWin = toInt(played[i]?.gameresult)
        break
      }
      prevJob = job
    }
  }

  return {
    count: played.length,
    win,
    lose,
    scoreFrom: toInt(earliest?.oldMasterMatchScore),
    scoreTo: toInt(newest?.newMasterMatchScore),
    jobFrom,
    starFrom,
    jobNumFrom,
    jobTo: lastRanked ? resolveBattleRankName(lastRanked, lastPrev) : '',
    jobNumTo: toInt(lastRanked?.roleJob),
    starTo: toInt(lastRanked?.stars),
    jobSwitchWin
  }
}

/**
 * 下线汇总合并本轮战绩与持久归档，避免临时取数失败或只返回一页时漏掉已记录的对局。
 * null 表示无法统计；partial 表示本轮未取得列表，只能报告已记录场次。
 * 同场以本轮数据为准，排序后交给共用的场次、段位和巅峰分统计。
 */
export function summarizeOfflineSession (list, sinceTime = 0, archived = []) {
  if (toInt(sinceTime) <= 0) return null
  const hasLatest = Array.isArray(list)
  const merged = new Map()
  for (const item of [...(Array.isArray(archived) ? archived : []), ...(hasLatest ? list : [])]) {
    const at = toInt(item?.dtEventTime)
    if (at <= 0) continue
    const key = String(item.gameSeq || (String(at) + ':' + String(item.heroId || '')))
    merged.set(key, item)
  }
  const battles = [...merged.values()].sort((a, b) => toInt(b.dtEventTime) - toInt(a.dtEventTime))
  const summary = summarizeSession(battles, sinceTime)
  if (!hasLatest && summary.count === 0) return null
  return { ...summary, partial: !hasLatest }
}

/**
 * 段位星数变化的一行文案。
 *
 * 收工总结（formatOnlineText）和日报/周报（reportStore）共用这一套判据，别各写一份——
 * 这里面有三个实测出来的坑：段位名变了两边星数口径不同、同名段下 roleJob 小编号变了
 * 说明跨了小段（起止星数不可比）、编号下降可能是赛季重置而不是掉段。详见文件头第 3 点。
 *
 * @param {object} session summarizeSession 的返回（或同形状的对象）
 * @returns {{text:string, icon:string, tone:'up'|'down'|'flat', stars?:number}|null}
 *   没有可报的变化时返回 null；stars 是净星数变化，只在同段可比时给出
 */
export function formatStarChange (session = {}) {
  const { jobFrom, jobTo, starFrom, starTo, jobNumFrom, jobNumTo } = session
  // 判据用 jobFrom/jobTo 而不是星数大于 0：**0 星是真实值**，
  // 拿 starFrom > 0 当门槛会把「连输到 0 星收工」整行吞掉——那正是最该报的一次
  if (!jobTo || !jobFrom) return null

  if (jobFrom !== jobTo) {
    // ⚠️⚠️ **必须比大段位层级，不能无条件写 `up`**（2026-10-06 修）。
    //
    // 段位名不同只说明「跨了大段」，**方向要另判**。原先这里把 `icon:'📈', tone:'up'`
    // 写死，于是掉段也报「升」。真实归档全量复算（`BattleArchive.json` 22 个账号）：
    //   daily 230 窗口 / 12 次段位变化 → 判错 2
    //   weekly 230 / 47 → **判错 18**（全是掉大段）
    //   monthly 230 / 75 → **判错 43**
    // 样本：`绝世王者 → 永恒钻石II`（王者 → 钻石）输出「📈 段位 绝世王者 → 永恒钻石II」。
    //
    // 危害不止文案：`reportStore.js` 的 `pickProgress` 拿 `tone === 'up'` 当升段闸门，
    // 群报的「升段之星」会**颁给掉段的人**（实测 2026-09 月报：`荣耀王者 → 至尊星耀III`
    // 当选，真正升段的 `至尊星耀II → 最强王者` 落选）；模板按 tone 配色，
    // 掉段还会渲染成金色喜报色。
    const bandFrom = rankBand(jobFrom)
    const bandTo = rankBand(jobTo)

    if (bandTo > bandFrom) {
      return { text: `段位 ${jobFrom} → ${jobTo}（${starTo}星）`, icon: '📈', tone: 'up' }
    }
    if (bandTo < bandFrom && bandTo > 0) {
      return { text: `段位 ${jobFrom} → ${jobTo}（${starTo}星）`, icon: '📉', tone: 'down' }
    }

    // 两边层级相同（同名大段的不同写法，如「最强王者」→「荣耀王者」）或认不出来（band 0）：
    // 方向无法判定，标 flat 让下游别把它当升段。宁可少报一次喜，不能把掉段报成升段
    return { text: `段位 ${jobFrom} → ${jobTo}（${starTo}星）`, icon: '', tone: 'flat' }
  }

  // 同名段但 roleJob 小编号变了（旧体系 5 星一小段）：起止星数不可比，按编号报升降段。
  // 起点段位名靠 resolvePrevRankName 推（营地给的历史局名字恒等于终点名，见那个函数的说明）
  if (jobNumFrom && jobNumTo && jobNumFrom !== jobNumTo) {
    // 方向优先看「跨段那一局的胜负」，不能只看首尾星数：
    // 升段后继续赢几局，终点星数可能反而更大（实测 星耀I 3星 → 王者 4星，
    // 被星数变大的判据误报成「最强王者 → 至尊星耀V」掉段）。
    // jobSwitchWin 取不到（赛季重置/数据缺口）时才退回星数判据
    const switchWin = toInt(session.jobSwitchWin)
    const up = switchWin === 1 || (switchWin === 0 && starTo < starFrom)
    const down = switchWin === 2 || (switchWin === 0 && starTo > starFrom)

    // 升段：名字可能停在终点（已刷新）也可能停在起点（滞后），
    // 靠 describeCrossBandNames 的端点形态补齐另一边
    if (up) {
      const cross = describeCrossBandNames(jobTo, jobNumFrom, jobNumTo, starTo)
      if (cross) {
        return { text: `段位 ${cross.from} → ${cross.to}（${starTo}星）`, icon: '📈', tone: 'up' }
      }
    }
    // 掉段：名字可能停在起点（滞后）也可能停在终点（已刷新）
    if (down) {
      const cross = describeCrossBandDropNames(jobTo, jobNumFrom, jobNumTo, starTo)
      if (cross) {
        return { text: `段位 ${cross.from} → ${cross.to}（${starTo}星）`, icon: '📉', tone: 'down' }
      }
    }

    const prevName = resolvePrevRankName(jobTo, jobNumFrom, jobNumTo)
    // 推得出起点名就把两边写全（「至尊星耀II 3星 → 至尊星耀I 0星（升段）」），
    // 推不出（跨大段/赛季重置）就退回旧的半截文案，只报当前段位
    const full = (tag) => `${prevName} ${starFrom}星 → ${jobTo} ${starTo}星（${tag}）`
    if (up) {
      return prevName
        ? { text: full('升段'), icon: '📈', tone: 'up' }
        : { text: `${jobTo} ${starFrom} → ${starTo}星（升段）`, icon: '📈', tone: 'up' }
    }
    // 正好掉一小段（编号差 -1、能推出起点名）才敢下「掉段」的结论。
    // 掉得更多的不是掉段而是赛季重置（编号跳 7~12，实测 26→16 / 16→22），继续 flat 不下结论
    if (down && prevName) {
      return { text: full('掉段'), icon: '📉', tone: 'down' }
    }
    // 方向取不到时才用旧体系判据：编号变大表示升段
    if (switchWin === 0 && jobNumTo > jobNumFrom) {
      return prevName
        ? { text: full('升段'), icon: '📈', tone: 'up' }
        : { text: `${jobTo} ${starFrom} → ${starTo}星（升段）`, icon: '📈', tone: 'up' }
    }
    return { text: `${jobTo} ${starFrom} → ${starTo}星`, icon: '', tone: 'flat' }
  }

  if (starTo !== starFrom) {
    const diff = starTo - starFrom
    return {
      text: `${jobTo} ${starFrom} → ${starTo}星（${diff > 0 ? `上了${diff}` : `掉了${-diff}`}星）`,
      icon: diff > 0 ? '📈' : '📉',
      tone: diff > 0 ? 'up' : 'down',
      // 净星数变化，供周报「上分之王」按一颗星 = 10 巅峰分折算。
      // 只有走到这里（同名段同 jobNum）星数差才可比，其它分支不给这个字段
      stars: diff
    }
  }

  // 净变化为 0（赢几局又输几局、或全程保星）也要给个说法：一行都不显示会和
  // 「取不到数据」长得一模一样，而这条推送的意义就是「今晚上了还是掉了」
  return { text: `${jobTo} ${starTo}星（星数没变）`, icon: '⭐', tone: 'flat', stars: 0 }
}

/**
 * 巅峰分变化的一行文案。判据是 from != to：
 * 排位赛场次也会带上当前巅峰分，只是前后相等（详见文件头第 2 点）。
 * @returns {{text:string, icon:string, tone:'up'|'down'}|null}
 */
export function formatScoreDelta (session = {}) {
  const from = toInt(session.scoreFrom)
  const to = toInt(session.scoreTo)
  if (from <= 0 || to <= 0 || from === to) return null

  const diff = to - from
  return {
    text: `巅峰分 ${from} → ${to} (${diff > 0 ? '+' : ''}${diff})`,
    icon: diff > 0 ? '📈' : '📉',
    tone: diff > 0 ? 'up' : 'down'
  }
}

/**
 * 上线 / 下线提醒文案。
 *
 * 这两条都不 @ 本人（是给群友看的），所以名字必须写进文案，否则群里看不出是谁。
 *
 * 时长不在这里算：营地的 offlineTime 在刚下线时**不会立刻更新**
 * （实测账号 1557825900 已经 gameOnline=0，offlineTime 19:23 仍早于 onlineTime 20:16，
 * 相减是负数），所以在线时长必须由调用方拿「自己记下的上线时刻」算好传进来。
 *
 * @param {'online'|'offline'} kind 变化类型
 * @param {object} [opts]
 * @param {string} [opts.name] 玩家名（营地昵称）
 * @param {number} [opts.gameOnline] 当前状态值，用于区分「上线」和「上线并已进游戏」
 * @param {number} [opts.durationSec] 本次在线秒数，0 表示算不出来、不显示
 * @param {object} [opts.session] summarizeSession 的返回，只在下线时用
 * @param {boolean} [opts.pendingBattle=false] 已观察到开局但尚无结算
 * @param {boolean} [opts.catchupEnabled=true] 是否开启战绩推送，决定是否提示自动补推
 */
export function formatOnlineText (kind, { name = '', gameOnline = 0, durationSec = 0, session = null, pendingBattle = false, catchupEnabled = true } = {}) {
  const who = name ? `${normalizeName(name)} · ` : ''

  if (kind === 'online') {
    return `🟢 ${who}王者已上线${toInt(gameOnline) === 2 ? ' · 已进游戏' : ''}`
  }

  const lines = [`⚫ ${who}王者已下线`]

  const duration = formatOnlineDuration(durationSec)
  if (duration) lines[0] += ` · 本次在线 ${duration}`

  if (session?.count > 0) {
    lines.push(`🎮 ${session.partial ? '已记录' : '打了'} ${session.count} 局 · ${session.win}胜${session.lose}负`)

    // 段位星数与巅峰分变化，判据见 formatStarChange / formatScoreDelta（日报周报共用同一套）
    const star = formatStarChange(session)
    if (star) lines.push(`${star.icon} ${star.text}`.trim())

    const score = formatScoreDelta(session)
    if (score) lines.push(`${score.icon} ${score.text}`)
  } else if (duration) {
    lines.push(pendingBattle ? '🎮 已检测到对局，战绩尚未更新' : session ? '🎮 本次在线期间暂无排位/巅峰战绩' : '🎮 战绩暂未获取，无法统计本次对局')
  }

  if (pendingBattle) lines.push('⏳ 仍有对局等待结算更新' + (catchupEnabled ? '，获取后补推' : ''))
  return lines.join('\n')
}

/* ------------------------------------------------------------------ 轮询节流 */

/**
 * 这份 profile 到底给了在线信号没有。
 *
 * 实测（2026-08-27，营地 499601913 / 角色 130084415「槿笙a」）：营地对某些账号的 roleList
 * **三个字段全给 0**——gameOnline=0、onlineTime=0、offlineTime=0，该号名下 3 个角色都一样；
 * 而同一批采样的其他账号哪怕此刻离线也带着上次的时间戳（主人的号 onlineTime 19:29 上线、
 * offlineTime 20:13 下线，字段都在）。该号在营地里打开「在线状态」的授权后，同一个接口
 * 立刻给出 gameOnline=1 / onlineTime 20:26 / offlineTime 20:25，确认就是这个开关。
 *
 * 关键：营地的「在线状态」和「战绩」是**两个独立的隐私开关**，只关在线状态的号
 * 战绩列表照旧 returnCode=0、invisible=false、30 场全给。所以「三个全 0」是
 * 「营地没给这个号的在线状态」，不是「确定离线」，两者必须分开：当成离线的话
 * needBattleList 会一轮都不拉战绩列表，战绩推送和开局提醒跟着一起静默失效
 * （实测后果：该号开了两路推送，一整天打了十几局，一条都没推）。
 *
 * @param {object|null} state fetchOnlineState 的返回（已排除 FETCH_HIDDEN）
 * @returns {boolean} false = 这一轮没有可用的在线信号，按「没拉到 profile」处理
 */
export function hasOnlineSignal (state) {
  if (!state) return false
  return toInt(state.gameOnline) !== 0 || toInt(state.onlineTime) > 0 || toInt(state.offlineTime) > 0
}

/**
 * 已观察到开局，但列表/成功推送游标还没有这局结算时，离线后继续补查。
 * 沿用原轮询退避，最多追踪 24 小时；只靠真实开局信号，不把旧战绩挪进新会话。
 */
export function hasPendingBattle (sub = {}, data = null, nowSec = Math.floor(Date.now() / 1000)) {
  const now = toInt(nowSec)
  const start = Math.max(toInt(sub.lastGamingStartSnap), toInt(sub.lastGamingStart),
    data?.isGaming ? toInt(data.gaming?.dtEventTime) : 0)
  if (start <= 0 || start > now || now - start > MAX_SESSION_SECONDS) return false
  const latest = Math.max(toInt(sub.lastGameTime),
    ...(Array.isArray(data?.list) ? data.list.map(item => toInt(item?.dtEventTime)) : [0]))
  return latest < start
}

/**
 * 这一轮要不要花一次战绩列表请求（morebattlelist，返回体比 profile 大一个量级）。
 *
 * 离线且已观察到的对局都拿到结算后才跳过战绩请求；离线不等于结算已经更新：
 * - 只开上下线提醒：战绩列表只在「刚下线」那一轮有用（喂 summarizeSession 做收工总结），
 *   在线期间拉回来的数据原样丢掉
 * - 两个都开：在线要推战绩/开局，刚下线要收尾最后那几局；离线但结算未齐继续按原退避补查
 * - 只开战绩推送：没有 profile 信号，战绩列表是唯一信息源，只能每轮拉
 *
 * profile 这轮拉失败（state 为 null）时一律按「要拉」处理——宁可多一次请求，
 * 也不能因为拿不到在线状态就把战绩推送停掉。**营地没给在线信号的号同理**
 * （三个字段全 0，判据见 hasOnlineSignal）：那种号的 gameOnline 恒为 0，
 * 按「确定离线」处理会让战绩推送和开局提醒一起永久失效。
 *
 * @param {object} opts
 * @param {boolean} opts.battleOn 订阅开了战绩推送
 * @param {boolean} opts.onlineOn 调用方传的是**采集开关**（这个订阅这一轮采不采在线状态），不是播报开关
 * @param {object|null} opts.state 本轮的 profile 结果
 * @param {object} opts.sub 订阅项，读上下线、开局和已成功推送的战绩游标
 * @param {number} [opts.nowSec] 当前秒数，用于限制待结算追踪窗口
 * @returns {boolean}
 */
export function needBattleList ({ battleOn, onlineOn, state, sub = {}, nowSec = Math.floor(Date.now() / 1000) } = {}) {
  // 没有 profile 信号可用：只能靠战绩列表本身
  if (!onlineOn || !hasOnlineSignal(state)) return battleOn

  const online = toInt(state.gameOnline) !== 0
  // 「游戏中」单独拎出来：只采集不播报的号靠它决定要不要补拉一次战绩列表。
  // 不能把 online 直接改成「含 2」——justWentOffline 复用了 online，一改「刚下线」就失灵
  const playing = toInt(state.gameOnline) === 2
  const wasOnline = sub.lastOnlineState !== undefined &&
    sub.lastOnlineState !== null &&
    String(sub.lastOnlineState) !== '' &&
    String(sub.lastOnlineState) !== '0'
  const justWentOffline = !online && wasOnline

  // 只采集不播报的号在「游戏中」时也要拉一次：英雄只在战绩列表里，
  // 不拉的话 #谁在打游戏 会出现「正在对局却没有英雄」的空行
  return battleOn ? (online || justWentOffline || hasPendingBattle(sub, null, nowSec)) : (justWentOffline || playing)
}

/**
 * 这个订阅现在算不算「活跃」，决定下一轮是保持高频还是开始退避。
 *
 * 判据按信号可靠性排序：
 * 1. profile 给了在线信号 → `gameOnline !== 0` 最可靠（三态语义见 fetchOnlineState 的注释）
 * 2. 没有 profile 信号（只开战绩推送、profile 这轮拉失败、或营地不给这个号的在线状态）
 *    → 退回战绩列表本身：正在打（isGaming）算活跃，最新一场在 RECENT_BATTLE_WINDOW 内也算
 * 3. 两个都没拿到 → **算不活跃**。接口一直失败就该退避，别按高频硬刚，
 *    正好和 api.js 的频控冷却一个方向
 *
 * @param {object|null} state fetchOnlineState 的返回（已排除 FETCH_HIDDEN）
 * @param {object|null} data fetchLatest 的返回（已排除 FETCH_HIDDEN）
 * @param {number} nowSec 当前时间戳（秒）
 * @returns {boolean}
 */
export function isSubActive (state, data, nowSec) {
  // 三个字段全 0 的号不能当「确定离线」，否则它会一路退避到封顶，越查越少
  if (hasOnlineSignal(state)) return toInt(state.gameOnline) !== 0

  if (!data) return false
  if (data.isGaming) return true

  const latest = toInt((data.list || [])[0]?.dtEventTime)
  if (latest <= 0) return false

  return toInt(nowSec) - latest <= RECENT_BATTLE_WINDOW
}

/**
 * 算这个订阅接下来要跳过几轮，顺带维护「从什么时候开始不活跃」。
 *
 * 返回的两个字段都要写回订阅项：`skipTicks` 每轮递减，减到 0 才真正去查；
 * `idleSince` 是退避档位的计时起点，活跃时清空，这样玩家一上线就立刻回到高频。
 *
 * @param {object} sub 订阅项，读 idleSince
 * @param {object} opts
 * @param {boolean} opts.active isSubActive 的结果
 * @param {number} opts.nowMs 当前时间戳（毫秒）
 * @param {number} [opts.maxMultiplier] 封顶倍数，1 = 关闭自适应（全程按 cron）
 * @returns {{skipTicks:number, idleSince:string}}
 */
export function resolveNextCheck (sub, { active, nowMs, maxMultiplier = DEFAULT_IDLE_BACKOFF_MAX } = {}) {
  const now = toInt(nowMs)
  // 封顶至少是 1（每轮都查），配置里填 0 或负数不该让轮询彻底停摆
  const cap = Math.max(1, toInt(maxMultiplier) || DEFAULT_IDLE_BACKOFF_MAX)

  if (active) return { skipTicks: 0, idleSince: '' }

  // 第一次判定为不活跃：从现在开始计时，本轮之后先按最短那档退避
  const idleSince = toInt(sub?.idleSince) > 0 ? toInt(sub.idleSince) : now
  const idleFor = Math.max(0, now - idleSince)

  const step = IDLE_BACKOFF_STEPS.find(item => idleFor >= item.afterMs)
  const multiplier = Math.min(step?.multiplier ?? cap, cap)

  // multiplier 倍间隔 = 查一轮 + 跳过 (multiplier - 1) 轮
  return { skipTicks: Math.max(0, multiplier - 1), idleSince: String(idleSince) }
}

/* ------------------------------------------------------------ 观测快照 */

/**
 * 本轮观测快照，写进订阅项供 #谁在打游戏 直接读。
 *
 * 两个数据源都可能缺：只开战绩推送时没有 state，退避轮或 needBattleList 判否时没有 data。
 * 缺的字段就不写（保留上一轮的值），只有真观测到才更新 lastSeenAt —— 否则「数据新鲜度」
 * 会被一个什么都没拿到的轮次刷新成当前时间，指令那头就看不出数据其实是旧的了。
 *
 * @param {object|null} state fetchOnlineState 的返回
 * @param {object|null} data fetchLatest 的返回
 * @param {number} nowMs 观测时刻
 * @param {object} prev 上一轮的订阅项，用来判「刚打完」和「是不是还在打同一局」
 */
function observeSnapshot (state, data, nowMs, prev = {}) {
  if (!state && !data) return {}

  const patch = { lastSeenAt: String(nowMs) }

  if (state) patch.lastOnlineState = String(state.gameOnline)

  // 游戏昵称（营地 roleName）不在这里写，由调用方单独并进来 —— 原因见 collectSnapshot
  // 里 roleNameFromState 的声明：state 可能因为「营地问不出在线状态」被判成无效整个丢弃，
  // 而昵称是同一份响应里另一个独立字段，不该跟着一起没。

  // 在对局中：**只信战绩列表的 isGaming**。
  //
  // 早先用 `state.gameOnline===2` 兜底（那轮没拉战绩列表时），后果是
  // 「正在对局」被标出来、英雄却永远为空 —— 因为英雄只在 data.gaming.heroId 里，
  // 而 gameOnline===2 只代表「客户端开着」（大厅、匹配中、翻战绩都算 2，见
  // pushStore.fetchOnlineState 的三态注释）。两路判据必须同源，否则图上出现空行。
  // 只采集的号在「游戏中」时也会补拉一次战绩列表（见 needBattleList），英雄才有来源。
  const gaming = data ? Boolean(data.isGaming) : false
  const prevGaming = String(prev?.lastGaming || '') === '1'

  // ⚠️⚠️ `data` 为 null 有**两种截然不同**的原因，只有其中一种能断言「他不在对局」：
  //      (a) needBattleList 判否 —— 这轮压根没拉列表 → 玩家确实不在对局，清空是对的；
  //      (b) 拉了但失败 —— fetchLatest 返回 null（异常码 / 抛错 / 全池频控冷却）
  //          或 FETCH_HIDDEN → 什么都没观测到，**必须保留上一轮的值**。
  //    原先这里无条件写空，于是频控/抖动那一轮会被当成「他不在对局」落盘，两个下游立刻误判：
  //      · apps/whoIsPlaying.js 把他从「正在对局」组挪进「在线」组，英雄格一起变空；
  //      · apps/gameRecordPush.js 的 hintTick 挑不到他（`lastGaming === '1'` 不成立），
  //        **开播提示漏发**，失败持续到这一局结束就彻底没了。
  //    下面的 lastGameEndAt 早就加了 `data &&` 守卫，这里属于同源疏漏（2026-10-06 补）。
  //    gameOnline 只用来决定「能不能下结论」，不用来判定「在对局」——判定仍只信 isGaming，
  //    免得又回到「正在对局却没有英雄」那条老路。
  const canJudgeIdle = Boolean(data) || toInt(state?.gameOnline) !== 2
  if (canJudgeIdle) {
    patch.lastGaming = gaming ? '1' : ''
    patch.lastGamingHero = gaming ? String(data?.gaming?.heroId || '') : ''
  }
  // 营地给了 isGaming 却没给 heroId：没见过的组合，留一条痕迹方便回查，但不影响出图
  if (gaming && !data?.gaming?.heroId) {
    logger.debug(`[王者推送] ${prev.campId || ''} isGaming=true 但没给 heroId，本轮英雄留空`)
  }

  // 「刚打完」：#谁在打游戏 要显示「X 分钟前刚结束」。
  // 只在 1 -> 0 的那一轮记时刻，之后每轮不再更新，相对时间才会往前走。
  // 反过来 0 -> 1 时清掉，否则上一局的结束时刻会一直挂着。
  //
  // 判 1 -> 0 必须要求**这一轮真的拉到了战绩列表**（data 非空）：没拉到 data 时
  // gaming 恒为 false（上面已收窄），不设防的话一次请求失败/频控就会被当成
  // 「刚打完」，凭空冒出一条「刚刚结束」。存量里那些 lastGaming='1' 的老快照
  // 也会在第一次读到时误入「刚打完」组，这条守卫把过渡期这一下挡掉。
  if (data && prevGaming && !gaming) patch.lastGameEndAt = String(nowMs)
  else if (!prevGaming && gaming) patch.lastGameEndAt = ''
  else if (gaming) patch.lastGameEndAt = ''

  // 同一局的开始时刻：dtEventTime 一局之内恒定，是「一局」的唯一标识。
  //
  // ⚠️⚠️ **只写 `lastGamingStartSnap`，绝不写 `lastGamingStart`**（2026-10-06 修）。
  //    `lastGamingStart` 是**战绩推送的游标**（`checkBattle` 的 `needGaming` 拿它判
  //    「这一局提醒过没有」，只在**发送成功**后推进 —— 见那里的注释
  //    「发送失败时一个游标都不动，下一轮整条消息重试」）。
  //    而本函数是**纯观测**，两条路（常驻轮询 + `#谁在打游戏` 现刷）共用，
  //    原先在这里无条件推进游标，等于把「发送失败不推进」这条规矩从背后捅穿：
  //
  //      连打排位时「上一局已结算 + 下一局已开局」会在**同一轮**读到
  //      （checkBattle 的注释自己说明这「几乎总是发生」），此时若 `send` 失败：
  //        · checkBattle 正确地一个游标都不写
  //        · 但收尾 `mergeSubState(qq, {...patch})` 把本函数算好的游标合并进去了
  //        · 下一轮 `pickNewBattles` 见到 `lastGameSeq` 已相等 → 直接短路
  //        · **那一局战绩永久丢失**，且开局提醒（比的是同一个字段）一起被吞
  //      实测复现：第 N 轮 `pickNewBattles → [1001]`（正确），
  //      收尾合并后第 N+1 轮 `→ []`，B1 再也不出现。
  //
  //    拆成独立字段后两边各归各的：推送游标由 checkBattle 独占，
  //    展示/盯梢用 `lastGamingStartSnap`（由本函数每轮照常刷新）。
  //    `lastGameSeq` 在快照里**干脆不写** —— 没有任何展示方读它，写了只有害处。
  const start = gaming ? String(data?.gaming?.dtEventTime || '') : ''
  if (startingNewGame(start, prev)) {
    patch.lastGamingStartSnap = start
  }

  // 段位顺手记一份：#谁在打游戏 要显示段位徽章，而它自己不发请求。
  // 战绩列表第一场带 roleJobName/stars；只有 profile 时没有这两个字段，保留旧值。
  if (data) {
    const latest = (data.list || [])[0] || {}
    if (latest.roleJobName) patch.roleJobName = String(latest.roleJobName)
    // stars 是「这局之后的星数」，0 是真实值（1 星再输一局），不能用 || 兜底
    if (latest.stars !== undefined && latest.stars !== null && latest.stars !== '') {
      patch.stars = String(latest.stars)
    }
  }

  return patch
}

/**
 * 这一轮是不是「开了一局新的」。
 *
 * `dtEventTime` 一局之内恒定，所以它变了就是新的一局；从没记过（历史订阅没这个字段）
 * 也算新的一局，好让第一轮就把起点写上。
 *
 * ⚠️ 比的是 `lastGamingStartSnap`（**快照专用**字段），不是推送游标 `lastGamingStart` ——
 *    两者语义不同，见 observeSnapshot 里的说明。历史订阅项两个都没有时也算新局，
 *    会自然地把 `lastGamingStartSnap` 补上。
 *
 * @param {string} start 本轮拿到的一局开始时刻（不在对局时是空串）
 * @param {object} prev 上一轮的订阅项
 * @returns {boolean}
 */
function startingNewGame (start, prev) {
  if (!start) return false
  // 可能是数字（早期写法）或字符串，统一成字符串比
  return String(prev?.lastGamingStartSnap ?? '') !== start
}

/**
 * 采一次在线状态快照，返回能直接 mergeSubState 进订阅项的字段。
 *
 * **推送轮询和 `#谁在打游戏` 的现刷共用这一份**：图上的「正在对局」和英雄都来自
 * 这些字段，两边各写一套迟早漂移（这正是「对局只认 isGaming」那条规矩的由来）。
 *
 * 只采不播：上下线播报、战绩推送、退避计数都由调用方处理。state / data 一并返回，
 * 调用方要播报时还得用它们。
 *
 * 请求数是自适应的一次或两次：profile（返回体最小）拿在线状态，只有
 * needBattleList 判为「值得拉」时才多打一次战绩列表（详见那个函数）。
 *
 * @param {string|number} qq 属主 QQ（鉴权候选按它取）
 * @param {string} campId 营地 ID
 * @param {object} sub 订阅项
 * @param {number} [nowMs] 观测时刻
 * @param {object} [opts]
 * @param {boolean} [opts.snapshot] 强制采一次在线状态快照，即使这条订阅没开上下线提醒。
 *   `#谁在打游戏` 的现刷路径要传它 —— 那条路是「不管你有没有开推送，只要在本群名单里
 *   就采一份」，与「订阅项开了什么」无关
 * @returns {Promise<{state: object|null, data: object|null, patch: object}>}
 *   state / data 为 null 表示这一轮没拿到；两个都空时 patch 也是空的
 */
export async function collectSnapshot (qq, campId, sub, nowMs = Date.now(), { snapshot = false } = {}) {
  const battleOn = sub?.battle !== false
  const onlineOn = sub?.online === true
  // 要不要采在线状态快照。两个来源：
  //   ① 开了上下线提醒（online）—— 它本来就要拉 profile，顺手记一份不额外发请求
  //   ② 调用方显式要求（`#谁在打游戏` 的现刷，见 opts.snapshot）
  const snapshotOn = onlineOn || snapshot === true

  let state = null
  let onlineSignalMissing = false
  /**
   * 营地**明确**说这个号取不到数据（-10107 隐藏主页 / -30032 用户不存在）。
   * ⚠️ 和「这轮请求失败」是两回事：前者重试一万次也一样，必须让上层知道。
   */
  let unavailable = false
  // 本轮 profile 拿到的游戏昵称，独立于 state 存活：营地可能不给在线状态，
  // 但昵称照样给（见下面的分支），所以不能挂在 state 上一起被丢弃
  let roleNameFromState = ''

  if (snapshotOn) {
    state = await fetchOnlineState(campId, qq)
    if (state === FETCH_HIDDEN) { unavailable = true; state = null }
    // 营地只关了「在线状态」授权的号，三个字段全给 0（判据见 hasOnlineSignal）。
    // 这不是离线而是「没告诉你」，当成没拿到，调用方就不会拿它报上下线、
    // observeSnapshot 也不会把 lastOnlineState 记成 0；战绩那一路照旧走
    //（营地的「在线状态」和「战绩」是两个独立的隐私开关）。
    //
    // 注意 roleName 要**先捞出来**再置 null：同一次 profile 返回里，在线状态和昵称是
    // 两个独立的字段，营地关掉前者不代表不给后者（实测这几个号都拿得到昵称）。
    // 早先直接把 state 整个置 null，昵称就跟着被扔了，出图上全是空名字。
    if (state && !hasOnlineSignal(state)) {
      logger.debug(`[王者推送] ${qq} 营地未返回在线状态（三字段全 0），本轮只按战绩列表处理`)
      roleNameFromState = state.roleName ? String(state.roleName) : ''
      state = null
      onlineSignalMissing = true
    } else if (state?.roleName) {
      roleNameFromState = String(state.roleName)
    }
  }

  // 战绩列表这一轮拉不拉，判据见 needBattleList
  // 注意传的是 battleOn 而不是 snapshotOn：只采集时不拉战绩列表，
  // profile 里的 gameOnline 已经够填快照了，省下的请求量正好抵掉扩量的开销
  let data = null
  /**
   * ⚠️⚠️ 「营地明确说这个号取不到」和「这轮请求失败」必须分开（2026-10-05 修）。
   *
   * 原来两条路都只写 `data = null`，上层完全分不出：
   *   · 临时失败（网络抖动 / 频控）→ 下一轮重试就好
   *   · 营地明确回 -10107 / -30032 → **重试一万次也一样**，该标注、该让用户知道
   * 于是主人那个被隐藏的营地号：每轮都发请求、每轮都失败、订阅表里
   * `lastSeenAt` 一动不动，而**任何地方都说不出为什么**（他 20 小时没收到推送）。
   *
   * 所以这里把 -10107/-30032 归一成 `unavailable` 带出去，让上层写进订阅项、
   * 进日志、能被指令查到。
   */
  let fetched = null
  if (needBattleList({ battleOn, onlineOn: snapshotOn, state, sub: String(campId) === String(sub?.campId) ? sub : {}, nowSec: Math.floor(nowMs / 1000) })) {
    // profile 刚打过，两个端点的请求别贴在一起
    if (snapshotOn) await sleep(REQUEST_INTERVAL)
    fetched = await fetchLatest(campId, qq)
    if (fetched === FETCH_HIDDEN) { unavailable = true; fetched = null }
    data = fetched
  }

  const patch = {
    ...observeSnapshot(state, data, nowMs, sub),
    // 游戏昵称单独并进来，理由见 roleNameFromState 的声明：它不从 state 走，
    // 因为 state 可能被判成「没在线信号」而整个丢掉
    ...(roleNameFromState ? { roleName: roleNameFromState } : {}),
    // 营地这轮没给在线状态：把可能留着的旧值清成空串，让 #谁在打游戏 归到
    // 「还没采集到状态」而不是谎报离线（空串和真的 '0' 语义不同）
    ...(onlineSignalMissing ? { lastOnlineState: '' } : {}),
    // ⭐ 把「营地明确说这个号取不到」写进订阅项 —— 这是主人排查
    //    「我的推送怎么没了」时唯一能看到的东西
    ...(unavailable
      ? { lastUnavailableAt: String(nowMs), lastUnavailableReason: `营地号 ${campId} 取不到数据（隐藏主页/用户不存在）` }
      : {})
  }

  return { state, data, patch, unavailable }
}
