import { type CellValue, type ColumnDef, type Definition, formatCell, ruleOf, ruleText, STEP_KIND_TEXT, stepLines } from '@pws/shared'
import { type ReactNode, useCallback, useState } from 'react'
import { api } from '../api'
import { ErrorNote } from '../form'
import { useLoad } from '../useLoad'

export interface Usage { id: string; kind: string; code: string; name: string; indirect?: boolean; inSteps?: boolean; cases?: number }
const PAGE: Record<string, [page: string, name: string]> = { integration: ['integration', '結合テスト'], scenario: ['scenario', 'シナリオテスト'], procedure: ['asset', '共通手順'] }

/** 共通手順や共通データを使っている仕様。変える前に影響を確かめる */
export function Usages({ path }: { path: string }): ReactNode {
  const { data, error } = useLoad(useCallback((signal: AbortSignal) => api<{ items: Usage[] }>('GET', `${path}/usages`, { signal }), [path]))
  if (!data) return error ? <ErrorNote error={error} /> : <p className="empty">読み込んでいます…</p>
  if (data.items.length === 0) return <p className="empty">どの仕様からも使われていません</p>
  return (
    <table className="list" aria-label="利用箇所">
      <thead><tr><th>種類</th><th>コード</th><th>名称</th><th>使い方</th></tr></thead>
      <tbody>{data.items.map((u) => (
        <tr key={u.id}>
          <td>{PAGE[u.kind]![1]}</td><td>{u.code}</td><td><a href={`#${PAGE[u.kind]![0]}/${u.id}`}>{u.name}</a></td>
          <td>{u.cases !== undefined ? [u.inSteps && '手順', u.cases > 0 && `ケース${u.cases.toLocaleString()}件`].filter(Boolean).join('、') : u.indirect ? '別の共通手順を通して' : '直接'}</td>
        </tr>
      ))}</tbody>
    </table>
  )
}

interface Item { version: number; at: string; actor: string | null; diff: Record<string, unknown> }
type Named = { key: string; name?: string; title?: string }

/** 名前の単位で、増えた・消えた・変わったものを挙げる */
function compare(label: string, before: readonly Named[], after: readonly Named[]): string[] {
  const name = (x: Named): string => x.name || x.title || x.key
  const old = new Map(before.map((x) => [x.key, x]))
  const out = [
    ...after.filter((x) => !old.has(x.key)).map((x) => `${label}「${name(x)}」を追加`), ...before.filter((x) => !after.some((y) => y.key === x.key)).map((x) => `${label}「${name(x)}」を削除`),
    ...after.filter((x) => old.has(x.key) && JSON.stringify(old.get(x.key)) !== JSON.stringify(x)).map((x) => `${label}「${name(x)}」を変更`),
  ]
  const common = (a: readonly Named[], b: readonly Named[]): string => a.filter((x) => b.some((y) => y.key === x.key)).map((x) => x.key).join()
  return common(before, after) === common(after, before) ? out : [...out, `${label}の並びを変更`]
}

function summary({ diff: d }: Item): string[] {
  if (d.created) return ['作成']
  if (Array.isArray(d.definition)) {
    const [a, b] = d.definition as [Definition, Definition]
    return [...compare('工程', a.steps, b.steps), ...compare('列', a.columns, b.columns)]
  }
  if (d.restored !== undefined) return [`版${d.restored as number} の内容に戻した`]
  if (d.rows) {
    const { creates, updates, deletes } = d.rows as Record<'creates' | 'updates' | 'deletes', unknown[]>
    return [creates.length > 0 && `${creates.length}行を追加`, updates.length > 0 && `${updates.length}行を変更`, deletes.length > 0 && `${deletes.length}行を削除`].filter((x) => x !== false)
  }
  const [before, after] = (d.before && d.after ? [d.before, d.after] : [{}, d]) as [{ columns?: ColumnDef[] }, { columns?: ColumnDef[]; name?: string; archived?: boolean }]
  const out = [after.name !== undefined && '名称・場所・タグの設定を変更', after.archived === true && '保管', after.archived === false && '保管から戻した'].filter((x) => x !== false)
  return after.columns ? [...out, ...compare('列', before.columns ?? [], after.columns)] : out.length > 0 ? out : ['設定を変更']
}

/** 仕様・共通データの版。過去の版の内容を見て、現在の内容に戻せる */
export function Revisions({ type, path, version, canEdit, onRestored }: { type: 'spec' | 'shared'; path: string; version: number; canEdit: boolean; onRestored: () => void }): ReactNode {
  const { data, error } = useLoad(useCallback((signal: AbortSignal) => api<{ items: Item[] }>('GET', `${path}/history`, { signal }), [path]))
  const [open, setOpen] = useState<number>()
  const [failure, setFailure] = useState<unknown>()
  const restore = async (item: Item): Promise<void> => {
    if (!confirm(`版${item.version}（${new Date(item.at).toLocaleString('ja-JP')}）の内容に戻しますか？ いまの内容も履歴に残ります${type === 'spec' ? '。ケースの値は変わりません' : ''}`)) return
    setFailure(undefined)
    try {
      await api('POST', `${path}/revisions/${item.version}/restore`, { version })
      onRestored()
    } catch (err) {
      setFailure(err)
    }
  }
  if (!data) return error ? <ErrorNote error={error} /> : <p className="empty">読み込んでいます…</p>
  return <>
    <ErrorNote error={failure} />
    <table className="history" aria-label="版の履歴">
      <thead><tr><th>版</th><th>日時</th><th>変更した人</th><th>内容</th><th><span className="sr-only">操作</span></th></tr></thead>
      <tbody>{data.items.flatMap((i, n) => [
        <tr key={i.version}>
          <td>{i.version}{n === 0 && '（現在）'}</td><td>{new Date(i.at).toLocaleString('ja-JP')}</td><td>{i.actor}</td><td>{summary(i).slice(0, 8).map((t) => <div key={t}>{t}</div>)}{summary(i).length > 8 && <div className="muted">ほか{summary(i).length - 8}件</div>}</td>
          <td className="actions">
            {(type === 'spec' || canEdit) && <button aria-expanded={open === i.version} aria-label={`版${i.version}の内容`} onClick={() => setOpen(open === i.version ? undefined : i.version)}>内容を見る</button>}
            {canEdit && n > 0 && <button aria-label={`版${i.version}に戻す`} onClick={() => void restore(i)}>この版に戻す</button>}
          </td>
        </tr>,
        ...(open === i.version ? [<tr key={`${i.version}-body`}><td colSpan={5}><Content path={`${path}/revisions/${i.version}`} /></td></tr>] : []),
      ])}</tbody>
    </table>
  </>
}

type Content = { columns: ColumnDef[]; steps?: Definition['steps']; rows?: { key: string; values: Record<string, unknown> }[] }
function Content({ path }: { path: string }): ReactNode {
  const { data, error } = useLoad(useCallback((signal: AbortSignal) => api<{ content: Content }>('GET', path, { signal }), [path]))
  if (!data) return error ? <ErrorNote error={error} /> : <p className="empty">読み込んでいます…</p>
  const { columns, steps, rows } = data.content
  const heads = columns.filter((c) => rows?.some((r) => r.values[c.key]))
  const show = (c: ColumnDef, v: unknown): string => (c.sensitive && v ? '＊＊＊' : v ? formatCell(v as CellValue, ruleOf(c)) : '')
  return (
    <div className="revision">
      {steps && <><h3>工程</h3><ol>{steps.map((s) => <li key={s.key}>
        {s.day ? `D${s.day} ` : ''}<b>{s.name}</b><small className="muted">　{STEP_KIND_TEXT[s.kind]}</small>
        {stepLines(s, { steps }).map((t, i) => <div key={i} className="val">{t}</div>)}
        {s.assertions.map((a, i) => <div key={i} className="val">✓ {a.name || '検証'}{!a.enabled && '（使わない）'}: {ruleText(a.rule)}</div>)}
      </li>)}</ol>{steps.length === 0 && <p className="muted">なし</p>}</>}
      <h3>列</h3><ul>{columns.map((c) => <li key={c.key}>{c.title || c.key} <code>{c.key}</code>{c.required && <small className="muted">　必須</small>}{c.sensitive && <small className="muted">　機密</small>}{c.options && <small className="muted">　{c.options.join('、')}</small>}</li>)}</ul>{columns.length === 0 && <p className="muted">なし</p>}
      {rows && <><h3>行（{rows.length.toLocaleString()}件）</h3><div className="scroll"><table className="list" aria-label="版の行"><thead><tr><th>行の名前</th>{heads.map((c) => <th key={c.key}>{c.title || c.key}</th>)}</tr></thead>
        <tbody>{rows.slice(0, 200).map((r, i) => <tr key={i}><td>{r.key}</td>{heads.map((c) => <td key={c.key} className="val">{show(c, r.values[c.key])}</td>)}</tr>)}</tbody></table></div>{rows.length > 200 && <p className="muted">ほか{(rows.length - 200).toLocaleString()}件</p>}</>}
    </div>
  )
}
