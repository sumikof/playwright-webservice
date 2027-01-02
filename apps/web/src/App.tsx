import { hasRole, ROLE_NAMES } from '@pws/shared'
import { type ReactNode, useCallback, useEffect, useState } from 'react'
import { AccountMenu } from './account/AccountMenu'
import { ChangePassword, Login } from './account/Login'
import { ssoResult } from './account/sso'
import { Environments } from './admin/Environments'
import { Members } from './admin/Members'
import { Audit } from './admin/Audit'
import { Retention } from './admin/Retention'
import { ScenarioSettings } from './admin/ScenarioSettings'
import { Tokens } from './admin/Tokens'
import { SystemAdmin } from './admin/SystemAdmin'
import { api, ApiError, type Me, onSessionLost, setCsrf, messageOf } from './api'
import { CaseWorkspace } from './cases/CaseWorkspace'
import { ErrorNote } from './form'
import { canLeave } from './leave'
import { initPreferences, usePersisted } from './persist'
import { Results } from './results/Results'
import { Assets } from './shared-data/Assets'
import { Home } from './home/Home'
import { isPhone, Mobile } from './mobile/Mobile'
import { Plans } from './plans/Plans'

const DENSITY = { 高密度: 24, 標準: 28, ゆったり: 34 } as const
const MENU = [['home', 'ホーム'], ['integration', '結合テスト'], ['scenario', 'シナリオテスト'], ['plan', 'テスト計画'], ['result', '実行結果'], ['asset', '共通資産'], ['settings', '環境・設定'], ['system', 'システム管理']] as const
type Page = (typeof MENU)[number][0]
/** #画面/対象のID/その中の対象。URLを渡せば同じ対象を開ける */
interface Route { page: Page; id: string | undefined; sub?: string | undefined }
const route = (): Route => {
  const [page, id, sub] = location.hash.slice(1).split('/')
  return MENU.some(([p]) => p === page) ? { page: page as Page, id: id || undefined, sub } : { page: 'home', id: undefined }
}

type Session = { state: 'loading' } | { state: 'signedOut'; expired: boolean } | { state: 'failed'; error: unknown } | { state: 'ready'; me: Me }

async function loadSession(): Promise<Session> {
  try {
    const me = await api<Me>('GET', '/me')
    setCsrf(me.csrfToken)
    initPreferences(me.id, me.preferences)
    return { state: 'ready', me }
  } catch (error) {
    return error instanceof ApiError && error.status === 401 ? { state: 'signedOut', expired: false } : { state: 'failed', error }
  }
}

export function App(): ReactNode {
  const [session, setSession] = useState<Session>({ state: 'loading' })
  const [{ page, id, sub }, setRoute] = useState(route)
  const [changing, setChanging] = useState(false)
  const [density, setDensity] = usePersisted<keyof typeof DENSITY>('density', '高密度')
  const [theme, setTheme] = usePersisted<'light' | 'dark'>('theme', 'light')
  const [projectId, setProjectId] = usePersisted<string>('project', '')

  const [phone, setPhone] = useState(isPhone)
  const [sso, setSso] = useState(ssoResult)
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
  if (session.state === 'signedOut') return shell(<Login expired={session.expired} sso={sso} onDone={async () => { setSso(undefined); await refresh() }} />)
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
    if (page === 'system' && me.isSystemAdmin && id === 'audit') return <Audit />
    if (page === 'system' && me.isSystemAdmin) return <SystemAdmin onChanged={() => void refresh()} />
    if (!project) return <main className="page"><p className="empty">所属するプロジェクトがありません。管理者に追加を依頼してください</p></main>
    const common = { key: project.id, projectId: project.id, role: project.role, rowHeight: DENSITY[density] }
    if (page === 'home') return <Home key={project.id} projectId={project.id} role={project.role} />
    if (page === 'integration' || page === 'scenario') return <CaseWorkspace {...common} key={`${project.id}/${page}`} kind={page} specId={id} caseId={sub} onSelect={open} />
    if (page === 'plan') return <Plans {...common} planId={id} onSelect={open} />
    if (page === 'result') return <Results {...common} batchId={id} onSelect={open} />
    if (page === 'asset') return <Assets {...common} id={id} onSelect={open} />
    if (id === 'audit' && hasRole(project.role, 'admin')) return <Audit key={project.id} projectId={project.id} />
    return (
      <main className="page">
        <h1>環境・設定</h1>
        {hasRole(project.role, 'admin') && <p><a className="button" href="#settings/audit">監査ログを見る</a></p>}
        <Environments key={`e${project.id}`} projectId={project.id} role={project.role} />
        <ScenarioSettings key={`s${project.id}`} projectId={project.id} role={project.role} />
        {hasRole(project.role, 'admin') && <Retention key={`r${project.id}`} projectId={project.id} />}
        <Tokens key={`t${project.id}`} projectId={project.id} role={project.role} />
        {hasRole(project.role, 'admin') && <Members key={project.id} projectId={project.id} onChanged={() => void refresh()} />}
      </main>
    )
  }
  const projects = me.projects.length > 0 && (
    <select aria-label="プロジェクト" value={project!.id} onChange={(e) => { if (canLeave()) { setProjectId(e.target.value); open(undefined, true) } }}>
      {me.projects.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
    </select>
  )
  if (phone && project) {
    const shown = page === 'plan' || page === 'result' ? page : 'home'
    return shell(<div className="phone">
      <header>{projects}<details className="account"><summary>{me.displayName}</summary><div className="popover"><button onClick={() => setTheme(theme === 'light' ? 'dark' : 'light')}>{theme === 'light' ? '暗い配色' : '明るい配色'}</button><button onClick={() => setPhone(false)}>PC用の画面を開く</button><button onClick={() => void logout()}>ログアウト</button></div></details></header>
      {page !== shown && <p className="note">この画面はPCで使います。スマートフォンでは進捗と結果を確かめられます</p>}
      <Mobile key={project.id} projectId={project.id} page={shown} id={id} sub={sub} />
      <nav aria-label="メインメニュー">{([['home', 'ホーム'], ['plan', 'テスト計画'], ['result', '実行結果']] as const).map(([k, name]) => <a key={k} href={`#${k}`} aria-current={shown === k ? 'page' : undefined}>{name}</a>)}</nav>
    </div>)
  }
  return shell(
    <>
      <header className="top">
        <strong>テスト管理</strong>
        {page !== 'settings' && page !== 'system' && <h1 className="sr-only">{MENU.find(([p]) => p === page)![1]}</h1>}
        {projects}
        <nav aria-label="メインメニュー">
          {menu.map(([id, name]) =>
            <a key={id} href={`#${id}`} aria-current={page === id ? 'page' : undefined}>{name}</a>,
          )}
        </nav>
        <label>密度<select value={density} onChange={(e) => setDensity(e.target.value as keyof typeof DENSITY)}>{Object.keys(DENSITY).map((d) => <option key={d}>{d}</option>)}</select></label>
        <button onClick={() => setTheme(theme === 'light' ? 'dark' : 'light')}>{theme === 'light' ? '暗い配色' : '明るい配色'}</button>
        <details className="account">
          <summary>{me.displayName}</summary>
          <div className="popover">
            {project && <p className="muted">{ROLE_NAMES[project.role]}</p>}
            <AccountMenu me={me} onPassword={() => setChanging(true)} onLogout={() => void logout()} />
          </div>
        </details>
      </header>
      {sso && <p className={`notice ${sso.ok ? '' : 'notice-warn'}`} role={sso.ok ? 'status' : 'alert'}><span>{sso.message}</span><button onClick={() => setSso(undefined)}>閉じる</button></p>}
      {content()}
    </>,
  )
}
