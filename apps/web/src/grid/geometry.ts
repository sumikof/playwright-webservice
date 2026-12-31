export interface CellPos {
  row: number
  col: number
}

/** anchor は選択の起点、focus は伸縮する側。active セル = anchor */
export interface Selection {
  anchor: CellPos
  focus: CellPos
}

export interface Rect {
  top: number
  left: number
  bottom: number
  right: number
}

export const toRect = ({ anchor, focus }: Selection): Rect => ({
  top: Math.min(anchor.row, focus.row),
  bottom: Math.max(anchor.row, focus.row),
  left: Math.min(anchor.col, focus.col),
  right: Math.max(anchor.col, focus.col),
})

export const single = (pos: CellPos): Selection => ({ anchor: pos, focus: pos })

export const clamp = (n: number, min: number, max: number): number => Math.max(min, Math.min(n, max))

/** offsets[i] = 列 i の左端。末尾に全幅を持つ */
export function columnOffsets(widths: readonly number[]): number[] {
  const offsets = [0]
  for (const w of widths) offsets.push(offsets.at(-1)! + w)
  return offsets
}

/** x を含む列番号 */
export function columnAt(offsets: readonly number[], x: number): number {
  let lo = 0
  let hi = offsets.length - 2
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1
    if (offsets[mid]! <= x) lo = mid
    else hi = mid - 1
  }
  return Math.max(lo, 0)
}
