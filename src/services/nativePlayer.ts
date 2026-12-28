// The kiosk's native player: mpv beside the page, on the kiosk that has it.
//
// The basement kiosk runs a small service next to Chromium (`hemma/bio/kiosk/
// spelare.mjs`) that starts mpv in the same Wayland session, on top of the page. This
// is the page's side of it: start a film, send a command, ask how it is going. The
// page decides everything (what plays, from where, which track, what comes next) and
// the service only does it, so all the rules stay in this repo with the other players.
//
// It is reached on 127.0.0.1, from the kiosk's own Chromium only: an https page may
// fetch from the machine it runs on, and the kiosk's policy lets this site do it
// without the Local Network Access question. The living room TV has no such service,
// and neither has a laptop that opens `?kiosk=`; there the answer is "not here" and
// the players in the page are used, as before 2026-12-29.

const BASE = ((import.meta.env.VITE_NATIVE_PLAYER_URL as string | undefined) ?? 'http://127.0.0.1:8970').replace(/\/+$/, '')
/** The protocol this page speaks. A service that answers another number is left alone. */
const PROTOCOL = 1

export interface NativeTrack {
  /** mpv's own number for the track, from 1, counted per kind. */
  id: number
  lang: string | null
  title: string | null
  codec: string | null
  /** Audio only. */
  channels?: number | null
  default: boolean
  forced: boolean
  /** A file of its own (a subtitle beside the film), not a stream inside it. */
  external: boolean
}

export interface NativeSession {
  /** The playback id the film was started with. */
  id: string
  /** `ended`: mpv reached the end of what it was given. `failed`: it stopped for another reason. */
  phase: 'starting' | 'playing' | 'ended' | 'failed'
  /** Why it is over: `eof`, `error`, `quit`, `spawn`. */
  reason: string | null
  error: string | null
  live: boolean
  /** Seconds into the file. Kept after the end, as the last place the film was. */
  position: number | null
  duration: number | null
  paused: boolean
  /** Waiting for data in the middle of the film. */
  buffering: boolean
  seeking: boolean
  /** The first picture has been shown. */
  started: boolean
  audio: NativeTrack[]
  subs: NativeTrack[]
  aid: number | null
  sid: number | null
}

export interface NativePlay {
  /** The playback id: what later commands name, and the `sid` the proxy knows the film by. */
  id: string
  url: string
  /** `proxy`: the provider's address, fetched through the transcode proxy's /raw. `direct`: as it is (Jellyfin). */
  via: 'proxy' | 'direct'
  start?: number
  /** Start still, on the first frame. */
  paused?: boolean
  live?: boolean
  /** Language codes for the audio track to start with, best first. */
  alang?: string[]
  /**
   * The same for the subtitle to start with. None: no subtitle. Chosen before the film
   * opens because a switch afterwards makes mpv read the stream again from further
   * back, and the provider sends at 1.6 times the film's pace: five seconds of
   * standing still at the start of every film (2026-12-29).
   */
  slang?: string[]
  subFontSize?: number
  title?: string
  /** Subtitle files beside the film. */
  subs?: { url: string; title?: string; lang?: string }[]
}

export type NativeCommand =
  | { cmd: 'pause' | 'resume' }
  | { cmd: 'seek'; value: number }
  | { cmd: 'audio'; value: number }
  /** -1: off. */
  | { cmd: 'subtitle'; value: number }
  /** A line on the screen, drawn by mpv over the film. Empty text takes it away. */
  | { cmd: 'osd'; value: { text: string; ms: number } }

async function post(path: string, body: unknown, timeoutMs: number): Promise<boolean> {
  try {
    const res = await fetch(BASE + path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    })
    // Read or cancelled, never left (lib/fireAndForget.ts).
    res.body?.cancel().catch(() => {})
    return res.ok
  } catch {
    return false
  }
}

/** What the service says. `undefined`: no answer, or not a service this page can speak to. */
export async function nativeState(timeoutMs = 2000): Promise<NativeSession | null | undefined> {
  try {
    const res = await fetch(`${BASE}/state`, { cache: 'no-store', signal: AbortSignal.timeout(timeoutMs) })
    if (!res.ok) {
      res.body?.cancel().catch(() => {})
      return undefined
    }
    const data = (await res.json()) as { v?: number; session?: NativeSession | null }
    return data.v === PROTOCOL ? data.session ?? null : undefined
  } catch {
    return undefined
  }
}

/** Whether this kiosk has the native player. Asked before every film, so a service that comes or goes is followed. */
export async function nativePlayerAvailable(): Promise<boolean> {
  return (await nativeState(1500)) !== undefined
}

/** Starts a film, in place of whatever was on. Waits until the old film is gone and mpv has been started. */
export function nativePlay(play: NativePlay): Promise<boolean> {
  return post('/play', play, 8000)
}

export function nativeCommand(id: string, command: NativeCommand): Promise<boolean> {
  return post('/command', { id, ...command }, 3000)
}

/** Stops the film `id`, if that is still what is on. */
export function nativeStop(id: string): Promise<boolean> {
  return post('/stop', { id }, 5000)
}
