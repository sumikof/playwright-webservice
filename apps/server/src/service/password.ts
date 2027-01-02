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

/** 同時に計算する数と、待てる数。30人が一斉にログインしても断らない */
const [PARALLEL, MAX_WAITING] = [2, 100]
let running = 0
const line: (() => void)[] = []
let dummy: Promise<string> | undefined
/** 利用者がいない場合も同じ計算をし、応答時間から存在を推測させない */
export async function verifyPassword(stored: string | undefined, password: string): Promise<boolean> {
  // 1回ごとに 19 MiB と計算時間を使う。大量の要求で、ほかの処理まで止めない
  if (line.length >= MAX_WAITING) throw new AppError('RATE_LIMITED', 'ログインが集中しています。少し待ってから、もう一度試してください')
  if (running >= PARALLEL) await new Promise<void>((turn) => line.push(turn))
  else running++
  try {
    dummy ??= hash('unused', OPTIONS)
    const ok = await verify(stored ?? (await dummy), password.slice(0, PASSWORD_MAX))
    return ok && stored !== undefined
  } finally {
    // 待っている人がいれば、枠をそのまま渡す
    const next = line.shift()
    if (next) next()
    else running--
  }
}

export const loginFailed = (): AppError =>
  new AppError('UNAUTHENTICATED', '利用者名またはパスワードが違います。続けて5回失敗すると、15分間ログインできません')
