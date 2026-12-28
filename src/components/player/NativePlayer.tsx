import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { usePlayerStore } from '@/stores/playerStore'
import { usePlaylistStore } from '@/stores/playlistStore'
import { useHomeLibraryStore } from '@/stores/homeLibraryStore'
import { useProfileStore } from '@/stores/profileStore'
import { usePlaybackPrefsStore } from '@/stores/playbackPrefsStore'
import { channelTitle } from '@/stores/bionStore'
import { saveProgress, getProgress, clearProgress } from '@/services/db'
import { pushProgress, deleteRemoteProgress } from '@/services/sync'
import {
  getPlaybackSource, locatePart, reportPlayback,
  type HomePart, type HomeSubtitle, type PlaybackSource,
} from '@/services/jellyfin'
import {
  nativeCommand, nativePlay, nativeState, nativeStop,
  type NativeCommand, type NativePlay, type NativeSession, type NativeTrack,
} from '@/services/nativePlayer'
import { clearPlayerBridge, markPlayerFailed, setPlayerBridge, type BridgeTracks } from '@/lib/playerBridge'
import { isHeld } from '@/lib/kioskHold'
import { newPlaybackId, wasDisplaced } from '@/lib/transcode'
import { trace, traceError, tracePlaybackStart, tracePlaybackEnd } from '@/lib/diagnostics'
import { isPlaybackAtEnd } from '@/lib/progress'
import { langCodes } from '@/lib/lang'
import { normalizeShowKey } from '@/lib/utils'
import { pickHomeSubtitle, samePick, subtitleLabel, SUBTITLES_OFF } from '@/lib/homeSubtitles'
import {
  asHomeSubtitles, NATIVE_SUB_FONT_SIZE, nativeAudioNames, nativeReady, nativeSubtitleNames, pickNativeTrack,
} from '@/lib/nativeTracks'
import { currentLocale, t, useT } from '@/lib/i18n'
import type { Channel } from '@/types'

/** How often mpv is asked how it is going. It stands on the same machine, so this is cheap. */
const POLL_MS = 500
/** This many polls without an answer, and the service is counted as gone. */
const MAX_MISSES = 8
const SAVE_INTERVAL_MS = 5000
const REMOTE_PUSH_INTERVAL_MS = 30_000
const REPORT_EVERY_MS = 10_000
/** How close to the end mpv's own end has to be to count as the end of the film. */
const END_TOLERANCE_S = 45
/** A film that stands still this long in the middle is started again from where it stands. */
const STALL_RESTART_MS = 30_000
/** A film that has shown nothing this long after it was asked for is asked for again. */
const OPEN_TIMEOUT_MS = 45_000
/** Tries at one place in a film before it is given up. */
const MAX_RETRIES = 3
const NEXT_EPISODE_S = 10
/** How long a line stays on the screen when nothing takes it away: longer than any pause. */
const OSD_STAYS_MS = 6 * 60 * 60_000

interface Next { label: string; seconds: number }
interface Ui {
  setError: (message: string | null) => void
  setNext: (next: Next | null) => void
}

/** One film in mpv, followed until it is over. */
interface Watch {
  /** The last answer about this film. Null until the first. */
  last: NativeSession | null
  send: (command: NativeCommand) => void
  /** Stops following it; `stop` also stops mpv. */
  close: (stop: boolean) => void
}

/**
 * Starts `play` in mpv and asks how it goes twice a second. `over` comes once, when
 * mpv has stopped for whatever reason; `lost` when the service did not take the film
 * (`accepted` false) or stopped answering in the middle of it.
 */
function watchNative(play: NativePlay, on: {
  state: (s: NativeSession) => void
  over: (s: NativeSession) => void
  lost: (accepted: boolean) => void
}): Watch {
  let closed = false
  let timer = 0
  let misses = 0
  const stopAsking = () => { closed = true; window.clearInterval(timer) }
  const watch: Watch = {
    last: null,
    send: (command) => { void nativeCommand(play.id, command) },
    close: (stop) => {
      stopAsking()
      if (stop) void nativeStop(play.id)
    },
  }
  void nativePlay(play).then((ok) => {
    if (closed) return
    if (!ok) { stopAsking(); on.lost(false); return }
    timer = window.setInterval(async () => {
      const s = await nativeState()
      if (closed) return
      if (s === undefined) {
        if (++misses >= MAX_MISSES) { stopAsking(); on.lost(true) }
        return
      }
      misses = 0
      if (!s || s.id !== play.id) {
        // Another film is on, or the service started again: this one is gone.
        stopAsking()
        const last = watch.last
        on.over({
          id: play.id, live: false, position: last?.position ?? null, duration: last?.duration ?? null,
          paused: false, buffering: false, seeking: false, started: last?.started ?? false,
          audio: [], subs: [], aid: null, sid: null, phase: 'failed', reason: 'gone', error: null,
        })
        return
      }
      watch.last = s
      on.state(s)
      if (s.phase === 'ended' || s.phase === 'failed') { stopAsking(); on.over(s) }
    }, POLL_MS)
  })
  return watch
}

/** What mpv writes over the picture: why it stands still, when it does. */
function osdText(s: NativeSession, title: string, bufferingFor: number): string {
  if (s.phase !== 'playing' || !s.started) return ''
  if (s.paused) return isHeld() ? t('bion.waiting') : `${t('bion.pausedLabel')} · ${title}`
  return s.buffering && bufferingFor > 1500 ? t('player.buffering') : ''
}

/**
 * The parts every film in mpv shares: the wanted pause is kept (a command sent while
 * mpv was starting may not have arrived, and a hold must hold), and the line on the
 * screen follows the state.
 */
function createKeeper(title: string) {
  let pauseSentAt = 0
  let shown = ''
  let bufferingSince = 0
  return {
    /** A new mpv knows nothing of what the old one showed. */
    reset() { shown = ''; pauseSentAt = 0; bufferingSince = 0 },
    /** After a seek mpv shows its own bar; the line is written again on top of it. */
    forgetOsd() { shown = '' },
    keep(watch: Watch, s: NativeSession, wantPaused: boolean) {
      if (s.phase !== 'playing' && s.phase !== 'starting') return
      const now = Date.now()
      if (s.paused !== wantPaused && now - pauseSentAt > 1500) {
        pauseSentAt = now
        watch.send({ cmd: wantPaused ? 'pause' : 'resume' })
      }
      bufferingSince = s.buffering ? bufferingSince || now : 0
      const text = osdText(s, title, bufferingSince ? now - bufferingSince : 0)
      if (text !== shown) {
        shown = text
        watch.send({ cmd: 'osd', value: { text, ms: text ? OSD_STAYS_MS : 1 } })
      }
    },
  }
}

/** The episode after this one, as the page's own player finds it: in the channels in memory. */
function nextEpisodeOf(channel: Channel): Channel | null {
  if (channel.type !== 'series') return null
  const show = normalizeShowKey(channel.showName ?? channel.name)
  const episodes = usePlaylistStore.getState().channels
    .filter((c) => c.type === 'series' && normalizeShowKey(c.showName ?? c.name) === show)
    .sort((a, b) => (a.season ?? 0) - (b.season ?? 0) || (a.episode ?? 0) - (b.episode ?? 0))
  const at = episodes.findIndex((c) => c.id === channel.id)
  return at !== -1 && at < episodes.length - 1 ? episodes[at + 1] : null
}

function episodeLabel(c: Channel): string {
  const s = c.season !== undefined ? `S${String(c.season).padStart(2, '0')}` : ''
  const e = c.episode !== undefined ? `E${String(c.episode).padStart(2, '0')}` : ''
  return `${s}${e}${c.episodeTitle ? `${s || e ? ' · ' : ''}${c.episodeTitle}` : ''}` || channelTitle(c)
}

/**
 * IPTV in mpv: films and episodes. What VideoPlayer does through the transcode proxy,
 * without the proxy's ffmpeg: mpv reads the provider's file itself (through /raw, so
 * the proxy still owns the one connection), which leaves this with what is the app's
 * own: where the profile left the film, its languages, the next episode, and what to
 * do when the stream is lost.
 *
 * Live channels are not played here. Nobody has tried one in mpv, and the kiosk gives
 * them to VideoPlayer; one that comes anyway is handed back.
 */
function useNativeIptv(ui: Ui, onUnavailable: () => void): boolean {
  const current = usePlayerStore((s) => s.current)

  useEffect(() => {
    if (!current) return
    if (current.type === 'live') { onUnavailable(); return }
    const channel = current
    const profileId = useProfileStore.getState().activeProfileId
    // One memory per show, not per episode, as in VideoPlayer.
    const titleKey = channel.type === 'series' ? normalizeShowKey(channel.showName ?? channel.name) : channel.id
    const title = channelTitle(channel)
    const owner = {}
    // Kept through every retry: it is how the proxy knows this playback from the one that took over.
    const id = newPlaybackId()
    const openedAt = Date.now()
    const keeper = createKeeper(title)
    let disposed = false
    let watch: Watch | null = null
    let position = 0
    let duration = 0
    let wantPaused = isHeld()
    let ended = false
    let sawFrame = false
    /** Whether this mpv has been given its tracks: it starts with none chosen. */
    let tracksGiven = false
    /** What somebody chose from the phone, kept when mpv is started again. Undefined: nothing yet. */
    let audioChoice: number | undefined
    let subtitleChoice: number | undefined
    /** The film's subtitle tracks, kept after mpv is gone: a choice is a number in them. */
    let lastSubs: NativeTrack[] = []
    let retries = { at: -1, n: 0 }
    let seenPosition = -1
    let movedAt = Date.now()
    let lastPush = 0
    let countdown = 0

    ui.setError(null)
    ui.setNext(null)
    tracePlaybackStart({
      type: channel.type, id: channel.id, isIos: false, engine: 'mpv',
      show: channel.type === 'series' ? channel.showName ?? channel.name : undefined,
    })

    const stopCountdown = () => { window.clearInterval(countdown); countdown = 0; ui.setNext(null) }

    const fail = (message: string, why: string) => {
      if (disposed) return
      traceError('native-failed', { why, at: Math.round(position) })
      watch?.close(true)
      ui.setError(message)
      markPlayerFailed(owner)
    }

    const begin = (at: number) => {
      const prefs = usePlaybackPrefsStore.getState()
      const remembered = prefs.getTitlePrefs(profileId, titleKey)
      const audio = remembered.audioLang || prefs.getPrefs(profileId).preferredAudioLang
      // What was chosen from the phone in this film goes with it when mpv is started again.
      const chosenSub = subtitleChoice === undefined ? undefined : lastSubs.find((x) => x.id === subtitleChoice)?.lang ?? ''
      const subtitle = chosenSub ?? (remembered.subtitleLang || prefs.getPrefs(profileId).preferredSubtitleLang)
      watch?.close(false)
      keeper.reset()
      tracksGiven = false
      seenPosition = -1
      movedAt = Date.now()
      position = at
      trace('native-start', { at: Math.round(at), paused: wantPaused })
      watch = watchNative({
        id, url: channel.url, via: 'proxy', start: at, paused: wantPaused,
        // The language is given to mpv before the film opens, so it never starts in
        // the file's first language and changes: Gabby's Dollhouse in Danish, 2026-10-23.
        alang: langCodes(audio),
        slang: langCodes(subtitle),
        subFontSize: NATIVE_SUB_FONT_SIZE[prefs.getPrefs(profileId).subtitleSize],
        title,
      }, {
        state: onState,
        over: onOver,
        lost: (accepted) => {
          if (disposed) return
          // Nothing shown and the service did not take it: the page's own player can.
          if (!accepted && !sawFrame) { trace('native-unavailable', {}); onUnavailable(); return }
          fail(t('player.errLostConnection'), 'service-lost')
        },
      })
    }

    /**
     * mpv starts with the tracks its `--alang` and `--slang` found, which is nearly
     * always the right ones. The rest is decided here: a language that is only in a
     * track's title, a full track before a forced one, a track chosen from the phone.
     */
    const giveTracks = (s: NativeSession) => {
      lastSubs = s.subs
      const prefs = usePlaybackPrefsStore.getState()
      const title = prefs.getTitlePrefs(profileId, titleKey)
      const profile = prefs.getPrefs(profileId)
      if (subtitleChoice === undefined) {
        subtitleChoice = pickNativeTrack(s.subs, title.subtitleLang || profile.preferredSubtitleLang)?.id ?? -1
      }
      if (subtitleChoice !== (s.sid ?? -1)) watch?.send({ cmd: 'subtitle', value: subtitleChoice })
      if (audioChoice === undefined) {
        // A language that is only in a track's title ("Svenska") is one mpv's own choice cannot see.
        audioChoice = pickNativeTrack(s.audio, title.audioLang || profile.preferredAudioLang)?.id
      }
      if (audioChoice !== undefined && audioChoice !== s.aid) watch?.send({ cmd: 'audio', value: audioChoice })
    }

    const retry = (at: number, error: string | null) => {
      const n = at > retries.at + 10 ? 0 : retries.n
      if (n >= MAX_RETRIES) { fail(t(sawFrame ? 'player.errLostConnection' : 'home.playFailed'), 'retries'); return }
      retries = { at, n: n + 1 }
      // Unless another film took the connection: the proxy keeps the newest, and this one stops.
      void wasDisplaced().then((displaced) => {
        if (disposed) return
        if (displaced) {
          trace('displaced', { realPosition: Number(at.toFixed(1)) })
          fail(t('player.errDisplaced'), 'displaced')
          return
        }
        trace('native-retry', { at: Math.round(at), tries: n + 1, error })
        window.setTimeout(() => { if (!disposed) begin(at) }, n * 1500)
      })
    }

    const onState = (s: NativeSession) => {
      if (disposed || !watch) return
      if (s.duration) duration = s.duration
      if (s.started && s.position !== null) position = s.position
      if (s.started && !sawFrame) {
        sawFrame = true
        trace('first-frame', { strategy: 'mpv', ms: Date.now() - openedAt, offset: Math.round(position) })
      }
      if (s.started && !tracksGiven) { tracksGiven = true; giveTracks(s) }
      keeper.keep(watch, s, wantPaused)
      // A film that stands still: mpv reconnects by itself, and this is for when that
      // is not enough. Standing still on purpose (paused, held) does not count.
      const now = Date.now()
      if (s.position !== seenPosition || s.paused || wantPaused || s.phase !== 'playing' && s.started) {
        seenPosition = s.position ?? -1
        movedAt = now
      } else if (now - movedAt > (s.started ? STALL_RESTART_MS : OPEN_TIMEOUT_MS)) {
        trace('stall-restart', { realPosition: Number(position.toFixed(1)), started: s.started })
        movedAt = now
        retry(position, 'stood still')
      }
    }

    const onOver = (s: NativeSession) => {
      if (disposed) return
      const at = s.started && s.position !== null ? s.position : position
      const length = s.duration ?? duration
      trace('native-over', { phase: s.phase, reason: s.reason, error: s.error, at: Math.round(at), duration: Math.round(length) })
      // mpv's end is the film's end only when it comes at the end: a stream that was
      // lost for good also ends, in the middle.
      const atEnd = s.phase === 'ended' && (length <= 0 || isPlaybackAtEnd(at, length, END_TOLERANCE_S))
      if (profileId && length > 0 && at > 0) {
        void saveProgress(profileId, channel.id, atEnd ? length : at, length).then((entry) => pushProgress(entry))
      }
      if (!atEnd) { retry(at, s.error); return }
      ended = true
      position = length > 0 ? length : at
      const next = nextEpisodeOf(channel)
      if (!next || !usePlaybackPrefsStore.getState().getPrefs(profileId).autoplayNextEpisode) return
      let seconds = NEXT_EPISODE_S
      ui.setNext({ label: episodeLabel(next), seconds })
      countdown = window.setInterval(() => {
        seconds -= 1
        if (seconds > 0) { ui.setNext({ label: episodeLabel(next), seconds }); return }
        stopCountdown()
        usePlayerStore.getState().play(next)
      }, 1000)
    }

    const close = () => {
      tracePlaybackEnd({ reason: 'user-close', realPosition: Number(position.toFixed(1)), engine: 'mpv' })
      if (profileId && sawFrame && position > 0) {
        void saveProgress(profileId, channel.id, position, duration).then((entry) => pushProgress(entry))
      }
      usePlayerStore.getState().close()
    }

    const tracks = (): BridgeTracks => {
      const s = watch?.last
      return {
        audio: s ? nativeAudioNames(s.audio) : [],
        audioActive: s?.aid ?? -1,
        subtitles: s ? nativeSubtitleNames(s.subs) : [],
        subtitleActive: s?.sid ?? -1,
      }
    }

    setPlayerBridge({
      owner,
      // An ended film is a paused one to the kiosk, as an ended <video> is.
      paused: () => ended || wantPaused,
      started: () => sawFrame,
      ready: () => nativeReady(watch?.last ?? null),
      ended: () => ended,
      pause: () => { wantPaused = true; watch?.send({ cmd: 'pause' }) },
      play: () => { wantPaused = false; watch?.send({ cmd: 'resume' }) },
      position: () => position,
      duration: () => duration,
      seek: (to) => {
        stopCountdown()
        position = to
        movedAt = Date.now()
        // After the end mpv is gone: a seek back is a new start from there.
        if (ended) { ended = false; begin(to); return }
        keeper.forgetOsd()
        watch?.send({ cmd: 'seek', value: to })
      },
      close,
      live: false,
      tracks,
      selectAudio: (track) => {
        audioChoice = track
        watch?.send({ cmd: 'audio', value: track })
        const lang = watch?.last?.audio.find((a) => a.id === track)?.lang
        if (lang) usePlaybackPrefsStore.getState().setTitlePrefs(profileId, titleKey, { audioLang: lang })
      },
      selectSubtitle: (track) => {
        subtitleChoice = track
        watch?.send({ cmd: 'subtitle', value: track })
        const lang = watch?.last?.subs.find((x) => x.id === track)?.lang
        if (lang) usePlaybackPrefsStore.getState().setTitlePrefs(profileId, titleKey, { subtitleLang: lang })
      },
    })

    const saveTimer = window.setInterval(() => {
      if (!profileId || !sawFrame || ended || position <= 0 || watch?.last?.phase !== 'playing') return
      void saveProgress(profileId, channel.id, position, duration).then((entry) => {
        // Local every 5 s, remote every 30, as in VideoPlayer.
        const now = Date.now()
        if (now - lastPush >= REMOTE_PUSH_INTERVAL_MS) { lastPush = now; pushProgress(entry) }
      })
    }, SAVE_INTERVAL_MS)

    void (async () => {
      const saved = profileId ? await getProgress(profileId, channel.id).catch(() => undefined) : undefined
      if (disposed) return
      // A finished film is played again from the start, and is no longer finished.
      if (saved?.completed && profileId) {
        void clearProgress(profileId, channel.id)
        deleteRemoteProgress(profileId, channel.id)
      }
      begin(saved && !saved.completed ? saved.position : 0)
    })()

    return () => {
      disposed = true
      window.clearInterval(saveTimer)
      window.clearInterval(countdown)
      watch?.close(true)
      clearPlayerBridge(owner)
      // Nothing if `close` already said how it ended.
      tracePlaybackEnd({ reason: 'teardown', engine: 'mpv' })
    }
    // `ui` and `onUnavailable` are the same for the component's whole life.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [current])

  return current !== null
}

/** Where a home film is opened: which of its files, and how far into it. A new cursor opens mpv again. */
interface Cursor { part: number; at: number; n: number }

/**
 * The home library in mpv. Jellyfin hands over the file as it lies on the disk, so
 * nothing is transcoded for the kiosk and the file's own tracks are all there: every
 * audio track, and picture subtitles drawn by mpv instead of burnt in by the server.
 * The watch state is still Jellyfin's, reported as HomePlayer reports it.
 */
function useNativeHome(ui: Ui, onUnavailable: () => void): boolean {
  const playing = useHomeLibraryStore((s) => s.playing)
  const sessionToken = useHomeLibraryStore((s) => s.session?.token)
  const [cursor, setCursor] = useState<Cursor | null>(null)
  // The film's choices, carried from file to file. `subtitle` is undefined until the
  // first file has been read and a choice made from what it offers.
  const choices = useRef<{ subtitle?: HomeSubtitle | null; audioLang?: string }>({})

  const parts = useMemo<HomePart[]>(() => (playing
    ? playing.parts ?? [{ id: playing.id, durationSec: playing.durationSec, positionSec: playing.positionSec, played: playing.played, lastPlayedAt: playing.lastPlayedAt }]
    : []), [playing])

  // A new film: open it where this profile left it, here or in Swiftfin.
  useEffect(() => {
    choices.current = {}
    if (!playing) { setCursor(null); return }
    const resume = !playing.played && playing.positionSec > 10 ? playing.positionSec : 0
    const { index, offsetSec } = locatePart(parts, resume)
    setCursor({ part: index, at: offsetSec, n: 0 })
  }, [playing, parts])

  useEffect(() => {
    const session = useHomeLibraryStore.getState().session
    if (!playing || !session || !cursor) return
    const part = parts[cursor.part]
    if (!part) return
    const film = playing
    const profileId = useProfileStore.getState().activeProfileId
    const titleKey = `jf:${film.id}`
    const owner = {}
    const id = newPlaybackId()
    const keeper = createKeeper(film.name)
    // Film time is the parts before this one plus where this file is.
    const offset = parts.slice(0, cursor.part).reduce((sum, p) => sum + p.durationSec, 0)
    const total = parts.reduce((sum, p) => sum + p.durationSec, 0)
    // The first cursor already starts at 0 below ten seconds (the resume rule).
    const startAt = cursor.at > 1 ? cursor.at : 0
    let disposed = false
    let watch: Watch | null = null
    let source: PlaybackSource | null = null
    let position = startAt
    let wantPaused = isHeld()
    let started = false
    let stopped = false
    let over = false
    let wasPaused = wantPaused
    let reportedAt = 0

    ui.setError(null)
    ui.setNext(null)

    const fail = (why: string) => {
      if (disposed) return
      traceError('native-failed', { why, source: 'home' })
      watch?.close(true)
      ui.setError(t('home.playFailed'))
      markPlayerFailed(owner)
    }

    const stop = () => {
      if (!source || !started || stopped) return
      stopped = true
      // Stopped is what makes the server save the position. Read the list again once
      // it has, so the card shows where this left off.
      void reportPlayback(session, source, 'stopped', position).then(() => useHomeLibraryStore.getState().reload())
    }

    const giveTracks = (s: NativeSession) => {
      const prefs = usePlaybackPrefsStore.getState()
      const subs = asHomeSubtitles(s.subs)
      if (choices.current.subtitle === undefined) {
        choices.current.subtitle = pickHomeSubtitle(subs, prefs.getTitlePrefs(profileId, titleKey).subtitleLang, prefs.getPrefs(profileId).preferredSubtitleLang)
      }
      const here = samePick(subs, choices.current.subtitle ?? null)
      if ((here?.index ?? -1) !== (s.sid ?? -1)) watch?.send({ cmd: 'subtitle', value: here?.index ?? -1 })
    }

    const onState = (s: NativeSession) => {
      if (disposed || !watch || !source) return
      if (s.started && s.position !== null) position = s.position
      if (s.started && !started) {
        started = true
        trace('first-frame', { strategy: 'mpv', source: 'home', offset: Math.round(position) })
        void reportPlayback(session, source, 'start', position)
        giveTracks(s)
      }
      keeper.keep(watch, s, wantPaused)
      if (!started || s.phase !== 'playing') return
      const now = Date.now()
      if (s.paused && !wasPaused) void reportPlayback(session, source, 'progress', position, true)
      else if (!s.paused && now - reportedAt >= REPORT_EVERY_MS) { reportedAt = now; void reportPlayback(session, source, 'progress', position) }
      wasPaused = s.paused
    }

    const onOver = (s: NativeSession) => {
      if (disposed) return
      trace('native-over', { source: 'home', phase: s.phase, reason: s.reason, error: s.error, at: Math.round(position) })
      if (s.phase !== 'ended') { stop(); fail(s.reason ?? 'failed'); return }
      over = true
      position = part.durationSec > 0 ? part.durationSec : position
      stop()
      // A split film goes straight on to its next file.
      if (cursor.part < parts.length - 1) setCursor({ part: cursor.part + 1, at: 0, n: cursor.n + 1 })
      // The kiosk goes back to its idle screen; nobody is there to press close.
      else useHomeLibraryStore.getState().close()
    }

    const tracks = (): BridgeTracks => {
      const s = watch?.last
      const locale = currentLocale()
      return {
        audio: s ? nativeAudioNames(s.audio) : [],
        audioActive: s?.aid ?? -1,
        subtitles: s ? asHomeSubtitles(s.subs).map((x) => ({ id: x.index, name: subtitleLabel(x, locale, t('player.track', { number: x.index })) })) : [],
        subtitleActive: s?.sid ?? -1,
      }
    }

    setPlayerBridge({
      owner,
      paused: () => wantPaused,
      started: () => started,
      ready: () => nativeReady(watch?.last ?? null),
      ended: () => over,
      pause: () => { wantPaused = true; watch?.send({ cmd: 'pause' }) },
      play: () => { wantPaused = false; watch?.send({ cmd: 'resume' }) },
      position: () => offset + position,
      duration: () => total,
      seek: (to) => {
        // A point in another file of a split film opens that file there.
        const target = locatePart(parts, Math.max(0, to))
        if (target.index !== cursor.part) { setCursor({ part: target.index, at: target.offsetSec, n: cursor.n + 1 }); return }
        position = Math.max(0, to - offset)
        keeper.forgetOsd()
        watch?.send({ cmd: 'seek', value: position })
      },
      close: () => useHomeLibraryStore.getState().close(),
      live: false,
      tracks,
      selectAudio: (track) => {
        watch?.send({ cmd: 'audio', value: track })
        const lang = watch?.last?.audio.find((a) => a.id === track)?.lang
        if (lang) {
          choices.current.audioLang = lang
          usePlaybackPrefsStore.getState().setTitlePrefs(profileId, titleKey, { audioLang: lang })
        }
      },
      selectSubtitle: (track) => {
        watch?.send({ cmd: 'subtitle', value: track })
        const chosen = track === -1 ? null : asHomeSubtitles(watch?.last?.subs ?? []).find((x) => x.index === track) ?? null
        choices.current.subtitle = chosen
        // Remembered per film: a language, or off. An untagged stream has no language
        // to remember, so the film keeps whatever it had.
        const prefs = usePlaybackPrefsStore.getState()
        if (!chosen) prefs.setTitlePrefs(profileId, titleKey, { subtitleLang: SUBTITLES_OFF })
        else if (chosen.lang) prefs.setTitlePrefs(profileId, titleKey, { subtitleLang: chosen.lang })
      },
    })

    void (async () => {
      try {
        source = await getPlaybackSource(session, part.id, { file: true })
      } catch {
        fail('playback-info')
        return
      }
      if (disposed) return
      const prefs = usePlaybackPrefsStore.getState()
      const remembered = prefs.getTitlePrefs(profileId, titleKey)
      // The language pickHomeSubtitle will choose from, when it gets to see the tracks.
      const picked = choices.current.subtitle
      const subtitle = picked !== undefined
        ? picked?.lang ?? ''
        : remembered.subtitleLang === SUBTITLES_OFF ? '' : remembered.subtitleLang || prefs.getPrefs(profileId).preferredSubtitleLang
      trace('native-start', { source: 'home', at: Math.round(startAt), part: cursor.part })
      watch = watchNative({
        id, url: source.url, via: 'direct', start: startAt, paused: wantPaused,
        // Home films start in the file's own language unless another was chosen for this film.
        alang: langCodes(choices.current.audioLang ?? remembered.audioLang),
        slang: langCodes(subtitle),
        subFontSize: NATIVE_SUB_FONT_SIZE[prefs.getPrefs(profileId).subtitleSize],
        title: film.name,
        // Subtitle files that lie beside the film are not in the file mpv is given.
        subs: source.subtitles.filter((x) => x.external && x.text && x.url)
          .map((x) => ({ url: x.url!, title: x.title, lang: x.lang })),
      }, {
        state: onState,
        over: onOver,
        lost: (accepted) => {
          if (disposed) return
          if (!accepted && !started) { trace('native-unavailable', { source: 'home' }); onUnavailable(); return }
          fail('service-lost')
        },
      })
    })()

    return () => {
      disposed = true
      stop()
      watch?.close(true)
      clearPlayerBridge(owner)
    }
    // As in HomePlayer: the player follows the token, not the session object, and
    // the preferences are read once per file.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cursor, sessionToken])

  return playing !== null
}

/**
 * The kiosk's player when the kiosk has mpv: both sources, no picture of its own.
 *
 * mpv's window lies on top of the page while a film plays, so nothing drawn here
 * shows then; what mpv should say over the picture ("Pausad", "Projektorn startar")
 * is sent to it. What is drawn here shows when mpv is not: before the first frame
 * (the kiosk's own "Startar …"), after the last (the next episode's countdown), and
 * when a film could not be played.
 *
 * `onUnavailable`: the service did not take a film. The kiosk then goes back to the
 * players in the page, which pick the same film up from the stores.
 */
export function NativePlayer({ onUnavailable }: { onUnavailable: () => void }) {
  const tr = useT()
  const [error, setError] = useState<string | null>(null)
  const [next, setNext] = useState<Next | null>(null)
  const ui = useMemo<Ui>(() => ({ setError, setNext }), [])
  const unavailableRef = useRef(onUnavailable)
  unavailableRef.current = onUnavailable
  const unavailable = useCallback(() => unavailableRef.current(), [])
  const iptvOpen = useNativeIptv(ui, unavailable)
  const homeOpen = useNativeHome(ui, unavailable)

  if (!iptvOpen && !homeOpen) return null

  return (
    <div className="fixed inset-0 z-50 bg-black">
      {error && (
        <div className="absolute inset-0 flex items-center justify-center p-6">
          <div className="bg-surface-50 rounded-xl p-6 max-w-lg text-center">
            <p className="text-red-400 font-medium mb-2">{tr('player.playbackError')}</p>
            <p className="text-neutral-400">{error}</p>
          </div>
        </div>
      )}
      {next && (
        <div className="fixed top-14 right-16 z-[70] bg-black/85 rounded-xl p-6 ring-1 ring-white/15 max-w-md text-right">
          <p className="text-white/50 text-xl mb-1">{tr('player.nextEpisodeIn', { seconds: next.seconds })}</p>
          <p className="text-white text-3xl font-medium leading-snug">{next.label}</p>
          <div className="mt-4 h-1 rounded-full bg-white/15">
            <div
              className="h-full rounded-full bg-accent-500 transition-[width] duration-1000"
              style={{ width: `${((NEXT_EPISODE_S - next.seconds) / NEXT_EPISODE_S) * 100}%` }}
            />
          </div>
        </div>
      )}
    </div>
  )
}
