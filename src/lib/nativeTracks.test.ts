import { describe, expect, it } from 'vitest'
import { asHomeSubtitles, nativeAudioNames, nativeReady, nativeSubtitleNames, pickNativeTrack } from './nativeTracks'
import { langCodes } from './lang'
import type { NativeSession, NativeTrack } from '@/services/nativePlayer'

const track = (id: number, over: Partial<NativeTrack> = {}): NativeTrack => ({
  id, lang: null, title: null, codec: null, default: false, forced: false, external: false, ...over,
})

describe('nativeSubtitleNames', () => {
  it('puts the language beside a title that does not say it', () => {
    const names = nativeSubtitleNames([
      track(1, { lang: 'swe' }),
      track(2, { lang: 'eng' }),
      track(3, { lang: 'eng', title: 'SDH' }),
      track(4, { lang: 'swe', title: 'Svenska' }),
    ])
    expect(names).toEqual([
      { id: 1, name: 'SWE' },
      { id: 2, name: 'ENG' },
      { id: 3, name: 'ENG · SDH' },
      { id: 4, name: 'Svenska' },
    ])
  })

  it('numbers the ones that would read the same, and names the untagged', () => {
    const names = nativeSubtitleNames([track(1, { lang: 'eng' }), track(2, { lang: 'eng' }), track(3, { lang: 'und' })])
    expect(names.map((n) => n.name)).toEqual(['ENG (1)', 'ENG (2)', 'Subtitle 3'])
  })
})

describe('nativeAudioNames', () => {
  it('keeps mpv\'s own track numbers, which are what a choice is sent back as', () => {
    const names = nativeAudioNames([
      track(1, { lang: 'eng', codec: 'eac3', channels: 6 }),
      track(2, { lang: 'swe', codec: 'aac', channels: 2 }),
    ])
    expect(names.map((n) => n.id)).toEqual([1, 2])
    expect(names[0].name).toContain('5.1')
    expect(names[1].name).toContain('Stereo')
  })
})

describe('pickNativeTrack', () => {
  const subs = [
    track(1, { lang: 'swe', forced: true }),
    track(2, { lang: 'eng' }),
    track(3, { lang: 'swe' }),
    track(4, { title: 'Norsk' }),
  ]

  it('takes the full track before the forced one', () => {
    expect(pickNativeTrack(subs, 'sv')?.id).toBe(3)
  })

  it('takes a forced track when it is all there is', () => {
    expect(pickNativeTrack([subs[0], subs[1]], 'sv')?.id).toBe(1)
  })

  it('finds a language that is only in the title', () => {
    expect(pickNativeTrack(subs, 'no')?.id).toBe(4)
  })

  it('picks nothing for no language, or one the film does not have', () => {
    expect(pickNativeTrack(subs, '')).toBeNull()
    expect(pickNativeTrack(subs, 'fi')).toBeNull()
  })
})

describe('asHomeSubtitles', () => {
  it('offers every track as one the player can draw', () => {
    const subs = asHomeSubtitles([track(1, { lang: 'swe', codec: 'hdmv_pgs_subtitle', default: true }), track(2, { external: true })])
    expect(subs[0]).toMatchObject({ index: 1, lang: 'swe', text: true, isDefault: true, forced: false })
    expect(subs[1]).toMatchObject({ index: 2, external: true })
  })
})

describe('nativeReady', () => {
  const session = (over: Partial<NativeSession>): NativeSession => ({
    id: 'a', phase: 'playing', reason: null, error: null, live: false, position: 10, duration: 100,
    paused: false, buffering: false, seeking: false, started: true, audio: [], subs: [], aid: 1, sid: null, ...over,
  })

  it('is picture on the screen: started, and not waiting for data or a seek', () => {
    expect(nativeReady(session({}))).toBe(true)
    expect(nativeReady(session({ started: false }))).toBe(false)
    expect(nativeReady(session({ buffering: true }))).toBe(false)
    expect(nativeReady(session({ seeking: true }))).toBe(false)
    expect(nativeReady(session({ phase: 'ended' }))).toBe(false)
    expect(nativeReady(null)).toBe(false)
  })
})

describe('langCodes', () => {
  it('gives mpv every code a file may tag the language with', () => {
    expect(langCodes('sv')).toEqual(expect.arrayContaining(['sv', 'swe']))
    expect(langCodes('swe')).toEqual(langCodes('sv'))
    expect(langCodes('sv').every((c) => /^[a-z]{2,3}$/.test(c))).toBe(true)
  })

  it('gives nothing for no language', () => {
    expect(langCodes('')).toEqual([])
    expect(langCodes(null)).toEqual([])
    expect(langCodes('und')).toEqual([])
  })
})
