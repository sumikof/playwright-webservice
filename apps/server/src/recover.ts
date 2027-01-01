import { loadConfig } from './config.js'
import { FileArtifactStore } from './artifact-store.js'
import { createDb } from './db/client.js'
import { afterRestore, checkArtifacts, StorageSuspect } from './service/recovery.js'

/** バックアップから復元した後の後始末。docs/operations/backup-restore.md の手順の中で使う */
const [command, ...flags] = process.argv.slice(2)
if (!(command === 'restored' && flags.length === 0) && !(command === 'artifacts' && flags.every((f) => f === '--fix' || f === '--force'))) {
  console.error('使い方: recover.js restored | recover.js artifacts [--fix [--force]]')
  process.exit(2)
}
const config = loadConfig()
const { db, pool } = createDb(config.DATABASE_URL)
try {
  if (command === 'restored') {
    const r = await afterRestore(db)
    console.log(`終わっていない実行を中断しました: ${r.paused} 件。利用者が確かめて、再開するか取り消してください`)
    console.log(`エラーで終わった最新の試行: ${r.failed} 件。工程をやり直すときに、業務画面での確認を求めます`)
    console.log(`証跡の保持期間を「消さない」に変えました: ${r.retention.length} プロジェクト。「期限が来ても残す」の指定を確かめてから、元の日数に戻してください`)
    for (const p of r.retention) console.log(`  ${p.project}: ${p.days} 日`)
    console.log(`全員のログインを無効にしました: ${r.sessions} 件`)
    console.log(`有効なAPIトークン: ${r.tokens.length} 件。バックアップの後に失効したものがあれば、もう一度失効してください`)
    for (const t of r.tokens) console.log(`  ${t.project} / ${t.name}（${t.prefix}…、発行者 ${t.owner}）`)
  } else {
    if (!config.ARTIFACT_DIR) throw new Error('ARTIFACT_DIR を指定してください')
    const fix = flags.includes('--fix')
    const r = await checkArtifacts(db, new FileArtifactStore(config.ARTIFACT_DIR), { fix, force: flags.includes('--force') })
    console.log(`記録とファイルがそろっている証跡: ${r.available} 個`)
    console.log(`ファイルがない記録: ${r.missing} 個${fix ? '（「取得できない」に変えました）' : ''}`)
    if (r.found > 0) console.log(`「取得できない」とした後に見つかったもの: ${r.found} 個${fix ? '（元に戻しました）' : ''}`)
    console.log(`記録がないファイル: ${r.orphans} 個、${(r.orphanBytes / 1048576).toFixed(1)} MB${fix ? '（消しました）' : ''}`)
    if (!fix && r.missing + r.found + r.orphans > 0) console.log('直すには --fix を付けて実行してください')
  }
} catch (err) {
  if (!(err instanceof StorageSuspect)) throw err
  console.error(`何も変えていません。${err.message}。ARTIFACT_DIR の保存先とDBの組合せが正しいか確かめてください。正しければ --force を付けて実行します`)
  process.exitCode = 1
} finally {
  await pool.end()
}
