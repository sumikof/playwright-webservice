import { eq } from 'drizzle-orm'
import { text } from 'node:stream/consumers'
import { loadConfig } from './config.js'
import { createDb } from './db/client.js'
import { appUser, localCredential, userSession } from './db/schema/index.js'
import { audit } from './service/context.js'
import { AppError } from './service/errors.js'
import { hashPassword } from './service/password.js'

/**
 * 最初のシステム管理者の作成と、ログインできなくなったときの復旧。
 * パスワードは標準入力から読み、コマンド履歴やプロセス一覧に残さない。
 */
const loginName = process.argv[2]
if (!loginName) {
  console.error('使い方: npm run admin:set -- <利用者名>  （パスワードは標準入力から渡す）')
  process.exit(2)
}
const { db, pool } = createDb(loadConfig().DATABASE_URL)
try {
  const passwordHash = await hashPassword((await text(process.stdin)).replace(/\r?\n$/, ''))
  const created = await db.transaction(async (tx) => {
    const [existing] = await tx.select({ id: localCredential.userId }).from(localCredential).where(eq(localCredential.loginName, loginName))
    const enabled = { isSystemAdmin: true, disabledAt: null }
    const id = existing?.id ?? (await tx.insert(appUser).values({ displayName: loginName, ...enabled }).returning({ id: appUser.id }))[0]!.id
    const credential = { passwordHash, mustChange: false, failedCount: 0, lockedUntil: null, changedAt: new Date() }
    await tx.insert(localCredential).values({ userId: id, loginName, ...credential }).onConflictDoUpdate({ target: localCredential.userId, set: credential })
    if (existing) {
      await tx.update(appUser).set(enabled).where(eq(appUser.id, id))
      await tx.delete(userSession).where(eq(userSession.userId, id))
    }
    await audit(tx, { channel: 'cli' }, { action: 'user.admin_set', targetType: 'user', targetId: id, detail: { loginName } })
    return !existing
  })
  console.log(created ? 'システム管理者を作成しました' : 'パスワードを設定し、システム管理者として有効にしました')
} catch (err) {
  if (!(err instanceof AppError)) throw err
  console.error(err.extra.issues?.[0]?.message ?? err.message)
  process.exitCode = 1
} finally {
  await pool.end()
}
