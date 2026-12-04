import fetch, { Headers } from 'node-fetch';
import { setTimeout as delay } from 'node:timers/promises';

// QQ 纯 HTTP 授权：每次出码独立维护 Cookie，扫码后交回原营地登录链。
const APP_ID = '1105200115';
const AUTHORIZE = `https://openmobile.qq.com/oauth2.0/m_authorize?client_id=${APP_ID}&scope=all&redirect_uri=auth://tauth.qq.com/&style=qr&response_type=code`;
const LOGIN = 'https://ssl.ptlogin2.qq.com/';
const UA = 'Mozilla/5.0 (Linux; Android 15; V2366GA Build/V417IR; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/110.0.5481.154 Safari/537.36 tencent_game_emulator';

function failure(code, message) {
  return Object.assign(new Error(message), { code });
}

// A private cookie jar per QR. Cookies are sent only to matching QQ hosts and paths.
class QQHttp {
  cookies = new Map();
  constructor(fetchImpl, controller) {
    this.fetch = fetchImpl;
    this.controller = controller;
    this.signal = controller.signal;
  }
  async request(input, options = {}) {
    const timer = setTimeout(() => this.controller.abort(failure('HTTP_TIMEOUT', 'QQ 登录接口请求超时')), 15_000);
    try {
      const response = await this.requestInner(input, options);
      // Read the body under the same timeout; fetch can resolve before the body arrives.
      const body = Buffer.from(await response.arrayBuffer());
      return { headers: response.headers, text: async () => body.toString('utf8'), arrayBuffer: async () => body };
    } finally {
      clearTimeout(timer);
    }
  }
  async requestInner(input, options = {}) {
    const url = new URL(input);
    if (url.protocol !== 'https:' || !(url.hostname === 'qq.com' || url.hostname.endsWith('.qq.com')) || url.username || url.password || url.port) {
      throw failure('INVALID_URL', '拒绝非 QQ HTTPS 请求地址');
    }
    const headers = new Headers(options.headers);
    headers.set('user-agent', UA);
    const now = Date.now();
    const cookies = [...this.cookies.values()].filter(cookie =>
      cookie.expires > now && (cookie.hostOnly ? url.hostname === cookie.domain : url.hostname === cookie.domain || url.hostname.endsWith(`.${cookie.domain}`)) &&
      (url.pathname === cookie.path || url.pathname.startsWith(cookie.path.endsWith('/') ? cookie.path : `${cookie.path}/`))
    );
    if (cookies.length) headers.set('cookie', cookies.map(c => `${c.name}=${c.value}`).join('; '));
    const response = await this.fetch(url, { ...options, headers, redirect: 'manual', signal: this.signal });
    for (const text of (typeof response.headers.getSetCookie === 'function' ? response.headers.getSetCookie() : response.headers.raw()['set-cookie'] || [])) {
      const [pair, ...attributes] = text.split(';');
      const equals = pair.indexOf('=');
      if (equals < 1) continue;
      const attrs = new Map(attributes.map(s => { const [key, ...value] = s.trim().split('='); return [key.toLowerCase(), value.join('=')]; }));
      const domain = (attrs.get('domain') || url.hostname).replace(/^\./, '').toLowerCase();
      if (domain !== 'qq.com' && !domain.endsWith('.qq.com')) continue;
      if (url.hostname !== domain && !url.hostname.endsWith(`.${domain}`)) continue;
      const defaultPath = url.pathname.slice(0, url.pathname.lastIndexOf('/') + 1) || '/';
      const path = attrs.get('path')?.startsWith('/') ? attrs.get('path') : defaultPath;
      const maxAge = Number(attrs.get('max-age'));
      const expiresAt = Date.parse(attrs.get('expires'));
      const expires = attrs.has('max-age') && Number.isFinite(maxAge) ? now + maxAge * 1000 : Number.isFinite(expiresAt) ? expiresAt : Infinity;
      const name = pair.slice(0, equals).trim();
      this.cookies.set(`${domain}\t${path}\t${name}`, { name, value: pair.slice(equals + 1), domain, path, hostOnly: !attrs.has('domain'), expires });
    }
    if (!response.ok && ![301, 302, 303, 307, 308].includes(response.status)) {
      throw failure('HTTP_ERROR', `QQ 上游请求失败（HTTP ${response.status}）`);
    }
    return response;
  }
  cookie(name, host) {
    return [...this.cookies.values()].find(c => c.name === name && c.expires > Date.now() &&
      (c.hostOnly ? c.domain === host : c.domain === host || host.endsWith(`.${c.domain}`)))?.value;
  }
}

function parameter(url, name) {
  const value = url.searchParams.get(name);
  if (!value) throw failure('INVALID_RESPONSE', `QQ 登录页缺少 ${name}`);
  return value;
}

function callback(text) {
  const args = /^\s*ptuiCB\(([\s\S]*)\);?\s*$/.exec(text)?.[1];
  if (!args) throw failure('INVALID_RESPONSE', 'QQ 轮询响应格式异常');
  const fields = [...args.matchAll(/'((?:\\.|[^'\\])*)'/g)].map(m => m[1]);
  if (fields.length < 5 || !/^\d+$/.test(fields[0])) throw failure('INVALID_RESPONSE', 'QQ 轮询响应字段异常');
  return { status: Number(fields[0]), redirect: fields[2].replace(/\\\//g, '/') };
}

async function authorizationCode(http, redirect) {
  let current = redirect;
  for (let hop = 0; hop < 8; hop++) {
    current = current.replace(/^http:\/\/auth:\/\//, 'auth://');
    const url = new URL(current);
    if (url.protocol === 'auth:' && url.hostname === 'tauth.qq.com') {
      return parameter(url, 'code');
    }
    if (!['http:', 'https:'].includes(url.protocol)) throw failure('INVALID_CALLBACK', 'QQ 授权回调地址异常');
    url.protocol = 'https:';
    const response = await http.request(url);
    const location = response.headers.get('location');
    if (!location) throw failure('INVALID_CALLBACK', 'QQ 授权回调缺少跳转地址');
    current = new URL(location, url).href;
  }
  throw failure('INVALID_CALLBACK', 'QQ 授权跳转次数过多');
}

export async function createQQHttpLoginSession({ fetchImpl = fetch } = {}) {
  const controller = new AbortController();
  const http = new QQHttp(fetchImpl, controller);
  const html = await (await http.request(AUTHORIZE)).text();
  const encoded = /var src = "([^"\r\n]+)"/.exec(html)?.[1];
  if (!encoded) throw failure('INVALID_RESPONSE', 'QQ 授权入口缺少登录地址');
  const referer = new URL(encoded.replace(/\\x([0-9a-f]{2})/gi, (_, h) => String.fromCharCode(parseInt(h, 16))));
  if (referer.protocol !== 'https:' || referer.hostname !== 'xui.ptlogin2.qq.com' || referer.pathname !== '/cgi-bin/xlogin') throw failure('INVALID_RESPONSE', 'QQ 登录地址异常');
  const page = await (await http.request(referer, { headers: { referer: AUTHORIZE } })).text();
  const version = /ptui_pt_version=encodeURIComponent\("([0-9]+)"\)/.exec(page)?.[1];
  if (!version) throw failure('INVALID_RESPONSE', 'QQ 登录页缺少协议版本');
  const qrUrl = new URL('ptqrshow', LOGIN);
  qrUrl.search = new URLSearchParams({ s: '8', e: '0', type: '0', appid: parameter(referer, 'appid'), daid: parameter(referer, 'daid'), pt_3rd_aid: APP_ID, u1: parameter(referer, 's_url'), t: String(Date.now()) }).toString();
  const pngBuffer = Buffer.from(await (await http.request(qrUrl, { headers: { referer: referer.href } })).arrayBuffer());
  if (!pngBuffer.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex')) || !http.cookie('qrsig', 'ssl.ptlogin2.qq.com')) throw failure('INVALID_QR', '未取得有效二维码或 qrsig');
  const expiresAt = Date.now() + 180_000;
  // 官 Bot 中转曾无法发送 QQ 的 1-bit 灰度 PNG；保持原流程的 RGB JPEG 编码。
  // sharp 不可用或解码失败也算出码失败，由调用方回退 Puppeteer。
  const { default: sharp } = await import('sharp');
  const qrcodeBuffer = await sharp(pngBuffer).flatten({ background: '#ffffff' }).toColourspace('srgb').jpeg({ quality: 100, chromaSubsampling: '4:4:4' }).toBuffer();

  let started = false;
  let scanned = false;
  let closed = false;
  return {
    qrcodeBuffer,
    async close() { closed = true; controller.abort(failure('QR_CANCELED', '登录会话已结束')); },
    async waitForCode({ timeoutMs = 180_000, onStatusChange } = {}) {
      if (started) throw failure('SESSION_USED', '同一会话只能等待一次扫码');
      started = true;
      const deadline = Math.min(expiresAt, Date.now() + Math.max(1, timeoutMs));
      const timer = setTimeout(() => controller.abort(failure(scanned ? 'QR_TIMEOUT' : 'QR_EXPIRED', '二维码已过期，请重新扫码')), Math.max(1, deadline - Date.now()));
      try {
        while (Date.now() < deadline) {
          if (closed) throw failure('QR_CANCELED', '登录会话已结束');
          const qrsig = http.cookie('qrsig', 'ssl.ptlogin2.qq.com');
          if (!qrsig) throw failure('QR_EXPIRED', '二维码已过期，请重新扫码');
          const hash = [...Buffer.from(qrsig)].reduce((h, c) => (Math.imul(h, 33) + c) & 0x7fffffff, 0);
          const pollUrl = new URL('ptqrlogin', LOGIN);
          pollUrl.search = new URLSearchParams({
            u1: parameter(referer, 's_url'), from_ui: '1', type: '1', ptlang: '2052', ptqrtoken: String(hash),
            daid: parameter(referer, 'daid'), aid: parameter(referer, 'appid'), pt_3rd_aid: APP_ID,
            pt_openlogin_data: `${referer.search.slice(1)}&pt_flex=1`, device: '2', ptopt: '1', pt_uistyle: '35', jsver: version, r: String(Date.now()),
          }).toString();
          const event = callback(await (await http.request(pollUrl, { headers: { referer: referer.href } })).text());
          if (event.status === 0) return await authorizationCode(http, event.redirect);
          if (event.status === 65) throw failure(scanned ? 'QR_TIMEOUT' : 'QR_EXPIRED', '二维码已过期，请重新扫码');
          if (event.status === 68) throw failure('QR_CANCELED', 'QQ 授权已取消');
          if (![66, 67].includes(event.status)) throw failure('QQ_REJECTED', `QQ 拒绝授权（业务码 ${event.status}）`);
          if (event.status === 67 && !scanned) {
            scanned = true;
            onStatusChange?.({ statusCode: 404 });
          }
          await delay(Math.min(2000, Math.max(1, deadline - Date.now())), undefined, { signal: controller.signal });
        }
        throw failure(scanned ? 'QR_TIMEOUT' : 'QR_EXPIRED', '二维码已过期，请重新扫码');
      } catch (error) {
        throw controller.signal.aborted ? controller.signal.reason : error;
      } finally {
        clearTimeout(timer);
        controller.abort();
      }
    },
  };
}

/** 仅在出码阶段失败时新建浏览器会话；已经发出的二维码保持原会话。 */
export async function createQQLoginWithFallback({ createHttp = createQQHttpLoginSession, createBrowser, onFallback = () => {} }) {
  try {
    return await createHttp();
  } catch (error) {
    onFallback(error);
    return createBrowser();
  }
}
