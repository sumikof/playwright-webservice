import { sql } from 'drizzle-orm'
import { boolean, check, date, foreignKey, index, integer, json as orderedJson, pgEnum, pgTable, primaryKey, text, unique, uuid } from 'drizzle-orm/pg-core'
import { at, emptyObject, emptyTexts, id, json, version } from './common.js'
import { appUser, project } from './identity.js'

/** 値は暗号文だけを保存する(AES-256-GCM)。鍵はDBの外に置き、key_id で世代を識別する */
export const secret = pgTable(
  'secret',
  {
    id: id(),
    projectId: uuid('project_id').notNull().references(() => project.id),
    name: text('name').notNull(),
    ciphertext: text('ciphertext').notNull(),
    keyId: text('key_id').notNull(),
    updatedBy: uuid('updated_by').references(() => appUser.id),
    updatedAt: at('updated_at').notNull().defaultNow(),
    version: version(),
  },
  (t) => [unique().on(t.projectId, t.name), unique().on(t.projectId, t.id)],
)

export const targetSystem = pgTable(
  'target_system',
  {
    id: id(),
    projectId: uuid('project_id').notNull().references(() => project.id),
    code: text('code').notNull(),
    name: text('name').notNull(),
    archivedAt: at('archived_at'),
    version: version(),
  },
  (t) => [unique().on(t.projectId, t.code), unique().on(t.projectId, t.id)],
)

export const businessCalendar = pgTable(
  'business_calendar',
  {
    id: id(),
    projectId: uuid('project_id').notNull().references(() => project.id),
    name: text('name').notNull(),
    /** 0=日曜。既定の休業曜日 */
    closedWeekdays: integer('closed_weekdays').array().notNull().default(sql`'{0,6}'::int[]`),
    version: version(),
  },
  (t) => [unique().on(t.projectId, t.name), unique().on(t.projectId, t.id)],
)

/** 曜日の既定に対する例外だけを持つ(祝日、休日営業) */
export const calendarException = pgTable(
  'calendar_exception',
  {
    calendarId: uuid('calendar_id').notNull().references(() => businessCalendar.id, { onDelete: 'cascade' }),
    day: date('day').notNull(),
    isBusinessDay: boolean('is_business_day').notNull(),
    note: text('note'),
  },
  (t) => [primaryKey({ columns: [t.calendarId, t.day] })],
)

/** 環境グループ。複数の対象システムの接続先を束ねる */
export const environment = pgTable(
  'environment',
  {
    id: id(),
    projectId: uuid('project_id').notNull().references(() => project.id),
    name: text('name').notNull(),
    calendarId: uuid('calendar_id'),
    archivedAt: at('archived_at'),
    version: version(),
  },
  (t) => [
    unique().on(t.projectId, t.name),
    unique().on(t.projectId, t.id),
    foreignKey({ columns: [t.projectId, t.calendarId], foreignColumns: [businessCalendar.projectId, businessCalendar.id] }),
  ],
)

export const systemEndpoint = pgTable(
  'system_endpoint',
  {
    id: id(),
    projectId: uuid('project_id').notNull(),
    environmentId: uuid('environment_id').notNull(),
    systemId: uuid('system_id').notNull(),
    apiBaseUrl: text('api_base_url').notNull(),
    authSecretId: uuid('auth_secret_id'),
    maxConcurrency: integer('max_concurrency').notNull().default(1),
    /** 機密の値をこの接続先へ送ってよいか。既存APIは受け取った値を平文で保存するため、管理者が明示した場合だけ許す(Q-04) */
    allowSensitive: boolean('allow_sensitive').notNull().default(false),
    enabled: boolean('enabled').notNull().default(true),
    /** 既存API側が対応済みの拡張(clientRequestId など)。未対応なら安全側の動作に切り替える */
    capabilities: text('capabilities').array().notNull().default(emptyTexts),
    /** 最後に、画面の操作で状態を確かめ終えた時刻。続けて確かめるときに、待っている工程へ枠を譲るために使う */
    stateCheckedAt: at('state_checked_at'),
    /** 最後に稼働を確かめた結果。変わったときだけ、観測記録にも残す */
    healthOk: boolean('health_ok'),
    healthMessage: text('health_message'),
    healthCheckedAt: at('health_checked_at'),
    version: version(),
  },
  (t) => [
    unique().on(t.environmentId, t.systemId),
    unique().on(t.projectId, t.id),
    foreignKey({ columns: [t.projectId, t.environmentId], foreignColumns: [environment.projectId, environment.id] }),
    foreignKey({ columns: [t.projectId, t.systemId], foreignColumns: [targetSystem.projectId, targetSystem.id] }),
    foreignKey({ columns: [t.projectId, t.authSecretId], foreignColumns: [secret.projectId, secret.id] }),
    check('system_endpoint_concurrency', sql`${t.maxConcurrency} between 1 and 100`),
  ],
)

export const environmentValue = pgTable(
  'environment_value',
  {
    projectId: uuid('project_id').notNull(),
    environmentId: uuid('environment_id').notNull(),
    key: text('key').notNull(),
    value: json('value'),
    secretId: uuid('secret_id'),
    version: version(),
  },
  (t) => [
    primaryKey({ columns: [t.environmentId, t.key] }),
    foreignKey({ columns: [t.projectId, t.environmentId], foreignColumns: [environment.projectId, environment.id] }),
    foreignKey({ columns: [t.projectId, t.secretId], foreignColumns: [secret.projectId, secret.id] }),
    check('environment_value_one_of', sql`(${t.value} is null) <> (${t.secretId} is null)`),
  ],
)

export const stateKind = pgEnum('state_kind', ['business_date', 'batch', 'health', 'build'])
export const stateSource = pgEnum('state_source', ['api', 'query', 'screen', 'manual', 'notification'])

/** 環境状態の観測記録(追記のみ)。最新行が現在値。取得失敗も value=null と error で残す */
export const environmentObservation = pgTable(
  'environment_observation',
  {
    id: id(),
    projectId: uuid('project_id').notNull(),
    environmentId: uuid('environment_id').notNull(),
    systemId: uuid('system_id'),
    kind: stateKind('kind').notNull(),
    key: text('key').notNull().default(''),
    value: json('value'),
    error: text('error'),
    source: stateSource('source').notNull(),
    observedAt: at('observed_at').notNull(),
    recordedBy: uuid('recorded_by').references(() => appUser.id),
  },
  (t) => [
    index().on(t.environmentId, t.kind, t.key, t.observedAt.desc()),
    foreignKey({ columns: [t.projectId, t.environmentId], foreignColumns: [environment.projectId, environment.id] }),
    foreignKey({ columns: [t.projectId, t.systemId], foreignColumns: [targetSystem.projectId, targetSystem.id] }),
  ],
)

export const operationKind = pgEnum('operation_kind', ['scenario', 'query'])
export const sideEffect = pgEnum('side_effect', ['read', 'write', 'unclassified'])

/** 既存APIのシナリオ・名前付きクエリの目録 */
export const operation = pgTable(
  'operation',
  {
    id: id(),
    projectId: uuid('project_id').notNull(),
    systemId: uuid('system_id').notNull(),
    kind: operationKind('kind').notNull(),
    externalId: text('external_id').notNull(),
    summary: text('summary').notNull(),
    category: text('category'),
    tags: text('tags').array().notNull().default(emptyTexts),
    /** 既存APIは副作用を宣言しないため管理者が分類する。未分類は更新系として扱う */
    sideEffect: sideEffect('side_effect').notNull().default('unclassified'),
    enabled: boolean('enabled').notNull().default(true),
    version: version(),
  },
  (t) => [
    unique().on(t.systemId, t.kind, t.externalId),
    unique().on(t.projectId, t.id),
    foreignKey({ columns: [t.projectId, t.systemId], foreignColumns: [targetSystem.projectId, targetSystem.id] }),
  ],
)

/** 入出力契約の版(内容ハッシュ単位・不変) */
export const operationContract = pgTable(
  'operation_contract',
  {
    id: id(),
    operationId: uuid('operation_id').notNull().references(() => operation.id),
    contentHash: text('content_hash').notNull(),
    // jsonb は項目の並びを変えるため使わない。画面ではシナリオに書かれた順に示す
    inputSchema: orderedJson('input_schema').notNull(),
    outputSchema: orderedJson('output_schema').notNull(),
    firstSeenAt: at('first_seen_at').notNull().defaultNow(),
  },
  (t) => [
    unique().on(t.operationId, t.contentHash),
    unique().on(t.operationId, t.id),
  ],
)

/** 接続先ごとの同期結果。環境によって既存APIの版が違うため、提供の有無と現行契約は接続先単位で持つ */
export const endpointOperation = pgTable(
  'endpoint_operation',
  {
    projectId: uuid('project_id').notNull(),
    endpointId: uuid('endpoint_id').notNull(),
    operationId: uuid('operation_id').notNull(),
    contractId: uuid('contract_id').notNull(),
    lastSyncedAt: at('last_synced_at').notNull(),
    /** 同期で見つからなくなった日時 */
    missingSince: at('missing_since'),
  },
  (t) => [
    primaryKey({ columns: [t.endpointId, t.operationId] }),
    index().on(t.operationId),
    foreignKey({ columns: [t.projectId, t.endpointId], foreignColumns: [systemEndpoint.projectId, systemEndpoint.id] }),
    foreignKey({ columns: [t.projectId, t.operationId], foreignColumns: [operation.projectId, operation.id] }),
    foreignKey({ columns: [t.operationId, t.contractId], foreignColumns: [operationContract.operationId, operationContract.id] }),
  ],
)

/** 業務日付とバッチの状態を、環境ごとにどう知るか。操作がなければ、人の登録か外部からの通知で知る */
export const environmentStateSource = pgTable(
  'environment_state_source',
  {
    id: id(),
    projectId: uuid('project_id').notNull(),
    environmentId: uuid('environment_id').notNull(),
    kind: stateKind('kind').notNull(),
    /** バッチの名前。業務日付では空 */
    key: text('key').notNull().default(''),
    /** playwright-api の名前付きクエリか、参照だけの画面操作。対象のDBへは直接つながない */
    operationId: uuid('operation_id'),
    inputs: json('inputs').notNull().default(emptyObject),
    /** 結果の中で値がある場所。rows.0.business_date など */
    valuePath: text('value_path').notNull().default(''),
    /** バッチが正常に終わったことを表す値 */
    successValue: text('success_value').notNull().default(''),
    /** いまの方法に決めた時刻。これより前に別の方法で得た観測は、現在の値とみなさない */
    configuredAt: at('configured_at'),
    version: version(),
  },
  (t) => [
    unique().on(t.environmentId, t.kind, t.key),
    foreignKey({ columns: [t.projectId, t.environmentId], foreignColumns: [environment.projectId, environment.id] }),
    foreignKey({ columns: [t.projectId, t.operationId], foreignColumns: [operation.projectId, operation.id] }),
  ],
)

/**
 * 進行中の、画面の操作による状態の確認。終わると消し、結果は environment_observation に残す。
 * 接続先の枠を1つ使う。touched_at が古いものは、調べている人がいなくなったとみなして数えない。
 */
export const environmentStateCheck = pgTable(
  'environment_state_check',
  {
    id: id(),
    sourceId: uuid('source_id').notNull().references(() => environmentStateSource.id, { onDelete: 'cascade' }),
    /** どの業務日付のバッチか。業務日付の確認では空 */
    date: text('date').notNull().default(''),
    endpointId: uuid('endpoint_id').notNull().references(() => systemEndpoint.id, { onDelete: 'cascade' }),
    /** 送ったときの接続先。途中で設定が変わっても、別の環境の結果と取り違えない */
    apiBaseUrl: text('api_base_url').notNull(),
    authSecretId: uuid('auth_secret_id'),
    startedAt: at('started_at').notNull(),
    /** 枠が空いて、送り始めた時刻 */
    submittedAt: at('submitted_at'),
    runId: text('run_id'),
    /** 待っている間に工程が1つ送られた。次はこの確認の番とする */
    turn: boolean('turn').notNull().default(false),
    touchedAt: at('touched_at').notNull(),
  },
  (t) => [unique().on(t.sourceId, t.date), index().on(t.endpointId)],
)
