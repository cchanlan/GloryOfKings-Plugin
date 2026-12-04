import test from 'node:test';
import assert from 'node:assert/strict';
import { Response } from 'node-fetch';
import { createQQHttpLoginSession, createQQLoginWithFallback } from '../utils/qqLoginHttp.js';
const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAFAAAABQCAIAAAABc2X6AAAACXBIWXMAAAPoAAAD6AG1e1JrAAAAkUlEQVR4nOXOMQEAAAyDMPybZi66gygIxmAMxmAMxmAMxmAMxmAMxmAMxmAMxmAMxmAMxmAMxmAMxmAMxmAMxmAMxmAMxmAMxmAMxmAMxmAMxmAMxmAMxmAMxmAMxmAMxmAMxmAMxmAMxmAMxmAMxmAMxmAMxmAMxmAMxmAMxmAMxmAMxmAMxmAMxmAMxvAdWDvyvLlX01x1qAAAAABJRU5ErkJggg==", 'base64');
const loginUrl = 'https://xui.ptlogin2.qq.com/cgi-bin/xlogin?appid=716027609&daid=383&s_url=https%3A%2F%2Fconnect.qq.com%2Flogin';
const cb = (status, redirect = '') => "ptuiCB('" + status + "','0','" + redirect + "','0','status');";
function upstream({ sig = 'test-qr', polls = [cb(0, 'https://connect.qq.com/check')], image = png, noCookie = false, location = 'auth://tauth.qq.com/?code=test-code' } = {}) {
  const requests = [];
  const fetchImpl = async (input, options) => {
    const url = new URL(input);
    assert.equal(options.redirect, 'manual');
    requests.push({ url, options });
    if (options.signal.aborted) throw options.signal.reason;
    if (url.hostname === 'openmobile.qq.com') return new Response('var src = "' + loginUrl.replaceAll('&', '\x26') + '"', { headers: { 'set-cookie': 'entry=one; Path=/; Secure' } });
    if (url.hostname === 'xui.ptlogin2.qq.com') {
      assert.equal(options.headers.get('cookie'), null, 'host-only cookie isolation');
      return new Response('ptui_pt_version=encodeURIComponent("12345")');
    }
    if (url.pathname === '/ptqrshow') return new Response(image, { headers: noCookie ? {} : { 'set-cookie': 'qrsig=' + sig + '; Domain=ptlogin2.qq.com; Path=/; Secure' } });
    if (url.pathname === '/ptqrlogin') {
      assert.equal(options.headers.get('cookie'), 'qrsig=' + sig);
      assert.equal(url.searchParams.get('ptqrtoken'), String([...Buffer.from(sig)].reduce((h, c) => (Math.imul(h, 33) + c) & 0x7fffffff, 0)));
      assert.equal(url.searchParams.get('pt_3rd_aid'), '1105200115');
      assert.match(url.searchParams.get('pt_openlogin_data'), /pt_flex=1$/);
      return new Response(polls.length > 1 ? polls.shift() : polls[0]);
    }
    if (url.hostname === 'connect.qq.com') {
      assert.equal(options.headers.get('cookie'), null, 'QR cookie domain isolation');
      return new Response(null, { status: 302, headers: { location } });
    }
    throw new Error('unexpected request');
  };
  return { fetchImpl, requests };
}
test('HTTP QR keeps cookies and follows callback to code', async () => {
  const session = await createQQHttpLoginSession(upstream());
  assert.equal(session.qrcodeBuffer.subarray(0, 2).toString('hex'), 'ffd8');
  assert.equal(await session.waitForCode(), 'test-code');
  await assert.rejects(session.waitForCode(), { code: 'SESSION_USED' });
  await session.close();
});
test('concurrent sessions isolate cookies', async () => {
  const sessions = await Promise.all(['first', 'second'].map(sig => createQQHttpLoginSession(upstream({ sig }))));
  assert.deepEqual(await Promise.all(sessions.map(s => s.waitForCode())), ['test-code', 'test-code']);
});
test('scanned maps to plugin 404 then returns code', async () => {
  const session = await createQQHttpLoginSession(upstream({ polls: [cb(67), cb(0, 'auth://tauth.qq.com/?code=scanned-code')] }));
  const statuses = [];
  assert.equal(await session.waitForCode({ onStatusChange: status => statuses.push(status) }), 'scanned-code');
  assert.deepEqual(statuses, [{ statusCode: 404 }]);
});
for (const [label, options] of [['invalid image', { image: Buffer.from('not a png') }], ['missing qrsig', { noCookie: true }]]) {
  test(label + ' falls back before sending QR', async () => {
    let calls = 0;
    const session = await createQQLoginWithFallback({
      createHttp: () => createQQHttpLoginSession(upstream(options)),
      onFallback: error => assert.equal(error.code, 'INVALID_QR'),
      createBrowser: () => { calls++; return { source: 'browser' }; }
    });
    assert.equal(calls, 1);
    assert.equal(session.source, 'browser');
  });
}
test('successful HTTP QR never starts browser even after scan failure', async () => {
  let calls = 0;
  const session = await createQQLoginWithFallback({ createHttp: () => createQQHttpLoginSession(upstream({ polls: [cb(65)] })), createBrowser: () => { calls++; } });
  await assert.rejects(session.waitForCode(), { code: 'QR_EXPIRED' });
  assert.equal(calls, 0);
});
test('browser failure propagates', async () => {
  await assert.rejects(createQQLoginWithFallback({ createHttp: async () => { throw new Error('http unavailable'); }, createBrowser: async () => { throw new Error('browser unavailable'); } }), /browser unavailable/);
});
for (const [status, code] of [[65, 'QR_EXPIRED'], [68, 'QR_CANCELED'], [23013, 'QQ_REJECTED']]) {
  test('upstream status ' + status, async () => {
    const session = await createQQHttpLoginSession(upstream({ polls: [cb(status)] }));
    await assert.rejects(session.waitForCode(), { code });
  });
}
for (const [status, code] of [[66, 'QR_EXPIRED'], [67, 'QR_TIMEOUT']]) {
  test('deadline for status ' + status, async () => {
    const session = await createQQHttpLoginSession(upstream({ polls: [cb(status)] }));
    await assert.rejects(session.waitForCode({ timeoutMs: 30 }), { code });
  });
}
test('closing interrupts poll delay', async () => {
  const session = await createQQHttpLoginSession(upstream({ polls: [cb(67)] }));
  await assert.rejects(session.waitForCode({ onStatusChange: () => { void session.close(); } }), { code: 'QR_CANCELED' });
});
test('closed session cannot poll', async () => {
  const session = await createQQHttpLoginSession(upstream());
  await session.close();
  await assert.rejects(session.waitForCode(), { code: 'QR_CANCELED' });
});
test('non-QQ callback rejected before network request', async () => {
  const mock = upstream({ polls: [cb(0, 'https://example.com/callback')] });
  const session = await createQQHttpLoginSession(mock);
  await assert.rejects(session.waitForCode(), { code: 'INVALID_URL' });
  assert.equal(mock.requests.some(r => r.url.hostname === 'example.com'), false);
});
test('malformed callback rejected', async () => {
  const session = await createQQHttpLoginSession(upstream({ polls: ['not-a-callback()'] }));
  await assert.rejects(session.waitForCode(), { code: 'INVALID_RESPONSE' });
});

test('truncated PNG falls back when image decoding fails', async () => {
  let calls = 0;
  const result = await createQQLoginWithFallback({
    createHttp: () => createQQHttpLoginSession(upstream({ image: Buffer.from('89504e470d0a1a0a', 'hex') })),
    createBrowser: () => { calls++; return 'browser'; }
  });
  assert.equal(result, 'browser');
  assert.equal(calls, 1);
});
test('transport failure falls back once', async () => {
  let calls = 0;
  const result = await createQQLoginWithFallback({
    createHttp: () => createQQHttpLoginSession({ fetchImpl: async () => { throw new Error('network unavailable'); } }),
    createBrowser: () => { calls++; return 'browser'; }
  });
  assert.equal(result, 'browser');
  assert.equal(calls, 1);
});
test('close aborts an in-flight poll request', async () => {
  const mock = upstream();
  let session;
  session = await createQQHttpLoginSession({ fetchImpl: async (input, options) => {
    if (new URL(input).pathname !== '/ptqrlogin') return mock.fetchImpl(input, options);
    return new Promise((resolve, reject) => {
      options.signal.addEventListener('abort', () => reject(options.signal.reason), { once: true });
      void session.close();
    });
  } });
  await assert.rejects(session.waitForCode(), { code: 'QR_CANCELED' });
});
