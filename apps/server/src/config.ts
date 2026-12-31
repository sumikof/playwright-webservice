import { z } from 'zod'
import { SecretBox } from './service/secret-box.js'

const schema = z.object({
  DATABASE_URL: z.url({ protocol: /^postgres(ql)?$/ }),
  PORT: z.coerce.number().int().min(1).max(65535).default(8080),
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
})

export type Config = z.infer<typeof schema>

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const parsed = schema.safeParse(env)
  // 値はエラーに含めない(接続文字列にパスワードが入るため)
  if (!parsed.success) throw new Error(`設定が不正です\n${z.prettifyError(parsed.error)}`)
  return parsed.data
}
