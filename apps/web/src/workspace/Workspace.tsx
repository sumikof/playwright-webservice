import { createContext, type ReactNode, use } from 'react'
import { usePersisted } from '../persist'

interface Layout {
  left: number
  right: number
  bottom: number
  hidden: { left?: boolean; right?: boolean; bottom?: boolean }
  /** 全画面にする前の表示。戻すときに使う */
  restore?: Layout['hidden']
}
type Side = 'left' | 'right' | 'bottom'
const LIMITS: Record<Side, [number, number]> = { left: [140, 480], right: [220, 640], bottom: [110, 640] }
const INITIAL: Layout = { left: 210, right: 320, bottom: 230, hidden: {} }
const NAMES: Record<Side, string> = { left: 'ツリー', right: '詳細', bottom: '結果' }

const toggled = (l: Layout, side: Side): Layout => ({ ...l, hidden: { ...l.hidden, [side]: !l.hidden[side] } })
type Store = [Layout, (next: (prev: Layout) => Layout) => void]
const Context = createContext<Store>([INITIAL, () => {}])

/** 左のツリーと、右側の作業領域。作業領域が入れ替わっても、ツリーの開閉や検索を保つ */
export function Workspace({ storageKey, left, children }: { storageKey: string; left: ReactNode; children: ReactNode }): ReactNode {
  const store = usePersisted<Layout>(`layout.${storageKey}`, INITIAL)
  const [layout] = store
  return (
    <Context value={store}>
      <div className="ws">
        {!layout.hidden.left && <aside className="pane ws-left" aria-label="ツリー" style={{ width: layout.left }}>{left}</aside>}
        {!layout.hidden.left && <Splitter side="left" />}
        {children}
      </div>
    </Context>
  )
}

function Splitter({ side }: { side: Side }): ReactNode {
  const [layout, setLayout] = use(Context)
  const resize = (side: Side, size: number): void => {
    const [min, max] = LIMITS[side]
    setLayout((l) => ({ ...l, [side]: Math.round(Math.max(min, Math.min(size, max))) }))
  }
  const horizontal = side === 'bottom'
  const sign = side === 'left' ? 1 : -1
  return (
    <div
      className={`split split-${side}`} role="separator" tabIndex={0} aria-label={`${NAMES[side]}の幅を変更`}
      aria-orientation={horizontal ? 'horizontal' : 'vertical'} aria-valuenow={layout[side]}
      aria-valuemin={LIMITS[side][0]} aria-valuemax={LIMITS[side][1]}
      onDoubleClick={() => setLayout((l) => toggled(l, side))}
      onKeyDown={(e) => {
        const d = { ArrowLeft: -16, ArrowRight: 16, ArrowUp: -16, ArrowDown: 16 }[e.key]
        if (d) resize(side, layout[side] + d * sign)
      }}
      onPointerDown={(e) => {
        e.preventDefault()
        const el = e.currentTarget
        const start = horizontal ? e.clientY : e.clientX
        const from = layout[side]
        el.setPointerCapture(e.pointerId)
        const move = (ev: PointerEvent): void => resize(side, from + ((horizontal ? ev.clientY : ev.clientX) - start) * sign)
        el.addEventListener('pointermove', move)
        el.addEventListener('pointerup', () => el.removeEventListener('pointermove', move), { once: true })
      }}
    />
  )
}

export interface PanesProps { center: ReactNode; right?: ReactNode; bottom?: ReactNode }

/** 作業領域の中央・詳細・結果 */
export function Panes({ center, right, bottom }: PanesProps): ReactNode {
  const [layout, setLayout] = use(Context)
  // 内容のないペインは、設定にかかわらず出さない
  const hidden = { ...layout.hidden, ...(!right && { right: true }), ...(!bottom && { bottom: true }) }
  const maximized = !!(hidden.left && hidden.right && hidden.bottom)
  const maximize = (): void => setLayout(({ restore, ...l }) => (maximized ? { ...l, hidden: restore ?? {} } : { ...l, restore: l.hidden, hidden: { left: true, right: true, bottom: true } }))
  const collapse = (side: Side): ReactNode => (
    <button className="pane-toggle" aria-pressed={!hidden[side]} onClick={() => setLayout((l) => toggled(l, side))}>
      {NAMES[side]}
    </button>
  )

  return (
    <>
      <div className="ws-main">
        <div className="ws-upper">
          <main className="ws-center">{center}</main>
          {!hidden.right && <Splitter side="right" />}
          {!hidden.right && <aside className="pane ws-right" aria-label="詳細" style={{ width: layout.right }}>{right}</aside>}
        </div>
        {!hidden.bottom && <Splitter side="bottom" />}
        {!hidden.bottom && <section className="pane ws-bottom" aria-label="実行結果と証跡" style={{ height: layout.bottom }}>{bottom}</section>}
      </div>
      <div className="ws-toggles" role="group" aria-label="ペインの表示">{collapse('left')}{right && collapse('right')}{bottom && collapse('bottom')}<button className="pane-toggle" aria-pressed={maximized} title="中央の表だけを広げる" onClick={maximize}>全画面</button></div>
    </>
  )
}
