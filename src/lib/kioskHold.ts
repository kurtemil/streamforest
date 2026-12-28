// The kiosk's hold: set while Home Assistant warms the projector up. Every film that
// gets going is stopped on its first frame and waits for `resume`. One kiosk, one hold.
//
// It lives here and not in KioskApp because the player in mpv has to know it when it
// starts a film: a `<video>` can be stopped the moment it reports `playing`, but mpv
// is asked from outside twice a second, and half a second of film with sound and no
// picture is exactly what the hold is there to prevent.

/**
 * The longest a `hold` keeps a film still: a projector cooling down (~100 s), then
 * warming up (~25 s) and finding its input. Home Assistant normally sends `resume`
 * well before; this is for when it never does.
 */
export const HOLD_MS = 4 * 60_000

let until: number | null = null

export function setHold(now = Date.now()): void {
  until = now + HOLD_MS
}

export function clearHold(): void {
  until = null
}

/** Whether films are being held still right now. */
export function isHeld(): boolean {
  return until !== null
}

/** A hold nobody lifted: true once, when its time is up, and the hold is gone. */
export function holdExpired(now = Date.now()): boolean {
  if (until === null || now <= until) return false
  until = null
  return true
}
