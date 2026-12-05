import { describe, it, expect } from 'vitest'
import { parseCoords } from '../../src/modules/field/onsite'
import { distanceTo } from '../../src/modules/attendance/clock'

describe('onsite location input', () => {
  it('reads plain coordinates and Google Maps links', () => {
    expect(parseCoords('13.1849767, 80.1220394')).toEqual({ lat: 13.1849767, lng: 80.1220394 })
    expect(parseCoords('https://www.google.com/maps/place/X/@13.1849767,80.1220394,17z')).toEqual({ lat: 13.1849767, lng: 80.1220394 })
    expect(parseCoords('https://maps.google.com/?q=12.9716,77.5946')).toEqual({ lat: 12.9716, lng: 77.5946 })
    expect(parseCoords('https://www.google.com/maps/place/X/data=!3d13.18!4d80.12')).toEqual({ lat: 13.18, lng: 80.12 })
    expect(parseCoords('hello')).toBeNull()
    expect(parseCoords('120, 80')).toBeNull()
  })
  it('distance matches the server (≈111 m per 0.001° latitude)', () => {
    expect(Math.round(distanceTo(13.05, 80.2, 13.051, 80.2))).toBe(111)
  })
})
