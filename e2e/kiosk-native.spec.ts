import type { Page } from '@playwright/test'
import { test, expect, stayOffline } from './fixtures'

// The basement kiosk plays in mpv, started beside the page by a small service on
// 127.0.0.1:8970 (hemma/bio/kiosk/spelare.mjs). The page decides everything and the
// service only does it, so what is tested here is the page: what it asks mpv for, and
// that the phone's remote reaches it. The service is played by this file.

const M3U = 'http://iptv.krutofv.se/get.php?username=user1&password=pw1&type=m3u_plus'
const PROXY = 'http://localhost:8787'
const SERVICE = 'http://127.0.0.1:8970'
const DURATION = 1448

const ep = (n: number) => ({
  id: `s_${n}`, name: `Gabby S01E0${n}`, url: `http://iptv.krutofv.se/series/~/~/${n}.mkv`,
  type: 'series', groupTitle: 'Kids', showName: "Gabby's Dollhouse", season: 1, episode: n,
})

interface Play { id: string; url: string; via: string; start?: number; paused?: boolean; alang?: string[]; slang?: string[] }
interface Command { id: string; cmd: string; value?: unknown }

const TRACKS = {
  audio: [
    { id: 1, lang: 'eng', title: null, codec: 'eac3', channels: 6, default: true, forced: false, external: false },
    { id: 2, lang: 'swe', title: null, codec: 'aac', channels: 2, default: false, forced: false, external: false },
  ],
  subs: [
    { id: 1, lang: 'eng', title: null, codec: 'subrip', default: false, forced: false, external: false },
    { id: 2, lang: 'swe', title: null, codec: 'subrip', default: false, forced: false, external: false },
  ],
}

/** The service and its mpv, as far as the page can tell. */
async function fakeService(page: Page) {
  const plays: Play[] = []
  const commands: Command[] = []
  const stops: string[] = []
  let session: Record<string, unknown> | null = null
  let polls = 0
  const cors = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'content-type' }
  await page.route(`${SERVICE}/**`, async (route) => {
    const req = route.request()
    const path = new URL(req.url()).pathname
    if (req.method() === 'OPTIONS') return route.fulfill({ status: 204, headers: cors })
    if (path === '/state') {
      // mpv shows its first picture a moment after it was asked, and the film goes on from there.
      if (session && session.phase === 'starting' && ++polls >= 2) {
        Object.assign(session, { phase: 'playing', started: true, duration: DURATION, ...TRACKS, aid: plays.at(-1)!.alang?.includes('swe') ? 2 : 1 })
      } else if (session && session.phase === 'playing' && !session.paused) {
        session.position = (session.position as number) + 0.5
      }
      return route.fulfill({ json: { v: 1, session }, headers: cors })
    }
    const body = req.postDataJSON() as Record<string, unknown>
    if (path === '/play') {
      const play = body as unknown as Play
      plays.push(play)
      polls = 0
      session = {
        id: play.id, phase: 'starting', reason: null, error: null, live: false, position: play.start ?? 0, duration: null,
        paused: play.paused === true, buffering: false, seeking: false, started: false, audio: [], subs: [], aid: null, sid: null,
      }
    } else if (path === '/command') {
      const c = body as unknown as Command
      commands.push(c)
      if (session && session.id === c.id) {
        if (c.cmd === 'pause') session.paused = true
        if (c.cmd === 'resume') session.paused = false
        if (c.cmd === 'seek') session.position = c.value
        if (c.cmd === 'audio') session.aid = c.value
        if (c.cmd === 'subtitle') session.sid = (c.value as number) > 0 ? c.value : null
      }
    } else if (path === '/stop') {
      stops.push(body.id as string)
      if (session && session.id === body.id) session = null
    }
    return route.fulfill({ json: { ok: true }, headers: cors })
  })
  return {
    plays, commands, stops,
    /** mpv stops: at the end of the file, or because the stream was lost. */
    over(phase: 'ended' | 'failed', position: number) {
      Object.assign(session!, { phase, position, reason: phase === 'ended' ? 'eof' : 'error', error: phase === 'failed' ? 'loading failed' : null })
    },
  }
}

/** The kiosk's side of /api: a queue the test adds to, and the statuses the kiosk writes. */
async function fakeApi(page: Page, queue: Record<string, unknown>[]) {
  const statuses: Record<string, unknown>[] = []
  await page.route('**/api/**', async (route) => {
    const req = route.request()
    const url = new URL(req.url())
    if (url.pathname === '/api/bion' && req.method() === 'GET') {
      const after = Number(url.searchParams.get('after') ?? 0)
      return route.fulfill({ json: {
        now: Date.now(), latest: Math.max(0, ...queue.map((c) => c.seq as number)),
        commands: queue.filter((c) => (c.seq as number) > after), status: null,
      } })
    }
    if (url.pathname === '/api/bion' && req.method() === 'PUT') {
      statuses.push((req.postDataJSON() as { status: Record<string, unknown> }).status)
      return route.fulfill({ json: {} })
    }
    if (url.pathname === '/api/preferences') {
      return route.fulfill({ json: url.searchParams.get('profileId') === '_global'
        ? { m3u_url: M3U }
        : { prefs: JSON.stringify({ subtitle_lang: 'sv', audio_lang: 'sv' }) } })
    }
    return route.fulfill({ json: {} })
  })
  return statuses
}

const playCommand = (seq: number, episodes: number[]) => ({
  seq, type: 'play', source: 'iptv', profileId: 'vera', itemId: 's_1', channel: ep(1), episodes: episodes.map(ep),
})

test('the basement kiosk plays in mpv, and the remote reaches it', async ({ page, isMobile }) => {
  test.skip(isMobile, 'the kiosks are a TV and a desktop Chromium')
  test.setTimeout(60_000)
  await stayOffline(page)
  const queue: Record<string, unknown>[] = [playCommand(5, [2])]
  const statuses = await fakeApi(page, queue)
  const mpv = await fakeService(page)
  const transcodes: string[] = []
  await page.route(`${PROXY}/**`, (route) => {
    const url = new URL(route.request().url())
    if (url.pathname === '/displaced') return route.fulfill({ json: { displaced: false } })
    if (url.pathname !== '/clientlog') transcodes.push(url.pathname)
    return route.abort()
  })

  await page.goto('/?kiosk=bion&after=4')

  // The provider's own file, with the account filled in, to be read through the proxy.
  await expect.poll(() => mpv.plays.length, { timeout: 15_000 }).toBe(1)
  expect(mpv.plays[0]).toMatchObject({ url: 'http://iptv.krutofv.se/series/user1/pw1/1.mkv', via: 'proxy', start: 0, paused: false })
  // The profile's audio language, before the film opens.
  expect(mpv.plays[0].alang).toContain('swe')
  expect(mpv.plays[0].slang).toContain('swe')
  // And its subtitles, once mpv has read which there are.
  await expect.poll(() => mpv.commands.find((c) => c.cmd === 'subtitle')?.value, { timeout: 10_000 }).toBe(2)
  await expect.poll(() => statuses.at(-1)?.state, { timeout: 10_000 }).toBe('playing')
  // The phone's menu ticks what is on: written again when the choice has landed in mpv.
  await expect.poll(() => statuses.at(-1)?.subtitleActive, { timeout: 10_000 }).toBe(2)
  expect(statuses.at(-1)).toMatchObject({ source: 'iptv', itemId: 's_1', duration: DURATION, audioActive: 2 })
  expect((statuses.at(-1)!.subtitles as { name: string }[]).map((s) => s.name)).toEqual(['ENG', 'SWE'])

  // The phone's remote.
  queue.push({ seq: 6, type: 'pause' })
  await expect.poll(() => statuses.at(-1)?.state, { timeout: 10_000 }).toBe('paused')
  expect(mpv.commands.some((c) => c.cmd === 'pause')).toBe(true)
  // What stands still is said on the screen by mpv itself: its window covers the page.
  await expect.poll(() => mpv.commands.filter((c) => c.cmd === 'osd').map((c) => (c.value as { text: string }).text).at(-1))
    .toContain("Gabby's Dollhouse")
  queue.push({ seq: 7, type: 'resume' }, { seq: 8, type: 'seek', to: 600 }, { seq: 9, type: 'subtitle', id: 1 })
  await expect.poll(() => mpv.commands.find((c) => c.cmd === 'seek')?.value, { timeout: 10_000 }).toBe(600)
  await expect.poll(() => mpv.commands.filter((c) => c.cmd === 'subtitle').at(-1)?.value).toBe(1)
  await expect.poll(() => statuses.at(-1)?.state).toBe('playing')
  await expect.poll(() => statuses.at(-1)?.position as number).toBeGreaterThanOrEqual(600)

  // The end of the file is the end of the episode, and the next one follows.
  mpv.over('ended', DURATION - 2)
  await expect(page.getByText('S01E02', { exact: true })).toBeVisible({ timeout: 10_000 })
  await expect.poll(() => mpv.plays.length, { timeout: 20_000 }).toBe(2)
  expect(mpv.plays[1].url).toBe('http://iptv.krutofv.se/series/user1/pw1/2.mkv')
  // A new film is a new playback to the proxy: the old one may not take the connection back.
  expect(mpv.plays[1].id).not.toBe(mpv.plays[0].id)
  expect(mpv.stops).toContain(mpv.plays[0].id)

  // Stop puts mpv away.
  queue.push({ seq: 10, type: 'stop' })
  await expect.poll(() => mpv.stops.includes(mpv.plays[1].id), { timeout: 10_000 }).toBe(true)
  await expect.poll(() => statuses.at(-1)?.state, { timeout: 10_000 }).toBe('idle')
  // Nothing was asked of the proxy's ffmpeg.
  expect(transcodes).toEqual([])
})

test('a film whose stream is lost is started again from where it stood', async ({ page, isMobile }) => {
  test.skip(isMobile, 'the kiosks are a TV and a desktop Chromium')
  await stayOffline(page)
  let displaced = false
  const queue: Record<string, unknown>[] = [playCommand(5, [])]
  const statuses = await fakeApi(page, queue)
  const mpv = await fakeService(page)
  await page.route(`${PROXY}/**`, (route) => (new URL(route.request().url()).pathname === '/displaced'
    ? route.fulfill({ json: { displaced } })
    : route.abort()))

  await page.goto('/?kiosk=bion&after=4')
  await expect.poll(() => statuses.at(-1)?.state, { timeout: 15_000 }).toBe('playing')

  mpv.over('failed', 300)
  await expect.poll(() => mpv.plays.length, { timeout: 10_000 }).toBe(2)
  // The same playback to the proxy, from the same place.
  expect(mpv.plays[1]).toMatchObject({ id: mpv.plays[0].id, start: 300 })
  await expect.poll(() => statuses.at(-1)?.state, { timeout: 10_000 }).toBe('playing')

  // Unless another film took the provider's one connection: then this one stays down.
  displaced = true
  mpv.over('failed', 320)
  await expect.poll(() => statuses.at(-1)?.state, { timeout: 10_000 }).toBe('failed')
  expect(mpv.plays.length).toBe(2)
})

test('a hold keeps mpv still until the projector is up', async ({ page, isMobile }) => {
  test.skip(isMobile, 'the kiosks are a TV and a desktop Chromium')
  await stayOffline(page)
  // Home Assistant's hold arrives before the film has been asked for.
  const queue: Record<string, unknown>[] = [{ seq: 5, type: 'hold' }, playCommand(6, [])]
  const statuses = await fakeApi(page, queue)
  const mpv = await fakeService(page)
  await page.route(`${PROXY}/**`, (route) => route.abort())

  await page.goto('/?kiosk=bion&after=4')
  await expect.poll(() => mpv.plays.length, { timeout: 15_000 }).toBe(1)
  // Started still: half a second of sound with no picture is what the hold is there to prevent.
  expect(mpv.plays[0].paused).toBe(true)
  await expect.poll(() => statuses.at(-1)?.state, { timeout: 10_000 }).toBe('waiting')

  queue.push({ seq: 7, type: 'resume' })
  await expect.poll(() => mpv.commands.some((c) => c.cmd === 'resume'), { timeout: 10_000 }).toBe(true)
  await expect.poll(() => statuses.at(-1)?.state, { timeout: 10_000 }).toBe('playing')
})

test('a kiosk without the service plays in the page, as before', async ({ page, isMobile }) => {
  test.skip(isMobile, 'the kiosks are a TV and a desktop Chromium')
  await stayOffline(page)
  await fakeApi(page, [playCommand(5, [])])
  await page.route(`${SERVICE}/**`, (route) => route.abort())
  await page.route(`${PROXY}/**`, (route) => {
    const url = new URL(route.request().url())
    if (url.pathname === '/probe') {
      return route.fulfill({ json: { duration: DURATION, startTime: 0, audioCodec: 'aac', videoCodec: 'h264', audioStreams: [], subtitleStreams: [] } })
    }
    return route.abort()
  })
  await page.addInitScript(() => {
    const srcs: string[] = []
    ;(window as unknown as { __srcs: string[] }).__srcs = srcs
    const desc = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'src')!
    Object.defineProperty(HTMLMediaElement.prototype, 'src', {
      ...desc,
      set(v: string) { if (v.includes('/transcode')) srcs.push(v); desc.set!.call(this, v) },
    })
  })

  await page.goto('/?kiosk=bion&after=4')

  await expect.poll(async () => {
    const srcs = await page.evaluate(() => (window as unknown as { __srcs: string[] }).__srcs)
    return srcs.map((s) => new URL(s).searchParams.get('url'))[0]
  }, { timeout: 15_000 }).toBe('http://iptv.krutofv.se/series/user1/pw1/1.mkv')
})
