import { afterEach, describe, expect, it } from 'vitest'
import { clearHold, holdExpired, HOLD_MS, isHeld, setHold } from './kioskHold'

afterEach(clearHold)

describe('the kiosk\'s hold', () => {
  it('holds until it is lifted', () => {
    expect(isHeld()).toBe(false)
    setHold(1000)
    expect(isHeld()).toBe(true)
    expect(holdExpired(1000 + HOLD_MS)).toBe(false)
    clearHold()
    expect(isHeld()).toBe(false)
  })

  it('runs out once, when nobody lifted it', () => {
    setHold(1000)
    expect(holdExpired(1001 + HOLD_MS)).toBe(true)
    expect(isHeld()).toBe(false)
    // The film is started once, not every second after.
    expect(holdExpired(2000 + HOLD_MS)).toBe(false)
  })

  it('is not run out when there is none', () => {
    expect(holdExpired(Number.MAX_SAFE_INTEGER)).toBe(false)
  })
})
