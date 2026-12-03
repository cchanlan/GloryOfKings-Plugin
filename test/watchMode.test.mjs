import assert from 'node:assert/strict'
import test from 'node:test'
import { isWatchableMode, watchFlag } from '../utils/watchMode.js'

test('营地明确允许的标准模式不被旧白名单挡住', () => {
  assert.equal(isWatchableMode(5, { canBeWatch: true, gameTypeCanBeWatch: true }), true)
  assert.equal(isWatchableMode(5, { canBeWatch: false, gameTypeCanBeWatch: true }), true)
})
test('营地明确不支持时不沿用旧模式结果', () => {
  assert.equal(isWatchableMode(4, { gameTypeCanBeWatch: false }), false)
})
test('当前对局可以观战时优先采用该结果', () => {
  assert.equal(isWatchableMode(99, { canBeWatch: true, gameTypeCanBeWatch: false }), true)
})
test('旧响应仍兼容排位和巅峰', () => {
  for (const mode of [4, '4', 14]) assert.equal(isWatchableMode(mode), true)
  for (const mode of [undefined, 0, 5, 99]) assert.equal(isWatchableMode(mode), false)
})
test('字符串 false 和 0 不会被误认成真', () => {
  assert.equal(isWatchableMode(4, { gameTypeCanBeWatch: 'false' }), false)
  assert.equal(isWatchableMode(5, { gameTypeCanBeWatch: '1' }), true)
  for (const value of [false, 0, '0', 'false']) assert.equal(watchFlag(value), false)
  for (const value of [true, 1, '1', 'true']) assert.equal(watchFlag(value), true)
})
test('缺失或未知能力保留未知，允许调用方采用兼容逻辑', () => {
  for (const value of [null, undefined, '', 'unknown']) assert.equal(watchFlag(value), undefined)
})
