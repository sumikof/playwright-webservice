import { cellEquals, type CellValue, UNSET } from '@pws/shared'
import type { GridRow } from '../grid/DataGrid'

export type Cells = Readonly<Record<string, CellValue>>
/** S はケースの実行状態など、編集の対象ではない付随情報 */
export interface TableRow<S = object> extends GridRow {
  state: S
  /** 保存済みの内容。未保存の新しい行は null */
  saved: Cells | null
}

export interface CellChange {
  id: string
  col: string
  value: CellValue
}
/** サーバーへ送る差分 */
export interface Pending {
  creates: { id: string; afterId: string | null; cells: Cells }[]
  updates: { id: string; version: number; cells: Cells }[]
  deletes: { id: string; version: number }[]
}

type Op =
  | { type: 'cells'; id: string; before: Cells; after: Cells }
  | { type: 'insert' | 'delete'; index: number; row: { id: string; cells: Cells } }
interface Batch {
  label: string
  ops: Op[]
}
export interface TableSnapshot<S> {
  rows: readonly TableRow<S>[]
  dirty: number
  undo: string | undefined
  redo: string | undefined
}

/** 表の編集状態。1回の操作(貼り付け100行など)を1回のUndoで戻せるよう、操作単位で記録する */
export class TableStore<S = object> {
  private rows: readonly TableRow<S>[] = []
  private readonly saved = new Map<string, { cells: Cells; version: number }>()
  private readonly states = new Map<string, S>()
  private undoStack: Batch[] = []
  private redoStack: Batch[] = []
  private readonly dirtyIds = new Set<string>()
  private readonly listeners = new Set<() => void>()
  private snapshot!: TableSnapshot<S>

  constructor(private readonly initialState: S) {
    this.publish()
  }

  subscribe = (fn: () => void): (() => void) => {
    this.listeners.add(fn)
    return () => this.listeners.delete(fn)
  }
  getSnapshot = (): TableSnapshot<S> => this.snapshot

  /** 行の集合が変わった一覧を、読み込んだ内容に置き換える。編集しない表に使う */
  replace(rows: Parameters<TableStore<S>['load']>[0]): void {
    this.rows = []
    this.saved.clear()
    this.states.clear()
    this.load(rows)
  }

  /** サーバーから読み込んだ行を末尾へ加える */
  load(rows: readonly { id: string; version: number; cells: Cells; state?: S }[]): void {
    for (const r of rows) {
      this.saved.set(r.id, r)
      if (r.state) this.states.set(r.id, r.state)
    }
    this.rows = this.rows.concat(rows.map((r) => this.build(r.id, r.cells)))
    this.publish()
  }

  newRow(cells: Cells = {}): { id: string; cells: Cells } {
    return { id: crypto.randomUUID(), cells }
  }

  /** セル編集と行追加を1操作として適用する */
  edit(label: string, changes: readonly CellChange[], inserted: { index: number; rows: readonly { id: string; cells: Cells }[] } = { index: 0, rows: [] }): void {
    const ops: Op[] = inserted.rows.map((row, i) => ({ type: 'insert', index: inserted.index + i, row }))
    const byRow = Map.groupBy(changes, (c) => c.id)
    const current = new Map<string, Cells>()
    for (const r of [...this.rows, ...inserted.rows]) if (byRow.has(r.id)) current.set(r.id, r.cells)
    for (const [id, list] of byRow) {
      const before = current.get(id)
      if (!before) continue
      const effective = list.filter((c) => !cellEquals(before[c.col] ?? UNSET, c.value))
      if (effective.length === 0) continue
      ops.push({ type: 'cells', id, before, after: { ...before, ...Object.fromEntries(effective.map((c) => [c.col, c.value])) } })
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

  /** 付随情報の更新。編集ではないためUndoの対象にしない。消した行を戻したときも最新を使う */
  setStates(states: ReadonlyMap<string, S>): void {
    for (const [id, s] of states) this.states.set(id, s)
    this.rows = this.rows.map((r) => (states.has(r.id) ? { ...r, state: states.get(r.id)! } : r))
    this.publish()
  }

  pending(): Pending {
    const out: Pending = { creates: [], updates: [], deletes: [] }
    const present = new Set<string>()
    let previous: string | null = null
    for (const r of this.rows) {
      const saved = this.saved.get(r.id)
      if (!saved) out.creates.push({ id: r.id, afterId: previous, cells: r.cells })
      else {
        present.add(r.id)
        const cells = this.dirtyIds.has(r.id) ? changedCells(saved.cells, r.cells) : {}
        if (Object.keys(cells).length > 0) out.updates.push({ id: r.id, version: saved.version, cells })
      }
      previous = r.id
    }
    for (const id of this.dirtyIds) {
      const saved = this.saved.get(id)
      if (saved && !present.has(id)) out.deletes.push({ id, version: saved.version })
    }
    return out
  }

  /** 応答を受け取れなかった送信は、同じキーで送り直す。サーバーは二重に処理しない */
  private unanswered: { body: string; key: string } | undefined
  requestKey(pending: Pending): string {
    const body = JSON.stringify(pending)
    if (this.unanswered?.body !== body) this.unanswered = { body, key: crypto.randomUUID() }
    return this.unanswered.key
  }
  answered(): void {
    this.unanswered = undefined
  }

  /** 送った内容だけを保存済みにする。送信中に加えた編集は未保存のまま残る */
  markSaved(sent: Pending, versions: Readonly<Record<string, number>>): void {
    for (const c of sent.creates) this.saved.set(c.id, { cells: c.cells, version: versions[c.id]! })
    for (const u of sent.updates) this.saved.set(u.id, { cells: { ...this.saved.get(u.id)!.cells, ...u.cells }, version: versions[u.id]! })
    for (const d of sent.deletes) this.saved.delete(d.id)
    this.refresh([...sent.creates, ...sent.updates, ...sent.deletes].map((r) => r.id))
  }

  /**
   * 他の人の変更を取り込んだ状態から編集し直す。current=null は相手が削除した行。
   * cells=null は行を消す。取り込みより前へ戻すと相手の変更を消すため、Undoの記録は捨てる
   */
  rebase(items: readonly { id: string; current: { cells: Cells; version: number } | null; cells: Cells | null }[]): void {
    const next = new Map(items.map((i) => [i.id, i]))
    for (const i of items) {
      if (i.current) this.saved.set(i.id, i.current)
      else this.saved.delete(i.id)
    }
    this.rows = this.rows.flatMap((r) => {
      const i = next.get(r.id)
      next.delete(r.id)
      return !i ? [r] : i.cells ? [this.build(r.id, i.cells)] : []
    }).concat([...next.values()].flatMap((i) => (i.cells ? [this.build(i.id, i.cells)] : [])))
    this.undoStack = []
    this.redoStack = []
    this.refresh(items.map((i) => i.id))
  }
  versionOf = (id: string): number | undefined => this.saved.get(id)?.version
  savedCells = (id: string): Cells | undefined => this.saved.get(id)?.cells

  private build(id: string, cells: Cells): TableRow<S> {
    const saved = this.saved.get(id)?.cells ?? null
    // 値が同じなら同じ物を指し、編集の有無を参照の比較だけで判断できるようにする
    return { id, cells, state: this.states.get(id) ?? this.initialState, saved: saved && saved !== cells && sameCells(saved, cells) ? cells : saved }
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
    const structural = ops.filter((o) => o.type !== 'cells')
    const cells = new Map(ops.flatMap((o) => (o.type === 'cells' ? [[o.id, o.after] as const] : [])))
    if (structural.length > 0) this.rows = this.applyStructure(structural)
    if (cells.size > 0) this.rows = this.rows.map((r) => (cells.has(r.id) ? { ...r, cells: cells.get(r.id)! } : r))
    this.markDirty(ops.map((o) => (o.type === 'cells' ? o.id : o.row.id)))
  }

  /** 連続する挿入・削除をまとめて処理し、大量行でも二乗の時間をかけない */
  private applyStructure(ops: readonly Exclude<Op, { type: 'cells' }>[]): readonly TableRow<S>[] {
    const removed = new Set(ops.filter((o) => o.type === 'delete').map((o) => o.row.id))
    const kept = this.rows.filter((r) => !removed.has(r.id))
    const inserts = ops.filter((o) => o.type === 'insert').toSorted((a, b) => a.index - b.index)
    const out: TableRow<S>[] = []
    let k = 0
    for (const op of inserts) {
      while (out.length < op.index && k < kept.length) out.push(kept[k++]!)
      out.push(this.build(op.row.id, op.row.cells))
    }
    return out.concat(kept.slice(k))
  }

  private refresh(ids: readonly string[]): void {
    const touched = new Set(ids)
    this.rows = this.rows.map((r) => (touched.has(r.id) ? this.build(r.id, r.cells) : r))
    this.markDirty(ids)
    this.publish()
  }

  private markDirty(ids: readonly string[]): void {
    const touched = new Set(ids)
    const present = new Map(this.rows.filter((r) => touched.has(r.id)).map((r) => [r.id, r.cells]))
    for (const id of touched) {
      const now = present.get(id)
      const before = this.saved.get(id)?.cells
      if (now === before || (now && before && sameCells(now, before))) this.dirtyIds.delete(id)
      else this.dirtyIds.add(id)
    }
  }

  private publish(): void {
    this.snapshot = { rows: this.rows, dirty: this.dirtyIds.size, undo: this.undoStack.at(-1)?.label, redo: this.redoStack.at(-1)?.label }
    for (const fn of this.listeners) fn()
  }
}

function invert(op: Op): Op {
  if (op.type === 'cells') return { ...op, before: op.after, after: op.before }
  return { ...op, type: op.type === 'insert' ? 'delete' : 'insert' }
}

const keysOf = (a: Cells, b: Cells): string[] => [...new Set([...Object.keys(a), ...Object.keys(b)])]
export const changedKeys = (a: Cells, b: Cells): string[] => keysOf(a, b).filter((k) => !cellEquals(a[k] ?? UNSET, b[k] ?? UNSET))
const changedCells = (a: Cells, b: Cells): Cells => Object.fromEntries(changedKeys(a, b).map((k) => [k, b[k] ?? UNSET]))
export const sameCells = (a: Cells, b: Cells): boolean => a === b || changedKeys(a, b).length === 0
