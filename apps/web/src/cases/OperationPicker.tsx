import type { ColumnDef, Definition, StepDef } from '@pws/shared'
import { type ReactNode, useCallback, useEffect, useRef, useState } from 'react'
import { ErrorNote } from '../form'
import { nextKey } from '../table/ColumnDefs'
import { useLoad } from '../useLoad'
import { type Catalog, columnType, type Field, getContracts, inputsOf, type Operation, outputsOf } from './contracts'

export const SIDE_EFFECT = { read: '参照のみ', write: '更新あり', unclassified: '更新あり（未分類）' } as const

/** 重ならない参照名を作る。使えない文字は置き換える */
export function uniqueKey(base: string, used: ReadonlySet<string>): string {
  const clean = base.replace(/[^\w-]/g, '_').replace(/^[^A-Za-z]+/, '') || 'step'
  for (let n = 1; ; n++) {
    const key = n === 1 ? clean : `${clean}_${n}`
    if (!used.has(key)) return key
  }
}

/** 選んだ操作から、工程・ケースの列・割当・検証をまとめて作る */
export function addOperation(def: Definition, op: Operation, inputs: readonly Field[], outputs: readonly Field[], at: number): Definition {
  const columns = [...def.columns]
  const take = (f: Field, role: 'input' | 'expected'): string => {
    const base = f.path.split('.').at(-1)!
    // 同じ名前の入力列があれば使い回す。期待値の列は工程ごとに分ける
    const same = role === 'input' && columns.find((c) => c.key === base && c.role === 'input')
    if (same) return same.key
    const reserved = ['code', 'name', 'note', 'tags', 'latest', 'first']
    const key = uniqueKey(role === 'input' ? base : `exp_${base}`, new Set([...columns.map((c) => c.key), ...reserved]))
    const column: ColumnDef = { key: /^[A-Za-z]/.test(key) ? key : nextKey(columns), title: role === 'input' ? f.label : `期待 ${f.label}`, role, ...columnType(f), required: false, sensitive: f.secret }
    columns.push(column)
    return column.key
  }
  const key = uniqueKey(op.externalId, new Set(def.steps.map((s) => s.key)))
  const step: StepDef = {
    kind: 'operation', key, name: op.summary || op.externalId, operationId: op.id,
    inputs: Object.fromEntries(inputs.map((f) => [f.path, { from: 'ref', path: `input.${take(f, 'input')}` }])),
    assertions: outputs.map((f) => ({ name: f.label, enabled: true, rule: { op: 'eq', actual: { from: 'ref', path: `steps.${key}.${f.path}` }, expected: { from: 'ref', path: `expected.${take(f, 'expected')}` } } })),
  }
  return { columns, steps: def.steps.toSpliced(at, 0, step) }
}

export function OperationPicker({ projectId, catalog, onPick, onClose }: { projectId: string; catalog: Catalog; onPick: (op: Operation, inputs: Field[], outputs: Field[]) => void; onClose: () => void }): ReactNode {
  const ref = useRef<HTMLDialogElement>(null)
  useEffect(() => ref.current?.showModal(), [])
  const [q, setQ] = useState('')
  const [op, setOp] = useState<Operation>()
  const words = q.toLowerCase().split(/\s+/)
  const found = catalog.operations.filter((o) => o.enabled && words.every((w) => `${o.externalId} ${o.summary} ${o.category ?? ''} ${o.tags.join(' ')}`.toLowerCase().includes(w)))
  return (
    <dialog ref={ref} className="dialog wide" aria-label="操作の追加" onCancel={onClose}>
      <h2>操作の追加</h2>
      <div className="picker">
        <div>
          <input autoFocus type="search" aria-label="操作を検索" placeholder="名前・分類・タグで検索" value={q} onChange={(e) => setQ(e.target.value)} />
          <ul role="listbox" aria-label="操作">
            {found.map((o) => (
              <li key={o.id} role="none">
                <button role="option" aria-selected={o.id === op?.id} onClick={() => setOp(o)}>
                  <b>{o.summary || o.externalId}</b><small>{catalog.systems.find((s) => s.id === o.systemId)?.name}・{o.kind === 'query' ? 'DB照会' : '画面操作'}・{SIDE_EFFECT[o.sideEffect]}</small>
                </button>
              </li>
            ))}
            {found.length === 0 && <li className="muted">{catalog.operations.length === 0 ? '「環境・設定」で操作を同期すると、ここに表示されます' : '一致する操作がありません'}</li>}
          </ul>
        </div>
        {op ? <Mapping key={op.id} projectId={projectId} op={op} onDone={(i, o) => onPick(op, i, o)} /> : <p className="empty">左から操作を選んでください</p>}
      </div>
      <div className="line end"><button onClick={onClose}>閉じる</button></div>
    </dialog>
  )
}

function Mapping({ projectId, op, onDone }: { projectId: string; op: Operation; onDone: (inputs: Field[], outputs: Field[]) => void }): ReactNode {
  const { data, error } = useLoad(useCallback((signal: AbortSignal) => getContracts(projectId, op.id, signal), [projectId, op.id]))
  const [off, setOff] = useState<ReadonlySet<string>>(new Set())
  const [checks, setChecks] = useState<ReadonlySet<string>>(new Set())
  if (!data) return error ? <ErrorNote error={error} /> : <p className="empty">読み込んでいます…</p>
  const [inputs, outputs] = [inputsOf(data), outputsOf(op.kind, data).filter((f) => f.type !== 'array' && f.type !== 'object')]
  const toggle = (set: ReadonlySet<string>, p: string): ReadonlySet<string> => (set.has(p) ? set.difference(new Set([p])) : new Set(set).add(p))
  return (
    <div className="mapping">
      <h3>ケースの列にする入力</h3>
      {inputs.length === 0 && <p className="muted">入力はありません</p>}
      {inputs.map((f) => (
        <label key={f.path} className="check"><input type="checkbox" checked={!off.has(f.path)} onChange={() => setOff(toggle(off, f.path))} />{f.label}{f.label !== f.path && <code>{f.path}</code>}{f.required && <em>必須</em>}{f.secret && <em>機密</em>}</label>
      ))}
      <h3>期待値と比べる結果</h3>
      {outputs.length === 0 && <p className="muted">結果はありません</p>}
      {outputs.map((f) => <label key={f.path} className="check"><input type="checkbox" checked={checks.has(f.path)} onChange={() => setChecks(toggle(checks, f.path))} />{f.label}{f.label !== f.path && <code>{f.path}</code>}</label>)}
      <button className="primary" onClick={() => onDone(inputs.filter((f) => !off.has(f.path)), outputs.filter((f) => checks.has(f.path)))}>手順に追加</button>
    </div>
  )
}
