import type { ProjectRole } from '@pws/shared'

/** 外部の認証で確かめた人 */
export interface External {
  provider: 'ldap' | 'oidc'
  issuer: string
  subject: string
  /** ログインに使う名前。表示のためだけに使う */
  name: string | null
  displayName: string
  email: string | null
  groups: string[]
}

export interface Directory {
  issuer: string
  label: string
  /** 試した回数を数える単位。書き方が違っても同じ人なら同じ値にする。扱えない名前なら undefined */
  keyOf(name: string): string | undefined
  /** 名前かパスワードが違えば undefined。接続できないときは例外 */
  authenticate(name: string, password: string): Promise<External | undefined>
}

export interface OpenIdProvider {
  issuer: string
  label: string
  /** 利用者を送る先と、戻ってきたときに照合する値 */
  begin(): Promise<{ url: string; check: OidcCheck }>
  /** 戻ってきたURLを確かめる。正しくなければ例外 */
  complete(search: string, check: OidcCheck): Promise<External>
}
export interface OidcCheck { state: string; nonce: string; verifier: string }

/** all: 全員、admin: システム管理者だけ(緊急用)、off: 使わない */
export type LocalMode = 'all' | 'admin' | 'off'

export interface AuthSettings {
  local: LocalMode
  ldap?: Directory | undefined
  oidc?: OpenIdProvider | undefined
  /** 認証に成功した未知の人。reject: 管理者が結び付けるまで入れない、create: 所属のない利用者を作る */
  unknownUser: 'reject' | 'create'
}

export const LOCAL_ONLY: AuthSettings = { local: 'all', unknownUser: 'reject' }

/** 大文字と小文字を区別しない比較のため、ADのグループ名は小文字にそろえる */
export const groupKey = (issuer: string, name: string): string => (issuer.startsWith('ldap:') ? name.toLowerCase() : name)
export type GroupRole = { externalGroup: string; role: ProjectRole }
