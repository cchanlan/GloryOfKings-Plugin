/** 真实协议源码，仅隔离微信模块的宿主 logger 导入；签名/解码由测试显式注入。 */
import fs from 'node:fs'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
const url = new URL('../../utils/campSessionProtocol.js', import.meta.url)
const dataUrl = source => 'data:text/javascript;base64,' + Buffer.from(source).toString('base64')
const require = createRequire(url)
const dependency = dataUrl("export const buildSpecialEncodeParam=()=>{throw Error('inject test signer')};export const decodeEncodeResUserKey=()=>{throw Error('inject test decoder')}")
const source = fs.readFileSync(url, 'utf8').replace(/from ['"]\.\/wechatLogin\.js['"]/, 'from ' + JSON.stringify(dependency)).replace(/from ['"]node-fetch['"]/, 'from ' + JSON.stringify(pathToFileURL(require.resolve('node-fetch')).href))
export const protocolModule = await import(dataUrl(source))
