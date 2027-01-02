import { type FormEvent, type KeyboardEvent, type ReactNode, useCallback, useEffect, useRef, useState } from 'react'
import { api } from '../api'
import { ErrorNote, Field, Form } from '../form'
import { useLoad } from '../useLoad'
import type { Folder, SpecSummary } from './api'
import type { SpecKind } from './Steps'

const NOUN: Record<SpecKind, [name: string, short: string]> = { integration: ['テスト仕様', '仕様'], scenario: ['シナリオ', 'シナリオ'], procedure: ['共通手順', '共通手順'] }

type Dialog = { type: 'folder' | 'spec'; folderId: string | null } | { type: 'editFolder'; folder: Folder } | { type: 'editSpec'; spec: SpecSummary }

/** 設定を変えた仕様。from は変える前の版 */
export interface Edited { id: string; from: number; now: { version: number; code: string; name: string } }

/** フォルダとテスト仕様のツリー */
export function SpecTree({ projectId, kind, selected, onSelect, canEdit, refresh, onEdited }: {
  onEdited: (r: Edited) => void
  projectId: string; kind: SpecKind; selected: string | undefined; onSelect: (id: string | undefined, replace?: boolean) => void; canEdit: boolean
  /** 値が変わったら読み直す */
  refresh: unknown
}): ReactNode {
  const base = `/projects/${projectId}`
  const [noun, short] = NOUN[kind]
  const { data, error, reload } = useLoad(useCallback(async (signal: AbortSignal) => {
    const [folders, specs] = await Promise.all([api<{ items: Folder[] }>('GET', `${base}/folders?kind=${kind}`, { signal }), api<{ items: SpecSummary[] }>('GET', `${base}/specs?kind=${kind}`, { signal })])
    return { folders: folders.items, specs: specs.items }
  }, [base, kind]))
  useEffect(() => { if (refresh) reload() }, [refresh, reload])
  const [closed, setClosed] = useState<ReadonlySet<string>>(new Set())
  const [q, setQ] = useState('')
  const [tag, setTag] = useState('')
  const [dialog, setDialog] = useState<Dialog>()
  const [folderId, setFolderId] = useState<string | null>(null)

  // Tab で止まるのは1行だけにし、行の間は矢印キーで動く。仕様が多くても、Tab の数回で表へ進める
  const tree = useRef<HTMLDivElement>(null)
  const tabStop = (row: Element | null): void => {
    const rows = [...(tree.current?.querySelectorAll('.tree-row') ?? [])]
    const stop = row ?? rows.find((r) => r.contains(document.activeElement)) ?? tree.current?.querySelector('.on')?.closest('.tree-row') ?? rows[0]
    for (const r of rows) for (const b of r.querySelectorAll('button')) b.tabIndex = r === stop ? 0 : -1
  }
  useEffect(() => tabStop(null))
  const onKey = (e: KeyboardEvent): void => {
    const items = [...tree.current!.querySelectorAll<HTMLButtonElement>('[role=treeitem]')]
    const at = items.indexOf(e.target as HTMLButtonElement)
    if (at < 0 || e.altKey || e.ctrlKey || e.metaKey) return
    const open = items[at]!.getAttribute('aria-expanded')
    if ((e.key === 'ArrowRight' && open === 'false') || (e.key === 'ArrowLeft' && open === 'true')) items[at]!.click()
    else {
      const to = { ArrowDown: at + 1, ArrowUp: at - 1, Home: 0, End: items.length - 1 }[e.key]
      if (to === undefined) return
      items[to]?.focus()
    }
    e.preventDefault()
  }

  const first = data?.specs[0]?.id
  useEffect(() => { if (!selected && first) onSelect(first, true) }, [first, selected, onSelect])
  if (!data) return error ? <ErrorNote error={error} /> : <p className="empty">読み込んでいます…</p>
  const { folders, specs } = data
  const word = q.trim().toLowerCase()
  const tags = [...new Set(specs.flatMap((s) => s.tags))].sort((a, b) => a.localeCompare(b, 'ja'))
  const chosen = tags.includes(tag) ? tag : ''
  const hit = (s: SpecSummary): boolean => (chosen === '' || s.tags.includes(chosen)) && (word === '' || `${s.code} ${s.name} ${s.tags.join(' ')}`.toLowerCase().includes(word))
  const narrowed = word !== '' || chosen !== ''
  const holds = (id: string): boolean => specs.some((s) => s.folderId === id && hit(s)) || folders.some((f) => f.parentId === id && holds(f.id))

  const level = (parentId: string | null, depth: number): ReactNode => (
    <>
      {folders.filter((f) => f.parentId === parentId && (!narrowed || holds(f.id))).map((f) => {
        const open = narrowed || !closed.has(f.id)
        return (
          <div key={f.id} role="none">
            <div className="tree-row">
              <button
                role="treeitem" aria-expanded={open} aria-selected={false} className="tree-item folder" style={{ paddingLeft: 8 + depth * 14 }}
                onClick={() => { setFolderId(f.id); setClosed((c) => (open ? new Set(c).add(f.id) : c.difference(new Set([f.id])))) }}
              ><span>{open ? '▾' : '▸'} {f.name}</span></button>
              {canEdit && <button className="more" aria-label={`${f.name}の設定`} onClick={() => setDialog({ type: 'editFolder', folder: f })}>…</button>}
            </div>
            {open && level(f.id, depth + 1)}
          </div>
        )
      })}
      {specs.filter((s) => s.folderId === parentId && hit(s)).map((s) => (
        <div key={s.id} className="tree-row" role="none">
          <button
            role="treeitem" aria-selected={s.id === selected} className={`tree-item ${s.id === selected ? 'on' : ''}`} style={{ paddingLeft: 8 + depth * 14 }} title={[`${s.code} ${s.name}`, ...s.tags.map((t) => `#${t}`)].join(' ')}
            onClick={() => { setFolderId(s.folderId); onSelect(s.id) }}
          ><span>{s.name}{s.tags.map((t) => <i key={t} className="tag">{t}</i>)}</span>{kind !== 'procedure' && <small>{s.caseCount.toLocaleString()}</small>}</button>
          {canEdit && <button className="more" aria-label={`${s.name}の設定`} onClick={() => setDialog({ type: 'editSpec', spec: s })}>…</button>}
        </div>
      ))}
    </>
  )
  return (
    <>
      <div className="tree-tools">
        <input type="search" aria-label={`${noun}を検索`} placeholder={`${short}を検索`} value={q} onChange={(e) => setQ(e.target.value)} />
        {tags.length > 0 && <select aria-label="タグで絞り込む" value={chosen} onChange={(e) => setTag(e.target.value)}><option value="">すべてのタグ</option>{tags.map((t) => <option key={t} value={t}>{t}</option>)}</select>}
        {canEdit && <><button onClick={() => setDialog({ type: 'spec', folderId })}>＋{short}</button><button onClick={() => setDialog({ type: 'folder', folderId })}>＋フォルダ</button></>}
      </div>
      <ErrorNote error={error} />
      <div role="tree" aria-label={noun} ref={tree} onKeyDown={onKey} onFocus={(e) => tabStop(e.target.closest('.tree-row'))}>{level(null, 0)}</div>
      {specs.length === 0 && <p className="empty">{canEdit ? `「＋${short}」から${noun}を作成してください` : `${noun}がまだありません`}</p>}
      {dialog && (
        <TreeDialog
          dialog={dialog} {...{ base, kind, folders, selected }} onEdited={onEdited} onClose={() => setDialog(undefined)}
          onDone={(id) => { setDialog(undefined); reload(); if (id !== undefined) onSelect(id ?? undefined) }}
        />
      )}
    </>
  )
}

const tagsOf = (v: string | undefined): string[] => [...new Set((v ?? '').split(/[,、]/).map((t) => t.trim()).filter((t) => t !== ''))]

function TreeDialog({ dialog: d, base, kind, folders, selected, onClose, onDone, onEdited }: { onEdited: (r: Edited) => void;  dialog: Dialog; base: string; kind: SpecKind; folders: Folder[]; selected: string | undefined; onClose: () => void; /** null は、開いている仕様を閉じる */
  onDone: (selectId?: string | null) => void }): ReactNode {
  const ref = useRef<HTMLDialogElement>(null)
  const [error, setError] = useState<unknown>()
  useEffect(() => ref.current?.showModal(), [])
  const path = (f: Folder): string => { const p = folders.find((x) => x.id === f.parentId); return p ? `${path(p)} / ${f.name}` : f.name }
  const parent = d.type === 'editFolder' ? d.folder.parentId : d.type === 'editSpec' ? d.spec.folderId : d.folderId
  const isSpec = d.type === 'spec' || d.type === 'editSpec'
  const spec = d.type === 'editSpec' ? d.spec : undefined
  const [noun] = NOUN[kind]
  const title = { folder: 'フォルダの作成', spec: `${noun}の作成`, editFolder: 'フォルダの設定', editSpec: `${noun}の設定` }[d.type]
  const remove = async (): Promise<void> => {
    try {
      if (d.type === 'editFolder') await api('DELETE', `${base}/folders/${d.folder.id}`)
      if (spec) {
        if (!confirm(`${spec.name} を保管しますか？ 一覧に表示されなくなります。ケースと実行結果は残ります`)) return
        await api('PATCH', `${base}/specs/${spec.id}`, { version: spec.version, body: { archived: true } })
      }
      onDone(spec && spec.id === selected ? null : undefined)
    } catch (err) {
      setError(err)
    }
  }
  return (
    <dialog ref={ref} className="dialog" aria-label={title} onCancel={onClose} onSubmit={(e: FormEvent) => e.stopPropagation()}>
      <h2>{title}</h2>
      <Form submit={d.type.startsWith('edit') ? '変更する' : '作成する'} onSubmit={async (v) => {
        const place = v.folderId || null
        if (d.type === 'folder') { await api('POST', `${base}/folders`, { body: { kind, parentId: place, name: v.name } }); return onDone() }
        if (d.type === 'spec') return onDone((await api<{ id: string }>('POST', `${base}/specs`, { body: { kind, folderId: place, code: v.code, name: v.name, tags: tagsOf(v.tags) } })).id)
        if (d.type === 'editFolder') await api('PATCH', `${base}/folders/${d.folder.id}`, { version: d.folder.version, body: { name: v.name, parentId: place } })
        if (spec) {
          const { version } = await api<{ version: number }>('PATCH', `${base}/specs/${spec.id}`, { version: spec.version, body: { code: v.code, name: v.name, folderId: place, tags: tagsOf(v.tags) } })
          onEdited({ id: spec.id, from: spec.version, now: { version, code: v.code!, name: v.name! } })
        }
        onDone()
      }}>
        {(issue) => <>
          {isSpec && <Field label="コード" hint="例: IT-ORD-01" issue={issue('code')}>{(p) => <input {...p} name="code" defaultValue={spec?.code} required autoFocus />}</Field>}
          <Field label="名称" issue={issue('name')}>{(p) => <input {...p} name="name" defaultValue={spec?.name ?? (d.type === 'editFolder' ? d.folder.name : '')} required />}</Field>
          {isSpec && <Field label="タグ" hint="「、」で区切ると、いくつでも付けられます" issue={issue('tags')}>{(p) => <input {...p} name="tags" defaultValue={spec?.tags.join('、') ?? ''} />}</Field>}
          <Field label="場所" issue={issue('folderId') ?? issue('parentId')}>{(p) => (
            <select {...p} name="folderId" defaultValue={parent ?? ''}><option value="">（最上位）</option>{folders.filter((f) => d.type !== 'editFolder' || f.id !== d.folder.id).map((f) => <option key={f.id} value={f.id}>{path(f)}</option>)}</select>
          )}</Field>
        </>}
      </Form>
      <ErrorNote error={error} />
      <div className="line end">
        {d.type.startsWith('edit') && <button className="left" onClick={() => void remove()}>{isSpec ? '保管する' : '削除する'}</button>}
        <button onClick={onClose}>閉じる</button>
      </div>
    </dialog>
  )
}
