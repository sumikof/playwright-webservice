import { type FormEvent, type ReactNode, useId, useState } from 'react'
import { ApiError, messageOf } from './api'

export type Values = Record<string, string>

export function ErrorNote({ error }: { error: unknown }): ReactNode {
  if (!error) return null
  return (
    <p className="error-note" role="alert">
      {messageOf(error)}
      {error instanceof ApiError && error.status >= 500 && error.requestId && <small>（問い合わせ番号 {error.requestId}）</small>}
    </p>
  )
}

/** 送信中の二重送信を防ぎ、サーバーが示した項目の横に理由を出す */
export function Form({ onSubmit, submit, children, className = 'form' }: {
  onSubmit: (values: Values, form: HTMLFormElement) => Promise<void>
  submit: string
  children: (issue: (name: string) => string | undefined) => ReactNode
  className?: string
}): ReactNode {
  const [error, setError] = useState<unknown>()
  const [busy, setBusy] = useState(false)
  const run = async (e: FormEvent<HTMLFormElement>): Promise<void> => {
    e.preventDefault()
    const form = e.currentTarget
    setBusy(true)
    setError(undefined)
    try {
      await onSubmit(Object.fromEntries(new FormData(form)) as Values, form)
    } catch (err) {
      setError(err)
    } finally {
      setBusy(false)
    }
  }
  const issues = error instanceof ApiError ? error.issues : []
  return (
    <form className={className} onSubmit={(e) => void run(e)}>
      {children((name) => issues.find((i) => i.path === name || i.path.startsWith(`${name}.`))?.message)}
      <ErrorNote error={error} />
      <button className="primary" disabled={busy}>{busy ? '処理中…' : submit}</button>
    </form>
  )
}

export function Field({ label, issue, hint, children }: {
  label: string
  issue?: string | undefined
  hint?: string
  children: (props: { id: string; 'aria-invalid': boolean; 'aria-describedby'?: string }) => ReactNode
}): ReactNode {
  const id = useId()
  return (
    <div className="f">
      <label htmlFor={id}>{label}</label>
      {children({ id, 'aria-invalid': issue !== undefined, ...((issue || hint) && { 'aria-describedby': `${id}-n` }) })}
      {(issue || hint) && <small id={`${id}-n`} className={issue ? 'bad' : 'muted'}>{issue ?? hint}</small>}
    </div>
  )
}
