// node --test transcode-proxy/raw.test.mjs
//
// /raw against a provider that stands on this machine: a file with a length that
// answers byte ranges, a redirect in front of it as the real one has, and a switch
// that makes it break a response off.
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { once } from 'node:events'
import { createProviderConnection } from './connection.mjs'
import { createRawHandler } from './raw.mjs'

const FILM = Buffer.alloc(300_000)
for (let i = 0; i < FILM.length; i++) FILM[i] = (i * 7 + (i >> 8)) & 0xff

/** What the provider saw, and how it should behave for the next request. */
const provider = { requests: [], open: 0, maxOpen: 0, cutAfter: 0, slow: false }
let origin, proxy, originUrl, proxyUrl, log

before(async () => {
  origin = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://x')
    if (url.pathname === '/series/u/p/1.mkv') {
      // The panel answers with a tokenised address on another path.
      res.writeHead(302, { Location: '/tok/abc/1' }).end()
      return
    }
    if (url.pathname !== '/tok/abc/1') { res.writeHead(404).end('no such film'); return }
    provider.requests.push({ range: req.headers.range ?? null, ua: req.headers['user-agent'] })
    provider.open++
    provider.maxOpen = Math.max(provider.maxOpen, provider.open)
    res.on('close', () => { provider.open-- })
    const m = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range ?? '')
    const from = m ? Number(m[1]) : 0
    const to = m && m[2] ? Number(m[2]) : FILM.length - 1
    const part = FILM.subarray(from, to + 1)
    res.writeHead(m ? 206 : 200, {
      'Content-Type': 'video/x-matroska',
      'Content-Length': String(part.length),
      'Accept-Ranges': 'bytes',
      ...(m ? { 'Content-Range': `bytes ${from}-${to}/${FILM.length}` } : {}),
    })
    if (provider.cutAfter > 0) {
      res.write(part.subarray(0, provider.cutAfter), () => res.destroy())
      return
    }
    if (provider.slow) {
      // A little now, the rest never: a film that is being played.
      res.write(part.subarray(0, 1000))
      return
    }
    res.end(part)
  })
  origin.listen(0, '127.0.0.1')
  await once(origin, 'listening')
  originUrl = `http://127.0.0.1:${origin.address().port}`

  log = []
  const connection = createProviderConnection({ log: (l) => log.push(l) })
  const handleRaw = createRawHandler({ connection, log: (l) => log.push(l) })
  proxy = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://x')
    if (url.pathname === '/displaced') {
      res.end(JSON.stringify({ displaced: connection.isDisplaced(url.searchParams.get('sid')) }))
      return
    }
    handleRaw(req, res, url.searchParams.get('url'), url.searchParams.get('sid') || '')
  })
  proxy.listen(0, '127.0.0.1')
  await once(proxy, 'listening')
  proxyUrl = `http://127.0.0.1:${proxy.address().port}`
})

after(() => { origin.closeAllConnections(); origin.close(); proxy.closeAllConnections(); proxy.close() })

const reset = () => { Object.assign(provider, { requests: [], maxOpen: 0, cutAfter: 0, slow: false }); log.length = 0 }
const raw = (sid, init) => fetch(`${proxyUrl}/raw?${new URLSearchParams({ url: `${originUrl}/series/u/p/1.mkv`, sid })}`, init)
/** Until `check` holds, for at most a second. */
async function eventually(check) {
  for (let i = 0; i < 100; i++) {
    if (check()) return
    await new Promise((r) => setTimeout(r, 10))
  }
  assert.fail('did not happen within a second')
}

test('the whole film comes through, redirect and all', async () => {
  reset()
  const res = await raw('a1', { headers: { 'User-Agent': 'Lavf/61.7.100' } })
  assert.equal(res.status, 200)
  assert.equal(res.headers.get('content-length'), String(FILM.length))
  assert.equal(res.headers.get('accept-ranges'), 'bytes')
  assert.equal(res.headers.get('content-type'), 'video/x-matroska')
  assert.ok(Buffer.from(await res.arrayBuffer()).equals(FILM))
  // The provider sees the player's own name, as it does from ffmpeg.
  assert.deepEqual(provider.requests, [{ range: null, ua: 'Lavf/61.7.100' }])
})

test('a byte range is the provider\'s byte range', async () => {
  reset()
  const res = await raw('a2', { headers: { Range: 'bytes=250000-' } })
  assert.equal(res.status, 206)
  assert.equal(res.headers.get('content-range'), `bytes 250000-${FILM.length - 1}/${FILM.length}`)
  assert.equal(res.headers.get('content-length'), '50000')
  assert.ok(Buffer.from(await res.arrayBuffer()).equals(FILM.subarray(250000)))
  assert.equal(provider.requests[0].range, 'bytes=250000-')
})

test('a film the provider breaks off arrives broken off, not ended', async () => {
  reset()
  provider.cutAfter = 40_000
  const res = await raw('a3')
  assert.equal(res.status, 200)
  // A clean end here would be the end of the film to mpv; an error makes it ask for the rest.
  await assert.rejects(res.arrayBuffer())
  await eventually(() => log.some((l) => l.includes('the provider broke the stream off')))
})

test('a seek stops the playback\'s own older request before the new one is made', async () => {
  reset()
  provider.slow = true
  const first = await raw('b1')
  const reading = first.arrayBuffer().then(() => 'ended', () => 'broken')
  provider.slow = false
  const second = await raw('b1', { headers: { Range: 'bytes=100000-' } })
  assert.equal(second.status, 206)
  assert.equal((await second.arrayBuffer()).byteLength, 200_000)
  assert.equal(await reading, 'broken')
  assert.equal(provider.maxOpen, 1, 'the provider never saw two connections')
  const displaced = await (await fetch(`${proxyUrl}/displaced?sid=b1`)).json()
  assert.equal(displaced.displaced, false, 'its own seek is no loss')
})

test('a newer film takes the connection, and the older one is refused when it comes back', async () => {
  reset()
  provider.slow = true
  const kiosk = await raw('k1')
  const kioskReading = kiosk.arrayBuffer().then(() => 'ended', () => 'broken')
  provider.slow = false
  const phone = await raw('p1')
  assert.equal((await phone.arrayBuffer()).byteLength, FILM.length)
  assert.equal(await kioskReading, 'broken')
  assert.equal((await (await fetch(`${proxyUrl}/displaced?sid=k1`)).json()).displaced, true)

  // mpv reconnects by itself at the byte it had reached. It must not get it back.
  const before = provider.requests.length
  const again = await raw('k1', { headers: { Range: 'bytes=1000-' } })
  assert.equal(again.status, 409)
  await again.arrayBuffer()
  assert.equal(provider.requests.length, before, 'the provider was not asked')

  // Somebody plays on the kiosk again: a new playback id, and it wins in turn.
  const next = await raw('k2')
  assert.equal(next.status, 200)
  await next.arrayBuffer()
})

test('what the provider refuses is passed on as it is', async () => {
  reset()
  const res = await fetch(`${proxyUrl}/raw?${new URLSearchParams({ url: `${originUrl}/series/u/p/404.mkv`, sid: 'c1' })}`)
  assert.equal(res.status, 404)
  assert.equal(await res.text(), 'no such film')
})

test('a provider that is not there is a 502', async () => {
  reset()
  const res = await fetch(`${proxyUrl}/raw?${new URLSearchParams({ url: 'http://127.0.0.1:1/x.mkv', sid: 'd1' })}`)
  assert.equal(res.status, 502)
  await res.arrayBuffer()
})

test('only GET', async () => {
  reset()
  const res = await raw('e1', { method: 'POST' })
  assert.equal(res.status, 405)
  await res.arrayBuffer()
})
