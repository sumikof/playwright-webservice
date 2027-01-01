import { z } from 'zod'
import { type AuthSettings } from './service/external-auth.js'
import { LdapDirectory } from './service/ldap.js'
import { Oidc } from './service/oidc.js'
import { SecretBox } from './service/secret-box.js'

const list = (separator: RegExp) => z.string().default('').transform((v) => v.split(separator).map((s) => s.trim()).filter((s) => s !== ''))
/** 空文字は未設定と同じに扱う(ConfigMap では項目を残したまま空にすることが多い) */
const optional = z.string().trim().transform((v) => (v === '' ? undefined : v)).optional()
const isLocalhost = (u: URL): boolean => ['localhost', '127.0.0.1'].includes(u.hostname)
const httpsUrl = optional.refine((v) => {
  if (v === undefined) return true
  const u = URL.parse(v)
  return u !== null && u.username === '' && (u.protocol === 'https:' || (u.protocol === 'http:' && isLocalhost(u)))
}, 'https:// で始まるURLを指定してください')

const authSchema = z.object({
  /** 利用者が開く、本システムのURL。OIDC の戻り先と、MCP の Origin の確認に使う */
  PUBLIC_URL: httpsUrl,
  AUTH_LOCAL: z.enum(['all', 'admin', 'off']).default('all'),
  AUTH_UNKNOWN_USER: z.enum(['reject', 'create']).default('reject'),
  LDAP_URL: list(/[\s,]+/).refine((v) => v.every((u) => /^ldaps?:\/\/[^/@]+$/.test(u)), 'ldaps://ホスト か ldap://ホスト（StartTLS を使う）を指定してください'),
  LDAP_DOMAIN: optional,
  LDAP_BASE_DN: optional,
  LDAP_BIND_DN: optional,
  LDAP_BIND_PASSWORD: optional,
  LDAP_LABEL: z.string().default('社内アカウント（AD）'),
  OIDC_ISSUER: httpsUrl,
  OIDC_CLIENT_ID: optional,
  OIDC_CLIENT_SECRET: optional,
  OIDC_SCOPE: z.string().default('openid profile email').refine((v) => v.split(' ').includes('openid'), 'openid を含めてください'),
  OIDC_GROUPS_CLAIM: optional,
  OIDC_LABEL: z.string().default('シングルサインオン'),
}).superRefine((v, ctx) => {
  const need = (on: boolean, names: (keyof typeof v)[]): void => { if (on) for (const n of names) if (v[n] === undefined) ctx.addIssue({ code: 'custom', path: [n], message: '必要です' }) }
  need(v.LDAP_URL.length > 0, ['LDAP_DOMAIN', 'LDAP_BASE_DN'])
  need(v.LDAP_BIND_DN !== undefined, ['LDAP_BIND_PASSWORD'])
  need(v.OIDC_ISSUER !== undefined, ['OIDC_CLIENT_ID', 'OIDC_CLIENT_SECRET', 'PUBLIC_URL'])
  if (v.AUTH_LOCAL === 'off' && v.LDAP_URL.length === 0 && !v.OIDC_ISSUER) ctx.addIssue({ code: 'custom', path: ['AUTH_LOCAL'], message: 'ほかの認証方式がないため、off にできません' })
})

export function authSettings(v: z.infer<typeof authSchema>): AuthSettings {
  return {
    local: v.AUTH_LOCAL, unknownUser: v.AUTH_UNKNOWN_USER,
    ldap: v.LDAP_URL.length > 0 ? new LdapDirectory({ urls: v.LDAP_URL, domain: v.LDAP_DOMAIN!, baseDn: v.LDAP_BASE_DN!, label: v.LDAP_LABEL, service: v.LDAP_BIND_DN ? { dn: v.LDAP_BIND_DN, password: v.LDAP_BIND_PASSWORD! } : undefined }) : undefined,
    oidc: v.OIDC_ISSUER ? new Oidc({ issuer: v.OIDC_ISSUER, clientId: v.OIDC_CLIENT_ID!, clientSecret: v.OIDC_CLIENT_SECRET!, publicUrl: v.PUBLIC_URL!, scope: v.OIDC_SCOPE, groupsClaim: v.OIDC_GROUPS_CLAIM, label: v.OIDC_LABEL }) : undefined,
  }
}

const schema = z.object({
  DATABASE_URL: z.url({ protocol: /^postgres(ql)?$/ }),
  PORT: z.coerce.number().int().min(1).max(65535).default(8080),
  /** Worker の生存確認を受けるポート。省略時は受けない */
  WORKER_HEALTH_PORT: z.coerce.number().int().min(1).max(65535).optional(),
  LOG_LEVEL: z.enum(['debug', 'info', 'warn', 'error']).default('info'),
  /** 画面のビルド結果(apps/web/dist)。省略時はAPIだけを提供する */
  WEB_ROOT: z.string().optional(),
  /** 秘密値の暗号鍵。「鍵ID:32バイトのbase64」をコンマ区切り。先頭を暗号化に使う */
  SECRET_KEYS: z.string().optional().transform((v, ctx) => {
    if (!v) return undefined
    try {
      return SecretBox.parse(v)
    } catch (err) {
      ctx.addIssue({ code: 'custom', message: (err as Error).message })
      return z.NEVER
    }
  }),
  /** 接続を許す playwright-api のホスト。コンマ区切り(host、host:port、*.example.internal) */
  ENGINE_ALLOWED_HOSTS: z.string().default('').transform((v) => v.split(',').map((s) => s.trim()).filter((s) => s !== '')),
  /** 証跡の保存先。Web と Worker が同じ場所を読み書きする(PVC) */
  ARTIFACT_DIR: z.string().min(1).optional(),
  /** Workerが同時に処理する工程数。接続先への同時実行数は、接続先ごとの設定で決まる */
  WORKER_CONCURRENCY: z.coerce.number().int().min(1).max(50).default(8),
  /** 外部の実行を待つ上限(分)。過ぎたら結果確認を求める */
  EXTERNAL_RUN_LIMIT_MINUTES: z.coerce.number().positive().default(30),
  /** 停止要求から処理完了を待つ上限。Podの terminationGracePeriodSeconds より短くする */
  SHUTDOWN_TIMEOUT_MS: z.coerce.number().int().positive().default(20_000),
}).and(authSchema)

export type Config = z.infer<typeof schema>

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const parsed = schema.safeParse(env)
  // 値はエラーに含めない(接続文字列にパスワードが入るため)
  if (!parsed.success) throw new Error(`設定が不正です\n${z.prettifyError(parsed.error)}`)
  return parsed.data
}
