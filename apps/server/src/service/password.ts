import { hash, verify } from '@node-rs/argon2'
import { AppError, invalid } from './errors.js'

// Argon2id。OWASPの推奨値(19 MiB・2回・並列1)
const OPTIONS = { memoryCost: 19_456, timeCost: 2, parallelism: 1 }
export const PASSWORD_MIN = 12
export const PASSWORD_MAX = 200

export function hashPassword(password: string, path = 'password'): Promise<string> {
  const length = [...password].length
  if (length < PASSWORD_MIN || length > PASSWORD_MAX) throw invalid(path, `${PASSWORD_MIN}文字以上${PASSWORD_MAX}文字以内で入力してください`)
  return hash(password, OPTIONS)
}

let dummy: Promise<string> | undefined
/** 利用者がいない場合も同じ計算をし、応答時間から存在を推測させない */
export async function verifyPassword(stored: string | undefined, password: string): Promise<boolean> {
  dummy ??= hash('unused', OPTIONS)
  const ok = await verify(stored ?? (await dummy), password.slice(0, PASSWORD_MAX))
  return ok && stored !== undefined
}

export const loginFailed = (): AppError =>
  new AppError('UNAUTHENTICATED', '利用者名またはパスワードが違います。続けて5回失敗すると、15分間ログインできません')
