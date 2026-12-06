/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  Minimal HTML entity decoding for the markdown text layer.
 *
 *  Numeric references are fully supported. Named references intentionally cover
 *  the common HTML4 + Greek/math set only: this module is bundled into both the
 *  desktop renderer and the phone PWA and the package is dependency-free. Unknown
 *  names stay literal, which is also what CommonMark prescribes for entities it
 *  does not recognize.
 *--------------------------------------------------------------------------------------------*/

const ESCAPABLE = /[!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~]/

const NAMED_ENTITIES: Readonly<Record<string, string>> = {
  // Core
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  // Typography
  copy: '©',
  reg: '®',
  trade: '™',
  hellip: '…',
  mdash: '—',
  ndash: '–',
  laquo: '«',
  raquo: '»',
  ldquo: '“',
  rdquo: '”',
  lsquo: '‘',
  rsquo: '’',
  sbquo: '‚',
  bdquo: '„',
  bull: '•',
  middot: '·',
  dagger: '†',
  Dagger: '‡',
  permil: '‰',
  // Symbols / math
  times: '×',
  divide: '÷',
  plusmn: '±',
  deg: '°',
  micro: 'µ',
  para: '¶',
  sect: '§',
  cent: '¢',
  pound: '£',
  yen: '¥',
  euro: '€',
  frac12: '½',
  frac14: '¼',
  frac34: '¾',
  sup1: '¹',
  sup2: '²',
  sup3: '³',
  minus: '−',
  lowast: '∗',
  radic: '√',
  prop: '∝',
  infin: '∞',
  ang: '∠',
  and: '∧',
  or: '∨',
  cap: '∩',
  cup: '∪',
  int: '∫',
  there4: '∴',
  sim: '∼',
  cong: '≅',
  asymp: '≈',
  ne: '≠',
  equiv: '≡',
  le: '≤',
  ge: '≥',
  sub: '⊂',
  sup: '⊃',
  nsub: '⊄',
  sube: '⊆',
  supe: '⊇',
  oplus: '⊕',
  otimes: '⊗',
  perp: '⊥',
  sdot: '⋅',
  forall: '∀',
  exist: '∃',
  empty: '∅',
  nabla: '∇',
  isin: '∈',
  notin: '∉',
  ni: '∋',
  prod: '∏',
  sum: '∑',
  larr: '←',
  rarr: '→',
  uarr: '↑',
  darr: '↓',
  harr: '↔',
  lArr: '⇐',
  rArr: '⇒',
  uArr: '⇑',
  dArr: '⇓',
  hArr: '⇔',
  // Brackets
  lceil: '⌈',
  rceil: '⌉',
  lfloor: '⌊',
  rfloor: '⌋',
  lang: '⟨',
  rang: '⟩',
  // Greek
  alpha: 'α',
  beta: 'β',
  gamma: 'γ',
  delta: 'δ',
  epsilon: 'ε',
  zeta: 'ζ',
  eta: 'η',
  theta: 'θ',
  iota: 'ι',
  kappa: 'κ',
  lambda: 'λ',
  mu: 'μ',
  nu: 'ν',
  xi: 'ξ',
  omicron: 'ο',
  pi: 'π',
  rho: 'ρ',
  sigmaf: 'ς',
  sigma: 'σ',
  tau: 'τ',
  upsilon: 'υ',
  phi: 'φ',
  chi: 'χ',
  psi: 'ψ',
  omega: 'ω',
  Alpha: 'Α',
  Beta: 'Β',
  Gamma: 'Γ',
  Delta: 'Δ',
  Epsilon: 'Ε',
  Zeta: 'Ζ',
  Eta: 'Η',
  Theta: 'Θ',
  Iota: 'Ι',
  Kappa: 'Κ',
  Lambda: 'Λ',
  Mu: 'Μ',
  Nu: 'Ν',
  Xi: 'Ξ',
  Omicron: 'Ο',
  Pi: 'Π',
  Rho: 'Ρ',
  Sigma: 'Σ',
  Tau: 'Τ',
  Upsilon: 'Υ',
  Phi: 'Φ',
  Chi: 'Χ',
  Psi: 'Ψ',
  Omega: 'Ω',
  // Cards / misc
  loz: '◊',
  spades: '♠',
  clubs: '♣',
  hearts: '♥',
  diams: '♦',
  ensp: ' ',
  emsp: ' ',
  thinsp: ' ',
  zwnj: '‌',
  zwj: '‍',
  lrm: '‎',
  rlm: '‏',
}

/** A decoded entity at `index`, plus the index just past its semicolon. */
export interface EntityMatch {
  readonly text: string
  readonly end: number
}

/**
 * Match an HTML entity (`&amp;`, `&#169;`, `&#x1F600;`) at `index`.
 * Unknown names and malformed references return null and stay literal.
 */
export function matchEntityAt(text: string, index: number): EntityMatch | null {
  if (text[index] !== '&') return null
  const semi = text.indexOf(';', index + 1)
  if (semi === -1) return null
  const body = text.slice(index + 1, semi)
  if (body.length === 0 || body.length > 32) return null

  if (body[0] === '#') {
    const hex = body[1] === 'x' || body[1] === 'X'
    const digits = hex ? body.slice(2) : body.slice(1)
    if (digits.length === 0 || digits.length > 8) return null
    if (hex ? !/^[0-9A-Fa-f]+$/.test(digits) : !/^[0-9]+$/.test(digits)) return null
    return { text: codePointToString(parseInt(digits, hex ? 16 : 10)), end: semi + 1 }
  }

  if (!/^[A-Za-z][A-Za-z0-9]+$/.test(body)) return null
  const value = NAMED_ENTITIES[body]
  return value === undefined ? null : { text: value, end: semi + 1 }
}

function codePointToString(code: number): string {
  if (code === 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) return '�'
  return String.fromCodePoint(code)
}

/**
 * Decode backslash escapes and HTML entities in a link destination, title or
 * image alt. Inline text is decoded branch-by-branch by `parseInline` (which
 * must not touch code spans); this helper is for values extracted as raw slices.
 */
export function decodeMarkdownText(text: string): string {
  let out = ''
  let i = 0
  while (i < text.length) {
    const ch = text[i]!
    if (ch === '\\' && i + 1 < text.length && ESCAPABLE.test(text[i + 1]!)) {
      out += text[i + 1]!
      i += 2
      continue
    }
    if (ch === '&') {
      const entity = matchEntityAt(text, i)
      if (entity) {
        out += entity.text
        i = entity.end
        continue
      }
    }
    out += ch
    i++
  }
  return out
}
