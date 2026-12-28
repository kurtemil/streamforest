import { trace, traceError } from './diagnostics'
import { fireAndForget } from './fireAndForget'

// Audio codecs Chrome can't play in MP4/MKV natively — must be re-encoded.
const UNSUPPORTED_AUDIO_CODECS = new Set([
  'ac3', 'eac3', 'dts', 'truehd', 'mlp', 'dtshd',
])

// Video codecs the browser can stream-copy through an MP4 container. Anything
// outside this set forces a full re-encode (mode=transcode).
const COPY_SAFE_VIDEO_CODECS = new Set([
  'h264', 'hevc', 'h265', 'av1', 'vp9',
])

export interface AudioStream {
  index: number
  codec: string | null
  channels: number | null
  lang: string | null
  title: string | null
}

export interface SubtitleStream {
  index: number
  codec: string | null
  lang: string | null
  title: string | null
}

export interface MediaInfo {
  duration: number | null
  startTime: number  // format-level PTS start offset in seconds; 0 for files that begin at PTS 0
  audioCodec: string | null
  videoCodec: string | null
  audioStreams: AudioStream[]
  subtitleStreams: SubtitleStream[]
}

function proxyBase(): string | null {
  const base = import.meta.env.VITE_TRANSCODE_PROXY_URL as string | undefined
  if (!base) return null
  return base.replace(/\/+$/, '')
}

// The id of the film being played, sent as `sid` with every stream request for it.
// The provider allows one connection and the proxy gives it to the newest film; by
// the id it knows which playback lost it, so a player can tell a takeover from a
// dropped connection (`wasDisplaced`). Seeks and audio switches keep the id.
let playbackId = ''

export function newPlaybackId(): string {
  playbackId = Math.random().toString(36).slice(2, 12)
  return playbackId
}

/** Whether another film has taken this playback's provider connection. */
export async function wasDisplaced(): Promise<boolean> {
  const base = proxyBase()
  if (!base || !playbackId) return false
  try {
    const res = await fetch(`${base}/displaced?${new URLSearchParams({ sid: playbackId }).toString()}`, { cache: 'no-store' })
    if (!res.ok) {
      await res.body?.cancel()
      return false
    }
    const data = (await res.json()) as { displaced?: boolean }
    return data.displaced === true
  } catch {
    return false
  }
}

export interface ProviderStatus {
  active: string | null
  ips: string[]
  checks: Record<string, { ok: boolean; at: number; ms: number }>
  lastSwitch: { from: string | null; to: string; at: number; dns: boolean } | null
  dnsConfigured: boolean
}

/** Which provider IP the home server uses, and what its last checks found. */
export async function getProviderStatus(): Promise<ProviderStatus | null> {
  const base = proxyBase()
  if (!base) return null
  try {
    const res = await fetch(`${base}/provider-status`, { cache: 'no-store', signal: AbortSignal.timeout(8000) })
    return res.ok ? ((await res.json()) as ProviderStatus) : null
  } catch {
    return null
  }
}

export function isTranscodeProxyConfigured(): boolean {
  return proxyBase() !== null
}

export type ProxyMode = 'copy' | 'transcode'

export interface TranscodeOptions {
  startSeconds?: number
  audioIndex?: number | null
  mode?: ProxyMode
  subtitleIndices?: number[]
  vstart?: number
}

export function transcodeUrl(url: string, opts: TranscodeOptions = {}): string {
  const base = proxyBase()
  if (!base) return url
  const params = new URLSearchParams({ url })
  if (opts.startSeconds && opts.startSeconds > 0) {
    params.set('start', String(Math.floor(opts.startSeconds)))
  }
  if (opts.audioIndex != null) {
    params.set('audio', String(opts.audioIndex))
  }
  if (opts.mode === 'copy') {
    params.set('mode', 'copy')
  }
  if (opts.subtitleIndices && opts.subtitleIndices.length > 0) {
    params.set('subs', opts.subtitleIndices.join(','))
  }
  if (opts.vstart && opts.vstart > 0.01) {
    params.set('vstart', String(opts.vstart))
  }
  if (playbackId) params.set('sid', playbackId)
  return `${base}/transcode?${params.toString()}`
}

// Live MPEG-TS sources (Xtream Codes channels) get a stream-copy remux to
// fragmented MP4. No -ss (live), default to copy (cheap); transcode only if
// the upstream codecs aren't browser-compatible (AC3 audio, etc.).
export function liveStreamUrl(url: string, mode: ProxyMode = 'copy'): string | null {
  const base = proxyBase()
  if (!base) return null
  const params = new URLSearchParams({ url, live: '1' })
  if (mode === 'copy') params.set('mode', 'copy')
  if (playbackId) params.set('sid', playbackId)
  return `${base}/transcode?${params.toString()}`
}

// Pick proxy mode from probe info: copy when the upstream codecs are
// browser-compatible (cheap remux, no re-encode), transcode otherwise.
export function pickProxyMode(info: MediaInfo | null): ProxyMode {
  if (!info) return 'transcode'
  const audio = info.audioCodec?.toLowerCase()
  const video = info.videoCodec?.toLowerCase()
  if (audio && UNSUPPORTED_AUDIO_CODECS.has(audio)) return 'transcode'
  if (video && !COPY_SAFE_VIDEO_CODECS.has(video)) return 'transcode'
  return 'copy'
}

export function subtitleVttUrl(url: string, index: number, vstart = 0, start = 0): string | null {
  const base = proxyBase()
  if (!base) return null
  const params = new URLSearchParams({ url, index: String(index) })
  if (vstart > 0) params.set('vstart', String(vstart))
  if (start > 0) params.set('start', String(Math.floor(start)))
  return `${base}/subtitle?${params.toString()}`
}

export async function getKeyframeTime(url: string, start: number): Promise<number> {
  const base = proxyBase()
  if (!base || start <= 0) return start
  try {
    const res = await fetch(
      `${base}/keyframe?${new URLSearchParams({ url, start: String(Math.floor(start)) }).toString()}`,
    )
    if (!res.ok) return start
    const data = (await res.json()) as { keyframe?: number }
    return typeof data.keyframe === 'number' && isFinite(data.keyframe) ? data.keyframe : start
  } catch {
    return start
  }
}

export function epgProxyUrl(url: string, force = false): string | null {
  const base = proxyBase()
  if (!base) return null
  const params = new URLSearchParams({ url })
  if (force) params.set('force', '1')
  return `${base}/epg?${params.toString()}`
}

export async function tmdbCacheGet(id: string): Promise<unknown> {
  const base = proxyBase()
  if (!base) return null
  try {
    const res = await fetch(`${base}/tmdb?${new URLSearchParams({ id }).toString()}`)
    if (!res.ok) return null
    return res.json()
  } catch {
    return null
  }
}

export function tmdbCachePut(meta: object): void {
  const base = proxyBase()
  if (!base) return
  fireAndForget(`${base}/tmdb`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(meta),
  })
}

let _lastHlsError = ''
export function getLastHlsError(): string { return _lastHlsError }

// Start a server-side HLS session for iOS native playback.
// The server runs ffmpeg → HLS segments in /tmp; returns playlist URL once ready.
// Retries once on network-level errors (Cloudflare Tunnel blips, brief Wi-Fi drops).
export async function startHlsSession(
  url: string,
  opts: {
    live?: boolean; mode?: ProxyMode; audioIndex?: number | null
    startSeconds?: number
    /** Source video codec from the probe — lets the server tag HEVC as hvc1. */
    videoCodec?: string | null
    /**
     * Source audio codec from the probe. AAC is copied straight through in copy
     * mode rather than re-encoded — see the comment on the server side. Leaving
     * it out is safe and means "re-encode", which is what the server did before.
     */
    audioCodec?: string | null
  } = {},
): Promise<string | null> {
  const base = proxyBase()
  if (!base) return null
  _lastHlsError = ''

  const params = new URLSearchParams({ url })
  if (opts.live) params.set('live', '1')
  if (opts.mode === 'transcode') params.set('mode', 'transcode')
  if (opts.audioIndex != null) params.set('audio', String(opts.audioIndex))
  if (opts.startSeconds && opts.startSeconds > 0) params.set('start', String(Math.floor(opts.startSeconds)))
  if (opts.videoCodec) params.set('vcodec', opts.videoCodec)
  if (opts.audioCodec) params.set('acodec', opts.audioCodec)
  if (playbackId) params.set('sid', playbackId)

  // Wall-clock here is the number that matters: it is the gap between the user's
  // tap and anything appearing, and the reason play() lands outside the gesture.
  const startedAt = Date.now()
  trace('hls-start', { live: !!opts.live, mode: opts.mode, audio: opts.audioIndex, start: opts.startSeconds ?? 0, acodec: opts.audioCodec ?? null })

  for (let attempt = 0; attempt < 2; attempt++) {
    if (attempt > 0) await new Promise<void>(r => setTimeout(r, 1500))
    try {
      const ctrl = new AbortController()
      const timer = setTimeout(() => ctrl.abort(), 25000)
      try {
        const res = await fetch(`${base}/hls-start?${params}`, { signal: ctrl.signal })
        if (!res.ok) {
          const body = await res.text().catch(() => '')
          _lastHlsError = `HTTP ${res.status}${body ? ': ' + body.slice(0, 150) : ''}`
          traceError('hls-failed', { ms: Date.now() - startedAt, status: res.status, body: body.slice(0, 200) })
          return null
        }
        // Server sends 200 immediately with keepalive whitespace, then ends with JSON.
        const text = await res.text().catch(() => '')
        let data: { hash?: string; error?: string }
        try {
          data = JSON.parse(text.trim())
        } catch {
          _lastHlsError = 'bad JSON from server'
          traceError('hls-failed', { ms: Date.now() - startedAt, reason: 'bad-json' })
          return null
        }
        if (!data.hash) {
          _lastHlsError = data.error || 'no hash in response'
          traceError('hls-failed', { ms: Date.now() - startedAt, error: _lastHlsError })
          return null
        }
        trace('hls-ready', { ms: Date.now() - startedAt, hash: data.hash, attempt })
        return `${base}/hls-file/${data.hash}/playlist.m3u8`
      } finally {
        clearTimeout(timer)
      }
    } catch (e) {
      const isAbort = (e as Error).name === 'AbortError'
      _lastHlsError = isAbort ? 'client timeout (25s)' : String(e)
      if (isAbort || attempt === 1) {
        traceError('hls-failed', { ms: Date.now() - startedAt, err: _lastHlsError, attempt })
        return null
      }
      trace('hls-retry', { ms: Date.now() - startedAt, err: String(e) })
    }
  }
  return null
}

// Kept as the name the player already calls; the batching, session id and
// per-playback timing now come from lib/diagnostics.
export function logDiagnostic(message: string, data: Record<string, unknown> = {}): void {
  trace(message, data)
}

export async function probeMedia(url: string, signal?: AbortSignal): Promise<MediaInfo | null> {
  const base = proxyBase()
  if (!base) return null
  // Every playback waits on this before a single frame is fetched, so its cost
  // is part of the time-to-first-frame budget and has to be measured separately.
  const startedAt = Date.now()
  trace('probe-start', {})
  try {
    const res = await fetch(`${base}/probe?${new URLSearchParams({ url }).toString()}`, { signal })
    if (!res.ok) {
      const detail = await res.text().catch(() => '')
      console.warn(`[probeMedia] proxy ${res.status}${detail ? `: ${detail.slice(0, 200)}` : ''}`)
      traceError('probe-failed', { ms: Date.now() - startedAt, status: res.status, detail: detail.slice(0, 200) })
      return null
    }
    const data = (await res.json()) as Partial<MediaInfo>
    trace('probe-done', {
      ms: Date.now() - startedAt,
      duration: data.duration ?? null,
      video: data.videoCodec ?? null,
      audio: data.audioCodec ?? null,
      audioStreams: Array.isArray(data.audioStreams) ? data.audioStreams.length : 0,
      subStreams: Array.isArray(data.subtitleStreams) ? data.subtitleStreams.length : 0,
    })
    return {
      duration: typeof data.duration === 'number' && isFinite(data.duration) ? data.duration : null,
      startTime: typeof data.startTime === 'number' && isFinite(data.startTime) ? data.startTime : 0,
      audioCodec: typeof data.audioCodec === 'string' ? data.audioCodec : null,
      videoCodec: typeof data.videoCodec === 'string' ? data.videoCodec : null,
      audioStreams: Array.isArray(data.audioStreams) ? data.audioStreams : [],
      subtitleStreams: Array.isArray(data.subtitleStreams) ? data.subtitleStreams : [],
    }
  } catch (err) {
    if ((err as { name?: string }).name === 'AbortError') return null
    console.warn('[probeMedia] failed:', err)
    traceError('probe-failed', { ms: Date.now() - startedAt, err: String(err) })
    return null
  }
}

export function audioStreamLabel(s: AudioStream): string {
  // The language goes first even when there is a title. A title such as "Surround"
  // says nothing about it, and Coco on Bion listed five tracks as "Surround · 5.1
  // AC3" and nothing else (2026-10-24). `und` is ffmpeg's word for no language.
  const lang = s.lang && s.lang.toLowerCase() !== 'und' ? s.lang.toUpperCase() : null
  const head = s.title
    ? (lang && !s.title.toUpperCase().includes(lang) ? `${lang} · ${s.title}` : s.title)
    : lang ?? `Audio ${s.index}`
  const meta: string[] = []
  if (s.channels === 6) meta.push('5.1')
  else if (s.channels === 8) meta.push('7.1')
  else if (s.channels === 2) meta.push('Stereo')
  else if (s.channels) meta.push(`${s.channels}ch`)
  if (s.codec) meta.push(s.codec.toUpperCase())
  return meta.length > 0 ? `${head} · ${meta.join(' ')}` : head
}

/** Every track's label, with the ones that would still read the same numbered 1, 2, 3. */
export function audioStreamLabels(streams: AudioStream[]): string[] {
  const labels = streams.map(audioStreamLabel)
  return labels.map((label, i) => labels.indexOf(label) === labels.lastIndexOf(label)
    ? label
    : `${label} (${labels.slice(0, i + 1).filter((l) => l === label).length})`)
}

export function subtitleStreamLabel(s: SubtitleStream): string {
  if (s.title) return s.title
  if (s.lang) return s.lang.toUpperCase()
  return `Subtitle ${s.index}`
}
