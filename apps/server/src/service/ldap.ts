import { Client, type Entry, InvalidCredentialsError } from 'ldapts'
import { AppError } from './errors.js'
import { type Directory, type External, groupKey } from './external-auth.js'

export interface LdapOptions {
  /** ldaps:// か ldap://。後者は必ず StartTLS で暗号化する。複数あれば、つながらないときに次を試す */
  urls: readonly string[]
  domain: string
  baseDn: string
  label: string
  /** 検索用のアカウント。なければ、本人の権限で検索する */
  service?: { dn: string; password: string } | undefined
}

/** objectGUID(16バイト)をADの表示形式にする。先頭の3つは下位のバイトから並ぶ */
export const guidOf = (b: Buffer): string => {
  const hex = (start: number, end: number, little: boolean): string => { const x = Buffer.from(b.subarray(start, end)); return (little ? x.reverse() : x).toString('hex') }
  return [hex(0, 4, true), hex(4, 6, true), hex(6, 8, true), hex(8, 10, false), hex(10, 16, false)].join('-')
}
export const escapeFilter = (s: string): string => s.replace(/[\\*()\0]/g, (c) => `\\${c.charCodeAt(0).toString(16).padStart(2, '0')}`)

const first = (v: Entry[string] | undefined): string | null => {
  const x = Array.isArray(v) ? v[0] : v
  return x === undefined || x.length === 0 ? null : x.toString()
}
/** `user`、`user@corp.example`、`CORP\user` のどれでも受ける。別のドメインは扱わない */
export function accountOf(input: string, domain: string): string | undefined {
  const name = input.trim().replace(/^[^\\]*\\/, '')
  const at = name.lastIndexOf('@')
  if (at >= 0 && name.slice(at + 1).toLowerCase() !== domain.toLowerCase()) return undefined
  const account = (at < 0 ? name : name.slice(0, at)).trim()
  // ADのアカウント名に使えない文字と、見えない文字。ADは見えない文字を無視して比べることがある
  return account === '' || /["/\\[\]:;|=,+*?<>@\p{C}\p{Default_Ignorable_Code_Point}]/u.test(account) ? undefined : account
}
/** 試した回数を数える単位。ADが同じ人とみなす書き方（大文字・全角・アクセント記号・空白）を1つにまとめる */
export const accountKey = (account: string): string => account.normalize('NFKD').replace(/\p{M}/gu, '').replace(/\s+/g, ' ').toLowerCase()

/** パスワードは合っているが、ADの規則で入れない場合だけ、理由を本人に示す */
const MUST_CHANGE = /\bdata (532|773)\b/
const MAX_ACTIVE = 10

export class LdapDirectory implements Directory {
  readonly issuer: string
  readonly label: string
  private active = 0
  constructor(private readonly o: LdapOptions) {
    this.issuer = `ldap:${o.domain.toLowerCase()}`
    this.label = o.label
  }

  keyOf(input: string): string | undefined {
    const account = accountOf(input, this.o.domain)
    return account && accountKey(account)
  }

  private async open(url: string): Promise<Client> {
    const client = new Client({ url, timeout: 5000, connectTimeout: 5000 })
    try {
      // 検証に使う証明書は NODE_EXTRA_CA_CERTS で加える。ldap:// のまま認証情報を送らない
      if (!url.startsWith('ldaps:')) await client.startTLS({})
      return client
    } catch (err) {
      await client.unbind().catch(() => {})
      throw err
    }
  }

  private async connected<T>(work: (client: Client) => Promise<T>): Promise<T> {
    let failure: unknown
    for (const url of this.o.urls) {
      let client: Client | undefined
      try {
        client = await this.open(url)
        return await work(client)
      } catch (err) {
        // 認証の失敗を、別のサーバーで試し直さない
        if (err instanceof InvalidCredentialsError || err instanceof AppError) throw err
        failure = err
      } finally {
        await client?.unbind().catch(() => {})
      }
    }
    throw failure
  }

  private async find(client: Client, account: string): Promise<Entry | undefined> {
    const { searchEntries } = await client.search(this.o.baseDn, {
      filter: `(&(objectClass=user)(!(objectClass=computer))(sAMAccountName=${escapeFilter(account)}))`, sizeLimit: 2,
      attributes: ['objectGUID', 'sAMAccountName', 'displayName', 'mail'], explicitBufferAttributes: ['objectGUID'],
    })
    const [e] = searchEntries
    // ADが同じとみなしても、試した回数を別に数えている書き方なら受けない
    return searchEntries.length === 1 && accountKey(first(e!.sAMAccountName) ?? '') === accountKey(account) ? e : undefined
  }

  private async describe(client: Client, e: Entry): Promise<External> {
    // 入れ子のグループも、ADの側でたどる
    const { searchEntries: groups } = await client.search(this.o.baseDn, {
      filter: `(&(objectClass=group)(member:1.2.840.113556.1.4.1941:=${escapeFilter(e.dn)}))`, attributes: ['sAMAccountName'], paged: true,
    })
    const guid = Array.isArray(e.objectGUID) ? e.objectGUID[0] : e.objectGUID
    if (!Buffer.isBuffer(guid) || guid.length !== 16) throw new Error('objectGUID is missing')
    const name = first(e.sAMAccountName)
    return {
      provider: 'ldap', issuer: this.issuer, subject: guidOf(guid), name, displayName: first(e.displayName) ?? name!, email: first(e.mail),
      groups: groups.flatMap((g) => { const n = first(g.sAMAccountName); return n ? [groupKey(this.issuer, n)] : [] }).sort(),
    }
  }

  async authenticate(input: string, password: string): Promise<External | undefined> {
    const account = accountOf(input, this.o.domain)
    // 空のパスワードでの bind は、匿名として成功することがある
    if (!account || password === '') return undefined
    if (this.active >= MAX_ACTIVE) throw new AppError('RATE_LIMITED', 'ログインが混み合っています。少し待ってから、もう一度試してください')
    this.active++
    const { service } = this.o
    try {
      if (!service) {
        return await this.connected(async (client) => {
          await client.bind(`${account}@${this.o.domain}`, password)
          const e = await this.find(client, account)
          if (!e) return undefined
          // ADは、ほかの人の userPrincipalName を先に見て認証することがある。見つけた本人のパスワードか確かめる
          await client.bind(e.dn, password)
          return this.describe(client, e)
        })
      }
      const found = await this.connected(async (client) => {
        // 検索用アカウントの誤りを、本人のパスワードの誤りとして扱わない
        await client.bind(service.dn, service.password).catch((err: unknown) => { throw new Error('the search account cannot sign in', { cause: err instanceof Error ? err.name : undefined }) })
        const e = await this.find(client, account)
        return e && { dn: e.dn, who: await this.describe(client, e) }
      })
      if (!found) return undefined
      await this.connected((client) => client.bind(found.dn, password))
      return found.who
    } catch (err) {
      if (!(err instanceof InvalidCredentialsError)) throw err
      if (MUST_CHANGE.test(err.message)) throw new AppError('FORBIDDEN', 'パスワードの有効期限が切れています。Windows などでパスワードを変更してから、もう一度ログインしてください')
      return undefined
    } finally {
      this.active--
    }
  }
}
