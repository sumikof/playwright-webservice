/** 監査に残る操作と、画面・CSV に出す名前。増やしたら必ずここにも足す(試験で確かめる) */
export const AUDIT_ACTIONS = {
  'auth.login': 'ログイン', 'auth.logout': 'ログアウト', 'auth.password_change': 'パスワードの変更',
  'user.create': '利用者の作成', 'user.update': '利用者の変更', 'user.admin_set': 'システム管理者の設定', 'user.reset_password': 'パスワードの再設定',
  'identity.link': '社内アカウントの結び付け', 'identity.unlink': '社内アカウントの解除', 'identity.dismiss': '初めてログインした人の取り下げ',
  'project.create': 'プロジェクトの作成', 'project.update': 'プロジェクトの変更', 'member.set': '所属・役割の設定', 'member.remove': '所属の解除', 'member.sync': 'グループによる所属の変更',
  'group_mapping.set': 'グループの対応の設定', 'group_mapping.remove': 'グループの対応の削除', 'token.create': 'APIトークンの発行', 'token.revoke': 'APIトークンの取消',
  'system.create': '対象システムの追加', 'system.update': '対象システムの変更', 'secret.use': '秘密値を使う実行', 'build.record': '入っている版の記録', 'environment.create': '環境の追加', 'environment.update': '環境の変更', 'environment.value_set': '環境別の値の設定', 'environment.value_delete': '環境別の値の削除',
  'endpoint.set': '接続先の設定', 'operation.sync': '操作の同期', 'operation.update': '操作の変更', 'secret.set': '秘密の登録', 'secret.delete': '秘密の削除',
  'calendar.create': '営業日カレンダーの追加', 'calendar.update': '営業日カレンダーの変更', 'calendar.delete': '営業日カレンダーの削除', 'state_source.set': '業務日付・バッチの確認方法の設定', 'state_source.delete': '業務日付・バッチの確認方法の削除', 'state.record': '業務日付・バッチの状態の登録', 'signal.receive': '通知の受け取り',
  'spec.update_definition': '手順・列の変更', 'spec.archive': '仕様の保管・復元', 'case.batch_update': 'ケースの保存', 'case.generate': 'ケースの生成', 'case.export': 'ケースのCSV出力',
  'shared_data.batch_update': '共通データの保存', 'shared_data.restore': '共通データを過去の版に戻す', 'requirement.batch_update': '要求の保存', 'condition.batch_update': '観点の保存', 'condition.link': '観点とケースの結び付け', 'condition.unlink': '観点とケースの結び付けの解除',
  'asset.export': '資産の出力', 'asset.import': '資産の取込', 'suite.create': 'スイートの作成', 'suite.update': 'スイートの変更', 'suite.change_items': 'スイートの対象の変更',
  'plan.create': '計画の作成', 'plan.update': '計画の変更', 'plan.change_items': '計画の対象の変更', 'plan.schedule': '担当・予定日の設定', 'plan.start': '計画の開始', 'plan.revise': '計画の版の更新', 'plan.run': '計画からの実行', 'plan.export_evidence': '証跡の一括出力', 'plan.export_report': '結果報告の出力',
  'run.start': '実行の開始', 'run.cancel': '実行の取消', 'run.pause': '実行の中断', 'run.resume': '実行の再開', 'run.retry_step': '工程の再実行', 'run.reconcile': '結果不明の確定', 'run.accept_date': '業務日付の相違の承認', 'run.confirm_wait': '人による確認',
  'attempt.review': '手動判定', 'attempt.failure_note': '失敗の原因の記録', 'attempt.keep_evidence': '証跡の保護', 'artifact.view_restricted': '制限付きの証跡の閲覧', 'artifact.expire': '期限を過ぎた証跡の削除', 'artifact.reconcile': '証跡とファイルの照合', 'system.restored': 'バックアップからの復元', 'retention.set': '証跡の保持期間の設定', 'audit.export': '監査ログの出力',
} as const satisfies Record<string, string>
export type AuditAction = keyof typeof AUDIT_ACTIONS
export const auditActionName = (action: string): string => (Object.hasOwn(AUDIT_ACTIONS, action) ? AUDIT_ACTIONS[action as AuditAction] : action)
export const AUDIT_CHANNELS = { web: '画面', api: 'REST', mcp: 'MCP', worker: '自動処理', cli: 'サーバーのコマンド' } as const
