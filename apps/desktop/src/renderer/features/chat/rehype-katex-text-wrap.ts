interface HastNode {
  type: string
  value?: string
  properties?: { className?: unknown }
  children?: HastNode[]
}

function hasClasses(node: HastNode, names: string[]): boolean {
  const raw = node.properties?.className
  const classes = Array.isArray(raw) ? raw.map(String) : typeof raw === 'string' ? raw.split(/\s+/) : []
  return names.every((name) => classes.includes(name))
}

function restoreBreakableSpaces(node: HastNode): void {
  if (node.type === 'text' && typeof node.value === 'string') {
    node.value = node.value.replace(/\u00a0/g, ' ')
    return
  }
  node.children?.forEach(restoreBreakableSpaces)
}

function walk(node: HastNode): void {
  if (node.type === 'element' && hasClasses(node, ['mord', 'text'])) {
    restoreBreakableSpaces(node)
    return
  }
  node.children?.forEach(walk)
}

/**
 * KaTeX writes the spaces of \text{…} as U+00A0, so a sentence inside a formula can never
 * wrap and pushes the message wider than the window. Runs after rehype-katex.
 */
export function rehypeKatexTextWrap() {
  return (tree: HastNode): void => {
    walk(tree)
  }
}
