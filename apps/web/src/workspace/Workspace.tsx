import type { ReactNode } from 'react'
import { usePersisted } from '../persist'

interface Layout {
  left: number
  right: number
  bottom: number
  hidden: { left?: boolean; right?: boolean; bottom?: boolean }
}
type Side = 'left' | 'right' | 'bottom'
const LIMITS: Record<Side, [number, number]> = { left: [140, 480], right: [220, 640], bottom: [110, 640] }
const INITIAL: Layout = { left: 210, right: 320, bottom: 230, hidden: {} }
const NAMES: Record<Side, string> = { left: 'ツリー', right: '詳細', bottom: '結果' }

export interface WorkspaceProps {
  storageKey: string
  left: ReactNode
  center: ReactNode
  right: ReactNode
  bottom: ReactNode
}

export function Workspace({ storageKey, left, center, right, bottom }: WorkspaceProps): ReactNode {
  const [layout, setLayout] = usePersisted<Layout>(`layout.${storageKey}`, INITIAL)
  const { hidden } = layout

  const resize = (side: Side, size: number): void => {
    const [min, max] = LIMITS[side]
    setLayout((l) => ({ ...l, [side]: Math.round(Math.max(min, Math.min(size, max))) }))
  }
  const toggle = (side: Side): void =>
    setLayout((l) => ({ ...l, hidden: { ...l.hidden, [side]: !l.hidden[side] } }))

  const maximized = !!(hidden.left && hidden.right && hidden.bottom)
  const [restore, setRestore] = usePersisted<Layout['hidden']>(`restore.${storageKey}`, {})
  const maximize = (): void => {
    if (!maximized) setRestore(hidden)
    setLayout((l) => ({ ...l, hidden: maximized ? restore : { left: true, right: true, bottom: true } }))
  }

  const splitter = (side: Side): ReactNode => {
    const horizontal = side === 'bottom'
    const sign = side === 'left' ? 1 : -1
    return (
      <div
        className={`split split-${side}`} role="separator" tabIndex={0} aria-label={`${NAMES[side]}の幅を変更`}
        aria-orientation={horizontal ? 'horizontal' : 'vertical'} aria-valuenow={layout[side]}
        aria-valuemin={LIMITS[side][0]} aria-valuemax={LIMITS[side][1]}
        onDoubleClick={() => toggle(side)}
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
  const collapse = (side: Side): ReactNode => (
    <button className="pane-toggle" aria-pressed={!hidden[side]} onClick={() => toggle(side)}>
      {NAMES[side]}
    </button>
  )

  return (
    <div className="ws">
      {!hidden.left && <aside className="pane ws-left" aria-label="テスト資産ツリー" style={{ width: layout.left }}>{left}</aside>}
      {!hidden.left && splitter('left')}
      <div className="ws-main">
        <div className="ws-upper">
          <main className="ws-center">{center}</main>
          {!hidden.right && splitter('right')}
          {!hidden.right && <aside className="pane ws-right" aria-label="詳細" style={{ width: layout.right }}>{right}</aside>}
        </div>
        {!hidden.bottom && splitter('bottom')}
        {!hidden.bottom && <section className="pane ws-bottom" aria-label="実行結果と証跡" style={{ height: layout.bottom }}>{bottom}</section>}
      </div>
      <div className="ws-toggles" role="group" aria-label="ペインの表示">{collapse('left')}{collapse('right')}{collapse('bottom')}<button className="pane-toggle" aria-pressed={maximized} title="中央の表だけを広げる" onClick={maximize}>全画面</button></div>
    </div>
  )
}
