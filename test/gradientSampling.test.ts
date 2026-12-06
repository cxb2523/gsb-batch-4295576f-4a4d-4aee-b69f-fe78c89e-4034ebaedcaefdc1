import type { SvgGradient } from '../src/types/three-types'
import { describe, expect, it } from 'vitest'
import { getGradientPaint, isSameGradientSource } from '../src/svg/gradient'

function gradient(stops: SvgGradient['stops'], overrides: Partial<SvgGradient> = {}): SvgGradient {
  return { id: 'g', type: 'linearGradient', reference: 'url(#g)', definitions: [], stops, ...overrides }
}

const red = { offset: 0, color: '#ff0000', opacity: 1 }
const blue = { offset: 1, color: '#0000ff', opacity: 1 }

describe('printable gradient sampling', () => {
  it.each([[0, '#ff0000'], [0.25, '#bf0040'], [0.5, '#800080'], [0.75, '#4000bf'], [1, '#0000ff']] as const)('samples %s in sRGB', (position, color) => {
    expect(getGradientPaint(gradient([red, blue]), position).color).toBe(color)
  })

  it('honors uneven stop positions and holds endpoint colors outside the stop range', () => {
    const source = gradient([{ ...red, offset: 0.2 }, { ...blue, offset: 0.6 }])
    expect(getGradientPaint(source, -1).color).toBe('#ff0000')
    expect(getGradientPaint(source, 0.4).color).toBe('#800080')
    expect(getGradientPaint(source, 2).color).toBe('#0000ff')
  })

  it('uses the last coincident stop at a hard transition', () => {
    const source = gradient([red, { ...red, offset: 0.5 }, { ...blue, offset: 0.5 }, blue])
    expect(getGradientPaint(source, 0.499).color).toBe('#ff0000')
    expect(getGradientPaint(source, 0.5).color).toBe('#0000ff')
  })

  it('does not tint visible colors with fully transparent stops', () => {
    expect(getGradientPaint(gradient([red, { ...blue, opacity: 0 }]), 0.5)).toEqual({ color: '#ff0000', opacity: 0.5 })
    expect(getGradientPaint(gradient([{ ...red, opacity: 0 }, { ...blue, opacity: 0 }]), 0.5)).toEqual({ color: '#800080', opacity: 0 })
  })

  it('handles single-stop and empty gradients and preserves the saved stops', () => {
    const source = gradient([red])
    expect(getGradientPaint(source, 0.9).color).toBe('#ff0000')
    expect(getGradientPaint(gradient([]), 0.5)).toEqual({ color: '#000000', opacity: 0 })
    expect(source.stops).toEqual([red])
  })

  it('restores the interval-weighted automatic color when no position is supplied', () => {
    expect(getGradientPaint(gradient([red, { ...red, offset: 0.8 }, blue])).color).toBe('#e6001a')
  })

  it('treats only identical resolved definitions as the same source', () => {
    const definition = '<linearGradient id="g"><stop stop-color="#ff0000"/><stop offset="1" stop-color="#0000ff"/></linearGradient>'
    const base = gradient([red, blue], { definitions: [definition] })
    expect(isSameGradientSource(base, { ...base })).toBe(true)
    expect(isSameGradientSource(base, undefined)).toBe(false)
    expect(isSameGradientSource(undefined, undefined)).toBe(false)
    // Same id and stops but a different definition (for example a distinct element) is another source.
    expect(isSameGradientSource(base, { ...base, definitions: [definition.replace('id="g"', 'id="g" fill="#ff0000"')] })).toBe(false)
    // Same id and definition but different resolved stops is another ramp too.
    expect(isSameGradientSource(base, { ...base, stops: [{ ...red }, { ...blue, offset: 0.5 }] })).toBe(false)
    expect(isSameGradientSource(base, { ...base, type: 'radialGradient' })).toBe(false)
    expect(isSameGradientSource(base, { ...base, id: 'other' })).toBe(false)
    // The paint syntax used to reach the definition is not part of the source identity.
    expect(isSameGradientSource(base, { ...base, reference: 'url("#g")' })).toBe(true)
  })
})
