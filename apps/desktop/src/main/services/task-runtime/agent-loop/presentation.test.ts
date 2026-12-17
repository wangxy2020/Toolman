import { describe, expect, it } from 'vitest'

import { planRoomCameras, requiredPresentationRooms } from './presentation'

describe('presentation cameras', () => {
  it('puts the living room and master bedroom first', () => {
    const cameras = planRoomCameras({
      spaces: {
        kitchen: { name: '厨房', bounds: { min: [8000, 0, 0], max: [11000, 3000, 2800] } },
        bedroom: { name: '主卧', bounds: { min: [4000, 0, 0], max: [8000, 3000, 2800] } },
        living: { name: '客厅', bounds: { min: [0, 0, 0], max: [4000, 3600, 2800] } },
      },
    })
    expect(requiredPresentationRooms(cameras).map((camera) => camera.room)).toEqual(['客厅', '主卧'])
    expect(cameras[0]?.shot).toBe('scripts/su_phases/presentation_客厅.png')
    expect(cameras[0]?.eye[2]).toBe(1600)
  })
})
