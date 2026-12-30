import { cellEquals, type CellValue, UNSET, type Verdict } from '@pws/shared'
import type { GridRow } from '../grid/DataGrid'

export interface CaseRow extends GridRow {
  first: Verdict
  latest: Verdict
  attempts: number
  running: boolean
  executedAt: string | null
  /** 最新結果を得た時点のケース内容。編集後に古い結果を現在の結果と誤認させないために持つ */
  executedCells: Readonly<Record<string, CellValue>> | null
}

/** 最新結果が、現在の内容ではなく編集前の内容に対するものか */
export function isStale(row: CaseRow): boolean {
  return row.executedCells !== null && row.executedCells !== row.cells && !sameCells(row.executedCells, row.cells)
}

type RunState = Partial<Omit<CaseRow, 'id' | 'cells'>>

export interface CellChange {
  id: string
  col: string
  value: CellValue
}

type Op =
  | { type: 'cells'; id: string; before: Readonly<Record<string, CellValue>>; after: Readonly<Record<string, CellValue>> }
  | { type: 'insert' | 'delete'; index: number; row: CaseRow }

interface Batch {
  label: string
  ops: Op[]
}

export interface CaseSnapshot {
  rows: readonly CaseRow[]
  dirty: number
  undo: string | undefined
  redo: string | undefined
}

/** ケース表の編集状態。1回の操作(貼り付け100行など)を1回のUndoで戻せるよう、操作単位で記録する */
export class CaseStore {
  private rows: CaseRow[]
  private saved: Map<string, CaseRow['cells']>
  private readonly undoStack: Batch[] = []
  private redoStack: Batch[] = []
  private readonly dirtyIds = new Set<string>()
  /** 実行状態は編集ではないため、削除の取り消しなどで行を戻すときも最新を使う */
  private readonly results = new Map<string, RunState>()
  private readonly listeners = new Set<() => void>()
  private snapshot!: CaseSnapshot
  private seq = 0

  constructor(rows: CaseRow[]) {
    this.rows = rows
    this.saved = new Map(rows.map((r) => [r.id, r.cells]))
    this.publish()
  }

  subscribe = (fn: () => void): (() => void) => {
    this.listeners.add(fn)
    return () => this.listeners.delete(fn)
  }
  getSnapshot = (): CaseSnapshot => this.snapshot

  newRow(cells: CaseRow['cells'] = {}): CaseRow {
    this.seq++
    return { id: `new-${this.seq}`, cells, first: 'PENDING', latest: 'PENDING', attempts: 0, running: false, executedAt: null, executedCells: null }
  }

  /** セル編集と行追加を1操作として適用する */
  edit(label: string, changes: readonly CellChange[], inserted: { index: number; rows: readonly CaseRow[] } = { index: 0, rows: [] }): void {
    const ops: Op[] = inserted.rows.map((row, i) => ({ type: 'insert', index: inserted.index + i, row }))
    const byRow = Map.groupBy(changes, (c) => c.id)
    const current = new Map<string, CaseRow>()
    for (const r of [...this.rows, ...inserted.rows]) if (byRow.has(r.id)) current.set(r.id, r)
    for (const [id, list] of byRow) {
      const row = current.get(id)
      if (!row) continue
      const effective = list.filter((c) => !cellEquals(row.cells[c.col] ?? UNSET, c.value))
      if (effective.length === 0) continue
      ops.push({ type: 'cells', id, before: row.cells, after: { ...row.cells, ...Object.fromEntries(effective.map((c) => [c.col, c.value])) } })
    }
    this.run({ label, ops })
  }

  remove(ids: ReadonlySet<string>): void {
    const ops: Op[] = []
    // 末尾から消し、記録したindexが取り消し時にも正しい位置を指すようにする
    for (let i = this.rows.length - 1; i >= 0; i--) {
      if (ids.has(this.rows[i]!.id)) ops.push({ type: 'delete', index: i, row: this.rows[i]! })
    }
    this.run({ label: `${ops.length}行の削除`, ops })
  }

  undo(): void {
    const batch = this.undoStack.pop()
    if (!batch) return
    this.apply(batch.ops.toReversed().map(invert))
    this.redoStack.push(batch)
    this.publish()
  }

  redo(): void {
    const batch = this.redoStack.pop()
    if (!batch) return
    this.apply(batch.ops)
    this.undoStack.push(batch)
    this.publish()
  }

  /** 実行状態の更新。編集ではないためUndoの対象にしない */
  setResults(patches: ReadonlyMap<string, RunState>): void {
    for (const [id, p] of patches) this.results.set(id, { ...this.results.get(id), ...p })
    this.rows = this.rows.map((r) => (patches.has(r.id) ? { ...r, ...patches.get(r.id) } : r))
    this.publish()
  }

  markSaved(): void {
    this.saved = new Map(this.rows.map((r) => [r.id, r.cells]))
    this.dirtyIds.clear()
    this.publish()
  }

  private run(batch: Batch): void {
    if (batch.ops.length === 0) return
    this.apply(batch.ops)
    this.undoStack.push(batch)
    if (this.undoStack.length > 200) this.undoStack.shift()
    this.redoStack = []
    this.publish()
  }

  private apply(ops: readonly Op[]): void {
    const cells = new Map<string, CaseRow['cells']>()
    const touched = new Set<string>()
    const structural = ops.filter((o) => o.type !== 'cells')
    let rows = this.rows
    if (structural.length > 0) {
      rows = applyStructure(rows, structural.map((o) => (o.type === 'insert' ? { ...o, row: { ...o.row, ...this.results.get(o.row.id) } } : o)))
    }
    for (const op of ops) {
      if (op.type === 'cells') cells.set(op.id, op.after)
      touched.add(op.type === 'cells' ? op.id : op.row.id)
    }
    this.rows = cells.size > 0 ? rows.map((r) => (cells.has(r.id) ? { ...r, cells: cells.get(r.id)! } : r)) : rows

    const present = new Map(this.rows.filter((r) => touched.has(r.id)).map((r) => [r.id, r.cells]))
    for (const id of touched) {
      const now = present.get(id)
      const before = this.saved.get(id)
      const same = now === before || (now !== undefined && before !== undefined && sameCells(now, before))
      if (same) this.dirtyIds.delete(id)
      else this.dirtyIds.add(id)
    }
  }

  private publish(): void {
    this.snapshot = {
      rows: this.rows,
      dirty: this.dirtyIds.size,
      undo: this.undoStack.at(-1)?.label,
      redo: this.redoStack.at(-1)?.label,
    }
    for (const fn of this.listeners) fn()
  }
}

function invert(op: Op): Op {
  if (op.type === 'cells') return { ...op, before: op.after, after: op.before }
  return { ...op, type: op.type === 'insert' ? 'delete' : 'insert' }
}

/** 連続する挿入・削除をまとめて処理し、大量行でも二乗の時間をかけない */
function applyStructure(rows: readonly CaseRow[], ops: readonly Exclude<Op, { type: 'cells' }>[]): CaseRow[] {
  const removed = new Set(ops.filter((o) => o.type === 'delete').map((o) => o.row.id))
  const kept = removed.size > 0 ? rows.filter((r) => !removed.has(r.id)) : [...rows]
  const inserts = ops.filter((o) => o.type === 'insert').toSorted((a, b) => a.index - b.index)
  if (inserts.length === 0) return kept
  const out: CaseRow[] = []
  let k = 0
  for (const op of inserts) {
    while (out.length < op.index && k < kept.length) out.push(kept[k++]!)
    out.push(op.row)
  }
  return out.concat(kept.slice(k))
}

function sameCells(a: CaseRow['cells'], b: CaseRow['cells']): boolean {
  const keys = new Set([...Object.keys(a), ...Object.keys(b)])
  return [...keys].every((k) => cellEquals(a[k] ?? UNSET, b[k] ?? UNSET))
}
