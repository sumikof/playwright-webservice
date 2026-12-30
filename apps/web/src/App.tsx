import { type ReactNode, useEffect, useState } from 'react'
import { CaseWorkspace } from './cases/CaseWorkspace'
import { usePersisted } from './persist'
import { ScenarioWorkspace } from './scenario/ScenarioWorkspace'

const DENSITY = { 高密度: 24, 標準: 28, ゆったり: 34 } as const
const MENU = [['home', 'ホーム'], ['integration', '結合テスト'], ['scenario', 'シナリオテスト'], ['plan', 'テスト計画'], ['result', '実行結果'], ['asset', '共通資産'], ['settings', '環境・設定']] as const
const READY = new Set<string>(['integration', 'scenario'])
const route = (): string => (READY.has(location.hash.slice(1)) ? location.hash.slice(1) : 'integration')

export function App(): ReactNode {
  const [page, setPage] = useState(route)
  const [density, setDensity] = usePersisted<keyof typeof DENSITY>('density', '高密度')
  const [theme, setTheme] = usePersisted<'light' | 'dark'>('theme', 'light')
  useEffect(() => {
    const on = (): void => setPage(route())
    addEventListener('hashchange', on)
    return () => removeEventListener('hashchange', on)
  }, [])
  return (
    <div className="app" data-theme={theme} data-density={density}>
      <header className="top">
        <strong>テスト管理</strong>
        <span className="ctx">販売管理刷新 ／ 結合テスト環境</span>
        <nav aria-label="メインメニュー">
          {MENU.map(([id, name]) =>
            READY.has(id)
              ? <a key={id} href={`#${id}`} aria-current={page === id ? 'page' : undefined}>{name}</a>
              : <span key={id} aria-disabled title="Phase 0のプロトタイプには含まれません">{name}</span>,
          )}
        </nav>
        <span className="mock" title="表示しているデータ、実行、保存はすべて模擬です">プロトタイプ（模擬データ）</span>
        <label>密度<select value={density} onChange={(e) => setDensity(e.target.value as keyof typeof DENSITY)}>{Object.keys(DENSITY).map((d) => <option key={d}>{d}</option>)}</select></label>
        <button onClick={() => setTheme(theme === 'light' ? 'dark' : 'light')}>{theme === 'light' ? '暗い配色' : '明るい配色'}</button>
      </header>
      {page === 'integration' ? <CaseWorkspace rowHeight={DENSITY[density]} /> : <ScenarioWorkspace />}
    </div>
  )
}
