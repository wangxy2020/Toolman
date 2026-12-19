import type { IconProps } from './types'

export function IconCodeBlock({ size = 16, className }: IconProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      className={className}
    >
      <rect x="4" y="4" width="16" height="16" rx="2" />
      <polyline points="9 9 7 12 9 15" />
      <polyline points="15 9 17 12 15 15" />
      <line x1="12" y1="8" x2="12" y2="16" />
    </svg>
  )
}
