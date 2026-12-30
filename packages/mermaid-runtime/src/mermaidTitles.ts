/*---------------------------------------------------------------------------------------------
 * Mermaid's flowchart lexer only accepts a limited token set for unquoted subgraph
 * titles/ids. Punctuation outside it (CJK punctuation, curly quotes, emoji, ...) causes a
 * lexical error before rendering, so prepared source quotes such bare titles and the
 * subgraph metadata code treats such ids as not addressable.
 *--------------------------------------------------------------------------------------------*/

const SAFE_BARE_SUBGRAPH_TEXT = /^[\p{L}0-9_\-.&:;/#*+ \t]*$/u

export function isSafeBareSubgraphText(text: string): boolean {
  return SAFE_BARE_SUBGRAPH_TEXT.test(text)
}
