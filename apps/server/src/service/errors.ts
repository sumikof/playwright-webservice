export interface Issue {
  path: string
  message: string
}

const STATUS = {
  VALIDATION_FAILED: 400,
  UNAUTHENTICATED: 401,
  FORBIDDEN: 403,
  CSRF_FAILED: 403,
  IDENTITY_UNLINKED: 403,
  PASSWORD_CHANGE_REQUIRED: 403,
  NOT_FOUND: 404,
  CONFLICT: 409,
  INVALID_STATE: 409,
  PRECONDITION_FAILED: 422,
  RATE_LIMITED: 429,
  UPSTREAM_UNAVAILABLE: 503,
} as const
export type ErrorCode = keyof typeof STATUS

/** 利用者に示してよいエラー。これ以外の例外は内容を伏せて500で返す */
export class AppError extends Error {
  readonly status: (typeof STATUS)[ErrorCode]
  constructor(
    readonly code: ErrorCode,
    message: string,
    readonly extra: { issues?: Issue[]; current?: unknown } = {},
  ) {
    super(message)
    this.status = STATUS[code]
  }
}

export const notFound = (): AppError => new AppError('NOT_FOUND', '対象が見つかりません')
export const conflict = (current: unknown): AppError =>
  new AppError('CONFLICT', '他の利用者が先に変更しました。最新の内容を確認してください', { current })
export const invalid = (path: string, message: string): AppError =>
  new AppError('VALIDATION_FAILED', '入力内容に誤りがあります', { issues: [{ path, message }] })

export const pgCause = (err: unknown): { code?: string; constraint?: string } =>
  ((err as { cause?: unknown }).cause ?? err) as { code?: string; constraint?: string }

/** 一意制約の違反を、利用者が直せる入力エラーに変える */
export async function uniqueOr<T>(work: Promise<T>, path: string, message: string): Promise<T> {
  try {
    return await work
  } catch (err) {
    if (pgCause(err).code === '23505') throw invalid(path, message)
    throw err
  }
}
