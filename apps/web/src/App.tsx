import { hasRole, ROLE_NAMES } from '@pws/shared'
import { type ReactNode, useCallback, useEffect, useState } from 'react'
import { ChangePassword, Login } from './account/Login'
import { Environments } from './admin/Environments'
import { Members } from './admin/Members'
import { SystemAdmin } from './admin/SystemAdmin'
import { api, ApiError, type Me, onSessionLost, setCsrf, messageOf } from './api'
import { CaseWorkspace } from './cases/CaseWorkspace'
import { ErrorNote } from './form'
import { canLeave } from './leave'
import { initPreferences, usePersisted } from './persist'
import { Results } from './results/Results'
import { SharedData } from './shared-data/SharedData'
import { ScenarioWorkspace } from './scenario/ScenarioWorkspace'

const DENSITY = { 高密度: 24, 標準: 28, ゆったり: 34 } as const
const MENU = [['home', 'ホーム'], ['integration', '結合テスト'], ['scenario', 'シナリオテスト'], ['plan', 'テスト計画'], ['result', '実行結果'], ['asset', '共通資産'], ['settings', '環境・設定'], ['system', 'システム管理']] as const
type Page = (typeof MENU)[number][0]
/** 模擬データで動く試作。サーバーに接続した画面へ順次置き換える */
const MOCK = new Set<Page>(['scenario'])
const READY = new Set<Page>([...MOCK, 'integration', 'result', 'asset', 'settings', 'system'])
/** #画面/対象のID。URLを渡せば同じ対象を開ける */
interface Route { page: Page; id: string | undefined }
const route = (): Route => {
  const [page, id] = location.hash.slice(1).split('/')
  return READY.has(page as Page) ? { page: page as Page, id } : { page: 'integration', id: undefined }
}

type Session = { state: 'loading' } | { state: 'signedOut'; expired: boolean } | { state: 'failed'; error: unknown } | { state: 'ready'; me: Me }

async function loadSession(): Promise<Session> {
  try {
    const me = await api<Me>('GET', '/me')
    setCsrf(me.csrfToken)
    initPreferences(me.preferences)
    return { state: 'ready', me }
  } catch (error) {
    return error instanceof ApiError && error.status === 401 ? { state: 'signedOut', expired: false } : { state: 'failed', error }
  }
}

export function App(): ReactNode {
  const [session, setSession] = useState<Session>({ state: 'loading' })
  const [{ page, id }, setRoute] = useState(route)
  const [changing, setChanging] = useState(false)
  const [density, setDensity] = usePersisted<keyof typeof DENSITY>('density', '高密度')
  const [theme, setTheme] = usePersisted<'light' | 'dark'>('theme', 'light')
  const [projectId, setProjectId] = usePersisted<string>('project', '')

  const refresh = useCallback(() => loadSession().then(setSession), [])
  useEffect(() => {
    onSessionLost(() => setSession((s) => (s.state === 'signedOut' ? s : { state: 'signedOut', expired: s.state === 'ready' })))
    void loadSession().then(setSession)
  }, [])
  useEffect(() => {
    let current = location.hash
    const on = (): void => {
      if (location.hash === current) return
      if (canLeave()) {
        current = location.hash
        setRoute(route())
      } else history.replaceState(null, '', current || '#')
    }
    addEventListener('hashchange', on)
    return () => removeEventListener('hashchange', on)
  }, [])
  const open = useCallback((target: string | undefined, replace = false) => {
    const hash = `#${route().page}${target ? `/${target}` : ''}`
    if (!replace) location.hash = hash
    else {
      history.replaceState(null, '', hash)
      setRoute(route())
    }
  }, [])

  const shell = (children: ReactNode): ReactNode => <div className="app" data-theme={theme} data-density={density}>{children}</div>
  if (session.state === 'loading') return shell(<p className="empty">読み込んでいます…</p>)
  if (session.state === 'signedOut') return shell(<Login expired={session.expired} onDone={refresh} />)
  if (session.state === 'failed') return shell(<main className="gate"><ErrorNote error={session.error} /><button onClick={() => void refresh()}>もう一度読み込む</button></main>)

  const { me } = session
  if (me.mustChangePassword || changing) {
    return shell(<ChangePassword forced={me.mustChangePassword} onDone={async () => { setChanging(false); await refresh() }} />)
  }
  // 失敗したのにログイン画面を出すと、セッションが残っていることに気付けない
  const logout = async (): Promise<void> => {
    try {
      await api('POST', '/auth/logout', { keepalive: true })
      setSession({ state: 'signedOut', expired: false })
    } catch (err) {
      if (!(err instanceof ApiError && err.status === 401)) alert(`ログアウトできませんでした。${messageOf(err)}`)
    }
  }
  const project = me.projects.find((p) => p.id === projectId) ?? me.projects[0]
  const menu = MENU.filter(([id]) => id !== 'system' || me.isSystemAdmin)
  const content = (): ReactNode => {
    if (page === 'system' && me.isSystemAdmin) return <SystemAdmin onChanged={() => void refresh()} />
    if (page === 'scenario') return <ScenarioWorkspace />
    if (!project) return <main className="page"><p className="empty">所属するプロジェクトがありません。管理者に追加を依頼してください</p></main>
    const common = { key: project.id, projectId: project.id, role: project.role, rowHeight: DENSITY[density] }
    if (page === 'integration') return <CaseWorkspace {...common} specId={id} onSelect={open} />
    if (page === 'result') return <Results {...common} batchId={id} onSelect={open} />
    if (page === 'asset') return <SharedData {...common} />
    return (
      <main className="page">
        <h1>環境・設定</h1>
        <Environments key={`e${project.id}`} projectId={project.id} role={project.role} />
        {hasRole(project.role, 'admin') && <Members key={project.id} projectId={project.id} onChanged={() => void refresh()} />}
      </main>
    )
  }
  return shell(
    <>
      <header className="top">
        <strong>テスト管理</strong>
        {me.projects.length > 0 && (
          <select aria-label="プロジェクト" value={project!.id} onChange={(e) => { if (canLeave()) { setProjectId(e.target.value); open(undefined, true) } }}>
            {me.projects.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
          </select>
        )}
        <nav aria-label="メインメニュー">
          {menu.map(([id, name]) =>
            READY.has(id)
              ? <a key={id} href={`#${id}`} aria-current={page === id ? 'page' : undefined}>{name}</a>
              : <span key={id} aria-disabled title="まだ使えません">{name}</span>,
          )}
        </nav>
        {MOCK.has(page) && <span className="mock" title="この画面のデータ、実行、保存はすべて模擬です">試作（模擬データ）</span>}
        <label>密度<select value={density} onChange={(e) => setDensity(e.target.value as keyof typeof DENSITY)}>{Object.keys(DENSITY).map((d) => <option key={d}>{d}</option>)}</select></label>
        <button onClick={() => setTheme(theme === 'light' ? 'dark' : 'light')}>{theme === 'light' ? '暗い配色' : '明るい配色'}</button>
        <details className="account">
          <summary>{me.displayName}</summary>
          <div className="popover">
            {project && <p className="muted">{ROLE_NAMES[project.role]}</p>}
            <button onClick={() => setChanging(true)}>パスワードの変更</button>
            <button onClick={() => void logout()}>ログアウト</button>
          </div>
        </details>
      </header>
      {content()}
    </>,
  )
}
