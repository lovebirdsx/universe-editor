// Coarse token estimate from streamed text, used for throughput display where
// the protocol carries no per-message token counts. CJK roughly one token per
// character, everything else roughly four characters per token.

function isCjkCode(code: number): boolean {
  return (
    (code >= 0x2e80 && code <= 0x9fff) ||
    (code >= 0xac00 && code <= 0xd7af) ||
    (code >= 0xf900 && code <= 0xfaff) ||
    (code >= 0xff00 && code <= 0xffef)
  )
}

export function estimateTokensFromText(text: string): number {
  if (text.length === 0) return 0
  let cjk = 0
  for (let i = 0; i < text.length; i++) {
    if (isCjkCode(text.charCodeAt(i))) cjk++
  }
  return cjk + (text.length - cjk) / 4
}
