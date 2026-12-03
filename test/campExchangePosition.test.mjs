import test from 'node:test'
import assert from 'node:assert/strict'
import { parseExchange, groupByCycle, numberGifts, exchangeBody } from '../utils/campExchange.js'

const role = { openId: 'own-openid', areaId: 3, serverId: 3048, roleId: 'own-camp-role' }
const catalog = (items) => ({ userCurrencyCnt: 5525, exchangeInfo: { exchangeId: 'test-catalog', giftList: items } })
const raw = (pos, priority = 0, cycle = 0, gameId = '20001') => ({
  exchangePos: String(pos), priority: String(priority), userLimitType: String(cycle),
  gameId, sPackageId: `pkg-${pos}`, sPackageName: `商品${pos}`, currency: '888',
  itemLeft: -1, userLeft: 1, userLimit: 1
})
const ordered = data => numberGifts(groupByCycle(parseExchange(data).gifts)).flatMap(g => g.gifts)

test('复现19件清单：图上9号表情传原始下标3，不再传4误换改名卡', () => {
  const specs = [[1,1,0],[2,2,0],[3,0,0],[4,3,0],[5,0,0],[6,6,0],[7,0,0],[8,0,0],[9,0,0],[10,4,0],[11,5,0],[12,0,0],[13,0,2],[14,0,2],[15,0,2],[16,0,2],[17,0,2],[18,0,2],[19,0,2]]
  const list = specs.map(([p,priority,cycle]) => raw(p,priority,cycle))
  list[3].sPackageName='14天限时表情:一起赢'; list[3].sPackageId='5129095'
  list[4].sPackageName='王者营地改名卡'; list[4].currency='1200'; list[4].gameId='50001'
  const gifts=ordered(catalog(list))
  const selected=gifts.find(g=>g.no===9)
  assert.equal(selected.name,'14天限时表情:一起赢')
  assert.equal(selected.pos,'4')
  const body=exchangeBody(selected,role)
  assert.equal(body.exchangePos,'3')
  assert.equal(list[Number(body.exchangePos)].sPackageId,selected.pkgId)
  assert.equal(list[4].sPackageName,'王者营地改名卡')
  for(const gift of gifts) assert.equal(list[Number(exchangeBody(gift,role).exchangePos)].sPackageId,gift.pkgId)
})
test('清单位置跳号与原始顺序不同，也不能用字段减一', () => {
  const list=[raw(90,2),raw(2,0),raw(500,1)]
  const gifts=ordered(catalog(list))
  assert.deepEqual(gifts.map(g=>g.requestPos),[1,2,0])
  for(const gift of gifts) assert.equal(list[Number(exchangeBody(gift,role).exchangePos)].sPackageId,gift.pkgId)
})
test('不同游戏和周期分组保留全列表位置，不能按游戏重新编号请求', () => {
  const list=[raw(10,2,2),raw(22,0,0,'50001'),raw(80,1,0),raw(99,0,1)]
  for(const gift of ordered(catalog(list))) assert.equal(list[Number(exchangeBody(gift,role).exchangePos)].sPackageId,gift.pkgId)
})
test('过滤无效条目前就保留原始下标', () => {
  const list=[null,raw(7,2),{},raw(11,0)]
  const gifts=ordered(catalog(list))
  assert.deepEqual(gifts.map(g=>g.requestPos),[3,1])
  assert.deepEqual(gifts.map(g=>exchangeBody(g,role).exchangePos),['3','1'])
})
test('原始第一件商品请求位置0合法，不能被当成缺失', () => {
  const gift=parseExchange(catalog([raw(1)])).gifts[0]
  assert.equal(exchangeBody(gift,role).exchangePos,'0')
})
test('缺失/非法原始位置时在发请求前拒绝，不回落到展示编号或pos', () => {
  for(const value of [undefined,null,'3',-1,1.5,Infinity,NaN]){
    assert.throws(()=>exchangeBody({pos:'4',no:9,requestPos:value,gameId:'20001'},role),/商品位置无效/)
  }
})
test('请求位置与展示编号分离，重分组不修改上游清单', () => {
  const list=[raw(22,4,2),raw(80,0,0),raw(19,2,1)]
  const before=structuredClone(list)
  ordered(catalog(list))
  assert.deepEqual(list,before)
})
test('角色参数保持本人角色，并且仅修正商品请求位置', () => {
  assert.deepEqual(exchangeBody(parseExchange(catalog([raw(9)])).gifts[0],role),{
    giftType:'exchange',exchangePos:'0',gameId:'20001',mGameid:'20001',platid:'1',
    gameOpenid:'own-openid',areaId:'3',serverId:'3048',campRoleId:'own-camp-role',packageNum:'1'
  })
})