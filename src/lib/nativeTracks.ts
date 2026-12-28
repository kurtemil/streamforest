// What the native player (mpv on the kiosk) says about a film's tracks, turned into
// what the rest of the app works with: names for the phone's menu, and the track a
// profile's language settings pick.

import { canonicalLang, langMatches } from '@/lib/lang'
import { audioStreamLabels } from '@/lib/transcode'
import type { SubtitleSize } from '@/lib/subtitleSize'
import type { HomeSubtitle } from '@/services/jellyfin'
import type { NativeSession, NativeTrack } from '@/services/nativePlayer'

/**
 * mpv's subtitle size (its unit is the height of a 720-line screen) for each of the
 * profile's four sizes. A notch above what the page draws for the same setting on the
 * projector (36 px is 24 here): mpv draws outlined letters on the picture, the page a
 * dark box behind them, and the outlined ones read smaller from the sofa.
 */
export const NATIVE_SUB_FONT_SIZE: Record<SubtitleSize, number> = { s: 28, m: 34, l: 42, xl: 50 }

export interface NamedTrack { id: number; name: string }

/** Audio tracks as the IPTV player names them: language first, then what kind. */
export function nativeAudioNames(tracks: readonly NativeTrack[]): NamedTrack[] {
  const labels = audioStreamLabels(tracks.map((t) => ({
    index: t.id, codec: t.codec, channels: t.channels ?? null, lang: t.lang, title: t.title,
  })))
  return tracks.map((t, i) => ({ id: t.id, name: labels[i] }))
}

/**
 * Subtitle tracks: the language, and the track's own title beside it when that says
 * more ("EN · SDH"). A title alone named Harry Potter's second English track "SDH" and
 * nothing else. Tracks that would still read the same are numbered.
 */
export function nativeSubtitleNames(tracks: readonly NativeTrack[]): NamedTrack[] {
  const labels = tracks.map((t) => {
    const lang = canonicalLang(t.lang) ? t.lang!.toUpperCase() : null
    if (t.title) return lang && !langMatches(t.lang, { name: t.title }) ? `${lang} · ${t.title}` : t.title
    return lang ?? `Subtitle ${t.id}`
  })
  return tracks.map((t, i) => ({
    id: t.id,
    name: labels.indexOf(labels[i]) === labels.lastIndexOf(labels[i])
      ? labels[i]
      : `${labels[i]} (${labels.slice(0, i + 1).filter((l) => l === labels[i]).length})`,
  }))
}

/**
 * The track in the wanted language, by tag or by a language name in its title. A
 * forced track (signs and foreign lines only) is not what "Swedish subtitles" means,
 * so it is taken only when it is all there is.
 */
export function pickNativeTrack(tracks: readonly NativeTrack[], wanted: string | null | undefined): NativeTrack | null {
  if (!wanted) return null
  const inLang = tracks.filter((t) => langMatches(wanted, { lang: t.lang, name: t.title }))
  return inLang.find((t) => !t.forced) ?? inLang[0] ?? null
}

/** mpv's subtitle tracks as the home library's rules see a film's streams. mpv draws them all, pictures too. */
export function asHomeSubtitles(tracks: readonly NativeTrack[]): HomeSubtitle[] {
  return tracks.map((t) => ({
    index: t.id,
    lang: t.lang ?? undefined,
    title: t.title ?? undefined,
    text: true,
    forced: t.forced,
    isDefault: t.default,
    external: t.external,
  }))
}

/** Whether there is picture to show: started, and not waiting for data or for a seek to land. */
export function nativeReady(s: NativeSession | null): boolean {
  return Boolean(s && s.phase === 'playing' && s.started && !s.buffering && !s.seeking)
}
