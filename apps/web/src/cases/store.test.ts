import { describe, expect, it } from 'vitest'
import type { CellValue } from '@pws/shared'
import { type CaseRow, CaseStore, isStale } from './store'

const text = (v: string): CellValue => ({ k: 'text', v })
const row = (id: string): CaseRow => ({
  id, cells: { name: text(id) }, first: 'PENDING', latest: 'PENDING', attempts: 0, running: false, executedAt: null, executedCells: null,
})
const make = (...ids: string[]): CaseStore => new CaseStore(ids.map(row))
const ids = (s: CaseStore): string => s.getSnapshot().rows.map((r) => r.id).join(',')
const names = (s: CaseStore): string[] => s.getSnapshot().rows.map((r) => (r.cells.name as { v: string }).v)

describe('CaseStore', () => {
  it('削除中に届いた結果は、削除を取り消した行にも反映される', () => {
    const s = make('a')
    s.setResults(new Map([['a', { running: true }]]))
    s.remove(new Set(['a']))
    s.setResults(new Map([['a', { running: false, latest: 'PASS', attempts: 1 }]]))
    s.undo()
    expect(s.getSnapshot().rows[0]).toMatchObject({ running: false, latest: 'PASS', attempts: 1 })
  })

  it('実行後に編集した行だけを古い結果とみなし、元に戻せば現在の結果に戻る', () => {
    const s = make('a', 'b')
    const at = (i: number): CaseRow => s.getSnapshot().rows[i]!
    s.edit('未実行の編集', [{ id: 'b', col: 'name', value: text('B') }])
    expect(isStale(at(1))).toBe(false)
    s.setResults(new Map([['a', { latest: 'PASS', attempts: 1, executedCells: at(0).cells }]]))
    expect(isStale(at(0))).toBe(false)
    s.edit('編集', [{ id: 'a', col: 'name', value: text('A') }])
    expect(isStale(at(0))).toBe(true)
    s.edit('同じ値へ戻す', [{ id: 'a', col: 'name', value: text('a') }])
    expect(isStale(at(0))).toBe(false)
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

  it('途中への複数行挿入の順序を保つ', () => {
    const s = make('a', 'b')
    const [x, y] = [s.newRow({ name: text('x') }), s.newRow({ name: text('y') })]
    s.edit('複製', [], { index: 1, rows: [x, y] })
    expect(names(s)).toEqual(['a', 'x', 'y', 'b'])
    s.undo()
    expect(ids(s)).toBe('a,b')
  })

  it('変化のない編集は履歴にも未保存にも数えず、元の値に戻せば未保存でなくなる', () => {
    const s = make('a')
    s.edit('編集', [{ id: 'a', col: 'name', value: text('a') }])
    expect(s.getSnapshot().undo).toBeUndefined()
    s.edit('編集', [{ id: 'a', col: 'name', value: text('z') }])
    expect(s.getSnapshot().dirty).toBe(1)
    s.edit('編集', [{ id: 'a', col: 'name', value: text('a') }])
    expect(s.getSnapshot().dirty).toBe(0)
  })

  it('実行結果の更新後もUndoできる', () => {
    const s = make('a')
    s.edit('編集', [{ id: 'a', col: 'name', value: text('z') }])
    s.setResults(new Map([['a', { latest: 'PASS' }]]))
    s.undo()
    expect(s.getSnapshot().rows[0]).toMatchObject({ latest: 'PASS', cells: { name: text('a') } })
  })
})
