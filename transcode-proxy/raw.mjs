// GET /raw?url=&sid= — the film's own bytes, for a player that plays files.
//
// The kiosk in the basement plays films in mpv since 2026-12-29 (hemma/bio/kiosk/
// spelare.mjs). mpv reads the provider's file as it is: every audio and subtitle
// track, seeking by byte range, nothing remuxed and nothing through Cloudflare. It
// could fetch from the provider itself, and in the first trial it did. It goes
// through here instead so that one place still owns the provider's single connection
// (connection.mjs): a phone that starts a film stops the kiosk's, and the kiosk's
// mpv, which reconnects by itself, is refused until somebody plays there again.
// Without that the two would take the connection from each other for as long as both
// played. The provider's fail-over address comes with it (`resolve`).
//
// This is a pipe, not a cache: the request's Range goes to the provider and the
// provider's status, length and range come back. Every request stops the playback's
// previous one first, because a seek in mpv opens its new connection before it closes
// the old, and the provider counts both.

import { Readable } from 'node:stream'

const PASSED_ON = ['content-type', 'content-length', 'content-range', 'accept-ranges', 'last-modified', 'etag']

/**
 * @param {object} o
 * @param {ReturnType<import('./connection.mjs').createProviderConnection>} o.connection
 * @param {(url: string) => string} [o.resolve]   our name for the provider → the address in use
 * @param {() => void} [o.onFailure]              the provider did not answer
 * @param {typeof fetch} [o.fetchImpl]
 * @param {(line: string) => void} [o.log]
 */
export function createRawHandler(o) {
  const { connection } = o
  const resolve = o.resolve ?? ((url) => url)
  const fetchImpl = o.fetchImpl ?? fetch
  const log = o.log ?? ((line) => process.stderr.write(line + '\n'))

  /**
   * @param {import('node:http').IncomingMessage} req
   * @param {import('node:http').ServerResponse} res
   * @param {string} target   the provider's address, already checked against the allowed hosts
   * @param {string} sid      the playback id
   */
  return function handleRaw(req, res, target, sid) {
    if (req.method !== 'GET') {
      res.writeHead(405, { Allow: 'GET' }).end('Method not allowed')
      return
    }
    if (sid && connection.isDisplaced(sid)) {
      log(`[raw] refused sid=${sid} — another film has the connection`)
      res.writeHead(409, { 'Content-Type': 'text/plain', 'Cache-Control': 'no-store' }).end('Another film has the connection')
      return
    }
    connection.take(sid)

    const range = typeof req.headers.range === 'string' ? req.headers.range : ''
    const startedAt = Date.now()
    const ctrl = new AbortController()
    let bytes = 0
    let over = false
    const finish = (how) => {
      if (over) return
      over = true
      release()
      const seconds = Math.round((Date.now() - startedAt) / 1000)
      log(`[raw] ${how} sid=${sid || '—'} ${range || 'from the start'} after ${seconds} s, ${(bytes / 1048576).toFixed(1)} MB`)
    }
    const release = connection.hold({
      sid,
      running: () => !over,
      stop: () => { finish('stopped for a newer request'); ctrl.abort(); res.destroy() },
    })
    res.on('close', () => { finish('the player closed the response'); ctrl.abort() })

    const headers = {
      'User-Agent': typeof req.headers['user-agent'] === 'string' ? req.headers['user-agent'] : 'StreamForest/1.0',
      Accept: '*/*',
      // The length that is passed on must be the length that is sent.
      'Accept-Encoding': 'identity',
    }
    if (range) headers.Range = range

    fetchImpl(resolve(target), { headers, signal: ctrl.signal, redirect: 'follow' }).then((upstream) => {
      if (over) {
        upstream.body?.cancel().catch(() => {})
        return
      }
      const out = { 'Cache-Control': 'no-store' }
      for (const name of PASSED_ON) {
        const value = upstream.headers.get(name)
        if (value) out[name] = value
      }
      res.writeHead(upstream.status, out)
      if (!upstream.body) {
        res.end()
        finish(`the provider answered ${upstream.status} with nothing`)
        return
      }
      const body = Readable.fromWeb(upstream.body)
      body.on('data', (chunk) => { bytes += chunk.length })
      // A film that breaks off must look broken off, so that the player asks for the
      // rest by byte. An orderly end would be the end of the film to it.
      body.on('error', () => {
        const already = over
        finish('the provider broke the stream off')
        if (!already) o.onFailure?.()
        res.destroy()
      })
      body.on('end', () => finish(`all of it sent (${upstream.status})`))
      body.pipe(res)
    }).catch((err) => {
      if (over) return
      finish(`the provider did not answer (${err?.cause?.code ?? err?.name ?? 'error'})`)
      o.onFailure?.()
      if (!res.headersSent) res.writeHead(502, { 'Content-Type': 'text/plain' }).end('Upstream fetch failed')
      else res.destroy()
    })
  }
}
