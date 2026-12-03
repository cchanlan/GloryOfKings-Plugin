/** 业务码只接受整数；null、空串、布尔值不能被 Number() 误当成成功。 */
export function readBusinessCode (value) {
  if (typeof value !== 'number' && typeof value !== 'string') return null
  if (typeof value === 'string' && !/^-?\d+$/.test(value.trim())) return null
  const code = Number(value)
  return Number.isSafeInteger(code) ? code : null
}

/** 保留有响应体时的 HTTP 业务结果头；响应体已给出的业务码优先。 */
export function withCampResponseStatus (payload, headerCode, headerMessage) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return payload
  const code = readBusinessCode(headerCode)
  if (code === null) return payload
  const bodyCode = readBusinessCode(payload.returnCode)
  return {
    ...payload,
    returnCode: bodyCode === null ? code : payload.returnCode,
    ...((bodyCode === null || bodyCode === code) && !payload.returnMsg && headerMessage
      ? { returnMsg: headerMessage }
      : {})
  }
}
