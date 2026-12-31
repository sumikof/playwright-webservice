import { z } from 'zod'

const schema = z.object({
  DATABASE_URL: z.url({ protocol: /^postgres(ql)?$/ }),
  PORT: z.coerce.number().int().min(1).max(65535).default(8080),
  LOG_LEVEL: z.enum(['debug', 'info', 'warn', 'error']).default('info'),
  /** 画面のビルド結果(apps/web/dist)。省略時はAPIだけを提供する */
  WEB_ROOT: z.string().optional(),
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
