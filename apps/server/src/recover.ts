import { loadConfig } from './config.js'
import { FileArtifactStore } from './artifact-store.js'
import { createDb } from './db/client.js'
import { afterRestore, checkArtifacts } from './service/recovery.js'

/** バックアップから復元した後の後始末。docs/operations/backup-restore.md の手順の中で使う */
const [command, flag] = process.argv.slice(2)
if (!['restored', 'artifacts'].includes(command ?? '') || (flag !== undefined && !(command === 'artifacts' && flag === '--fix'))) {
  console.error('使い方: recover.js restored | recover.js artifacts [--fix]')
  process.exit(2)
}
const config = loadConfig()
const { db, pool } = createDb(config.DATABASE_URL)
try {
  if (command === 'restored') {
    const r = await afterRestore(db)
    console.log(`終わっていない実行を中断しました: ${r.paused} 件。利用者が確かめて、再開するか取り消してください`)
    console.log(`全員のログインを無効にしました: ${r.sessions} 件`)
    console.log(`有効なAPIトークン: ${r.tokens.length} 件。バックアップの後に失効したものがあれば、もう一度失効してください`)
    for (const t of r.tokens) console.log(`  ${t.project} / ${t.name}（${t.prefix}…、発行者 ${t.owner}）`)
  } else {
    if (!config.ARTIFACT_DIR) throw new Error('ARTIFACT_DIR を指定してください')
    const fix = flag === '--fix'
    const r = await checkArtifacts(db, new FileArtifactStore(config.ARTIFACT_DIR), fix)
    console.log(`記録とファイルがそろっている証跡: ${r.available} 個`)
    console.log(`ファイルがない記録: ${r.missing} 個${fix ? '（「取得できない」に変えました）' : ''}`)
    console.log(`記録がないファイル: ${r.orphans} 個、${(r.orphanBytes / 1048576).toFixed(1)} MB${fix ? '（消しました）' : ''}`)
    if (!fix && r.missing + r.orphans > 0) console.log('直すには --fix を付けて実行してください')
  }
} finally {
  await pool.end()
}
