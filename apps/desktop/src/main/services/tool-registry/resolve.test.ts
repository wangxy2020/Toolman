import { describe, expect, it, vi } from 'vitest'

vi.mock('../mcp-server-config.service', () => ({ getMcpServer: vi.fn() }))
vi.mock('../mcp-client-manager.service', () => ({
  ensureMcpServersConnected: vi.fn(),
  getMcpClientState: vi.fn(),
}))

import { leanSchema } from './resolve'

describe('leanSchema', () => {
  it('drops pydantic titles, null defaults and the null branch of optional params', () => {
    const schema = {
      type: 'object',
      title: 'create_boxArguments',
      properties: {
        width: { type: 'number', title: 'Width' },
        name: { anyOf: [{ type: 'string' }, { type: 'null' }], default: null, title: 'Name' },
        boxes: {
          anyOf: [{ type: 'array', items: { type: 'object', additionalProperties: true } }, { type: 'null' }],
          default: null,
          title: 'Boxes',
        },
        title: { type: 'string', title: 'Title', default: '门' },
        mode: { anyOf: [{ type: 'string' }, { type: 'number' }, { type: 'null' }] },
      },
      required: ['width'],
    }
    expect(leanSchema(schema)).toEqual({
      type: 'object',
      properties: {
        width: { type: 'number' },
        name: { type: 'string' },
        boxes: { type: 'array', items: { type: 'object', additionalProperties: true } },
        title: { type: 'string', default: '门' },
        mode: { anyOf: [{ type: 'string' }, { type: 'number' }] },
      },
      required: ['width'],
    })
  })
})
