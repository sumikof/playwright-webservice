import * as client from 'openid-client'
import type { External, OidcCheck, OpenIdProvider } from './external-auth.js'

export interface OidcOptions {
  issuer: string
  clientId: string
  clientSecret: string
  /** 利用者が開く、本システムのURL */
  publicUrl: string
  scope: string
  /** グループの一覧が入るクレーム。なければグループ連携をしない */
  groupsClaim?: string | undefined
  label: string
}
export const CALLBACK = '/api/v1/auth/oidc/callback'
const text = (v: unknown): string | null => (typeof v === 'string' && v.trim() !== '' ? v.trim().slice(0, 200) : null)

export class Oidc implements OpenIdProvider {
  readonly issuer: string
  readonly label: string
  private ready: Promise<client.Configuration> | undefined
  constructor(private readonly o: OidcOptions) {
    this.issuer = o.issuer
    this.label = o.label
  }

  /** 起動時に IdP が止まっていても、後でつながれば使える */
  private config(): Promise<client.Configuration> {
    const url = new URL(this.o.issuer)
    // 試験用に、同じ端末の http だけを許す(設定の検査で、ほかの http は拒む)
    const insecure = url.protocol === 'http:' ? { execute: [client.allowInsecureRequests] } : {}
    this.ready ??= client.discovery(url, this.o.clientId, this.o.clientSecret, undefined, { ...insecure, timeout: 10 })
      .catch((err: unknown) => { this.ready = undefined; throw err })
    return this.ready
  }

  async begin(): Promise<{ url: string; check: OidcCheck }> {
    const config = await this.config()
    const check = { state: client.randomState(), nonce: client.randomNonce(), verifier: client.randomPKCECodeVerifier() }
    const url = client.buildAuthorizationUrl(config, {
      redirect_uri: new URL(CALLBACK, this.o.publicUrl).href, scope: this.o.scope, state: check.state, nonce: check.nonce,
      code_challenge: await client.calculatePKCECodeChallenge(check.verifier), code_challenge_method: 'S256',
    })
    return { url: url.href, check }
  }

  async complete(search: string, check: OidcCheck): Promise<External> {
    const config = await this.config()
    const url = new URL(CALLBACK, this.o.publicUrl)
    url.search = search
    const tokens = await client.authorizationCodeGrant(config, url, { pkceCodeVerifier: check.verifier, expectedState: check.state, expectedNonce: check.nonce, idTokenExpected: true })
    const id = tokens.claims()!
    // 識別子の一部になるため、設定の表記と1文字でも違えば受け付けない(末尾の / など)
    if (id.iss !== this.issuer) throw new Error(`OIDC_ISSUER must be exactly ${id.iss}`)
    // 名前やグループを、ID トークンではなく userinfo で返す IdP がある
    const more = config.serverMetadata().userinfo_endpoint ? await client.fetchUserInfo(config, tokens.access_token, id.sub) : {}
    const claims: Record<string, unknown> = { ...more, ...id }
    const groups = this.o.groupsClaim ? claims[this.o.groupsClaim] : []
    const name = text(claims.preferred_username)
    return {
      provider: 'oidc', issuer: id.iss, subject: id.sub, name, email: text(claims.email), displayName: text(claims.name) ?? name ?? text(claims.email) ?? '名前のない利用者',
      groups: [...new Set((Array.isArray(groups) ? groups : [groups]).filter((g): g is string => typeof g === 'string' && g !== ''))].sort(),
    }
  }
}
