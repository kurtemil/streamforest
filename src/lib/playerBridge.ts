// The kiosk's hold on whichever player is open: HomePlayer (the home library),
// VideoPlayer (IPTV), or NativePlayer (mpv beside the page, on the kiosk that has it).
// The player registers itself here, and the kiosk pauses, seeks, closes and reads the
// position through it. All of them count in film time — across the parts of a split
// film, and past the offset a transcoded stream starts at — so the phone never has to
// know which one is playing.

export interface PlayerBridge {
  /**
   * Whoever registered: the `<video>` for the two players in the page, the playback
   * itself for mpv. Only compared, so that a player takes down its own bridge and
   * never the next one's.
   */
  owner: object
  paused: () => boolean
  /** Something of the film has been shown. Paused before that is a film that has not started yet. */
  started: () => boolean
  /** There is picture to show right now: not waiting for data. */
  ready: () => boolean
  ended: () => boolean
  pause: () => void
  play: () => void
  /** Seconds into the whole film. */
  position: () => number
  /** The whole film. 0 when unknown, and for live TV. */
  duration: () => number
  /** To a point in film time, the way the player's own scrubber would. */
  seek: (to: number) => void
  /** Ends playback the way the player's close button does, position saved. */
  close: () => void
  live: boolean
  /** Set by the player when it could not open what it was given. */
  failed?: boolean
  /** The tracks the player's own menus offer, and which are on. */
  tracks?: () => BridgeTracks
  /** The way the player's audio menu would. */
  selectAudio?: (id: number) => void
  /** The way the player's subtitle menu would; -1 is off. */
  selectSubtitle?: (id: number) => void
}

export interface BridgeTracks {
  audio: { id: number; name: string }[]
  audioActive: number
  subtitles: { id: number; name: string }[]
  /** -1: off. */
  subtitleActive: number
}

/** The transport half of a bridge for a player that is a `<video>`. */
export function videoTransport(video: HTMLVideoElement): Pick<PlayerBridge, 'owner' | 'paused' | 'started' | 'ready' | 'ended' | 'pause' | 'play'> {
  return {
    owner: video,
    paused: () => video.paused,
    started: () => video.currentTime > 0,
    ready: () => video.readyState >= 3,
    ended: () => video.ended,
    pause: () => video.pause(),
    play: () => { void video.play().catch(() => {}) },
  }
}

let current: PlayerBridge | null = null

export function setPlayerBridge(bridge: PlayerBridge): void {
  current = bridge
}

/** Only the player that registered may take its bridge down: the next one may already be up. */
export function clearPlayerBridge(owner: object): void {
  if (current?.owner === owner) current = null
}

export function getPlayerBridge(): PlayerBridge | null {
  return current
}

export function markPlayerFailed(owner: object): void {
  if (current?.owner === owner) current = { ...current, failed: true }
}

/** Where a relative seek lands. Never before the start or past the end. */
export function seekTarget(position: number, by: number, duration: number): number {
  const end = Number.isFinite(duration) && duration > 0 ? duration - 1 : Infinity
  return Math.max(0, Math.min(end, position + by))
}
