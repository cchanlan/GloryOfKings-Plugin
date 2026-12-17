import { createQQLoginWithFallback } from './qqLoginHttp.js'
import crypto from 'node:crypto'
import fetch from 'node-fetch'
import { buildSpecialEncodeParam, decodeEncodeResUserKey } from './wechatLogin.js'

/**
 * QQ 扫码优先使用独立 Cookie 的 HTTP 会话；取不到有效二维码时回退浏览器。
 * 两种会话均独立完成扫码与授权，取得 code 后复用相同的票据交换及营地入库流程。
 */

const CAMP_QQ_APPID = '1105200115'
const LOGIN_PAGE = `https://openmobile.qq.com/oauth2.0/m_authorize?client_id=${CAMP_QQ_APPID}&scope=all&redirect_uri=auth://tauth.qq.com/&style=qr&response_type=code`
const PC_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36'

// 扫码页在手机 UA 下才给二维码版式
const QR_UA = 'Mozilla/5.0 (Linux; Android 15; V2366GA Build/V417IR; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/110.0.5481.154 Safari/537.36 tencent_game_emulator'

// 外置渲染（puppeteerWS 连远程 chromium）时页面往返更慢，超时都放宽一些
const PAGE_TIMEOUT_MS = 90 * 1000
const QR_WAIT_TIMEOUT_MS = 60 * 1000
const SCAN_TIMEOUT_MS = 3 * 60 * 1000

/**
 * 登录接口的 fetch 超时。这两个请求（ysdk 换三件套、营地 /user/login）不带
 * AbortSignal：对端一旦「连得上但一直不回包」，await 会永远挂起，「登录任务进行中」
 * 就再也解不开（api.js 的 REQUEST_TIMEOUT_MS 处理的是同一类坑，这个是登录链路版）。
 */
const REQUEST_TIMEOUT_MS = 15000

/**
 * 取宿主渲染器。
 * ⚠️ 必须返回 null 而不是空对象 —— `lib/renderer/loader.js` 的 getRenderer() 在
 * 「配置的渲染后端不是 puppeteer」时返回 `{}`，直接拿它会在 browserInit 上炸成
 * 「renderer.browserInit is not a function」。这种环境下得走自己 launch 的兜底。
 */
async function resolveRenderer(e) {
  if (typeof e?.runtime?.puppeteer?.browserInit === 'function') return e.runtime.puppeteer
  const puppeteer = await import('../../../lib/puppeteer/puppeteer.js').then(module => module.default).catch(() => null)
  return typeof puppeteer?.browserInit === 'function' ? puppeteer : null
}

/**
 * 兜底：自己起一个浏览器。
 * 宿主的渲染后端不是 puppeteer 时（换成外置/别的渲染器），借不到实例，只能自己来。
 * 这样拿到的实例归本流程所有，用完必须 close，别留给下次（会变孤儿进程）。
 */
export async function launchOwnBrowser() {
  let puppeteerPkg = null
  try {
    puppeteerPkg = (await import('puppeteer')).default
  } catch (error) {
    logger.error(`[营地QQ登录] 未能加载 puppeteer 包: ${error.message}`)
    return null
  }

  const browser = await puppeteerPkg.launch({
    headless: 'new',
    args: [
      '--disable-gpu',
      '--disable-setuid-sandbox',
      '--no-sandbox',
      '--no-zygote',
      '--disable-dev-shm-usage'
    ],
    timeout: 60 * 1000
  }).catch(error => {
    logger.error(`[营地QQ登录] 浏览器启动失败: ${error.message}`)
    return null
  })

  if (browser) {
    logger.info('[营地QQ登录] 宿主渲染后端不是 puppeteer，已自行启动浏览器')
  }
  return browser
}

/**
 * 拿浏览器实例。
 * @returns {Promise<{browser, owned}|null>} owned=true 表示是自己起的，close 时要负责关掉
 */
async function acquireBrowser(renderer, { retries = 4, intervalMs = 700 } = {}) {
  if (renderer) {
    for (let attempt = 0; attempt <= retries; attempt++) {
      const browser = await renderer.browserInit().catch(error => {
        logger.error(`[营地QQ登录] 浏览器初始化失败: ${error.message}`)
        return null
      })
      if (browser) {
        return { browser, owned: false }
      }
      if (attempt < retries) {
        // browserInit() 在并发（别人正在出图）时会直接返回 false，等一下再试
        await sleep(intervalMs)
      }
    }
    logger.warn('[营地QQ登录] 宿主浏览器多次获取失败，改为自己启动')
  }

  const browser = await launchOwnBrowser()
  return browser ? { browser, owned: true } : null
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

/**
 * code → 三件套。
 * 走的是腾讯 YSDK 的 QQCodeLogin，签名方式是社区逆向出来的固定协议。
 */
async function exchangeCodeForTokens(code) {
  const timestamp = String(Math.floor(Date.now() / 1000))
  const body = JSON.stringify({ appID: CAMP_QQ_APPID, loginCode: code })
  const signStr = `POST\n/cmd/QQCodeLogin\njson\nysdk\n${timestamp}\n${body}`
  const digest = crypto
    .createHmac('sha256', 'yyb@cloud_game:CQ8FA#')
    .update(signStr)
    .digest('base64')

  const response = await fetch('https://ysdk.qq.com/cmd/QQCodeLogin?', {
    method: 'POST',
    headers: {
      'Content-Type': 'json',
      'Auth-Secret-ID': 'ysdk',
      'Auth-Secret-Digest': digest,
      'Auth-Request-Time': timestamp
    },
    body,
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
  })
  const result = await response.json().catch(() => null)

  if (!response.ok || result?.code !== 0 || result?.data?.ret !== 0) {
    throw new Error(result?.errmsg || result?.data?.errmsg || `换取登录凭证失败（${response.status}）`)
  }

  const data = result.data
  return {
    accessToken: String(data.accessToken || ''),
    openId: String(data.openID || ''),
    payToken: String(data.payToken || ''),
    refreshToken: String(data.refreshToken || ''),
    expiresIn: Number(data.expiresIn || 0)
  }
}

/**
 * 用三件套调营地登录，拿营地登录态。
 */
async function loginCampByOpenSdk(tokens) {
  const form = new URLSearchParams({
    delOldUser: '0',
    key1: crypto.randomUUID().replace(/-/g, ''),
    lastLoginTime: '0',
    lastGetRemarkTime: '0',
    cChannelId: '10003391',
    cClientVersionCode: '2057971306',
    cClientVersionName: '10.114.0826',
    cCurrentGameId: '20001',
    cGameId: '20001',
    cGzip: '1',
    cIsArm64: 'true',
    cRand: String(Date.now()),
    cSupportArm64: 'true',
    cSystem: 'android',
    cSystemVersionCode: '35',
    cSystemVersionName: '15',
    cpuHardware: 'qcom',
    gameId: '20001',
    tinkerId: '2057971306_64_0',
    specialEncodeParam: buildSpecialEncodeParam(),
    loginType: 'openSdk',
    accessToken: tokens.accessToken,
    openId: tokens.openId,
    payToken: tokens.payToken
  })

  const response = await fetch('https://ssl.kohsocialapp.qq.com:10001/user/login', {
    method: 'POST',
    headers: {
      'Content-Encrypt': '',
      'Accept-Encrypt': '',
      NOENCRYPT: '1',
      'X-Client-Proto': 'https',
      'User-Agent': 'okhttp/4.9.1',
      'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
      'x-log-uid': crypto.randomUUID().toUpperCase()
    },
    body: form.toString(),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
  })

  const data = await response.json().catch(() => null)
  if (!response.ok || data?.returnCode !== 0 || !data?.data?.userId || !data?.data?.token) {
    throw new Error(data?.returnMsg || `营地登录失败（${response.status}）`)
  }

  const userKey = decodeEncodeResUserKey(data.data.encodeRes)
  return {
    userId: String(data.data.userId || ''),
    token: String(data.data.token || ''),
    userKey: String(userKey || ''),
    encodeRes: String(data.data.encodeRes || ''),
    openId: tokens.openId,
    payToken: tokens.payToken,
    accessToken: tokens.accessToken,
    refreshToken: tokens.refreshToken,
    appOpenid: String(data.data.appOpenid || ''),
    avatar: String(data.data.avatar || ''),
    bigAvatar: String(data.data.bigAvatar || ''),
    icon: String(data.data.icon || ''),
    nickname: String(data.data.nickname || ''),
    snsnickname: String(data.data.snsnickname || ''),
    userName: String(data.data.userName || ''),
    sex: String(data.data.sex ?? ''),
    expires: String(data.data.expires || ''),
    uin: String(data.data.uin || ''),
    userSig: String(data.data.userSig || ''),
    realRegisterTime: String(data.data.realRegisterTime || ''),
    loginPlatform: 'qq',
    lastLoginAt: new Date().toISOString()
  }
}

/**
 * 优先 HTTP 出码，失败时再创建浏览器会话。
 * @param {object} [e] 消息事件对象，用来取宿主的渲染器（外置渲染机器上必须传）
 * @returns {Promise<{qrcodeBuffer, waitForCode, close}>}
 */
export async function createQQLoginSession(e) {
  return createQQLoginWithFallback({
    createBrowser: () => createBrowserQQLoginSession(e),
    onFallback: error => logger.warn(`[营地QQ登录] 接口出码失败，改用浏览器（${error.code || 'HTTP_ERROR'}）`)
  })
}

async function createBrowserQQLoginSession(e) {
  const renderer = await resolveRenderer(e)
  const acquired = await acquireBrowser(renderer)
  if (!acquired) {
    throw new Error('浏览器不可用，无法发起 QQ 扫码登录')
  }
  const { browser, owned: ownBrowser } = acquired

  // ⚠️ newPage 必须纳入 owned 浏览器的清理范围（2026-10-06 修）：下面的 close() 是唯一的
  //    清理入口，而它只在 314 行开始的 try/catch 里被调用；newPage 在这个 try 之外，
  //    一旦它抛错（浏览器刚起来就崩、连接断开、进程数不足），异常直接冒泡出去，
  //    close() 永远不执行 —— 而 ownBrowser 为 true 时（配置的渲染后端不是 puppeteer，
  //    resolveRenderer 返回 null → acquireBrowser 走 launchOwnBrowser）每次重试都会漏一个
  //    chromium 进程，吃满内存。第 305 行的注释正是要防这个。
  let page
  try {
    page = await browser.newPage()
  } catch (error) {
    if (ownBrowser) {
      try {
        await browser.close()
      } catch {}
    }
    logger.error(`[营地QQ登录] 创建页面失败: ${error.message}`)
    throw error
  }
  let closed = false
  let codeValue = ''
  let codeResolve = null
  const codePromise = new Promise(resolve => {
    codeResolve = resolve
  })

  const close = async () => {
    if (closed) {
      return
    }
    closed = true
    try {
      await page.close()
    } catch (error) {
      logger.debug(`[营地QQ登录] 关闭页面失败: ${error.message}`)
    }
    if (ownBrowser) {
      // 自己起的浏览器必须关掉，否则会变成常驻孤儿进程
      try {
        await browser.close()
      } catch (error) {
        logger.warn(`[营地QQ登录] 关闭自启浏览器失败: ${error.message}`)
      }
    }
  }

  try {
    await page.setUserAgent(QR_UA)
    await page.setViewport({ width: 420, height: 760, isMobile: true })

    // 拦截最后那一下 auth:// 回调 —— code 只在 query 里出现
    page.on('request', request => {
      const url = request.url()
      if (!url.startsWith('auth://') && !url.includes('tauth.qq.com')) {
        return
      }
      const matched = /[?&]code=([0-9A-Za-z]+)/.exec(url)
      if (matched && !codeValue) {
        codeValue = matched[1]
        logger.info(`[营地QQ登录] 已获取授权码（${codeValue.slice(0, 8)}…）`)
        codeResolve?.(codeValue)
      }
    })

    logger.info(`[营地QQ登录] 发起登录（${renderer ? '借宿主浏览器' : '自备浏览器'}）`)
    try {
      await page.goto(LOGIN_PAGE, { waitUntil: 'domcontentloaded', timeout: PAGE_TIMEOUT_MS })
    } catch (error) {
      // 外置渲染的机器若访问不了 QQ 登录页，会卡在这里 —— 日志里说清楚，别让它看起来像随机失败
      logger.error(`[营地QQ登录] 打开登录页失败: ${error.message}`)
      throw new Error('打开 QQ 登录页失败，请稍后重试')
    }

    // 等页面把二维码渲染出来（在 iframe / 各版式下找一找）
    const deadline = Date.now() + QR_WAIT_TIMEOUT_MS
    let box = null
    while (Date.now() < deadline) {
      box = await page.evaluate(() => {
        const selectors = [
          '#qrlogin_img', '.qrlogin_img', 'img[src*="ptqrshow"]',
          'img[src*="qrcode"]', 'canvas#qrlogin_canvas', '.qrlogin canvas'
        ]
        for (const selector of selectors) {
          const el = document.querySelector(selector)
          if (el) {
            const rect = el.getBoundingClientRect()
            if (rect.width > 40 && rect.height > 40) {
              return { x: rect.x, y: rect.y, width: rect.width, height: rect.height }
            }
          }
        }
        return null
      }).catch(() => null)
      if (box) {
        break
      }
      await sleep(800)
    }

    if (!box) {
      throw new Error('未能获取登录二维码，请稍后重试')
    }

    // QQ 原图实测是 1-bit 灰度 PNG，而帮助/教程图是 RGB JPEG。
    // 官 bot 中转对原图返回空图片链接；拆分消息无效，需先统一图片编码。
    // 在同一个登录页面内转成白底 JPEG，不改变二维码内容、尺寸或登录会话，
    // 也不依赖本机 sharp / 外置渲染器截图参数。仅在 Linux JiuLi 真机验证过。
    let qrcodeBuffer = await page.evaluate(async () => {
      const el = document.querySelector('#qrlogin_img, .qrlogin_img, img[src*="ptqrshow"], img[src*="qrcode"], canvas#qrlogin_canvas, .qrlogin canvas')
      if (!el) {
        return null
      }
      try {
        const encodeImage = image => {
          const canvas = document.createElement('canvas')
          canvas.width = image.naturalWidth || image.width
          canvas.height = image.naturalHeight || image.height
          if (!canvas.width || !canvas.height) throw new Error('二维码图片尺寸为空')
          const ctx = canvas.getContext('2d')
          ctx.fillStyle = '#fff'
          ctx.fillRect(0, 0, canvas.width, canvas.height)
          ctx.drawImage(image, 0, 0)
          return canvas.toDataURL('image/jpeg', 1)
        }
        if (el.tagName === 'CANVAS') return encodeImage(el)
        const src = el.currentSrc || el.src || el.getAttribute('data-src')
        if (!src) {
          return null
        }
        const response = await fetch(src, { credentials: 'include' })
        if (!response.ok) return null
        const blob = await response.blob()
        const url = URL.createObjectURL(blob)
        try {
          const image = new Image()
          await new Promise((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error('二维码图片解码超时')), 10000)
            image.onload = () => { clearTimeout(timer); resolve() }
            image.onerror = () => { clearTimeout(timer); reject(new Error('二维码图片解码失败')) }
            image.src = url
          })
          return encodeImage(image)
        } finally {
          URL.revokeObjectURL(url)
        }
      } catch (error) {
        return null
      }
    }).catch(() => null)

    if (typeof qrcodeBuffer === 'string' && qrcodeBuffer.startsWith('data:')) {
      qrcodeBuffer = Buffer.from(qrcodeBuffer.slice(qrcodeBuffer.indexOf(',') + 1), 'base64')
    } else {
      // 兜底：页面里读不到（版式特殊）才截图；区域截图失败再退整页
      logger.warn('[营地QQ登录] 页面内未读到二维码图片，改用截图')
      qrcodeBuffer = await page.screenshot({
        type: 'jpeg',
        quality: 100,
        clip: {
          x: Math.max(0, box.x - 12),
          y: Math.max(0, box.y - 12),
          width: box.width + 24,
          height: box.height + 24
        }
      }).catch(async error => {
        logger.warn(`[营地QQ登录] 二维码区域截图失败，改用整页截图: ${error.message}`)
        return page.screenshot({ type: 'jpeg', quality: 100 }).catch(() => null)
      })
    }

    if (!qrcodeBuffer) {
      throw new Error('二维码截图失败，请稍后重试')
    }

    const waitForCode = async ({ timeoutMs = SCAN_TIMEOUT_MS, onStatusChange } = {}) => {
      const began = Date.now()
      let scannedNotified = false
      while (Date.now() - began < timeoutMs) {
        if (codeValue) {
          return codeValue
        }
        if (closed) {
          const error = new Error('登录会话已结束')
          error.code = 'QR_CANCELED'
          throw error
        }
        // 页面自己会轮询，这里只借 DOM 判断「已扫码」给用户一个提示
        // （沿用微信那套状态协议：404 = 已扫码待确认）
        if (!scannedNotified && typeof onStatusChange === 'function') {
          const scanned = await page
            .evaluate(() => /扫码成功|请在手机上确认|已扫码|确认登录/.test(document.body?.innerText || ''))
            .catch(() => false)
          if (scanned) {
            scannedNotified = true
            void onStatusChange({ statusCode: 404 })
          }
        }
        const waitResult = await Promise.race([
          codePromise.then(() => 'code'),
          sleep(1500).then(() => 'tick')
        ])
        if (waitResult === 'code') {
          return codeValue
        }
      }

      const error = new Error('登录等待超时')
      error.code = scannedNotified ? 'QR_TIMEOUT' : 'QR_EXPIRED'
      throw error
    }

    return { browser, page, qrcodeBuffer, waitForCode, close }
  } catch (error) {
    await close()
    throw error
  }
}

/**
 * 等扫码 → 换三件套 → 营地登录，返回可直接写入账号池的 account。
 */
export async function waitForQQLogin(session, { onStatusChange } = {}) {
  const code = await session.waitForCode({ onStatusChange })

  logger.info('[营地QQ登录] 开始用授权码换取登录凭证')
  const tokens = await exchangeCodeForTokens(code)
  logger.info(`[营地QQ登录] 登录凭证换取成功，有效期约 ${Math.round(tokens.expiresIn / 86400)} 天`)

  const account = await loginCampByOpenSdk(tokens)
  logger.info(`[营地QQ登录] 营地登录成功，userId=${account.userId}`)
  return { account, tokens }
}
