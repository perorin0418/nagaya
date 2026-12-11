/** 要素を作る小さな補助（属性は文字列。値が null の属性は付けない） */
export const h = hIn(document)

/** doc の中に要素を作る h（別の窓に画面を作るとき） */
export function hIn(doc: Document) {
  return function h<K extends keyof HTMLElementTagNameMap>(
    tag: K,
    attrs: Record<string, string | null | undefined> = {},
    ...children: (Node | string | null | undefined | false)[]
  ): HTMLElementTagNameMap[K] {
    const el = doc.createElement(tag)
    for (const [k, v] of Object.entries(attrs)) if (v !== null && v !== undefined) el.setAttribute(k, v)
    for (const c of children) if (c !== null && c !== undefined && c !== false) el.append(c)
    return el
  }
}
