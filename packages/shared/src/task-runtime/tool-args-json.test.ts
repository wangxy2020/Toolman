import { describe, expect, it } from 'vitest'

import {
  isInvalidToolArgsJson,
  parseToolArgsJsonLenient,
  repairToolArgsJson,
} from './tool-args-json.js'

describe('tool-args-json', () => {
  it('parses strict JSON', () => {
    expect(parseToolArgsJsonLenient('{"source_path":"PLY_floor plan.dwg"}')).toEqual({
      source_path: 'PLY_floor plan.dwg',
    })
  })

  it('repairs unquoted path values with spaces', () => {
    const raw = '{project_path: ".", source_path: PLY_floor plan.dwg, import_id: import_001}'
    expect(isInvalidToolArgsJson(raw)).toBe(true)
    const args = parseToolArgsJsonLenient(raw)
    expect(args.source_path).toBe('PLY_floor plan.dwg')
    expect(args.project_path).toBe('.')
    expect(args.import_id).toBe('import_001')
    expect(() => JSON.parse(repairToolArgsJson(raw))).not.toThrow()
  })

  it('repairs single-quoted JSON', () => {
    const raw = "{'project_path': '.', 'source_path': 'PLY_floor plan.dwg'}"
    const args = parseToolArgsJsonLenient(raw)
    expect(args.source_path).toBe('PLY_floor plan.dwg')
  })

  it('repairs trailing commas', () => {
    const raw = '{"project_path": ".", "source_path": "a.dwg",}'
    expect(parseToolArgsJsonLenient(raw).source_path).toBe('a.dwg')
  })

  it('parses double-encoded JSON strings', () => {
    const raw = JSON.stringify(JSON.stringify({ source_path: 'PLY_floor plan.dwg' }))
    expect(parseToolArgsJsonLenient(JSON.parse(raw) as string).source_path).toBe(
      'PLY_floor plan.dwg',
    )
  })

  it('accepts already-parsed objects', () => {
    expect(parseToolArgsJsonLenient({ source_path: 'x.dwg' })).toEqual({ source_path: 'x.dwg' })
  })

  it('returns {} for empty / garbage input', () => {
    expect(parseToolArgsJsonLenient('')).toEqual({})
    expect(parseToolArgsJsonLenient('not json at all !!!')).toEqual({})
  })
})
