import type { AttemptStatus, ControlIntent, StepStatus, Verdict } from '@pws/shared'
import { sql } from 'drizzle-orm'
import { bigint, boolean, check, date, foreignKey, index, integer, pgEnum, pgTable, primaryKey, smallint, text, unique, uniqueIndex, uuid } from 'drizzle-orm/pg-core'
import { assetRevision, planItem, stepKind, testCase, testPlan } from './asset.js'
import { at, createdAt, emptyObject, id, json, version } from './common.js'
import { environment, operationContract, sideEffect, systemEndpoint } from './environment.js'
import { appUser, project } from './identity.js'

// 列挙値は @pws/shared の状態機械と一致させる(satisfies で検査)
export const verdict = pgEnum('verdict', ['PASS', 'FAIL', 'ERROR', 'SKIP', 'PENDING', 'REVIEW'] satisfies [Verdict, ...Verdict[]])
export const controlIntent = pgEnum('control_intent', ['RUN', 'PAUSE', 'CANCEL'] satisfies [ControlIntent, ...ControlIntent[]])
export const attemptStatus = pgEnum('attempt_status', [
  'READY', 'RUNNING', 'WAITING', 'RECONCILE', 'PAUSING', 'PAUSED', 'CANCELLING', 'CANCELLED', 'COMPLETED', 'ERROR',
] satisfies [AttemptStatus, ...AttemptStatus[]])
export const stepStatus = pgEnum('step_status', [
  'BLOCKED', 'READY', 'SUBMITTING', 'RUNNING', 'WAITING', 'RECONCILE', 'COMPLETED', 'ERROR', 'SKIPPED', 'CANCELLED',
] satisfies [StepStatus, ...StepStatus[]])

/** 利用者の1回の実行操作(単体・選択・一括・再実行) */
export const runBatch = pgTable(
  'run_batch',
  {
    id: id(),
    projectId: uuid('project_id').notNull().references(() => project.id),
    planId: uuid('plan_id'),
    environmentId: uuid('environment_id').notNull(),
    requestedBy: uuid('requested_by').notNull().references(() => appUser.id),
    /** 画面の二重クリックや再送で同じ実行を二つ作らない */
    idempotencyKey: text('idempotency_key').notNull(),
    maxConcurrency: integer('max_concurrency'),
    evidencePolicy: json('evidence_policy').notNull().default(emptyObject),
    createdAt: createdAt(),
  },
  (t) => [
    unique().on(t.projectId, t.idempotencyKey),
    unique().on(t.projectId, t.id),
    foreignKey({ columns: [t.projectId, t.planId], foreignColumns: [testPlan.projectId, testPlan.id] }),
    foreignKey({ columns: [t.projectId, t.environmentId], foreignColumns: [environment.projectId, environment.id] }),
  ],
)

/** ケースの実行単位。再実行しても増えず、試行だけが増える */
export const execution = pgTable(
  'execution',
  {
    id: id(),
    projectId: uuid('project_id').notNull(),
    planItemId: uuid('plan_item_id'),
    caseId: uuid('case_id').notNull(),
    environmentId: uuid('environment_id').notNull(),
    /** 初回と最新を分けて保存し、成功率を区別して集計する */
    firstVerdict: verdict('first_verdict').notNull().default('PENDING'),
    latestVerdict: verdict('latest_verdict').notNull().default('PENDING'),
    /** 最初に判定が出た時刻。計画の日別の実績に使い、やり直しても変えない */
    firstJudgedAt: at('first_judged_at'),
    attemptCount: integer('attempt_count').notNull().default(0),
    createdAt: createdAt(),
    version: version(),
  },
  (t) => [
    unique().on(t.projectId, t.id),
    index().on(t.caseId, t.createdAt.desc()),
    index().on(t.planItemId),
    foreignKey({ columns: [t.projectId, t.planItemId], foreignColumns: [planItem.projectId, planItem.id] }),
    foreignKey({ columns: [t.projectId, t.caseId], foreignColumns: [testCase.projectId, testCase.id] }),
    foreignKey({ columns: [t.projectId, t.environmentId], foreignColumns: [environment.projectId, environment.id] }),
  ],
)

export const executionAttempt = pgTable(
  'execution_attempt',
  {
    id: id(),
    projectId: uuid('project_id').notNull(),
    executionId: uuid('execution_id').notNull(),
    /** この試行を作った実行操作。再実行では、初回とは別の操作になる */
    batchId: uuid('batch_id').notNull(),
    /** 接続先が空くのを待つ順番 */
    queueNo: bigint('queue_no', { mode: 'number' }).generatedAlwaysAsIdentity(),
    attemptNo: integer('attempt_no').notNull(),
    requestedBy: uuid('requested_by').notNull().references(() => appUser.id),
    specRevisionId: uuid('spec_revision_id').notNull(),
    caseRevisionId: uuid('case_revision_id').notNull(),
    /** D0 から順に並べた業務日付と、予定の実日付。開始時に決め、後でカレンダーが変わっても動かさない */
    businessDays: date('business_days').array(),
    plannedDays: date('planned_days').array(),
    intent: controlIntent('intent').notNull().default('RUN'),
    /** deriveAttemptStatus の結果。一覧の検索用に保存し、工程更新と同じトランザクションで更新する */
    status: attemptStatus('status').notNull().default('READY'),
    /** 自動の判定。手動判定で書き換えない */
    verdict: verdict('verdict').notNull().default('PENDING'),
    /** manual_review の最新の判定。なければ NULL。集計は、あれば手動、なければ自動の判定を使う */
    manualVerdict: verdict('manual_verdict'),
    /** 保持期間が過ぎても証跡を消さない */
    keepEvidence: boolean('keep_evidence').notNull().default(false),
    /** バックアップから復元した日時。送信済みの操作がないことを、人が確かめて再開するまで残る */
    restoredAt: at('restored_at'),
    startedAt: at('started_at'),
    finishedAt: at('finished_at'),
    createdAt: createdAt(),
    version: version(),
  },
  (t) => [
    unique().on(t.executionId, t.attemptNo),
    unique().on(t.projectId, t.id),
    /** 同じ実行の試行を同時に二つ動かさない */
    uniqueIndex('execution_attempt_active').on(t.executionId).where(sql`${t.finishedAt} is null`),
    index().on(t.projectId, t.status),
    index().on(t.batchId),
    foreignKey({ columns: [t.projectId, t.batchId], foreignColumns: [runBatch.projectId, runBatch.id] }),
    foreignKey({ columns: [t.projectId, t.executionId], foreignColumns: [execution.projectId, execution.id] }),
    foreignKey({ columns: [t.projectId, t.specRevisionId], foreignColumns: [assetRevision.projectId, assetRevision.id] }),
    foreignKey({ columns: [t.projectId, t.caseRevisionId], foreignColumns: [assetRevision.projectId, assetRevision.id] }),
  ],
)

/** 試行で固定した子手順・共通データ・環境値の版 */
export const attemptAsset = pgTable(
  'attempt_asset',
  {
    projectId: uuid('project_id').notNull(),
    attemptId: uuid('attempt_id').notNull(),
    revisionId: uuid('revision_id').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.attemptId, t.revisionId] }),
    foreignKey({ columns: [t.projectId, t.attemptId], foreignColumns: [executionAttempt.projectId, executionAttempt.id] }),
    foreignKey({ columns: [t.projectId, t.revisionId], foreignColumns: [assetRevision.projectId, assetRevision.id] }),
  ],
)

export const stepExecution = pgTable(
  'step_execution',
  {
    id: id(),
    projectId: uuid('project_id').notNull(),
    attemptId: uuid('attempt_id').notNull(),
    /** 子手順の中の工程は shipping/confirm のように親からの経路で表す */
    stepPath: text('step_path').notNull(),
    kind: stepKind('kind').notNull(),
    /** 操作工程の接続先。接続先ごとの同時実行数を数える */
    endpointId: uuid('endpoint_id'),
    status: stepStatus('status').notNull().default('BLOCKED'),
    sideEffect: sideEffect('side_effect').notNull(),
    outcomeUncertain: boolean('outcome_uncertain').notNull().default(false),
    verdict: verdict('verdict').notNull().default('PENDING'),
    /** 分岐の対象外・取消などの理由 */
    reason: text('reason'),
    plannedAt: at('planned_at'),
    expectedBusinessDate: date('expected_business_date'),
    observedBusinessDate: date('observed_business_date'),
    input: json('input'),
    output: json('output'),
    error: json('error'),
    /** 送った時点の、対象システム・DB構成・playwright-api の版 */
    builds: json('builds'),
    /** 次に照会・評価する時刻。ジョブが失われても掃引で拾う */
    nextCheckAt: at('next_check_at'),
    startedAt: at('started_at'),
    finishedAt: at('finished_at'),
    version: version(),
  },
  (t) => [
    unique().on(t.attemptId, t.stepPath),
    unique().on(t.attemptId, t.id),
    unique().on(t.projectId, t.id),
    index('step_execution_due').on(t.nextCheckAt).where(sql`${t.nextCheckAt} is not null`),
    index('step_execution_in_flight').on(t.endpointId).where(sql`${t.status} in ('SUBMITTING', 'RUNNING')`),
    index('step_execution_queue').on(t.endpointId).where(sql`${t.status} = 'READY'`),
    foreignKey({ columns: [t.projectId, t.endpointId], foreignColumns: [systemEndpoint.projectId, systemEndpoint.id] }),
    foreignKey({ columns: [t.projectId, t.attemptId], foreignColumns: [executionAttempt.projectId, executionAttempt.id] }),
  ],
)

export const submissionOutcome = pgEnum('submission_outcome', ['pending', 'accepted', 'not_accepted', 'rejected', 'unknown', 'reconciled_done', 'reconciled_not_executed'])

/** 外部APIへの送信1回ごとの記録。送信前にコミットする。応答が消えても要求IDが残る */
export const stepSubmission = pgTable(
  'step_submission',
  {
    /** 既存APIへ渡すクライアント要求ID */
    requestId: uuid('request_id').primaryKey().defaultRandom(),
    stepExecutionId: uuid('step_execution_id').notNull().references(() => stepExecution.id),
    submissionNo: integer('submission_no').notNull(),
    contractId: uuid('contract_id').references(() => operationContract.id),
    apiBaseUrl: text('api_base_url').notNull(),
    /** 送ったときの認証。接続先の設定が変わった後も、送った先へ別の認証を渡さない */
    authSecretId: uuid('auth_secret_id'),
    externalRunId: text('external_run_id'),
    /** 既存APIが返した、シナリオ内の手順ごとの結果 */
    externalSteps: json('external_steps'),
    outcome: submissionOutcome('outcome').notNull().default('pending'),
    /** 照合の根拠: 業務キー、照会結果、確認者 */
    reconciliation: json('reconciliation'),
    reconciledBy: uuid('reconciled_by').references(() => appUser.id),
    submittedAt: at('submitted_at').notNull().defaultNow(),
    /** これを過ぎても応答が記録されなければ、送信したWorkerが止まったとみなす */
    deadlineAt: at('deadline_at').notNull(),
    settledAt: at('settled_at'),
  },
  (t) => [unique().on(t.stepExecutionId, t.submissionNo)],
)

/** 主キーにより、並列する工程が同じ変数を上書きできない */
export const runVariable = pgTable(
  'run_variable',
  {
    attemptId: uuid('attempt_id').notNull().references(() => executionAttempt.id),
    name: text('name').notNull(),
    value: json('value').notNull(),
    sensitive: boolean('sensitive').notNull().default(false),
    sourceStepId: uuid('source_step_id').notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ columns: [t.attemptId, t.name] }),
    foreignKey({ columns: [t.attemptId, t.sourceStepId], foreignColumns: [stepExecution.attemptId, stepExecution.id] }),
  ],
)

export const waitKind = pgEnum('wait_kind', ['datetime', 'business_date', 'query', 'signal', 'manual', 'batch'])

export const waitCondition = pgTable(
  'wait_condition',
  {
    id: id(),
    stepExecutionId: uuid('step_execution_id').notNull().references(() => stepExecution.id),
    position: integer('position').notNull().default(0),
    kind: waitKind('kind').notNull(),
    config: json('config').notNull(),
    satisfiedAt: at('satisfied_at'),
    satisfiedBy: uuid('satisfied_by').references(() => appUser.id),
    lastEvaluatedAt: at('last_evaluated_at'),
    /** 最終評価の根拠と取得元 */
    lastEvidence: json('last_evidence'),
    evaluationCount: integer('evaluation_count').notNull().default(0),
    deadlineAt: at('deadline_at'),
  },
  (t) => [index().on(t.stepExecutionId)],
)

/** 外部からの完了通知。dedupe_key で重複を無視する。待機より先に届いても保持する */
export const externalSignal = pgTable(
  'external_signal',
  {
    id: id(),
    projectId: uuid('project_id').notNull(),
    environmentId: uuid('environment_id').notNull(),
    key: text('key').notNull(),
    dedupeKey: text('dedupe_key').notNull(),
    payload: json('payload').notNull().default(emptyObject),
    receivedAt: at('received_at').notNull().defaultNow(),
  },
  (t) => [
    index().on(t.projectId, t.receivedAt),
    unique().on(t.environmentId, t.key, t.dedupeKey),
    foreignKey({ columns: [t.projectId, t.environmentId], foreignColumns: [environment.projectId, environment.id] }),
  ],
)

export const assertionResult = pgTable(
  'assertion_result',
  {
    id: id(),
    stepExecutionId: uuid('step_execution_id').notNull().references(() => stepExecution.id),
    name: text('name').notNull(),
    rule: json('rule').notNull(),
    expected: json('expected'),
    actual: json('actual'),
    verdict: verdict('verdict').notNull(),
    reason: text('reason').notNull(),
    engineVersion: integer('engine_version').notNull(),
    createdAt: createdAt(),
  },
  (t) => [index().on(t.stepExecutionId)],
)

export const artifactKind = pgEnum('artifact_kind', ['screenshot', 'trace', 'log', 'query_result', 'attachment'])
export const artifactStatus = pgEnum('artifact_status', ['pending', 'available', 'unavailable', 'withheld', 'expired'])

/** 取得できなかった証跡も行を残し、理由を示す */
export const artifact = pgTable(
  'artifact',
  {
    id: id(),
    projectId: uuid('project_id').notNull(),
    stepExecutionId: uuid('step_execution_id').notNull(),
    kind: artifactKind('kind').notNull(),
    name: text('name').notNull(),
    status: artifactStatus('status').notNull(),
    statusReason: text('status_reason'),
    storageKey: text('storage_key').unique(),
    contentType: text('content_type'),
    sizeBytes: bigint('size_bytes', { mode: 'number' }),
    sha256: text('sha256'),
    /** Traceなど、機密が残りうるもの。閲覧を設計者以上に限る */
    restricted: boolean('restricted').notNull().default(false),
    createdAt: createdAt(),
    /** 取り込みに失敗した回数と、次に試す時刻(取得中だけ) */
    fetchAttempts: smallint('fetch_attempts').notNull().default(0),
    fetchAfter: at('fetch_after'),
  },
  (t) => [
    index().on(t.stepExecutionId),
    index('artifact_fetch_queue').on(t.fetchAfter).where(sql`${t.fetchAfter} is not null`),
    index('artifact_available').on(t.projectId).where(sql`${t.status} = 'available'`),
    foreignKey({ columns: [t.projectId, t.stepExecutionId], foreignColumns: [stepExecution.projectId, stepExecution.id] }),
    check('artifact_available_has_file', sql`${t.status} <> 'available' or (${t.storageKey} is not null and ${t.sha256} is not null)`),
    check('artifact_reason', sql`${t.status} = 'available' or ${t.statusReason} is not null`),
  ],
)

/** 手動判定(追記のみ)。自動結果は書き換えない */
export const manualReview = pgTable(
  'manual_review',
  {
    id: id(),
    projectId: uuid('project_id').notNull(),
    attemptId: uuid('attempt_id').notNull(),
    stepExecutionId: uuid('step_execution_id'),
    /** NULL は、それまでの手動判定の取り消し */
    verdict: verdict('verdict'),
    comment: text('comment').notNull(),
    reviewerId: uuid('reviewer_id').notNull().references(() => appUser.id),
    reviewedAt: at('reviewed_at').notNull().defaultNow(),
  },
  (t) => [
    index().on(t.attemptId),
    foreignKey({ columns: [t.projectId, t.attemptId], foreignColumns: [executionAttempt.projectId, executionAttempt.id] }),
    foreignKey({ columns: [t.attemptId, t.stepExecutionId], foreignColumns: [stepExecution.attemptId, stepExecution.id] }),
    check('manual_review_verdict', sql`${t.verdict} in ('PASS', 'FAIL', 'SKIP')`),
  ],
)

export const failureCause = pgEnum('failure_cause', ['product_defect', 'case_defect', 'automation_defect', 'data_defect', 'environment', 'external_system', 'investigating'])

/** 失敗原因と外部障害票へのリンク(追記のみ)。最新行が現在値 */
export const failureNote = pgTable(
  'failure_note',
  {
    id: id(),
    projectId: uuid('project_id').notNull(),
    attemptId: uuid('attempt_id').notNull(),
    cause: failureCause('cause').notNull(),
    ticketId: text('ticket_id'),
    ticketUrl: text('ticket_url'),
    comment: text('comment').notNull().default(''),
    authorId: uuid('author_id').notNull().references(() => appUser.id),
    at: at('at').notNull().defaultNow(),
  },
  (t) => [
    index().on(t.attemptId),
    foreignKey({ columns: [t.projectId, t.attemptId], foreignColumns: [executionAttempt.projectId, executionAttempt.id] }),
    check('failure_note_url', sql`${t.ticketUrl} is null or ${t.ticketUrl} ~ '^https?://'`),
  ],
)
