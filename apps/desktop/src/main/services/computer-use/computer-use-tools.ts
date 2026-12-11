import type { ToolDefinition } from '@toolman/model-gateway'

export const COMPUTER_USE_TOOL_NAMES = [
  'computer_screenshot',
  'computer_click',
  'computer_type',
  'computer_key',
  'computer_scroll',
] as const

export type ComputerUseToolName = (typeof COMPUTER_USE_TOOL_NAMES)[number]

export function isComputerUseToolName(name: string): name is ComputerUseToolName {
  return (COMPUTER_USE_TOOL_NAMES as readonly string[]).includes(name)
}

export const COMPUTER_USE_TOOL_DEFS: ToolDefinition[] = [
  {
    type: 'function',
    function: {
      name: 'computer_screenshot',
      description:
        '截取当前 macOS 桌面画面并以图像回传（观察→行动）。调用后根据图像决定 click/type/key/scroll。需要屏幕录制权限。',
      parameters: { type: 'object', properties: {} },
    },
  },
  {
    type: 'function',
    function: {
      name: 'computer_click',
      description: '在桌面坐标 (x,y) 点击鼠标。坐标系与 computer_screenshot 图像像素一致（左上为原点）。需要辅助功能权限。',
      parameters: {
        type: 'object',
        properties: {
          x: { type: 'number', description: '横坐标（像素）' },
          y: { type: 'number', description: '纵坐标（像素）' },
          button: {
            type: 'string',
            enum: ['left', 'right', 'middle'],
            description: '鼠标按键，默认 left',
          },
          double: { type: 'boolean', description: '是否双击，默认 false' },
        },
        required: ['x', 'y'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'computer_type',
      description: '向当前焦点输入文字（经剪贴板粘贴，支持中文）。调用前应确认输入框已聚焦。',
      parameters: {
        type: 'object',
        properties: {
          text: { type: 'string', description: '要输入的文本' },
        },
        required: ['text'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'computer_key',
      description: '按下键盘按键或快捷键（如 return、tab、escape、command+c）。',
      parameters: {
        type: 'object',
        properties: {
          key: {
            type: 'string',
            description: '按键名：return/enter/tab/escape/delete/space/up/down/left/right 或单字符',
          },
          modifiers: {
            type: 'array',
            items: { type: 'string', enum: ['command', 'control', 'option', 'shift'] },
            description: '修饰键',
          },
        },
        required: ['key'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'computer_scroll',
      description: '在指定位置滚动滚轮。dy>0 向下，dx>0 向右。',
      parameters: {
        type: 'object',
        properties: {
          x: { type: 'number', description: '滚动位置 x，可选' },
          y: { type: 'number', description: '滚动位置 y，可选' },
          dx: { type: 'number', description: '水平滚动量（像素）' },
          dy: { type: 'number', description: '垂直滚动量（像素）' },
        },
      },
    },
  },
]
