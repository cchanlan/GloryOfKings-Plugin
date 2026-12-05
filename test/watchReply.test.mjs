import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import test from 'node:test'
import vm from 'node:vm'

const source = await fs.readFile(new URL('../apps/watchBattle.js', import.meta.url), 'utf8')
const quotedSource = await fs.readFile(new URL('../utils/quoted.js', import.meta.url), 'utf8')
const karin = source.includes('from "node-karin"')
const quiet = { debug () {}, error () {}, mark () {} }
const messageText = value => Array.isArray(value)
  ? value.map(v => typeof v === 'string' ? v : v.type === 'text' ? v.text : '').join('')
  : value

async function harness (respond) {
  const requests = []
  const segment = {
    reply: id => ({ type: 'reply', ...(karin ? { messageId: id } : { id }) }),
    text: text => ({ type: 'text', text })
  }
  const context = vm.createContext({
    plugin: class {}, logger: quiet, segment, AbortController, setTimeout, clearTimeout,
    fetch: async (url, options) => {
      const body = options.body ? JSON.parse(options.body) : undefined
      requests.push({ url, body })
      const result = await respond(new URL(url), body)
      return { status: 200, text: async () => JSON.stringify(result) }
    }
  })
  const mocks = {
    'node-karin': { Plugin: class {}, segment, logger: quiet },
    'node:path': { default: {} },
    '../utils/blackList.js': { isBlockedEvent: () => false },
    '../utils/message.js': { resourceUrl: () => '' },
    '../utils/uiRender.js': { default: {} },
    '../utils/atTarget.js': { AT_HEAD: '', stripAtText: text => text },
    '#utils': { Button: { watchReplace: () => '' }, getImgType: () => 'png', shouldQuote: () => false },
    '#components': { Config: { getDefOrConfig: () => ({ watchApiUrl: 'http://127.0.0.1:18899', watchPublicUrl: 'https://watch.example.test' }) }, ResourcePath: '', ResourceUrl: '' },
    '../utils/authStore.js': { default: { listGlobalAccountsByOwner: () => [{ userId: 'observer' }] } },
    '../utils/api.js': { default: {} },
    '../utils/masterPool.js': { LANES: [], MODE_NAME: {}, matchLane: () => '', pickBattles: () => [] },
    '../utils/remoteAccounts.js': { reportRemoteAccounts: async () => {} },
    '../utils/hotState.js': { hotBox: (key, initial) => initial }
  }
  const cache = new Map()
  async function link (specifier) {
    if (cache.has(specifier)) return cache.get(specifier)
    if (specifier === '../utils/quoted.js') {
      const module = new vm.SourceTextModule(quotedSource, { context })
      cache.set(specifier, module)
      await module.link(link)
      return module
    }
    assert.ok(mocks[specifier], `unexpected import ${specifier}`)
    const exports = mocks[specifier]
    const module = new vm.SyntheticModule(Object.keys(exports), function () {
      for (const [name, value] of Object.entries(exports)) this.setExport(name, value)
    }, { context })
    cache.set(specifier, module)
    return module
  }
  const module = new vm.SourceTextModule(source, { context })
  await module.link(link)
  await module.evaluate()
  const app = new module.namespace.WatchBattle()
  function event (id = 'command', user = 'user', quote = '') {
    const messages = []
    const e = {
      message_id: id, messageId: id, user_id: user, userId: user,
      group_id: 'group', groupId: 'group', isGroup: true,
      contact: { scene: 'group', peer: 'group' },
      reply_id: quote, replyId: quote,
      reply: async (message, options) => { messages.push({ message, options }); return { message_id: `sent-${messages.length}` } }
    }
    return { e, messages }
  }
  return { app, event, requests, context }
}
const body = { battleID: 'battle-A', userID: 'player-A', roleId: 'role-A', nick: '玩家甲' }
const success = { ok: true, nick: '玩家甲', battleID: 'battle-A', userID: 'player-A', url: '/r/room-A/' }
function assertLive (messages, id, nick = '玩家甲') {
  const final = messages.at(-1)
  assert.equal(final.message[0].type, 'reply')
  assert.equal(final.message[0][karin ? 'messageId' : 'id'], id)
  assert.equal(karin ? final.options.reply : final.options, false, 'avoid a second automatic quote')
  const text = messageText(final.message)
  assert.match(text, new RegExp(`正在观战「${nick}」`))
  assert.match(text, /http:\/\/watch\.example\.test\/r\//)
  assert.match(text, /https:\/\/watch\.example\.test\/r\//)
  return text
}
for (const status of ['ready', 'pending', 'reused']) {
  test(`${status}: game nickname and originating command remain in final reply with global quote disabled`, async () => {
    const h = await harness(() => ({ ...success, [status]: true }))
    const { e, messages } = h.event()
    assert.equal(await h.app.launch(e, body), true)
    const text = assertLive(messages, 'command')
    assert.equal(text.includes('最长等'), status === 'pending')
    assert.equal(text.includes('已经有人在播'), status === 'reused')
    assert.equal(h.requests[0].body.quoteId, undefined)
  })
}
test('concurrent launches completing out of order keep separate names, links and quotes', async () => {
  let finishA
  const waitA = new Promise(resolve => { finishA = resolve })
  const h = await harness(async (url, payload) => payload.userID === 'player-A'
    ? await waitA : { ...success, nick: '玩家乙', url: '/r/room-B/' })
  const a = h.event('command-A', 'user-A'), b = h.event('command-B', 'user-B')
  const launchA = h.app.launch(a.e, body, { quoteId: 'hint-A' })
  await h.app.launch(b.e, { ...body, nick: '玩家乙', userID: 'player-B' }, { quoteId: 'hint-B' })
  finishA(success)
  await launchA
  assert.match(assertLive(a.messages, 'hint-A'), /room-A/)
  assert.match(assertLive(b.messages, 'hint-B', '玩家乙'), /room-B/)
})
test('confirmed replacement retains original reminder and does not send quote metadata to service', async () => {
  let attempt = 0
  const h = await harness(() => ++attempt === 1
    ? { ok: false, code: 'no-account', occupied: [{ nick: '玩家乙' }] } : success)
  const first = h.event('command', 'user')
  assert.equal(await h.app.launch(first.e, body, { quoteId: 'original-hint' }), false)
  const confirm = h.event('confirmation', 'user')
  assert.equal(await h.app.confirmReplace(confirm.e, '确认中断'), true)
  assertLive(confirm.messages, 'original-hint')
  assert.equal(h.requests[1].body.replace, true)
  assert.equal(h.requests[1].body.quoteId, undefined)
})
test('failed replacement can retry with original command still attached', async () => {
  let attempt = 0
  const h = await harness(() => {
    attempt++
    if (attempt === 1) return { ok: false, code: 'no-account', occupied: [{ nick: '玩家乙' }] }
    if (attempt === 2) return { ok: false, error: '暂时失败' }
    return success
  })
  await h.app.launch(h.event('original-command').e, body)
  assert.equal(await h.app.confirmReplace(h.event('confirm-1').e, '确认中断'), false)
  const retry = h.event('confirm-2')
  assert.equal(await h.app.confirmReplace(retry.e, '确认中断'), true)
  assertLive(retry.messages, 'original-command')
})
test('actual room nickname takes priority over requested display nickname', async () => {
  const h = await harness(() => ({ ...success, nick: '房间玩家' }))
  const { e, messages } = h.event()
  await h.app.launch(e, body, { label: '旧名字' })
  assertLive(messages, 'command', '房间玩家')
})
test('older service missing nickname falls back to selected player', async () => {
  const h = await harness(() => ({ ...success, nick: '' }))
  const { e, messages } = h.event()
  await h.app.launch(e, body)
  assertLive(messages, 'command')
})
test('failed start and wrong target never publish a room link', async () => {
  for (const response of [{ ok: false, error: '无法开播' }, { ...success, userID: 'other-player' }]) {
    const h = await harness(() => response)
    const { e, messages } = h.event()
    assert.equal(await h.app.launch(e, { ...body, strictTarget: true }), false)
    assert.ok(messages.every(m => !messageText(m.message).includes('/r/')))
  }
})
for (const shape of karin ? ['native'] : ['native', 'source']) {
  test(`quoted reminder selects correct player and quotes reminder (${shape})`, async () => {
    const h = await harness((url) => {
      if (url.pathname === '/api/hint/latest') {
        assert.equal(url.searchParams.get('nick'), '玩家甲')
        return { ok: true, total: 2, hint: { ...body, campId: 'camp-A', watcher: 'observer' } }
      }
      if (url.pathname === '/api/friends') return { ok: true, playing: [{ battleId: body.battleID, userId: body.userID, roleId: body.roleId, campId: 'camp-A', nick: body.nick, watcher: 'observer' }] }
      return success
    })
    const { e, messages } = h.event('command', 'user', 'hint-A')
    const text = '玩家甲 已经开局 3 分钟了 · 进入了排位赛\n发 #营地开播'
    e.getReply = async () => ({ raw_message: text })
    e.bot = { getMsg: async () => ({ elements: [{ type: 'text', text }] }) }
    if (shape === 'source') { delete e.reply_id; e.source = { message_id: 'hint-A' } }
    assert.equal(await h.app.startHinted(e), true)
    assertLive(messages, 'hint-A')
  })
}
test('unreadable quoted reminder does not silently start latest player', async () => {
  const h = await harness(() => { throw new Error('must not call service') })
  const { e, messages } = h.event('command', 'user', 'missing-hint')
  await h.app.startHinted(e)
  assert.equal(h.requests.length, 0)
  assert.match(messageText(messages.at(-1).message), /读不到引用/)
})
test('numbered start quotes its own command and includes selected game nickname', async () => {
  const h = await harness(url => url.pathname === '/api/friends'
    ? { ok: true, playing: [{ battleId: body.battleID, userId: body.userID, roleId: body.roleId, campNick: '营地兜底名', watcher: 'observer' }] }
    : { ...success, nick: '' })
  const { e, messages } = h.event('number-command')
  await h.app.start(e, 1, ['observer'])
  assertLive(messages, 'number-command', '营地兜底名')
})