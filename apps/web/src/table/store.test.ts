import { describe, expect, it } from 'vitest'
import type { CellValue } from '@pws/shared'
import { sameCells, TableStore } from './store'

const text = (v: string): CellValue => ({ k: 'text', v })
interface State { latest: string }
const make = (...ids: string[]): TableStore<State> => {
  const s = new TableStore<State>({ latest: 'PENDING' })
  s.load(ids.map((id) => ({ id, version: 1, cells: { name: text(id) } })))
  return s
}
const ids = (s: TableStore<State>): string => s.getSnapshot().rows.map((r) => r.id).join(',')
const names = (s: TableStore<State>): string[] => s.getSnapshot().rows.map((r) => (r.cells.name as { v: string }).v)
const set = (s: TableStore<State>, id: string, v: string): void => s.edit('編集', [{ id, col: 'name', value: text(v) }])

describe('編集とUndo', () => {
  it('削除中に届いた結果は、削除を取り消した行にも反映される', () => {
    const s = make('a')
    s.remove(new Set(['a']))
    s.setStates(new Map([['a', { latest: 'PASS' }]]))
    s.undo()
    expect(s.getSnapshot().rows[0]!.state.latest).toBe('PASS')
  })
  it('複数セルと行追加を1回のUndoで戻し、Redoで再現する', () => {
    const s = make('a', 'b')
    const added = s.newRow()
    s.edit('貼り付け', [{ id: 'b', col: 'name', value: text('B') }, { id: added.id, col: 'name', value: text('C') }], { index: 2, rows: [added] })
    expect(names(s)).toEqual(['a', 'B', 'C'])
    expect(s.getSnapshot()).toMatchObject({ dirty: 2, undo: '貼り付け' })
    s.undo()
    expect(names(s)).toEqual(['a', 'b'])
    expect(s.getSnapshot().dirty).toBe(0)
    s.redo()
    expect(names(s)).toEqual(['a', 'B', 'C'])
  })
  it('離れた行の削除を元の位置に戻す', () => {
    const s = make('a', 'b', 'c', 'd', 'e')
    s.remove(new Set(['a', 'c', 'e']))
    expect(ids(s)).toBe('b,d')
    s.undo()
    expect(ids(s)).toBe('a,b,c,d,e')
    s.redo()
    expect(ids(s)).toBe('b,d')
  })
  it('値を元に戻せば未保存に数えない', () => {
    const s = make('a')
    set(s, 'a', 'A')
    expect(s.getSnapshot().dirty).toBe(1)
    set(s, 'a', 'a')
    expect(s.getSnapshot().dirty).toBe(0)
  })
})

describe('保存', () => {
  it('変更を保存した行は、編集中と見なさない', () => {
    const s = make('a')
    set(s, 'a', 'A')
    const edited = s.getSnapshot().rows[0]!
    expect(edited.saved).not.toBe(edited.cells)
    s.markSaved(s.pending(), { a: 2 })
    const row = s.getSnapshot().rows[0]!
    expect(row.saved).toBe(row.cells)
  })
  it('追加・変更・削除だけを差分にし、追加行の位置を直前の行で示す', () => {
    const s = make('a', 'b', 'c')
    const [x, y] = [s.newRow({ name: text('x') }), s.newRow({ name: text('y') })]
    s.edit('追加', [], { index: 1, rows: [x, y] })
    set(s, 'b', 'B')
    s.edit('未設定', [{ id: 'b', col: 'other', value: { k: 'unset' } }])
    s.remove(new Set(['c']))
    expect(s.pending()).toEqual({
      creates: [{ id: x.id, afterId: 'a', cells: x.cells }, { id: y.id, afterId: x.id, cells: y.cells }],
      updates: [{ id: 'b', version: 1, cells: { name: text('B') } }],
      deletes: [{ id: 'c', version: 1 }],
    })
  })
  it('送信中に加えた編集は、未保存のまま残る', () => {
    const s = make('a')
    set(s, 'a', '1')
    const sent = s.pending()
    set(s, 'a', '2')
    s.markSaved(sent, { a: 2 })
    expect(s.getSnapshot().dirty).toBe(1)
    expect(s.pending().updates).toEqual([{ id: 'a', version: 2, cells: { name: text('2') } }])
  })
  it('削除を保存したあとに取り消すと、同じIDの追加として送る', () => {
    const s = make('a', 'b')
    s.remove(new Set(['b']))
    s.markSaved(s.pending(), { b: 2 })
    expect(s.getSnapshot().dirty).toBe(0)
    s.undo()
    expect(s.pending()).toMatchObject({ creates: [{ id: 'b', afterId: 'a' }], updates: [], deletes: [] })
  })
  it('保存後のUndoは、保存前の値への変更として送る', () => {
    const s = make('a')
    set(s, 'a', 'A')
    s.markSaved(s.pending(), { a: 2 })
    s.undo()
    expect(s.pending().updates).toEqual([{ id: 'a', version: 2, cells: { name: text('a') } }])
  })
  it('取り込み後は相手の版を元に差分を作り、取り込み前へは戻せない', () => {
    const s = make('a', 'b', 'c')
    set(s, 'a', '自分')
    set(s, 'b', '自分')
    s.remove(new Set(['c']))
    s.rebase([
      { id: 'a', current: { version: 5, cells: { name: text('相手'), other: text('o') } }, cells: { name: text('自分'), other: text('o') } },
      { id: 'b', current: null, cells: { name: text('自分') } },
      { id: 'c', current: { version: 3, cells: { name: text('相手') } }, cells: { name: text('相手') } },
    ])
    expect(s.pending()).toEqual({ creates: [{ id: 'b', afterId: 'a', cells: { name: text('自分') } }], updates: [{ id: 'a', version: 5, cells: { name: text('自分') } }], deletes: [] })
    expect(s.getSnapshot().undo).toBeUndefined()
    expect(ids(s)).toBe('a,b,c')
  })
})

it('未設定の列は、項目がない場合と同じとみなす', () => {
  expect(sameCells({ a: { k: 'unset' } }, {})).toBe(true)
  expect(sameCells({ a: text('') }, {})).toBe(false)
})

it('10,000行への貼り付けとUndoが1秒以内に終わる', () => {
  const s = make(...Array.from({ length: 10_000 }, (_, i) => `r${i}`))
  const start = performance.now()
  const added = Array.from({ length: 10_000 }, () => s.newRow())
  s.edit('貼り付け', added.map((r) => ({ id: r.id, col: 'name', value: text('x') })), { index: 5000, rows: added })
  s.pending()
  s.undo()
  expect(s.getSnapshot().rows).toHaveLength(10_000)
  expect(performance.now() - start).toBeLessThan(1000)
})
