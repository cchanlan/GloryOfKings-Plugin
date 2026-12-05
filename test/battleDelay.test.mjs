import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { createBattleVisibilityRouter } from '../utils/battleVisibility.js'
import { createBattleHistoryPages } from '../utils/battleHistoryPages.js'
import { createBattleEquipmentService } from '../utils/battleEquipment.js'
const candidate = id => ({ auth: { userId: id } })
const visible = { returnCode: 0, data: { invisible: false, list: [{ gameSeq: 'test-seq' }] } }
const hidden = { returnCode: 0, data: { invisible: true, list: [] } }

test('visibility hint never adds excluded accounts and keeps self priority', () => {
  const router = createBattleVisibilityRouter()
  router.observe('target', 'owner', 'A', hidden)
  assert.deepEqual(router.order(['A','B'].map(candidate),'target','owner').map(c=>c.auth.userId), ['B','A'])
  assert.deepEqual(router.order(['target','A','B'].map(candidate),'target','owner').map(c=>c.auth.userId), ['target','B','A'])
  assert.deepEqual(router.order([candidate('A')],'target','owner').map(c=>c.auth.userId), ['A'])
})
test('visibility hints expire and are isolated by target and requester', () => {
  let now=100
  const router=createBattleVisibilityRouter({now:()=>now,ttlMs:100})
  router.observe('target','one','A',hidden)
  assert.equal(router.order(['A','B'].map(candidate),'target','two')[0].auth.userId,'A')
  assert.equal(router.order(['A','B'].map(candidate),'other','one')[0].auth.userId,'A')
  now=201
  assert.equal(router.order(['A','B'].map(candidate),'target','one')[0].auth.userId,'A')
})
test('successful visible response removes stale hint without pinning normal accounts', () => {
  const router=createBattleVisibilityRouter()
  router.observe('target','one','A',hidden)
  router.observe('target','one','A',visible)
  const order=['A','B'].map(candidate)
  assert.deepEqual(router.order(order,'target','one'),order)
})
test('fresh first pages and scoped cached history reduce repeated pagination', async () => {
  let calls=0
  const pages=createBattleHistoryPages({fetchPage:async()=>{calls++;return structuredClone(visible)}})
  await pages.get('t','a');await pages.get('t','a')
  assert.equal(calls,2)
  const first=await pages.get('t','a',{lastTime:123})
  first.data.list.length=0
  assert.equal((await pages.get('t','a',{lastTime:123})).data.list.length,1)
  assert.equal(calls,3)
  await pages.get('t','b',{lastTime:123});await pages.get('other','a',{lastTime:123});await pages.get('t','a',{lastTime:123,option:4})
  assert.equal(calls,6)
})
test('hidden or failed history is never cached; cache expires', async () => {
  let now=100,calls=0,response=hidden
  const pages=createBattleHistoryPages({now:()=>now,ttlMs:10,fetchPage:async()=>{calls++;return response}})
  await pages.get('t','a',{lastTime:1});await pages.get('t','a',{lastTime:1});assert.equal(calls,2)
  response=visible
  await pages.get('t','a',{lastTime:1});now=111
  await pages.get('t','a',{lastTime:1});assert.equal(calls,4)
})
test('concurrent history lookups share one request', async () => {
  let calls=0
  const pages=createBattleHistoryPages({fetchPage:async()=>{calls++;await new Promise(r=>setTimeout(r,10));return visible}})
  await Promise.all([pages.get('t','a',{lastTime:1}),pages.get('t','a',{lastTime:1})])
  assert.equal(calls,1)
})
const battle={gameSeq:'match',gameSvrId:1,relaySvrId:2,battleType:32,heroId:545,battleDetailUrl:'https://example.invalid/?toAppRoleId=9'}
const detail={head:{roleId:9,heroId:545},redRoles:[{basicInfo:{roleId:9},battleRecords:{usedHero:{heroId:545},finalEquips:[{equipId:1,equipIcon:'item.png',equipName:'item'}]}}]}
test('push detail is reused by query and persists across service restart', async () => {
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'gok-equipment-'))
  try{
    let calls=0
    const opts={cachePath:path.join(dir,'cache.json'),fetchDetail:async()=>{calls++;return detail}}
    const service=createBattleEquipmentService(opts)
    await service.rememberDetail('t',battle,'owner',detail)
    const result=await service.hydrate('t',[battle],'owner',[{row:1}])
    assert.equal(calls,0);assert.equal(result[0].equipment.length,1)
    const restarted=createBattleEquipmentService(opts)
    await restarted.hydrate('t',[battle],'owner',[{}]);assert.equal(calls,0)
    await restarted.hydrate('t',[battle],'other',[{}]);assert.equal(calls,1)
  }finally{await fs.rm(dir,{recursive:true,force:true})}
})
test('partial or wrong-player push detail cannot poison cached equipment', async () => {
  let calls=0
  const service=createBattleEquipmentService({fetchDetail:async()=>{calls++;return detail}})
  await service.rememberDetail('t',battle,'owner',detail)
  await service.rememberDetail('t',battle,'owner',{head:{roleId:5},redRoles:[]})
  const result=await service.hydrate('t',[battle],'owner',[{}])
  assert.equal(calls,0);assert.equal(result[0].equipmentStatus,'ready')
})

// Real API implementation with isolated account store and simulated HTTP; never reads production credentials.
async function isolatedApi (respond, accounts=['A','B','C','D','E'].map(id=>({userId:id,token:'test',userKey:'1234567890123456',isGlobalDefault:true,ownerBotUserId:'owner'}))) {
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'gok-api-observer-'))
  const state={calls:[],marks:[],accounts,respond}
  globalThis.__gokObserverTest=state
  globalThis.logger=Object.fromEntries(['debug','info','warn','error','mark'].map(k=>[k,()=>{}]))
  const moduleUrl=text=>'data:text/javascript;base64,'+Buffer.from(text).toString('base64')
  const mockStore=`const s=globalThis.__gokObserverTest; export const isUsableAuth=a=>!!(a.token&&a.userKey);export default {getAuthCandidates:()=>s.accounts.map(auth=>({auth,source:'global',label:auth.userId})),getAccount:id=>s.accounts.find(a=>a.userId===id),listAccounts:()=>s.accounts,listGlobalAccountsByOwner:id=>s.accounts.filter(a=>a.ownerBotUserId===id),markAuthSuccess:()=>{},markAuthFailure:(id)=>{s.marks.push(id);return {}},unmarkAuthFailure:()=>{}}`
  const fakeFetch=`export default async function fetch(url,options){const s=globalThis.__gokObserverTest;const id=options.headers.userid;s.calls.push(id);return new Response(JSON.stringify(s.respond(id,url)),{status:200,headers:{'Content-Type':'application/json'}})}`
  const mocks={
    'node-fetch':fakeFetch,
    '#components':`export const Config={getDefOrConfig:()=>({})};export const PluginData=${JSON.stringify(dir)}`,
    './authStore.js':mockStore,
    './rateLimitNotice.js':'export const notifyAccountRateLimited=async()=>{}',
    './hiddenProfiles.js':'export const markProfileHidden=()=>{}',
    './masterMsg.js':'export const sendMaster=async()=>false',
    'node-karin':'export const logger=globalThis.logger'
  }
  let source=await fs.readFile(new URL('../utils/api.js',import.meta.url),'utf8')
  source=source.replace(/export const MIN_REQUEST_GAP_MS = 1200/, 'export const MIN_REQUEST_GAP_MS = 0')
  source=source.replace(/from ['"]([^'"]+)['"]/g,(whole,name)=>{
    if(mocks[name])return 'from '+JSON.stringify(moduleUrl(mocks[name]+'\n// '+dir))
    if(name.startsWith('.'))return 'from '+JSON.stringify(new URL('../utils/'+name.slice(2),import.meta.url).href)
    return whole
  })
  await fs.writeFile(path.join(dir,'api.mjs'),source)
  const api=(await import(pathToFileURL(path.join(dir,'api.mjs')).href)).default
  return {api,state,cleanup:()=>fs.rm(dir,{recursive:true,force:true})}
}
test('real API: four hidden observers then visible observer in same poll; next poll skips hidden heads',async()=>{
  const {api,state,cleanup}=await isolatedApi(id=>id==='E'?visible:hidden)
  try{
    assert.equal((await api.getMoreBattleList('target','owner')).data.invisible,false)
    assert.deepEqual(state.calls,['A','B','C','D','E'])
    state.calls.length=0
    assert.equal((await api.getMoreBattleList('target','owner')).data.invisible,false)
    assert.deepEqual(state.calls,['E']);assert.deepEqual(state.marks,[])
  }finally{await cleanup()}
})
test('real API: all hidden returns hidden and never marks credentials invalid',async()=>{
  const {api,state,cleanup}=await isolatedApi(()=>hidden)
  try{assert.equal((await api.getMoreBattleList('target','owner')).data.invisible,true);assert.equal(state.calls.length,5);assert.deepEqual(state.marks,[])}finally{await cleanup()}
})
test('real API: another user cannot borrow target owner credentials',async()=>{
  const accounts=['A','target','B'].map(userId=>({userId,token:'test',userKey:'1234567890123456',isGlobalDefault:true,ownerBotUserId:userId==='target'?'owner':'other'}))
  const {api,state,cleanup}=await isolatedApi(id=>id==='target'?visible:hidden,accounts)
  try{assert.equal((await api.getMoreBattleList('target','stranger')).data.invisible,true);assert.equal(state.calls.includes('target'),false)}finally{await cleanup()}
})
test('real API: explicit account selection never falls through to other accounts',async()=>{
  const {api,state,cleanup}=await isolatedApi(id=>id==='A'?hidden:visible)
  try{assert.equal((await api.campRequest('/game/morebattlelist',{},'target','A')).data.invisible,true);assert.deepEqual(state.calls,['A'])}finally{await cleanup()}
})
test('real API: visible empty list is valid and does not probe every observer',async()=>{
  const {api,state,cleanup}=await isolatedApi(()=>({returnCode:0,data:{invisible:false,list:[]}}))
  try{await api.getMoreBattleList('target','owner');assert.equal(state.calls.length,1)}finally{await cleanup()}
})
test('real API: rate-limited account stays cooling while visible observer is used',async()=>{
  const {api,state,cleanup}=await isolatedApi(id=>id==='A'?{returnCode:-30107}:id==='B'?hidden:visible)
  try{assert.equal((await api.getMoreBattleList('target','owner')).data.invisible,false);assert.deepEqual(state.calls,['A','B','C']);assert.deepEqual(state.marks,[])}finally{await cleanup()}
})

test('real query collector rechecks fresh first page before cached historical rows', async () => {
  const source=await fs.readFile(new URL('../apps/queryGameStats.js',import.meta.url),'utf8')
  const start=source.indexOf('  async collectBattles')
  const end=source.indexOf('  /** 拿头像',start)
  assert.ok(start>=0&&end>start)
  let calls=0,deny=false
  const historyPages=createBattleHistoryPages({fetchPage:async (target,requester,{lastTime})=>{
    calls++
    if(!lastTime&&deny)return hidden
    return {returnCode:0,data:{invisible:false,hasMore:!lastTime,lastTime:lastTime?0:1,list:[{gameSeq:lastTime?'old':'new'}]}}
  }})
  const collector=new Function('historyPages','TARGET_COUNT','HERO_TARGET','MAX_PAGES','MODE_MAX_PAGES','logger','return ({'+source.slice(start,end)+'})')(historyPages,30,300,30,4,globalThis.logger)
  assert.equal((await collector.collectBattles('t','a',{option:4})).list.length,2)
  assert.equal(calls,2)
  assert.equal((await collector.collectBattles('t','a',{option:4})).list.length,2)
  assert.equal(calls,3)
  deny=true
  const revoked=await collector.collectBattles('t','a',{option:4})
  assert.equal(revoked.invisible,true)
  assert.equal(revoked.list.length,0)
  assert.equal(calls,4)
})

test('late missing detail cannot overwrite equipment learned from concurrent push', async () => {
  let finish,entered
  const began=new Promise(resolve=>{entered=resolve})
  const service=createBattleEquipmentService({fetchDetail:()=>{entered();return new Promise(resolve=>{finish=resolve})}})
  const pending=service.hydrate('t',[battle],'owner',[{}])
  await began
  await service.rememberDetail('t',battle,'owner',detail)
  finish(null)
  assert.equal((await pending)[0].equipmentStatus,'ready')
})
