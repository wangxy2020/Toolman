import { describe, expect, it } from 'vitest'

import { buildMepLayout } from './mep-layout'

describe('mep layout', () => {
  it('infers a switch and socket for each room and marks them for confirmation', () => {
    const layout = buildMepLayout({
      metadata: { ceiling_height: 2800 },
      spaces: {
        living_room: {
          name: '客厅',
          type: 'living_room',
          bounds: { min: [0, 0, 0], max: [4200, 3600, 2800] },
        },
        kitchen: {
          name: '厨房',
          type: 'kitchen',
          bounds: { min: [4200, 0, 0], max: [7200, 3600, 2800] },
        },
      },
    })
    expect(layout).toBeTruthy()
    const devices = Object.values(layout!.devices)
    expect(devices.some((item) => item.room === '客厅' && item.kind === 'switch')).toBe(true)
    expect(devices.some((item) => item.room === '客厅' && item.kind === 'socket')).toBe(true)
    expect(devices.some((item) => item.room === '厨房' && item.kind === 'water')).toBe(true)
    expect(layout!.pending_confirmation.join(' ')).toContain('客厅开关为推定位置')
    expect(Object.values(layout!.pipes).some((item) => item.room === '客厅' && item.kind === 'power')).toBe(true)
  })

  it('keeps drawing points and does not mark those rooms as inferred switches', () => {
    const layout = buildMepLayout({
      spaces: {
        living_room: { name: '客厅', bounds: { min: [0, 0, 0], max: [4000, 3000, 2800] } },
      },
      mep: {
        mep_001: { name: '开关', domain: 'electrical', position: [200, 200, 0], nearest_room: '客厅' },
        mep_002: { name: '插座', domain: 'electrical', position: [1800, 400, 0], nearest_room: '客厅' },
      },
    })
    expect(layout!.devices.mep_001?.inferred).toBe(false)
    expect(layout!.pending_confirmation.join(' ')).not.toContain('客厅开关为推定位置')
    expect(layout!.pending_confirmation.join(' ')).not.toContain('客厅插座为推定位置')
  })
})
