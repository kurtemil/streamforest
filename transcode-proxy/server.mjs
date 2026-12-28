import http from 'node:http'
import { spawn } from 'node:child_process'
import { URL } from 'node:url'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { createProviderFailover } from './provider.mjs'

const PORT = Number(process.env.PORT) || 8787
// iptv.krutofv.se is our DNS-only name for the provider's IP (src/lib/provider.ts),
// so it is always allowed and ALLOWED_HOSTS only has to name extras.
const PROVIDER_HOST = 'iptv.krutofv.se'
const ALLOWED_HOSTS = [PROVIDER_HOST, ...(process.env.ALLOWED_HOSTS || '')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean)]

// The provider has several IPs; provider.mjs keeps the one that answers. Every
// connection to the provider goes through provider.resolve(), which swaps our name
// for that IP, so a dead server is left behind at once rather than after the TTL.
const provider = createProviderFailover({
  host: PROVIDER_HOST,
  configUrl: process.env.PROVIDER_CONFIG_URL || 'https://streamforest.krutofv.se/api/provider',
  zoneId: process.env.CF_ZONE_ID || 'e6588d30dac73e39ada17f6eddc943e3',
  token: process.env.CF_DNS_TOKEN,
})
const FFMPEG_PATH = process.env.FFMPEG_PATH || 'ffmpeg'
const FFPROBE_PATH = process.env.FFPROBE_PATH || FFMPEG_PATH.replace(/ffmpeg(\.exe)?$/i, (m, ext) => 'ffprobe' + (ext ?? ''))
const H264_ENCODER = process.env.H264_ENCODER || 'libx264'
const H264_PRESET = process.env.H264_PRESET || 'ultrafast'
const VAAPI_DEVICE = process.env.VAAPI_DEVICE || '/dev/dri/renderD128'
const VAAPI_QP = process.env.VAAPI_QP || '23'
const FFMPEG_LOGLEVEL = process.env.FFMPEG_LOGLEVEL || 'warning'
const VIDEO_MAX_WIDTH = Number(process.env.VIDEO_MAX_WIDTH) || 1280
const VIDEO_BITRATE = process.env.VIDEO_BITRATE || '1500k'
const VIDEO_MAX_BITRATE = process.env.VIDEO_MAX_BITRATE || '2000k'
const AUDIO_BITRATE = process.env.AUDIO_BITRATE || '128k'
const SUB_CACHE_DIR = process.env.SUB_CACHE_DIR || path.join(os.tmpdir(), 'streamforest-subs')
const SUB_CACHE_TTL_MS = Number(process.env.SUB_CACHE_TTL_MS) || 7 * 24 * 60 * 60 * 1000
const EPG_CACHE_DIR = process.env.EPG_CACHE_DIR || path.join(os.tmpdir(), 'streamforest-epg')
const EPG_CACHE_TTL_MS = 24 * 60 * 60 * 1000
const TMDB_CACHE_DIR = process.env.TMDB_CACHE_DIR || path.join(os.tmpdir(), 'streamforest-tmdb')
const TMDB_CACHE_TTL_MS = 90 * 24 * 60 * 60 * 1000  // 90 days
const CLIENT_LOG_FILE = process.env.CLIENT_LOG_FILE || path.join(os.tmpdir(), 'streamforest-client.log')
const CLIENT_LOG_MAX_BYTES = Number(process.env.CLIENT_LOG_MAX_BYTES) || 8 * 1024 * 1024  // 8 MB, then rotate
// Shared secret for GET /clientlog. Unset = reads are refused outright; the log
// carries device fingerprints and viewing activity, so it must never be public.
const CLIENT_LOG_TOKEN = process.env.CLIENT_LOG_TOKEN || ''

const HLS_DIR = path.join(os.tmpdir(), 'streamforest-hls')

// The account allows one connection to the provider at a time (player_api says
// max_connections 1, checked 2026-10-23), and the provider closes one of two when
// it still counts another: the probe that finished a moment ago, the keyframe
// lookup that runs beside a resumed film, the stream an audio switch replaced.
// ffmpeg logged "Stream ends prematurely" a second in, the response ended, and on
// Bion the film stood still after a few seconds, every try. A file has a length, so
// ffmpeg can reconnect at the byte it had reached: right away, then after 1 and 3 s.
// A live channel has no length, and these options leave it alone.
//
// -rw_timeout: a provider socket that goes quiet without closing held ffmpeg in its
// read for good, and a film on Bion stood on its spinner. Not even SIGTERM gets
// through a blocked read. Proven with ffmpeg 5.1 from this image against an origin
// that stops after 1 MB: hung until killed without it, and with it "Will reconnect at
// 1048576 ... Connection timed out" after the timeout, then the whole file. A live
// channel ends instead, and the player starts it again.
const PROVIDER_RECONNECT = ['-reconnect', '1', '-reconnect_delay_max', '4', '-rw_timeout', '15000000']

// ── VAAPI rate control ─────────────────────────────────────────────────────────
//
// Which rate-control modes exist is a property of the *driver build*, not of the
// chip. Debian's DFSG `intel-media-va-driver` exposes only VAEntrypointEncSliceLP,
// and that entrypoint answers CQP and nothing else, so every re-encode ran at a
// fixed QP with no ceiling — fine for a still frame, ruinous for grain, and the
// stream leaves the house over a home uplink that has a ceiling whether ffmpeg
// respects one or not. The Dockerfile now installs `intel-media-va-driver-non-free`,
// which adds VAEntrypointEncSlice and with it AVBR/CBR/QVBR.
//
// The image and this file deploy together, but not always: rebuilding from an
// older Dockerfile brings the free driver back, and asking it for a bitrate is a
// hard failure — "Driver does not support any RC mode compatible with selected
// options" — which means nothing plays at all. So the mode is probed once at boot
// with a three-frame encode and the answer is cached. Until it lands, and forever
// if it fails, the old fixed-QP arguments are used. That costs one ffmpeg run per
// restart and turns the bad case into a quality regression instead of an outage.
const VAAPI_RC = (process.env.VAAPI_RC || 'auto').toLowerCase()   // auto | qvbr | cqp
let vaapiBitrateOk = false

function vaapiEncodeArgs() {
  if (!vaapiBitrateOk) return ['-qp', VAAPI_QP]
  return [
    '-rc_mode', 'QVBR',
    '-global_quality', VAAPI_QP,
    '-b:v', VIDEO_BITRATE,
    '-maxrate', VIDEO_MAX_BITRATE,
    '-bufsize', `${parseInt(VIDEO_MAX_BITRATE, 10) * 2}k`,
  ]
}

function probeVaapiRateControl() {
  if (H264_ENCODER !== 'h264_vaapi') return
  if (VAAPI_RC === 'cqp') { process.stderr.write('[vaapi] rc=cqp (forced)\n'); return }
  if (VAAPI_RC === 'qvbr') { vaapiBitrateOk = true; process.stderr.write('[vaapi] rc=qvbr (forced)\n'); return }
  const args = [
    '-hide_banner', '-loglevel', 'error',
    '-vaapi_device', VAAPI_DEVICE,
    '-f', 'lavfi', '-i', 'testsrc=size=320x240:rate=25',
    '-frames:v', '3',
    '-vf', 'format=nv12,hwupload',
    '-c:v', 'h264_vaapi',
    '-rc_mode', 'QVBR', '-global_quality', VAAPI_QP,
    '-b:v', VIDEO_BITRATE, '-maxrate', VIDEO_MAX_BITRATE,
    '-f', 'null', '-',
  ]
  const ff = spawn(FFMPEG_PATH, args, { stdio: ['ignore', 'ignore', 'pipe'] })
  let err = ''
  ff.stderr.on('data', (d) => { err += d.toString() })
  ff.on('error', () => process.stderr.write('[vaapi] rc probe could not run — staying on fixed QP\n'))
  ff.on('exit', (code) => {
    vaapiBitrateOk = code === 0
    process.stderr.write(
      vaapiBitrateOk
        ? `[vaapi] rc=qvbr q=${VAAPI_QP} target=${VIDEO_BITRATE} ceiling=${VIDEO_MAX_BITRATE}\n`
        : `[vaapi] driver refused bitrate control — fixed QP ${VAAPI_QP}. ${err.trim().split('\n').pop() ?? ''}\n`,
    )
  })
}
probeVaapiRateControl()


fs.mkdirSync(SUB_CACHE_DIR, { recursive: true })
fs.mkdirSync(EPG_CACHE_DIR, { recursive: true })
fs.mkdirSync(TMDB_CACHE_DIR, { recursive: true })
fs.mkdirSync(HLS_DIR, { recursive: true })

// iOS HLS generation sessions: hash → { proc, dir, lastAccess, live }
const hlsSessions = new Map()

// How long a session may go untouched before it is reaped. This used to be two
// minutes, which is shorter than a trip to the kitchen: a paused player stops
// fetching segments, the session was destroyed under it, and pressing play
// returned 404 on every segment. The client now pings the playlist every 30 s
// while the player is open, so idleness here means genuinely gone.
const HLS_IDLE_MS = Number(process.env.HLS_IDLE_MS) || 20 * 60_000
// Ceiling for all sessions combined. A VOD session writes the whole film to
// disk, so a few of them fill a small SSD; the oldest are evicted first.
const HLS_DISK_BUDGET_BYTES = Number(process.env.HLS_DISK_BUDGET_BYTES) || 20 * 1024 * 1024 * 1024

function killSession(hash, sess, reason) {
  try { sess.proc?.kill() } catch { /* already gone */ }
  hlsSessions.delete(hash)
  try { fs.rmSync(sess.dir, { recursive: true, force: true }) } catch { /* already gone */ }
  process.stderr.write(`[hls] evicted ${hash.slice(0, 8)} (${reason})\n`)
}

function sessionBytes(dir) {
  let total = 0
  try {
    for (const f of fs.readdirSync(dir)) {
      try { total += fs.statSync(path.join(dir, f)).size } catch { /* raced */ }
    }
  } catch { /* gone */ }
  return total
}

// Evict least-recently-used sessions until the total fits the budget. Called on
// session start, which is the only moment the total can grow by a whole film.
function enforceDiskBudget(protectHash) {
  const sizes = new Map()
  let total = 0
  for (const [hash, sess] of hlsSessions) {
    const bytes = sessionBytes(sess.dir)
    sizes.set(hash, bytes)
    total += bytes
  }
  if (total <= HLS_DISK_BUDGET_BYTES) return
  const byAge = [...hlsSessions.entries()].sort((a, b) => a[1].lastAccess - b[1].lastAccess)
  for (const [hash, sess] of byAge) {
    if (total <= HLS_DISK_BUDGET_BYTES) break
    if (hash === protectHash) continue
    total -= sizes.get(hash) ?? 0
    killSession(hash, sess, 'disk budget')
  }
}

setInterval(() => {
  const now = Date.now()
  for (const [hash, sess] of hlsSessions.entries()) {
    if (now - sess.lastAccess > HLS_IDLE_MS) killSession(hash, sess, 'idle')
  }
}, 60_000).unref()

// Active transcode registry.
// key: sha1(url|seekBucket)
// value: { ff, subtitleStreams: Map<index, SubStream>, alive }
// SubStream: { chunks: Buffer[], ended: bool, readers: Set<ServerResponse> }
const activeTranscodes = new Map()

// The ffmpegs that read a film from the provider: /transcode streams and HLS
// sessions. Every allowed host is the provider under one name or another, and the
// account allows one connection (PROVIDER_RECONNECT), so the newest film wins and the
// older ones are killed. Two films that both stay open only starve each other: the
// provider closes one, both reconnect, and on Bion 2026-10-24 the film that had
// closed a minute earlier kept the next one from ever showing a frame. The player
// lets go of a closed film, but a page that dies or a phone that sleeps never says
// goodbye. Entries are { proc, sid }; `sid` is the player's playback id.
const providerStreams = new Set()
// Playback id → when another playback took its connection. The player that lost asks
// GET /displaced before it fetches the rest, instead of taking the connection back:
// two players that stayed open did that to each other for as long as both played.
const displacedSids = new Map()
const DISPLACED_KEEP_MS = 10 * 60_000

function takeProviderConnection(sid) {
  const now = Date.now()
  for (const [s, at] of displacedSids) if (now - at > DISPLACED_KEEP_MS) displacedSids.delete(s)
  for (const stream of providerStreams) {
    if (stream.proc.exitCode !== null || stream.proc.signalCode !== null) continue
    process.stderr.write('[provider] a newer film takes the connection — stopping the older one\n')
    stream.proc.kill('SIGKILL')
    // A seek or an audio switch replaces the playback's own stream; that is no loss.
    if (stream.sid && stream.sid !== sid) displacedSids.set(stream.sid, now)
  }
  providerStreams.clear()
  if (sid) displacedSids.delete(sid)
}

function holdProviderConnection(proc, sid) {
  const stream = { proc, sid }
  providerStreams.add(stream)
  proc.on('exit', () => providerStreams.delete(stream))
}

const isRunning = (proc) => proc.exitCode === null && proc.signalCode === null

// Where a copy-mode stream really starts: ffmpeg's -ss with -c copy begins at a
// keyframe before `start`, and the player needs that keyframe as its offset, or the
// subtitles are out by the difference for the whole stream. The lookup reads the
// provider, so it must not run beside the film: the player's GET /keyframe and the
// /transcode that needs it share one lookup, and the stream starts when it is done.
// `start` is in whole seconds, as the player sends it.
//
// The lookup is the stream's own first packet: the same ffmpeg with the same -ss,
// stopped after one video packet, whose timestamp says how far before `start` it
// begins. Until 2026-12-29 an ffprobe read ten seconds of packets and took the last
// keyframe at or before `start`, which was wrong and slow:
//  - ffmpeg seeks 0.13 s before -ss when the video has B-frames, so a keyframe on
//    the second itself is not where the stream starts; the one before it is, and the
//    subtitles were a whole keyframe interval early.
//  - Ten seconds of film through a provider that sends little faster than the film
//    plays took 7 to 11 s, against a timeout of 8. On Bion 2026-12-28 four lookups
//    of seven timed out, each one 8 s of waiting and then an offset that was a guess.
// This one reads a single packet: 250 ms against a throttled origin.
const keyframeLookups = new Map() // `${target}|${start}` → { promise, at }
const KEYFRAME_KEEP_MS = 10 * 60_000

function lookupKeyframe(target, start) {
  const key = `${target}|${start}`
  const now = Date.now()
  for (const [k, v] of keyframeLookups) if (now - v.at > KEYFRAME_KEEP_MS) keyframeLookups.delete(k)
  const known = keyframeLookups.get(key)
  if (known) return known.promise
  const promise = new Promise((resolve) => {
    // No -copyts: the timestamps then count from `start`, whatever time the file
    // itself begins at, and the first packet's is zero or a little less.
    const ff = spawn(FFMPEG_PATH, [
      '-hide_banner', '-v', 'error',
      '-ss', String(start),
      ...PROVIDER_RECONNECT,
      '-i', provider.resolve(target),
      '-map', '0:v:0', '-c', 'copy', '-frames:v', '1',
      '-f', 'framecrc', 'pipe:1',
    ], { stdio: ['ignore', 'pipe', 'ignore'] })
    const startedAt = Date.now()
    let out = ''
    let timedOut = false
    // A lookup that failed is not kept: the next one may well get through.
    const fallBack = () => { keyframeLookups.delete(key); resolve(start) }
    const timeout = setTimeout(() => {
      timedOut = true
      ff.kill('SIGKILL')
      process.stderr.write(`[keyframe] timeout start=${start} — falling back\n`)
    }, 8000)
    ff.stdout.on('data', (d) => { out += d.toString() })
    ff.on('error', () => { clearTimeout(timeout); fallBack() })
    ff.on('close', () => {
      clearTimeout(timeout)
      if (timedOut) return fallBack()
      const keyframe = keyframeFromFramecrc(out, start)
      if (keyframe === null) {
        process.stderr.write(`[keyframe] start=${start} — no packet, falling back\n`)
        return fallBack()
      }
      process.stderr.write(`[keyframe] start=${start} → keyframe=${keyframe.toFixed(3)} (${Date.now() - startedAt} ms)\n`)
      resolve(keyframe)
    })
  })
  keyframeLookups.set(key, { promise, at: now })
  return promise
}

// framecrc output: "#tb 0: 1/1000" and then "0, dts, pts, duration, size, crc".
// Null when it holds no packet, or one that cannot be where a stream starts.
function keyframeFromFramecrc(out, start) {
  const tb = /^#tb 0: (\d+)\/(\d+)/m.exec(out)
  const packet = /^0,\s*-?\d+,\s*(-?\d+),/m.exec(out)
  if (!tb || !packet) return null
  const before = (Number(packet[1]) * Number(tb[1])) / Number(tb[2])
  if (!Number.isFinite(before) || before > 0.5 || before < -120) return null
  return Math.max(0, start + before)
}

function hostAllowed(targetUrl) {
  return ALLOWED_HOSTS.some((h) => targetUrl.hostname === h || targetUrl.hostname.endsWith('.' + h))
}

function parseTargetUrl(reqUrl, res) {
  const target = reqUrl.searchParams.get('url')
  if (!target) {
    res.writeHead(400).end('Missing url')
    return null
  }
  let targetUrl
  try {
    targetUrl = new URL(target)
  } catch {
    res.writeHead(400).end('Invalid url')
    return null
  }
  if (targetUrl.protocol !== 'http:' && targetUrl.protocol !== 'https:') {
    res.writeHead(400).end('Only http/https allowed')
    return null
  }
  if (!hostAllowed(targetUrl)) {
    process.stderr.write(`[host-blocked] ${targetUrl.hostname} — allowed: ${ALLOWED_HOSTS.join(',')}\n`)
    res.writeHead(403).end(`Host not allowed: ${targetUrl.hostname}`)
    return null
  }
  return target
}

// Films whose /transcode is waiting for its keyframe lookup: target → how many. A
// subtitle request that comes meanwhile waits for the stream instead of starting an
// ffmpeg of its own beside it (see handleSubtitle).
const pendingTranscodes = new Map()

function handleTranscode(req, reqUrl, res) {
  const target = parseTargetUrl(reqUrl, res)
  if (!target) return
  // A browser that lost the response asks for the rest of it, `Range: bytes=N-`. The
  // stream is made as it is sent and has no byte N to go back to. Answered with a new
  // stream from `start`, Chromium read and threw away N bytes of it to get back to
  // where it was: the whole film so far, at the provider's pace, with the picture
  // standing on its spinner. That was "it buffers and never comes back" on Bion
  // 2026-12-28, three times in one film, 3, 13 and 20 minutes in. 416 is the end of
  // the file to Chromium: it plays what it has, fires `ended`, and the player asks
  // for the rest by time (`premature-end`). The running stream is not touched.
  const resumeByte = Number(/^bytes=(\d+)-/.exec(req.headers.range || '')?.[1] ?? 0)
  if (resumeByte > 0) {
    process.stderr.write(`[transcode] refused a resume at byte ${resumeByte} sid=${reqUrl.searchParams.get('sid') || '—'} — the player asks for the rest by time\n`)
    res.writeHead(416, { 'Cache-Control': 'no-store' }).end()
    return
  }
  // A copy-mode resume waits for its keyframe lookup, so that the lookup and the
  // stream do not hold the provider at the same time (see lookupKeyframe).
  const resumeAt = Math.floor(Number(reqUrl.searchParams.get('start') || 0))
  if (reqUrl.searchParams.get('mode') === 'copy' && reqUrl.searchParams.get('live') !== '1' && resumeAt > 0) {
    let gone = false
    res.on('close', () => { gone = true })
    pendingTranscodes.set(target, (pendingTranscodes.get(target) ?? 0) + 1)
    lookupKeyframe(target, resumeAt).then(() => {
      const left = (pendingTranscodes.get(target) ?? 1) - 1
      if (left > 0) pendingTranscodes.set(target, left)
      else pendingTranscodes.delete(target)
      if (!gone) startTranscode(reqUrl, res, target)
    })
    return
  }
  startTranscode(reqUrl, res, target)
}

function startTranscode(reqUrl, res, target) {
  const startParam = Number(reqUrl.searchParams.get('start') || 0)
  const start = Number.isFinite(startParam) && startParam > 0 ? startParam : 0
  const audioParam = reqUrl.searchParams.get('audio')
  const audioIdx = audioParam !== null && /^\d+$/.test(audioParam) ? Number(audioParam) : null
  const mode = reqUrl.searchParams.get('mode') === 'copy' ? 'copy' : 'transcode'
  const live = reqUrl.searchParams.get('live') === '1'

  const subsParam = reqUrl.searchParams.get('subs')
  const subtitleIndices = (!live && subsParam)
    ? subsParam.split(',').map(Number).filter(n => Number.isInteger(n) && n >= 0)
    : []

  const vstartParam = Number(reqUrl.searchParams.get('vstart') || 0)
  const vstart = Number.isFinite(vstartParam) && vstartParam > 0.01 ? vstartParam : 0

  const seekBucket = start > 0 ? Math.floor(start / 300) * 300 : 0
  const transKey = createHash('sha1').update(`${target}|${seekBucket}`).digest('hex')

  const args = ['-hide_banner', '-loglevel', FFMPEG_LOGLEVEL]
  if (live) {
    args.push('-fflags', '+genpts+discardcorrupt')
  }
  if (start > 0 && !live) {
    args.push('-ss', String(mode === 'transcode' ? Math.max(0, start - 5) : start))
  }
  if (vstart > 0 && !live) {
    args.push('-itsoffset', String(-vstart))
  }
  if (H264_ENCODER === 'h264_vaapi' && mode === 'transcode') {
    args.push('-vaapi_device', VAAPI_DEVICE)
  }
  args.push(...PROVIDER_RECONNECT, '-i', provider.resolve(target),
    '-map', '0:v:0',
    '-map', audioIdx !== null ? `0:${audioIdx}` : '0:a:0?',
  )
  if (start > 0 && !live && mode === 'transcode') args.push('-ss', String(start))

  if (mode === 'copy') {
    // faststart requires a seekable output and doesn't work on pipe:1 — omit it.
    // aac_adtstoasc converts ADTS-framed AAC (common in MPEG-TS) to the ASC format
    // required by MP4; safe to apply even when the source already uses ASC.
    args.push(
      '-c', 'copy',
      '-bsf:a', 'aac_adtstoasc',
      '-movflags', 'frag_keyframe+default_base_moof',
      '-f', 'mp4',
      'pipe:1',
    )
  } else if (H264_ENCODER === 'h264_vaapi') {
    args.push(
      '-c:v', 'h264_vaapi',
      '-vf', `scale='min(iw,${VIDEO_MAX_WIDTH})':-2,format=nv12,hwupload`,
      ...vaapiEncodeArgs(),
      '-c:a', 'aac',
      '-b:a', AUDIO_BITRATE,
      '-ac', '2',
      '-movflags', 'frag_keyframe+default_base_moof',
      '-f', 'mp4',
      'pipe:1',
    )
  } else {
    args.push(
      '-c:v', H264_ENCODER,
      '-preset', H264_PRESET,
      '-tune', 'zerolatency',
      '-vf', `scale='min(${VIDEO_MAX_WIDTH},iw)':-2`,
      '-b:v', VIDEO_BITRATE,
      '-maxrate', VIDEO_MAX_BITRATE,
      '-bufsize', `${parseInt(VIDEO_MAX_BITRATE) * 2}k`,
      '-pix_fmt', 'yuv420p',
      '-force_key_frames', 'expr:gte(t,n_forced*1)',
      '-c:a', 'aac',
      '-b:a', AUDIO_BITRATE,
      '-ac', '2',
      '-movflags', 'frag_keyframe+default_base_moof',
      '-f', 'mp4',
      'pipe:1',
    )
  }

  // Co-extract subtitle streams to additional stdio pipes (pipe:3, pipe:4, ...).
  // Pipes flush immediately as ffmpeg encodes — no buffering delay like file outputs.
  const subtitlePipeEntries = [] // 'pipe' for each subtitle track → appended to stdio array
  for (let i = 0; i < subtitleIndices.length; i++) {
    const idx = subtitleIndices[i]
    const pipeN = 3 + i
    subtitlePipeEntries.push('pipe')
    args.push('-map', `0:${idx}?`, '-copyts', '-c:s', 'webvtt', '-f', 'webvtt', `pipe:${pipeN}`)
  }

  // Build in-memory subtitle stream buffers, registered BEFORE spawn so a
  // /subtitle request arriving during the race window still finds the entry.
  const subtitleStreams = new Map()
  if (subtitleIndices.length > 0) {
    for (const idx of subtitleIndices) {
      subtitleStreams.set(idx, { chunks: [], ended: false, readers: new Set() })
    }
    activeTranscodes.set(transKey, { ff: null, subtitleStreams, alive: true, target, at: Date.now() })
    process.stderr.write(
      `[transcode] co-extracting subs indices=[${subtitleIndices}] transKey=${transKey.slice(0, 8)} start=${start}\n`,
    )
  }

  const sid = reqUrl.searchParams.get('sid') || ''
  takeProviderConnection(sid)
  const ff = spawn(FFMPEG_PATH, args, {
    stdio: ['ignore', 'pipe', 'pipe', ...subtitlePipeEntries],
  })
  holdProviderConnection(ff, sid)

  if (subtitleIndices.length > 0) {
    const entry = activeTranscodes.get(transKey)
    entry.ff = ff

    for (let i = 0; i < subtitleIndices.length; i++) {
      const idx = subtitleIndices[i]
      const pipeStream = ff.stdio[3 + i]
      const stream = subtitleStreams.get(idx)

      pipeStream.on('data', (chunk) => {
        stream.chunks.push(chunk)
        for (const r of stream.readers) {
          try { r.write(chunk) } catch { stream.readers.delete(r) }
        }
      })

      const endStream = () => {
        stream.ended = true
        for (const r of stream.readers) {
          try { r.end() } catch {}
        }
        stream.readers.clear()
      }

      pipeStream.on('end', endStream)
      pipeStream.on('error', endStream)
    }
  }

  let headersSent = false
  let sawStderrError = false
  // For the log line that says how a stream ended: who closed it, how far in.
  const streamStartedAt = Date.now()
  let bytesSent = 0
  let ffmpegExit = null
  ff.stdout.on('data', (chunk) => { bytesSent += chunk.length })
  const streamLabel = () => `sid=${sid || '—'} start=${start} after ${Math.round((Date.now() - streamStartedAt) / 1000)} s, ${(bytesSent / 1048576).toFixed(1)} MB`

  // First-byte timeout: if ffmpeg never produces output (upstream stream hangs or
  // is unreachable), Cloudflare Tunnel's own ~30 s timeout would fire first and
  // return a 502 without CORS headers. Kill ffmpeg ourselves and return a proper
  // error before that happens — mirroring the same fix applied to /probe.
  const firstByteTimeout = setTimeout(() => {
    if (!headersSent) {
      ff.kill('SIGKILL')
      headersSent = true
      res.writeHead(504, { 'Content-Type': 'application/json' })
        .end(JSON.stringify({ error: 'stream timeout — upstream did not respond' }))
    }
  }, 20000)

  ff.stderr.on('data', (chunk) => {
    const line = chunk.toString()
    process.stderr.write(line)
    if (/Server returned|No such file|Invalid data|could not find/i.test(line)) {
      sawStderrError = true
    }
  })

  ff.stdout.once('data', (chunk) => {
    clearTimeout(firstByteTimeout)
    if (headersSent) return
    headersSent = true
    res.writeHead(200, {
      'Content-Type': 'video/mp4',
      'Cache-Control': 'no-store',
      'Accept-Ranges': 'none',
    })
    res.write(chunk)
    ff.stdout.pipe(res)
  })

  ff.on('error', (err) => {
    clearTimeout(firstByteTimeout)
    console.error('ffmpeg spawn error:', err)
    if (!headersSent) {
      headersSent = true
      res.writeHead(500, { 'Content-Type': 'text/plain' }).end(`ffmpeg spawn failed: ${err.message}`)
    } else {
      res.destroy()
    }
  })

  ff.on('exit', (code, signal) => {
    clearTimeout(firstByteTimeout)
    ffmpegExit = code ?? signal
    // Killed means someone else ended it, and that line is written where it happened.
    if (signal !== 'SIGKILL') process.stderr.write(`[transcode] ffmpeg ended by itself (${ffmpegExit}) ${streamLabel()}\n`)
    if (!headersSent) {
      headersSent = true
      const msg = sawStderrError ? 'Upstream fetch failed' : `ffmpeg exited ${code ?? signal}`
      res.writeHead(502, { 'Content-Type': 'text/plain' }).end(msg)
    }
    if (code !== 0 && signal !== 'SIGKILL') {
      console.error('ffmpeg exit', { code, signal })
    }
    if (subtitleIndices.length > 0) {
      // Only its own entry: a newer stream of the same film (an audio switch) has
      // the same key, and it stopped this one before this one could exit.
      const entry = activeTranscodes.get(transKey)
      if (entry?.ff === ff) {
        entry.alive = false
        // The cache is keyed by 300 s bucket, so only a stream that starts at the
        // bucket's start covers it. One started at 590 would answer a later 310 with
        // nothing until 585.
        if (code === 0 && start === seekBucket) {
          // Promote accumulated subtitle buffers to permanent cache.
          for (const [idx, stream] of entry.subtitleStreams) {
            if (stream.chunks.length > 0) {
              const cacheFile = subCachePath(target, idx, vstart, seekBucket)
              try { fs.writeFileSync(cacheFile, Buffer.concat(stream.chunks)) } catch {}
            }
          }
        }
        setTimeout(() => { if (activeTranscodes.get(transKey) === entry) activeTranscodes.delete(transKey) }, 15_000)
      }
    }
  })

  const cleanup = () => {
    // The response closed while ffmpeg still ran: the player closed the film or took
    // a new stream, or the connection between them was lost. Which of them is in the
    // client log; this line is what says that it was not ffmpeg or the provider.
    if (ffmpegExit === null && !ff.killed) process.stderr.write(`[transcode] the client closed the response ${streamLabel()}\n`)
    if (!ff.killed) ff.kill('SIGKILL')
    if (subtitleIndices.length > 0) {
      const entry = activeTranscodes.get(transKey)
      if (entry?.ff === ff) {
        entry.alive = false
        for (const stream of entry.subtitleStreams.values()) {
          stream.ended = true
          for (const r of stream.readers) { try { r.end() } catch {} }
          stream.readers.clear()
        }
        activeTranscodes.delete(transKey)
      }
    }
  }
  res.on('close', cleanup)
}

const TEXT_SUB_CODECS = new Set(['subrip', 'srt', 'ass', 'ssa', 'mov_text', 'webvtt', 'text'])

function handleProbe(reqUrl, res) {
  const target = parseTargetUrl(reqUrl, res)
  if (!target) return

  const args = [
    '-hide_banner',
    '-loglevel', 'error',
    '-show_entries', 'format=duration,start_time:stream=index,codec_type,codec_name,channels:stream_tags=language,title',
    '-of', 'json',
    ...PROVIDER_RECONNECT,
    provider.resolve(target),
  ]
  const ff = spawn(FFPROBE_PATH, args, { stdio: ['ignore', 'pipe', 'pipe'] })
  let out = ''
  let err = ''
  ff.stdout.on('data', (c) => { out += c.toString() })
  ff.stderr.on('data', (c) => { err += c.toString() })

  const probeTimeout = setTimeout(() => {
    ff.kill('SIGKILL')
    if (!res.headersSent) {
      res.writeHead(504, { 'Content-Type': 'application/json' }).end(JSON.stringify({ error: 'probe timeout' }))
    }
  }, 20000)

  // A player that closes during the probe lets go of the provider connection with it.
  res.on('close', () => { if (ff.exitCode === null) ff.kill('SIGKILL') })

  ff.on('error', (e) => {
    clearTimeout(probeTimeout)
    if (res.headersSent) return
    res.writeHead(500, { 'Content-Type': 'application/json' }).end(JSON.stringify({ error: e.message }))
  })

  ff.on('exit', (code) => {
    clearTimeout(probeTimeout)
    // The timeout has answered already. A second writeHead throws, and nothing
    // catches it: the whole proxy went down with every stream it carried.
    if (res.headersSent) return
    if (code !== 0) {
      // Every playback starts with a probe, so a dead provider shows up here first.
      provider.reportFailure()
      res.writeHead(502, { 'Content-Type': 'application/json' }).end(JSON.stringify({ error: err || `ffprobe exit ${code}` }))
      return
    }
    try {
      const parsed = JSON.parse(out)
      const duration = Number(parsed?.format?.duration)
      const rawStart = Number(parsed?.format?.start_time)
      const startTime = Number.isFinite(rawStart) && rawStart > 0.01 ? rawStart : 0
      const streams = Array.isArray(parsed?.streams) ? parsed.streams : []
      const audio = streams.find((s) => s.codec_type === 'audio')
      const video = streams.find((s) => s.codec_type === 'video')
      const audioStreams = streams
        .filter((s) => s.codec_type === 'audio')
        .map((s) => ({
          index: s.index,
          codec: s.codec_name ?? null,
          channels: typeof s.channels === 'number' ? s.channels : null,
          lang: s.tags?.language ?? null,
          title: s.tags?.title ?? null,
        }))
      const subtitleStreams = streams
        .filter((s) => s.codec_type === 'subtitle' && TEXT_SUB_CODECS.has((s.codec_name ?? '').toLowerCase()))
        .map((s) => ({
          index: s.index,
          codec: s.codec_name ?? null,
          lang: s.tags?.language ?? null,
          title: s.tags?.title ?? null,
        }))
      res.writeHead(200, {
        'Content-Type': 'application/json',
        'Cache-Control': 'public, max-age=86400',
      }).end(JSON.stringify({
        duration: Number.isFinite(duration) ? duration : null,
        startTime,
        audioCodec: audio?.codec_name ?? null,
        videoCodec: video?.codec_name ?? null,
        audioStreams,
        subtitleStreams,
      }))
    } catch {
      res.writeHead(502, { 'Content-Type': 'application/json' }).end(JSON.stringify({ error: 'bad ffprobe output' }))
    }
  })

  res.on('close', () => {
    if (!ff.killed) ff.kill('SIGKILL')
  })
}

// Return the actual I-frame (keyframe) time at or just before `start`.
// Used by the client to correct playbackOffset after a copy-mode seek, because
// -ss snaps to the nearest keyframe K ≤ start, causing subtitle drift of start-K.
function handleKeyframe(reqUrl, res) {
  const target = parseTargetUrl(reqUrl, res)
  if (!target) return
  const startParam = Number(reqUrl.searchParams.get('start') || 0)
  const start = Number.isFinite(startParam) && startParam > 0 ? startParam : 0

  if (start === 0) {
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-cache' })
      .end(JSON.stringify({ keyframe: 0 }))
    return
  }

  lookupKeyframe(target, Math.floor(start)).then((keyframe) => {
    if (res.destroyed) return
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-cache' })
      .end(JSON.stringify({ keyframe }))
  })
}

function subCachePath(url, index, vstart, seekBucket) {
  const hash = createHash('sha1').update(`${url}|${index}|${vstart}|${seekBucket}`).digest('hex')
  return path.join(SUB_CACHE_DIR, `${hash}.vtt`)
}

function serveCachedSubtitle(file, res, source) {
  res.writeHead(200, {
    'Content-Type': 'text/vtt; charset=utf-8',
    'Cache-Control': 'public, max-age=86400',
    'X-Sub-Cache': source,
  })
  fs.createReadStream(file).pipe(res)
}

// Stream subtitle data from an active co-extraction pipe buffer.
// Immediately sends all buffered chunks, then subscribes for future data.
function streamFromSubtitleBuffer(stream, res) {
  res.writeHead(200, {
    'Content-Type': 'text/vtt; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Sub-Cache': 'PIPE',
  })

  for (const chunk of stream.chunks) {
    res.write(chunk)
  }

  if (stream.ended) {
    res.end()
    return
  }

  stream.readers.add(res)
  res.on('close', () => stream.readers.delete(res))
}

function handleSubtitle(reqUrl, res) {
  const target = parseTargetUrl(reqUrl, res)
  if (!target) return

  const indexParam = reqUrl.searchParams.get('index')
  if (indexParam === null || !/^\d+$/.test(indexParam)) {
    res.writeHead(400).end('Missing or invalid index')
    return
  }
  const index = Number(indexParam)
  const vstartParam = Number(reqUrl.searchParams.get('vstart') || 0)
  const vstart = Number.isFinite(vstartParam) && vstartParam > 0 ? vstartParam : 0
  const startParam = Number(reqUrl.searchParams.get('start') || 0)
  const start = Number.isFinite(startParam) && startParam > 0 ? startParam : 0
  const seekBucket = start > 0 ? Math.floor(start / 300) * 300 : 0
  // From the start of the bucket, not from `start`: the file is cached under the
  // bucket and has to hold all of it.
  const seekTo = seekBucket > 0 ? seekBucket - 5 : 0
  const cacheFile = subCachePath(target, index, vstart, seekBucket)

  // 1. Permanent cache hit.
  try {
    const stat = fs.statSync(cacheFile)
    if (Date.now() - stat.mtimeMs < SUB_CACHE_TTL_MS) {
      process.stderr.write(`[subtitle] cache HIT index=${index} bucket=${seekBucket} size=${stat.size} age=${Math.round((Date.now()-stat.mtimeMs)/60000)}min\n`)
      serveCachedSubtitle(cacheFile, res, 'HIT')
      return
    }
    process.stderr.write(`[subtitle] cache EXPIRED index=${index} bucket=${seekBucket} — re-extracting\n`)
    fs.unlinkSync(cacheFile)
  } catch { /* ENOENT */ }

  // 2. Active co-extraction pipe — stream directly from the in-memory buffer.
  //    The film's own stream is the one to read from, whatever bucket the request
  //    names: the account allows one connection, so an ffmpeg of its own beside the
  //    film takes the film's. On Bion 2026-12-28 a request that named the previous
  //    film's bucket, and one that came while the stream waited for its keyframe,
  //    each started one; the keyframe lookups then timed out and the film took 12 to
  //    16 s to start. So: the stream with this bucket, else the newest live stream of
  //    this film, and wait for it while its /transcode is still on its way in (3 s)
  //    or waiting for its keyframe (15 s).
  const transKey = createHash('sha1').update(`${target}|${seekBucket}`).digest('hex')
  let cancelled = false
  res.on('close', () => { cancelled = true })

  const findStream = () => {
    const exact = activeTranscodes.get(transKey)
    if (exact?.subtitleStreams?.has(index)) return exact
    let newest = null
    for (const entry of activeTranscodes.values()) {
      if (entry.alive && entry.target === target && entry.subtitleStreams.has(index) && (!newest || entry.at > newest.at)) newest = entry
    }
    return newest
  }

  const askedAt = Date.now()
  const tryFollowOrFallback = () => {
    if (cancelled) return
    const activeEntry = findStream()
    if (activeEntry) {
      process.stderr.write(`[subtitle] PIPE active transcode index=${index} transKey=${transKey.slice(0, 8)}${activeEntry === activeTranscodes.get(transKey) ? '' : ' (the film\'s stream, another bucket)'}\n`)
      streamFromSubtitleBuffer(activeEntry.subtitleStreams.get(index), res)
      return
    }
    const waited = Date.now() - askedAt
    if (waited < 3000 || (pendingTranscodes.has(target) && waited < 15_000)) {
      setTimeout(tryFollowOrFallback, 200)
      return
    }
    // 3. Fallback: standalone extraction, for a film with no /transcode stream (HLS).
    process.stderr.write(`[subtitle] FALLBACK standalone index=${index} bucket=${seekBucket}\n`)
    startStandaloneSubtitle(target, index, vstart, seekTo, seekBucket, cacheFile, res)
  }

  tryFollowOrFallback()
}

function startStandaloneSubtitle(target, index, vstart, seekTo, seekBucket, cacheFile, res) {
  const tmpFile = `${cacheFile}.${process.pid}.${Date.now()}.tmp`
  const args = ['-hide_banner', '-loglevel', 'error']
  if (seekTo > 0) args.push('-ss', String(seekTo))
  if (vstart > 0) args.push('-itsoffset', String(-vstart))
  args.push(
    ...PROVIDER_RECONNECT,
    '-i', provider.resolve(target),
    '-copyts',
    '-map', `0:${index}`,
    '-c:s', 'webvtt',
    '-f', 'webvtt',
    'pipe:1',
  )

  const ff = spawn(FFMPEG_PATH, args, { stdio: ['ignore', 'pipe', 'pipe'] })
  const startedAt = Date.now()
  process.stderr.write(`[subtitle] start index=${index} bucket=${seekBucket} seekTo=${seekTo} vstart=${vstart} url=${target.slice(0, 80)}\n`)
  const writer = fs.createWriteStream(tmpFile)
  let headersSent = false
  let stderrBuf = ''
  let clientAlive = true
  let lastFfmpegOutputAt = Date.now()
  let bytesFromFfmpeg = 0

  res.on('close', () => {
    clientAlive = false
    if (!ff.killed) ff.kill('SIGKILL')
  })

  ff.stderr.on('data', (c) => { stderrBuf += c.toString() })

  const keepaliveTimer = setInterval(() => {
    if (!clientAlive || !headersSent) return
    if (Date.now() - lastFfmpegOutputAt >= 20_000) {
      res.write('\nNOTE\n\n')
      lastFfmpegOutputAt = Date.now()
    }
  }, 5_000)

  ff.stdout.on('data', (chunk) => {
    lastFfmpegOutputAt = Date.now()
    bytesFromFfmpeg += chunk.length
    writer.write(chunk)
    if (!headersSent) {
      headersSent = true
      res.writeHead(200, {
        'Content-Type': 'text/vtt; charset=utf-8',
        'Cache-Control': 'public, max-age=86400',
        'X-Sub-Cache': 'STREAM',
      })
    }
    if (clientAlive) res.write(chunk)
  })

  ff.on('error', (e) => {
    clearInterval(keepaliveTimer)
    writer.end(() => { try { fs.unlinkSync(tmpFile) } catch {} })
    if (clientAlive && !headersSent) {
      res.writeHead(500, { 'Content-Type': 'text/plain' }).end(`ffmpeg spawn failed: ${e.message}`)
    } else if (clientAlive) {
      res.end()
    }
  })

  // 'close', not 'exit': stdout can still deliver data after 'exit', and a write to
  // the ended file or response is an error nobody catches.
  ff.on('close', (code) => {
    clearInterval(keepaliveTimer)
    const elapsed = ((Date.now() - startedAt) / 1000).toFixed(1)
    process.stderr.write(`[subtitle] exit code=${code} elapsed=${elapsed}s bytes=${bytesFromFfmpeg} bucket=${seekBucket} stderr=${stderrBuf.slice(0, 200).replace(/\n/g, ' ')}\n`)
    writer.end(() => {
      if (code === 0) {
        try { fs.renameSync(tmpFile, cacheFile) } catch {}
      } else {
        try { fs.unlinkSync(tmpFile) } catch {}
      }
    })
    if (!clientAlive) return
    if (code === 0) {
      res.end()
    } else if (!headersSent) {
      res.writeHead(502, { 'Content-Type': 'text/plain' }).end(stderrBuf || `ffmpeg exit ${code}`)
    } else {
      res.end()
    }
  })
}

// ── EPG proxy + disk cache ─────────────────────────────────────────────────────

function epgCachePaths(cacheKey) {
  return {
    xml:  path.join(EPG_CACHE_DIR, `${cacheKey}.xml`),
    meta: path.join(EPG_CACHE_DIR, `${cacheKey}.meta.json`),
  }
}

async function fetchAndCacheEpg(target, cacheKey) {
  const { xml: cacheFile, meta: metaFile } = epgCachePaths(cacheKey)
  const tmpFile = `${cacheFile}.tmp`
  process.stderr.write(`[epg] fetching ${target}\n`)
  const upstream = await fetch(provider.resolve(target), { headers: { 'User-Agent': 'StreamForest/1.0' } })
  if (!upstream.ok) throw new Error(`upstream ${upstream.status}`)
  const writer = fs.createWriteStream(tmpFile)
  const reader = upstream.body.getReader()
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    writer.write(Buffer.from(value))
  }
  await new Promise((resolve, reject) => writer.end((err) => err ? reject(err) : resolve()))
  fs.renameSync(tmpFile, cacheFile)
  fs.writeFileSync(metaFile, JSON.stringify({ fetchedAt: Date.now(), url: target }))
  process.stderr.write(`[epg] cached ${cacheKey.slice(0, 8)} (${fs.statSync(cacheFile).size} bytes)\n`)
}

async function handleEpg(reqUrl, res) {
  const target = parseTargetUrl(reqUrl, res)
  if (!target) return
  const force = reqUrl.searchParams.get('force') === '1'
  const cacheKey = createHash('sha1').update(target).digest('hex')
  const { xml: cacheFile, meta: metaFile } = epgCachePaths(cacheKey)

  let cacheHit = false
  if (!force) {
    try {
      const meta = JSON.parse(fs.readFileSync(metaFile, 'utf8'))
      if (Date.now() - meta.fetchedAt < EPG_CACHE_TTL_MS && fs.existsSync(cacheFile)) cacheHit = true
    } catch {}
  }

  if (!cacheHit) {
    try {
      await fetchAndCacheEpg(target, cacheKey)
    } catch (err) {
      res.writeHead(502, { 'Content-Type': 'text/plain' }).end(`EPG fetch failed: ${err.message}`)
      return
    }
  }

  process.stderr.write(`[epg] serving from ${cacheHit ? 'cache' : 'fresh'}: ${cacheKey.slice(0, 8)}\n`)
  res.writeHead(200, {
    'Content-Type': 'text/xml; charset=utf-8',
    'X-Cache': cacheHit ? 'HIT' : 'MISS',
  })
  fs.createReadStream(cacheFile).pipe(res)
}

// Refresh all cached EPG files (called daily at 07:00)
async function refreshAllCachedEpg() {
  try {
    const files = fs.readdirSync(EPG_CACHE_DIR).filter((f) => f.endsWith('.meta.json'))
    for (const file of files) {
      try {
        const meta = JSON.parse(fs.readFileSync(path.join(EPG_CACHE_DIR, file), 'utf8'))
        if (meta.url) {
          const cacheKey = file.replace('.meta.json', '')
          await fetchAndCacheEpg(meta.url, cacheKey)
        }
      } catch (err) {
        process.stderr.write(`[epg] refresh error for ${file}: ${err.message}\n`)
      }
    }
  } catch (err) {
    process.stderr.write(`[epg] refresh scan error: ${err.message}\n`)
  }
}

function scheduleEpgRefresh() {
  const now = new Date()
  const next = new Date(now)
  next.setHours(7, 0, 0, 0)
  if (next <= now) next.setDate(next.getDate() + 1)
  const delayMs = next - now
  process.stderr.write(`[epg] next auto-refresh at ${next.toISOString()} (${Math.round(delayMs / 60000)} min)\n`)
  setTimeout(async () => {
    await refreshAllCachedEpg()
    scheduleEpgRefresh()
  }, delayMs)
}

scheduleEpgRefresh()

// ── TMDB metadata disk cache ───────────────────────────────────────────────────

function tmdbCacheFile(id) {
  return path.join(TMDB_CACHE_DIR, createHash('sha1').update(id).digest('hex') + '.json')
}

function handleTmdbGet(reqUrl, res) {
  const id = reqUrl.searchParams.get('id')
  if (!id) {
    res.writeHead(400).end('Missing id')
    return
  }
  const cacheFile = tmdbCacheFile(id)
  try {
    const stat = fs.statSync(cacheFile)
    if (Date.now() - stat.mtimeMs < TMDB_CACHE_TTL_MS) {
      res.writeHead(200, {
        'Content-Type': 'application/json',
        'Cache-Control': 'public, max-age=3600',
        'X-Cache': 'HIT',
      })
      fs.createReadStream(cacheFile).pipe(res)
      return
    }
    fs.unlinkSync(cacheFile)
  } catch { /* ENOENT */ }
  res.writeHead(404).end('Not found')
}

function handleHlsStart(reqUrl, res) {
  const target = parseTargetUrl(reqUrl, res)
  if (!target) return
  const mode = reqUrl.searchParams.get('mode') === 'transcode' ? 'transcode' : 'copy'
  const live = reqUrl.searchParams.get('live') === '1'
  const start = Number(reqUrl.searchParams.get('start') || 0)
  const audioParam = reqUrl.searchParams.get('audio')
  const audioIdx = audioParam !== null && /^\d+$/.test(audioParam) ? Number(audioParam) : null
  // Source video codec, from the client's probe. Only used to decide the fMP4
  // codec tag — the server does not probe again just to learn this.
  const vcodec = (reqUrl.searchParams.get('vcodec') || '').toLowerCase()
  // The audio index belongs in the key. Without it, asking for the same title at
  // the same offset with a different track handed back the existing session, and
  // an audio switch silently kept the old track.
  const hash = createHash('sha1')
    .update(`hls|${target}|${mode}|${live ? 'live' : start}|a${audioIdx ?? 'def'}`)
    .digest('hex').slice(0, 16)

  const existing = hlsSessions.get(hash)
  if (existing) {
    // Only reuse if ffmpeg is still running or exited cleanly (exit 0 = ENDLIST written).
    // Non-zero exit means provider truncated the stream — delete and start a fresh session.
    // So does a kill: a newer film took the connection, and exitCode stays null then.
    if (isRunning(existing.proc) || existing.proc.exitCode === 0) {
      existing.lastAccess = Date.now()
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ hash }))
      return
    }
    process.stderr.write(`[hls] reuse-rejected hash=${hash.slice(0, 8)} exitCode=${existing.proc.exitCode} — starting fresh\n`)
    hlsSessions.delete(hash)
    try { fs.rmSync(existing.dir, { recursive: true, force: true }) } catch {}
    // Fall through to start a new session
  }

  const dir = path.join(HLS_DIR, hash)
  fs.mkdirSync(dir, { recursive: true })
  process.stderr.write(`[hls] dir_created exists=${fs.existsSync(dir)} path=${dir}\n`)

  // Use 'info' loglevel so we can see why ffmpeg fails (warning misses some input errors)
  const args = ['-hide_banner', '-loglevel', 'info']
  if (live) args.push('-fflags', '+genpts+discardcorrupt')
  if (!live && start > 0) args.push('-ss', String(mode === 'transcode' ? Math.max(0, start - 5) : start))
  if (mode === 'transcode' && H264_ENCODER === 'h264_vaapi') args.push('-vaapi_device', VAAPI_DEVICE)
  args.push(...PROVIDER_RECONNECT, '-i', provider.resolve(target), '-map', '0:v:0', '-map', audioIdx !== null ? `0:${audioIdx}` : '0:a:0?')
  if (!live && start > 0 && mode === 'transcode') args.push('-ss', String(start))

  if (mode === 'copy') {
    args.push('-c:v', 'copy')
  } else if (H264_ENCODER === 'h264_vaapi') {
    args.push('-c:v', 'h264_vaapi', '-vf', `scale='min(iw,${VIDEO_MAX_WIDTH})':-2,format=nv12,hwupload`, ...vaapiEncodeArgs())
  } else {
    args.push('-c:v', H264_ENCODER, '-preset', H264_PRESET, '-vf', `scale='min(${VIDEO_MAX_WIDTH},iw)':-2`, '-b:v', VIDEO_BITRATE, '-maxrate', VIDEO_MAX_BITRATE, '-bufsize', '3M', '-pix_fmt', 'yuv420p')
  }
  // HEVC in MPEG-TS is patchy in WebKit, and iOS accepts the codec only under the
  // 'hvc1' tag — never 'hev1'. Copy mode passes the source video through
  // untouched, so the tag has to be set here; the client supplies the codec from
  // the probe it already ran. Transcoded output is H.264 and needs no tag.
  const wantsFmp4 = !live
  if (wantsFmp4 && mode === 'copy' && (vcodec === 'hevc' || vcodec === 'h265')) {
    args.push('-tag:v', 'hvc1')
  }
  // Audio: copy it when it is already AAC, re-encode only when it is not.
  //
  // This path used to run `-c:a aac` unconditionally, including on the AAC that
  // most of the library already carries. Two things came of that, both measured
  // on La Brea S03E01 (h264 + AAC stereo 48 kHz):
  //
  //  1. The ffmpeg AAC encoder delays its output by 1024 samples and HLS fMP4
  //     carries no edit list to declare it, so the audio landed 21.3 ms late.
  //     Copy: 2.02119 s for a tone the source puts at 2.02135 s. Re-encode:
  //     2.04269 s.
  //  2. Worse after a resume. `-ss 653` seeks to the keyframe before 653 — 652.84
  //     here — and video starts there, but the encoder's first audio packet is
  //     stamped 0.157, so the rendition opens with 157 ms of video and no audio.
  //     Apple's authoring rules say the two tracks start together; iOS is where
  //     this was noticed and iOS is what plays this path. With `-c:a copy` both
  //     tracks start at 0.000.
  //
  // The client sends the codec from the probe it already runs. Absent (an older
  // client, or a live stream) means re-encode, which is what happened before.
  // Copy mode is only chosen when the audio codec is already browser-playable,
  // so the re-encode branch here is for the ones that are playable but not AAC —
  // mp3, opus, flac — where fMP4 wants AAC anyway.
  const acodec = (reqUrl.searchParams.get('acodec') || '').toLowerCase()
  const copyAudio = mode === 'copy' && !live && acodec === 'aac'
  args.push(...(copyAudio
    ? ['-c:a', 'copy']
    : ['-c:a', 'aac', '-b:a', AUDIO_BITRATE, '-ac', '2']))
  args.push(
    // ADTS → ASC. A no-op on a stream that is already ASC: the filter passes any
    // packet through that does not open with the ADTS syncword.
    '-bsf:a', 'aac_adtstoasc',
    '-f', 'hls', '-hls_time', '4',
    '-hls_list_size', live ? '6' : '0',
    '-hls_flags', live ? 'delete_segments+append_list' : 'temp_file',
  )
  // Fragmented MP4 rather than MPEG-TS for VOD: it is what Apple has recommended
  // for HLS since 2016, carries less overhead, and is the only container in which
  // iOS reliably plays HEVC. Live stays on TS — the segments are disposable and
  // the format is what the provider already speaks.
  if (wantsFmp4) {
    args.push('-hls_segment_type', 'fmp4', '-hls_fmp4_init_filename', 'init.mp4')
  }
  // A growing playlist with no type and no ENDLIST *is* a live playlist by the
  // HLS spec, and WebKit reads it that way: it starts at the live edge instead of
  // at zero and refuses to seek before the sliding window. In copy mode ffmpeg
  // races far ahead of real time, so that edge is deep inside the film.
  //
  // EVENT means append-only, seekable from the start, and never truncated at the
  // front — which is exactly what a VOD playlist still being written is.
  if (!live) args.push('-hls_playlist_type', 'event')
  args.push(
    '-hls_segment_filename', path.join(dir, wantsFmp4 ? 'seg%05d.m4s' : 'seg%05d.ts'),
    path.join(dir, 'playlist.m3u8'),
  )

  process.stderr.write(`[hls] start hash=${hash.slice(0, 8)} live=${live} mode=${mode} start=${start} audio=${copyAudio ? "copy" : "aac"}\n`)
  // Run inside the session directory. hls_fmp4_init_filename is resolved against
  // the working directory, not against the segment path — with the server's own
  // cwd it wrote init.mp4 next to the source tree, leaving every fMP4 segment in
  // the session unplayable because the playlist's EXT-X-MAP pointed at nothing.
  const sid = reqUrl.searchParams.get('sid') || ''
  takeProviderConnection(sid)
  const proc = spawn(FFMPEG_PATH, args, { stdio: ['ignore', 'ignore', 'pipe'], cwd: dir })
  holdProviderConnection(proc, sid)
  proc.stderr.on('data', (d) => process.stderr.write(`[hls:${hash.slice(0, 8)}] ${d}`))

  const sess = { proc, dir, lastAccess: Date.now(), live }
  hlsSessions.set(hash, sess)
  enforceDiskBudget(hash)

  // Send 200 immediately and write keepalive whitespace every 5 s to prevent
  // Cloudflare Tunnel from dropping the connection before the first HLS segment
  // is ready (CF has a ~15 s first-byte timeout for proxied origins).
  res.writeHead(200, { 'Content-Type': 'application/json' })
  const keepalive = setInterval(() => { try { res.write(' ') } catch {} }, 5000)
  res.on('close', () => clearInterval(keepalive))

  proc.on('exit', (code) => {
    process.stderr.write(`[hls] exit hash=${hash.slice(0, 8)} code=${code}\n`)
    if (!live) {
      // If ffmpeg exited non-zero (provider truncated the stream), write #EXT-X-ENDLIST
      // so any iOS client already playing the playlist knows the stream is complete at
      // its current length. Without this, iOS treats the VOD as a live stream and keeps
      // polling for new segments — eventually timing out with a code 4 decode error.
      if (code !== 0) {
        const playlistPath = path.join(dir, 'playlist.m3u8')
        try {
          const content = fs.readFileSync(playlistPath, 'utf8')
          if (!content.includes('#EXT-X-ENDLIST')) {
            fs.appendFileSync(playlistPath, '\n#EXT-X-ENDLIST\n')
            process.stderr.write(`[hls] appended ENDLIST hash=${hash.slice(0, 8)}\n`)
          }
        } catch {}
      }
      // The session stays until the idle reaper or the disk budget takes it. It used to
      // be deleted ten minutes after ffmpeg finished, watched or not, and a copy-mode
      // film is written in a few minutes: a quarter of an hour in, every segment
      // answered 404 and the iPhone started the film over from the beginning.
    }
  })

  let waited = 0
  const poll = () => {
    try {
      // Wait for the first segment to be listed. Test for #EXTINF rather than a
      // file extension: VOD segments are .m4s and live are .ts, and an extension
      // check silently stopped matching the day fMP4 was introduced.
      if (fs.readFileSync(path.join(dir, 'playlist.m3u8'), 'utf8').includes('#EXTINF')) {
        clearInterval(keepalive)
        res.end(JSON.stringify({ hash }))
        return
      }
    } catch {}
    waited += 300
    if (waited >= 20_000) {
      try { proc.kill() } catch {}
      clearInterval(keepalive)
      if (hlsSessions.get(hash) === sess) {
        hlsSessions.delete(hash)
        fs.rmSync(dir, { recursive: true, force: true })
      }
      process.stderr.write(`[hls] poll-timeout hash=${hash.slice(0, 8)}\n`)
      res.end(JSON.stringify({ error: 'HLS timeout — ffmpeg did not produce output in 20 s' }))
      return
    }
    setTimeout(poll, 300)
  }
  setTimeout(poll, 300)
}

function handleHlsFile(pathname, res) {
  const rest = pathname.slice('/hls-file/'.length)
  const slash = rest.indexOf('/')
  if (slash < 0) { res.writeHead(400).end('Bad path'); return }
  const hash = rest.slice(0, slash)
  const filename = rest.slice(slash + 1)
  if (!filename || filename.includes('..') || filename.includes('/')) { res.writeHead(400).end('Bad filename'); return }
  const sess = hlsSessions.get(hash)
  if (!sess) { res.writeHead(404).end('Session not found'); return }
  sess.lastAccess = Date.now()
  const ct = filename.endsWith('.m3u8') ? 'application/vnd.apple.mpegurl'
    : filename.endsWith('.m4s') || filename.endsWith('.mp4') ? 'video/mp4'
    : 'video/MP2T'
  fs.readFile(path.join(sess.dir, filename), (err, data) => {
    if (err) { res.writeHead(404).end('Not found'); return }
    res.writeHead(200, { 'Content-Type': ct, 'Cache-Control': 'no-cache' }).end(data)
  })
}

function handleTmdbPost(req, res) {
  let body = ''
  req.on('data', (c) => { body += c.toString() })
  req.on('end', () => {
    try {
      const meta = JSON.parse(body)
      if (!meta.id || meta.notFound) {
        res.writeHead(200, { 'Content-Type': 'application/json' }).end('{}')
        return
      }
      const cacheFile = tmdbCacheFile(String(meta.id))
      fs.writeFileSync(cacheFile, JSON.stringify(meta))
      res.writeHead(200, { 'Content-Type': 'application/json' }).end('{}')
    } catch {
      res.writeHead(400).end('Bad JSON')
    }
  })
}

// ── Client diagnostics log ────────────────────────────────────────────────────
// The client POSTs one JSON object per playback event. We can't attach a debugger
// to a phone in the living room, so this file is the only window into what the
// player actually did on a real device — hence the matching GET below.

const CLIENT_LOG_PREV = CLIENT_LOG_FILE + '.1'

// Rotate to a single .1 generation rather than truncating. Truncating threw away
// the history right when a long debugging session needed it most.
function rotateClientLogIfNeeded() {
  try {
    if (fs.statSync(CLIENT_LOG_FILE).size <= CLIENT_LOG_MAX_BYTES) return
    fs.rmSync(CLIENT_LOG_PREV, { force: true })
    fs.renameSync(CLIENT_LOG_FILE, CLIENT_LOG_PREV)
    process.stderr.write('[clientlog] rotated\n')
  } catch { /* ENOENT — nothing written yet */ }
}

function handleClientLogPost(req, res) {
  let body = ''
  let tooBig = false
  req.on('data', (chunk) => {
    body += chunk.toString()
    // A single event is a few hundred bytes; anything past 64 KB is not ours.
    if (body.length > 65536) { tooBig = true; req.destroy() }
  })
  req.on('end', () => {
    if (tooBig) { res.writeHead(413).end('too large'); return }
    try {
      const parsed = JSON.parse(body)
      // The client batches events, but a single object is still accepted so an
      // older build (or a curl by hand) keeps working.
      const events = Array.isArray(parsed) ? parsed : [parsed]
      const srv = Date.now()
      const ip = req.socket.remoteAddress
      const lines = events
        .filter((e) => e && typeof e === 'object')
        .map((e) => JSON.stringify({ ...e, _ip: ip, _srv: srv }))
      if (lines.length > 0) {
        rotateClientLogIfNeeded()
        fs.appendFile(CLIENT_LOG_FILE, lines.join('\n') + '\n', () => {})
      }
      // Errors go to the container log too so `docker logs` shows them without a fetch.
      for (const e of events) {
        if (e?.level === 'error' || /error|fail|reject/i.test(String(e?.ev ?? e?.message ?? ''))) {
          console.log(`[clientlog] ${JSON.stringify(e)}`)
        }
      }
    } catch { /* malformed body — drop it, never 500 on a diagnostic */ }
    res.writeHead(200).end('ok')
  })
}

// GET /clientlog?since=<epoch ms>&limit=<n>&sid=<session>  → NDJSON, newest last.
// Reads the rotated generation first so `since` can reach back past a rotation.
function handleClientLogGet(reqUrl, req, res) {
  if (!CLIENT_LOG_TOKEN) {
    res.writeHead(403, { 'Content-Type': 'text/plain' })
      .end('Log reads disabled — set CLIENT_LOG_TOKEN on the server')
    return
  }
  const auth = req.headers.authorization ?? ''
  const bearer = auth.startsWith('Bearer ') ? auth.slice(7) : ''
  const supplied = bearer || reqUrl.searchParams.get('token') || ''
  if (supplied !== CLIENT_LOG_TOKEN) {
    res.writeHead(401, { 'Content-Type': 'text/plain' }).end('Unauthorized')
    return
  }

  const since = Number(reqUrl.searchParams.get('since') || 0)
  const limit = Math.min(Number(reqUrl.searchParams.get('limit')) || 2000, 20000)
  const sid = reqUrl.searchParams.get('sid')
  const ev = reqUrl.searchParams.get('ev')

  let lines = []
  for (const file of [CLIENT_LOG_PREV, CLIENT_LOG_FILE]) {
    try { lines.push(...fs.readFileSync(file, 'utf8').split('\n')) } catch { /* ENOENT */ }
  }

  const out = []
  for (const line of lines) {
    if (!line.trim()) continue
    let row
    try { row = JSON.parse(line) } catch { continue }
    if (since && Number(row.ts ?? row._srv ?? 0) < since) continue
    if (sid && row.sid !== sid) continue
    if (ev && row.ev !== ev) continue
    out.push(line)
  }

  res.writeHead(200, {
    'Content-Type': 'application/x-ndjson; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Total-Matched': String(out.length),
  }).end(out.slice(-limit).join('\n') + (out.length ? '\n' : ''))
}

const server = http.createServer((req, res) => {
  const reqUrl = new URL(req.url ?? '/', `http://${req.headers.host}`)
  process.stderr.write(`[req] ${req.method} ${reqUrl.pathname}\n`)

  res.setHeader('Access-Control-Allow-Origin', '*')
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS')
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, Accept')

  if (req.method === 'OPTIONS') {
    res.writeHead(204).end()
    return
  }

  if (reqUrl.pathname === '/health') {
    res.writeHead(200, { 'Content-Type': 'text/plain' }).end('ok')
    return
  }

  // Which provider IP is in use and what the last checks found — Settings shows it.
  if (reqUrl.pathname === '/provider-status') {
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
      .end(JSON.stringify(provider.status()))
    return
  }

  if (reqUrl.pathname === '/transcode') {
    handleTranscode(req, reqUrl, res)
    return
  }

  // Whether a newer film took this playback's provider connection (see displacedSids).
  if (reqUrl.pathname === '/displaced') {
    const sid = reqUrl.searchParams.get('sid') || ''
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
      .end(JSON.stringify({ displaced: displacedSids.has(sid) }))
    return
  }

  if (reqUrl.pathname === '/probe') {
    handleProbe(reqUrl, res)
    return
  }

  if (reqUrl.pathname === '/keyframe') {
    handleKeyframe(reqUrl, res)
    return
  }

  if (reqUrl.pathname === '/subtitle') {
    handleSubtitle(reqUrl, res)
    return
  }

  if (reqUrl.pathname === '/epg') {
    handleEpg(reqUrl, res)
    return
  }

  if (reqUrl.pathname === '/tmdb') {
    if (req.method === 'GET') {
      handleTmdbGet(reqUrl, res)
    } else if (req.method === 'POST') {
      handleTmdbPost(req, res)
    } else {
      res.writeHead(405).end('Method not allowed')
    }
    return
  }

  if (reqUrl.pathname === '/hls-start') {
    handleHlsStart(reqUrl, res)
    return
  }

  if (reqUrl.pathname.startsWith('/hls-file/')) {
    handleHlsFile(reqUrl.pathname, res)
    return
  }

  if (reqUrl.pathname === '/clientlog') {
    if (req.method === 'POST') { handleClientLogPost(req, res); return }
    if (req.method === 'GET')  { handleClientLogGet(reqUrl, req, res); return }
    res.writeHead(405).end('Method not allowed')
    return
  }

  res.writeHead(404).end('Not found')
})

server.listen(PORT, () => {
  console.log(`[transcode-proxy] listening on :${PORT}`)
  console.log(`[transcode-proxy] allowed hosts: ${ALLOWED_HOSTS.join(', ')}`)
  console.log(`[transcode-proxy] ffmpeg: ${FFMPEG_PATH}`)
  console.log(`[transcode-proxy] ffprobe: ${FFPROBE_PATH}`)
  console.log(`[transcode-proxy] provider fail-over: ${process.env.CF_DNS_TOKEN ? 'on' : 'on, but DNS is not moved (no CF_DNS_TOKEN)'}`)
  provider.start()
})
