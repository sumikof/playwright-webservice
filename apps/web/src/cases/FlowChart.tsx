import { edgesOf, type StepDef } from '@pws/shared'
import type { ReactNode } from 'react'

export interface FlowNode { key: string; name: string; day?: number | undefined; after?: StepDef['after']; tone?: string; status?: string }
const [W, H, GAP_X, GAP_Y] = [150, 34, 56, 22]

/** 直前の工程に続くだけの手順なら、一覧で足りる */
export const branches = (steps: readonly FlowNode[]): boolean => {
  const edges = [...edgesOf(steps as never).values()]
  const from = edges.flat().map((e) => e.key)
  return edges.some((e) => e.length > 1) || new Set(from).size < from.length || edges.filter((e) => e.length === 0).length > 1
}

/** 工程の流れ。左から右へ、先に終わる工程ほど左に置く */
export function FlowChart({ steps, selected, onSelect }: { steps: readonly FlowNode[]; selected?: string | undefined; onSelect: (key: string) => void }): ReactNode {
  const edges = edgesOf(steps as never)
  const level = new Map<string, number>()
  // 循環した手順を編集している途中でも、止まらずに描く
  const visit = (key: string, trail: ReadonlySet<string>): number => {
    const known = level.get(key)
    if (known !== undefined) return known
    const own = Math.max(0, ...(edges.get(key) ?? []).filter((e) => edges.has(e.key) && !trail.has(e.key)).map((e) => visit(e.key, new Set(trail).add(e.key)) + 1))
    level.set(key, own)
    return own
  }
  const rows: number[] = []
  const at = new Map(steps.map((s) => {
    const x = visit(s.key, new Set([s.key]))
    const y = (rows[x] = (rows[x] ?? 0) + 1) - 1
    return [s.key, { x: x * (W + GAP_X) + 4, y: y * (H + GAP_Y) + 4 }]
  }))
  const width = rows.length * (W + GAP_X) - GAP_X + 8
  const height = Math.max(1, ...rows) * (H + GAP_Y) + 4
  return (
    <div className="chart" role="group" aria-label="工程の流れ">
      <div style={{ position: 'relative', width, height }}>
        <svg width={width} height={height} aria-hidden>
          {steps.flatMap((s) => (edges.get(s.key) ?? []).map((e) => {
            const [a, b] = [at.get(e.key), at.get(s.key)!]
            if (!a) return null
            // 間の工程をまたぐ線は、箱に隠れないよう下を通す
            const between = [...at.values()].some((p) => p.x > a.x && p.x < b.x && p.y === b.y)
            const [x1, y1, x2, y2] = [a.x + W, a.y + H / 2, b.x, b.y + H / 2]
            const low = b.y + H + 9
            return (
              <g key={`${e.key}>${s.key}>${e.branch ?? ''}`}>
                <path d={between ? `M${x1} ${y1}C${x1 + GAP_X / 2} ${y1} ${x1 + 8} ${low} ${x1 + GAP_X} ${low}H${x2 - GAP_X}C${x2 - 8} ${low} ${x2 - GAP_X / 2} ${y2} ${x2} ${y2}` : `M${x1} ${y1}C${x1 + GAP_X / 2} ${y1} ${x2 - GAP_X / 2} ${y2} ${x2} ${y2}`} />
                {e.branch && (between ? <text x={x1 + GAP_X + 4} y={low - 2}>{e.branch}</text> : <text x={x2 - 3} y={y2 - 4} textAnchor="end">{e.branch}</text>)}
              </g>
            )
          }))}
        </svg>
        {steps.map((s) => {
          const p = at.get(s.key)!
          return <button key={s.key} type="button" className={s.key === selected ? 'on' : ''} aria-pressed={s.key === selected} style={{ left: p.x, top: p.y, width: W, height: H }} title={s.name} onClick={() => onSelect(s.key)}><span>{s.name}</span><small className={s.tone}>{[s.day ? `D${s.day}` : '', s.status].filter(Boolean).join(' ')}</small></button>
        })}
      </div>
    </div>
  )
}
