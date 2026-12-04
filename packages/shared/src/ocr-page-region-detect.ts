/** Line/block detectors for OCR letterhead and address footers. */

export interface OcrPageRegions {
  header: string
  body: string
  footer: string
}

export interface OcrPageRegionConsensus {
  header: string
  footer: string
}

/**
 * Institutional crest / letterhead — not product titles or Policy No meta.
 * Prefer REPUBLIC / MINISTRY / SISI over bare INSURANCE (matches "CAR … POLICY").
 */
/**
 * Institutional crest only — bare DEPARTMENT is too common on ordinary letters
 * ("Claims Department") and must not trigger gray page-header styling.
 */
export const LETTERHEAD_HINT =
  /\b(?:MINISTRY|CORPORATION|REPUBLIC|GOVERNMENT|AUTHORITY|COMMISSION|SISI\s+NDIYO|ISI\s+NDIYO|UNITED\s+REPUBLIC|NATIONAL\s+INSURANCE)\b/i

export const FOOTER_HINT =
  // Omit bare "Dar es Salaam" — claim rows like "Escort Vehicle - Dar es Salaam" are body.
  /\b(?:NIC\s+Insurance\s+House|Bima\s+House|P\.?\s*O\.?\s*Box|ISO\s*Certified|Samora|Pamba\s+Road|Everyone\s+is\s+liable|Tel\s*:|Email\s*:|Fax\s*:|www\.|https?:\/\/)\b/i

/** Strong institutional/page-footer signals — not a letter recipient block. */
export const INSTITUTIONAL_FOOTER_HINT =
  /\b(?:NIC\s+Insurance\s+House|Bima\s+House|ISO\s*Certified|Everyone\s+is\s+liable|Tel\s*:|Email\s*:|Fax\s*:|www\.|https?:\/\/)\b/i

/** Greeting / closing — body text, not muted letter meta. */
export function lineLooksLetterGreetingOrClosing(line: string): boolean {
  const trimmed = line.trim()
  if (!trimmed) return false
  if (/^(?:dear|yours|sincerely|faithfully|regards|best\s+regards)\b/i.test(trimmed)) {
    return true
  }
  if (/^(?:尊敬的|此致|敬礼|敬启者|钧鉴)/.test(trimmed)) return true
  return false
}

/** Salutation / subject / letter title — never peel as institutional letterhead. */
export function lineLooksLetterSalutationOrSubject(line: string): boolean {
  const trimmed = line.trim()
  if (!trimmed) return false
  if (lineLooksLetterGreetingOrClosing(trimmed)) return true
  if (/^(?:to:|from:|attn[:：]?)\b/i.test(trimmed)) return true
  if (/^(?:收件人|发件人)/.test(trimmed)) return true
  if (/^(?:re|subject|ref)\s*[:：]/i.test(trimmed)) return true
  if (/^(?:事由|主题|编号)\s*[:：]/.test(trimmed)) return true
  return false
}

/** Recipient / attention block at letter top — not a page address footer. */
export function lineLooksLetterAddressee(line: string): boolean {
  const trimmed = line.trim()
  if (!trimmed || trimmed.length > 120) return false
  if (INSTITUTIONAL_FOOTER_HINT.test(trimmed)) return false
  if (/\b(?:Ltd|Limited|PLC|Inc\.?|Corporation|Company)\b\.?\s*,?$/i.test(trimmed)) return true
  if (/^attention\b|^attn\b/i.test(trimmed)) return true
  return false
}

export function blockLooksLikeLetterAddressee(block: string): boolean {
  const lines = block
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
  if (lines.length < 2 || lines.length > 8) return false
  if (INSTITUTIONAL_FOOTER_HINT.test(lines.join('\n'))) return false
  const hasOrg = lines.some(lineLooksLetterAddressee)
  const hasPoBox = lines.some((line) => /^p\.?\s*o\.?\s*box\b/i.test(line))
  const hasPlace = lines.some((line) =>
    /(?:tanzania|dodoma|dar\s*es\s*salaam|road|avenue|street)\b/i.test(line),
  )
  return hasOrg && (hasPoBox || hasPlace)
}

/** Body meta / product banner — never treat as page letterhead. */
export function lineLooksPolicyMeta(line: string): boolean {
  const trimmed = line.trim()
  if (!trimmed) return false
  if (/^policy\s*(?:no|number|#)\b/i.test(trimmed)) return true
  if (/^insured\s*(?:name|party|person)?\b/i.test(trimmed)) return true
  if (/\bpolicy\s*no\s*:/i.test(trimmed)) return true
  // Product banners like "CAR PROTECTOR INSURANCE POLICY" — not the crest.
  if (
    /\bPOLICY\b/i.test(trimmed) &&
    !LETTERHEAD_HINT.test(trimmed) &&
    trimmed.length <= 72
  ) {
    return true
  }
  return false
}

export function normalizeOcrRegionLine(line: string): string {
  return line
    .trim()
    .toLowerCase()
    .replace(/[\u00a0\s]+/g, ' ')
    .replace(/[^\p{L}\p{N}@./:+_-]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

export function lineLooksLetterhead(line: string): boolean {
  const trimmed = line.trim()
  if (!trimmed || trimmed.length > 72) return false
  if (lineLooksPolicyMeta(trimmed)) return false
  if (lineLooksLetterSalutationOrSubject(trimmed)) return false
  if (/^page\s*\d+/i.test(trimmed) || /^\d+\s*\/\s*\d+$/.test(trimmed)) return false
  if (/^tel[:\s]|^email[:\s]|^fax[:\s]|^www\.|https?:\/\//i.test(trimmed)) return false
  if (/^p\.?\s*o\.?\s*box\b/i.test(trimmed)) return false
  if (/@/.test(trimmed)) return false
  const letters = trimmed.replace(/[^A-Za-z\u4e00-\u9fff]/g, '')
  if (letters.length < 2) return false
  const upper = (trimmed.match(/[A-Z]/g) ?? []).length
  const lower = (trimmed.match(/[a-z]/g) ?? []).length
  if (upper >= Math.max(2, Math.ceil((upper + lower) * 0.65))) return true
  return /^[A-Z][A-Za-z0-9&().,'’/-]*(?:\s+[A-Z][A-Za-z0-9&().,'’/-]*){0,8}$/.test(trimmed)
}

export function lineLooksStrongFooter(line: string): boolean {
  const trimmed = line.trim()
  if (!trimmed || trimmed.length > 120) return false
  if (/^page\s*\d+/i.test(trimmed) || /^\d+\s*\/\s*\d+$/.test(trimmed)) return true
  if (/^tel[:\s]|^email[:\s]|^fax[:\s]|^www\.|https?:\/\//i.test(trimmed)) return true
  if (/@/.test(trimmed) && /\.[A-Za-z]{2,}/.test(trimmed)) return true
  if (/^p\.?\s*o\.?\s*box\b/i.test(trimmed)) return true
  if (/^iso\s*certified\b/i.test(trimmed)) return true
  if (/^\+?\d[\d\s()/-]{6,}$/.test(trimmed)) return true
  if (FOOTER_HINT.test(trimmed)) return true
  return false
}

function lineLooksSoftFooter(line: string): boolean {
  const trimmed = line.trim()
  // Address lines often run long ("Bima House, Samora Avenue / Pamba Road Junction").
  if (!trimmed || trimmed.length > 96) return false
  if (LETTERHEAD_HINT.test(trimmed)) return false
  // "Tanzania Electric Supply Company Ltd" is a recipient org, not a soft footer.
  if (lineLooksLetterAddressee(trimmed)) return false
  // Claim / schedule labels that merely name a city stay in body.
  if (/\b(?:vehicle|charges?|claimed|trailer|escort|rigging|demobilisation|offloading)\b/i.test(trimmed)) {
    return false
  }
  return /(?:road|avenue|street|house|tanzania|salaam|junction)/i.test(trimmed)
}

export function lineLooksFooter(line: string): boolean {
  if (lineLooksLetterAddressee(line)) return false
  return lineLooksStrongFooter(line) || lineLooksSoftFooter(line)
}

export function blockLooksLikeLetterhead(block: string): boolean {
  const lines = block
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
  if (lines.length < 2 || lines.length > 14) return false
  if (lines.some(lineLooksPolicyMeta)) return false
  // Salutation / Subject / Re: means ordinary letter content, not a crest.
  if (lines.some(lineLooksLetterSalutationOrSubject)) return false
  const letterheadLines = lines.filter(lineLooksLetterhead)
  if (letterheadLines.length < Math.min(2, lines.length)) return false
  if (letterheadLines.length < Math.ceil(lines.length * 0.55)) return false
  // Strong crest signal required — bare INSURANCE / POLICY titles must not qualify.
  return LETTERHEAD_HINT.test(lines.join(' '))
}

/** Drop trailing ALL-CAPS section titles that glued onto a real crest. */
export function trimLetterheadToHints(header: string[]): string[] {
  const nonEmpty = header.map((line) => line.trim()).filter(Boolean)
  if (nonEmpty.length === 0) return header
  let end = nonEmpty.length
  while (end > 2 && !LETTERHEAD_HINT.test(nonEmpty[end - 1] ?? '')) {
    const trimmed = nonEmpty.slice(0, end - 1)
    if (!blockLooksLikeLetterhead(trimmed.join('\n'))) break
    end -= 1
  }
  if (end === nonEmpty.length) return header
  const keep = new Set(nonEmpty.slice(0, end))
  const out: string[] = []
  for (const line of header) {
    if (!line.trim()) {
      if (out.length > 0) out.push(line)
      continue
    }
    if (!keep.has(line.trim())) break
    out.push(line)
  }
  return out
}

export function regionsNearlyEqual(left: string, right: string): boolean {
  const a = normalizeOcrRegionLine(left.replace(/\n+/g, ' '))
  const b = normalizeOcrRegionLine(right.replace(/\n+/g, ' '))
  if (!a || !b) return false
  if (a === b) return true
  if (a.length >= 24 && b.length >= 24 && (a.includes(b) || b.includes(a))) return true
  return false
}
