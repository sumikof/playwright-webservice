import type { CellValue } from '@pws/shared'
import { sql } from 'drizzle-orm'
import { boolean, check, date, doublePrecision, foreignKey, index, integer, pgEnum, pgTable, primaryKey, text, unique, uniqueIndex, uuid } from 'drizzle-orm/pg-core'
import { at, createdAt, emptyArray, emptyObject, emptyTexts, id, json, version } from './common.js'
import { environment, operation } from './environment.js'
import { appUser, project } from './identity.js'

export const specKind = pgEnum('spec_kind', ['integration', 'scenario', 'procedure'])

export const folder = pgTable(
  'folder',
  {
    id: id(),
    projectId: uuid('project_id').notNull().references(() => project.id),
    parentId: uuid('parent_id'),
    kind: specKind('kind').notNull(),
    name: text('name').notNull(),
    position: doublePrecision('position').notNull().default(0),
    version: version(),
  },
  (t) => [
    unique().on(t.projectId, t.id),
    unique().on(t.projectId, t.kind, t.parentId, t.name).nullsNotDistinct(),
    foreignKey({ columns: [t.projectId, t.parentId], foreignColumns: [t.projectId, t.id] }),
  ],
)

/** テスト仕様 = 共通手順 + 複数ケース。kind=procedure は他の仕様から呼び出す子手順 */
export const testSpec = pgTable(
  'test_spec',
  {
    id: id(),
    projectId: uuid('project_id').notNull().references(() => project.id),
    folderId: uuid('folder_id'),
    kind: specKind('kind').notNull(),
    code: text('code').notNull(),
    name: text('name').notNull(),
    description: text('description').notNull().default(''),
    tags: text('tags').array().notNull().default(emptyTexts),
    /** 現在の内容のハッシュ。asset_revision と比べ、最新結果が編集前の内容に対するものかを判定する。空は未計算 */
    contentHash: text('content_hash').notNull().default(''),
    archivedAt: at('archived_at'),
    createdAt: createdAt(),
    updatedAt: at('updated_at').notNull().defaultNow(),
    version: version(),
  },
  (t) => [
    unique().on(t.projectId, t.code),
    unique().on(t.projectId, t.id),
    foreignKey({ columns: [t.projectId, t.folderId], foreignColumns: [folder.projectId, folder.id] }),
  ],
)

export const columnRole = pgEnum('column_role', ['input', 'expected', 'attribute'])
export const columnType = pgEnum('column_type', ['text', 'number', 'boolean', 'date', 'select'])

/** ケース表の可変列 */
export const specColumn = pgTable(
  'spec_column',
  {
    specId: uuid('spec_id').notNull().references(() => testSpec.id, { onDelete: 'cascade' }),
    key: text('key').notNull(),
    title: text('title').notNull(),
    role: columnRole('role').notNull(),
    type: columnType('type').notNull(),
    required: boolean('required').notNull().default(false),
    /** 結果・出力・ログでマスクする */
    sensitive: boolean('sensitive').notNull().default(false),
    /** 選択肢、最小/最大、桁数など。境界値生成にも使う */
    constraints: json('constraints').notNull().default(emptyObject),
    position: doublePrecision('position').notNull(),
  },
  (t) => [primaryKey({ columns: [t.specId, t.key] })],
)

export const stepKind = pgEnum('step_kind', ['operation', 'verify', 'set_variable', 'wait', 'manual', 'procedure', 'branch'])

export const testStep = pgTable(
  'test_step',
  {
    id: id(),
    projectId: uuid('project_id').notNull(),
    specId: uuid('spec_id').notNull(),
    /** steps.<key> で参照する安定した名前 */
    key: text('key').notNull(),
    name: text('name').notNull(),
    kind: stepKind('kind').notNull(),
    operationId: uuid('operation_id'),
    procedureId: uuid('procedure_id'),
    /** 業務シナリオの営業日。D0 からの営業日数 */
    dayOffset: integer('day_offset').notNull().default(0),
    /** 入力割当・出力割当・待機条件・分岐条件。形式は docs/design/execution.md */
    config: json('config').notNull().default(emptyObject),
    position: doublePrecision('position').notNull(),
  },
  (t) => [
    unique().on(t.specId, t.key),
    unique().on(t.specId, t.id),
    foreignKey({ columns: [t.projectId, t.specId], foreignColumns: [testSpec.projectId, testSpec.id] }).onDelete('cascade'),
    foreignKey({ columns: [t.projectId, t.operationId], foreignColumns: [operation.projectId, operation.id] }),
    foreignKey({ columns: [t.projectId, t.procedureId], foreignColumns: [testSpec.projectId, testSpec.id] }),
    check('test_step_target', sql`(${t.kind} = 'operation') = (${t.operationId} is not null) and (${t.kind} = 'procedure') = (${t.procedureId} is not null)`),
    check('test_step_not_self', sql`${t.procedureId} is distinct from ${t.specId}`),
  ],
)

export const stepDependency = pgTable(
  'step_dependency',
  {
    specId: uuid('spec_id').notNull(),
    fromStepId: uuid('from_step_id').notNull(),
    toStepId: uuid('to_step_id').notNull(),
    /** 分岐の枝の名前。無条件なら空 */
    branch: text('branch').notNull().default(''),
  },
  (t) => [
    primaryKey({ columns: [t.fromStepId, t.toStepId] }),
    foreignKey({ columns: [t.specId, t.fromStepId], foreignColumns: [testStep.specId, testStep.id] }).onDelete('cascade'),
    foreignKey({ columns: [t.specId, t.toStepId], foreignColumns: [testStep.specId, testStep.id] }).onDelete('cascade'),
    check('step_dependency_not_self', sql`${t.fromStepId} <> ${t.toStepId}`),
  ],
)

export const assertion = pgTable(
  'assertion',
  {
    id: id(),
    specId: uuid('spec_id').notNull(),
    stepId: uuid('step_id').notNull(),
    name: text('name').notNull(),
    /** 宣言型ルール。任意コードは持たない */
    rule: json('rule').notNull(),
    enabled: boolean('enabled').notNull().default(true),
    position: doublePrecision('position').notNull(),
  },
  (t) => [
    index().on(t.stepId),
    foreignKey({ columns: [t.specId, t.stepId], foreignColumns: [testStep.specId, testStep.id] }).onDelete('cascade'),
  ],
)

/**
 * テストケース = 入力と期待値の1パターン。1行1レコードで、値はその行だけのJSONB。
 * 別に DatasetRow は設けない(ADR-0006)。再利用するデータは shared_data に置いて参照する。
 */
export const testCase = pgTable(
  'test_case',
  {
    id: id(),
    projectId: uuid('project_id').notNull(),
    specId: uuid('spec_id').notNull(),
    code: text('code').notNull(),
    name: text('name').notNull().default(''),
    values: json<Record<string, CellValue>>('values').notNull().default(emptyObject),
    tags: text('tags').array().notNull().default(emptyTexts),
    note: text('note').notNull().default(''),
    assigneeId: uuid('assignee_id').references(() => appUser.id),
    /** 現在の内容のハッシュ。asset_revision と比べ、最新結果が編集前の内容に対するものかを判定する。空は未計算 */
    contentHash: text('content_hash').notNull().default(''),
    /** 行の並び。挿入時に前後の中間値を採る */
    position: doublePrecision('position').notNull(),
    generationId: uuid('generation_id'),
    deletedAt: at('deleted_at'),
    updatedAt: at('updated_at').notNull().defaultNow(),
    updatedBy: uuid('updated_by').references(() => appUser.id),
    version: version(),
  },
  (t) => [
    // ケースIDが未入力の行も保存できるようにする
    uniqueIndex('test_case_code').on(t.specId, t.code).where(sql`${t.deletedAt} is null and ${t.code} <> ''`),
    unique().on(t.projectId, t.id),
    index().on(t.specId, t.position),
    foreignKey({ columns: [t.projectId, t.generationId], foreignColumns: [caseGeneration.projectId, caseGeneration.id] }),
    foreignKey({ columns: [t.projectId, t.specId], foreignColumns: [testSpec.projectId, testSpec.id] }),
  ],
)

export const sharedDataSet = pgTable(
  'shared_data_set',
  {
    id: id(),
    projectId: uuid('project_id').notNull().references(() => project.id),
    /** shared.<code>.<行key>.<列> で参照する */
    code: text('code').notNull(),
    name: text('name').notNull(),
    columns: json('columns').notNull().default(emptyArray),
    archivedAt: at('archived_at'),
    version: version(),
  },
  (t) => [unique().on(t.projectId, t.code), unique().on(t.projectId, t.id)],
)

export const sharedDataRow = pgTable(
  'shared_data_row',
  {
    id: id(),
    projectId: uuid('project_id').notNull(),
    setId: uuid('set_id').notNull(),
    key: text('key').notNull(),
    /** null = 全環境共通。指定時はその環境だけの上書き */
    environmentId: uuid('environment_id'),
    values: json<Record<string, CellValue>>('values').notNull().default(emptyObject),
    version: version(),
  },
  (t) => [
    unique().on(t.setId, t.key, t.environmentId).nullsNotDistinct(),
    foreignKey({ columns: [t.projectId, t.setId], foreignColumns: [sharedDataSet.projectId, sharedDataSet.id] }).onDelete('cascade'),
    foreignKey({ columns: [t.projectId, t.environmentId], foreignColumns: [environment.projectId, environment.id] }),
  ],
)

export const assetType = pgEnum('asset_type', ['spec', 'case', 'shared_data', 'environment', 'suite', 'plan', 'requirement', 'condition'])

/** 変更不可の確定版。実行開始時に現在の内容を固定する。同じ内容は同じ行を使い回す */
export const assetRevision = pgTable(
  'asset_revision',
  {
    id: id(),
    projectId: uuid('project_id').notNull().references(() => project.id),
    assetType: assetType('asset_type').notNull(),
    assetId: uuid('asset_id').notNull(),
    revision: integer('revision').notNull(),
    contentHash: text('content_hash').notNull(),
    content: json('content').notNull(),
    label: text('label'),
    createdBy: uuid('created_by').references(() => appUser.id),
    createdAt: createdAt(),
  },
  (t) => [
    unique().on(t.assetType, t.assetId, t.revision),
    unique().on(t.assetType, t.assetId, t.contentHash),
    unique().on(t.projectId, t.id),
  ],
)

/** 編集履歴(追記のみ)。保存1回につき1行、変更した項目の前後を持つ */
export const assetChange = pgTable(
  'asset_change',
  {
    id: id(),
    projectId: uuid('project_id').notNull().references(() => project.id),
    assetType: assetType('asset_type').notNull(),
    assetId: uuid('asset_id').notNull(),
    toVersion: integer('to_version').notNull(),
    diff: json('diff').notNull(),
    actorId: uuid('actor_id').references(() => appUser.id),
    at: at('at').notNull().defaultNow(),
  },
  (t) => [unique().on(t.assetType, t.assetId, t.toVersion)],
)

// ---- 要求・観点・生成(Phase 3) ----

export const requirement = pgTable(
  'requirement',
  {
    id: id(),
    projectId: uuid('project_id').notNull().references(() => project.id),
    parentId: uuid('parent_id'),
    code: text('code').notNull(),
    title: text('title').notNull(),
    body: text('body').notNull().default(''),
    /** 分母から除く場合は理由を必須とする */
    excludedReason: text('excluded_reason'),
    version: version(),
  },
  (t) => [
    unique().on(t.projectId, t.code),
    unique().on(t.projectId, t.id),
    foreignKey({ columns: [t.projectId, t.parentId], foreignColumns: [t.projectId, t.id] }),
  ],
)

export const testCondition = pgTable(
  'test_condition',
  {
    id: id(),
    projectId: uuid('project_id').notNull().references(() => project.id),
    requirementId: uuid('requirement_id'),
    specId: uuid('spec_id'),
    code: text('code').notNull(),
    title: text('title').notNull(),
    technique: text('technique'),
    excludedReason: text('excluded_reason'),
    version: version(),
  },
  (t) => [
    unique().on(t.projectId, t.code),
    unique().on(t.projectId, t.id),
    foreignKey({ columns: [t.projectId, t.requirementId], foreignColumns: [requirement.projectId, requirement.id] }),
    foreignKey({ columns: [t.projectId, t.specId], foreignColumns: [testSpec.projectId, testSpec.id] }),
  ],
)

export const coverageLink = pgTable(
  'coverage_link',
  {
    projectId: uuid('project_id').notNull(),
    conditionId: uuid('condition_id').notNull(),
    caseId: uuid('case_id').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.conditionId, t.caseId] }),
    index().on(t.caseId),
    foreignKey({ columns: [t.projectId, t.conditionId], foreignColumns: [testCondition.projectId, testCondition.id] }).onDelete('cascade'),
    foreignKey({ columns: [t.projectId, t.caseId], foreignColumns: [testCase.projectId, testCase.id] }),
  ],
)

export const generationMethod = pgEnum('generation_method', ['boundary', 'equivalence', 'decision_table', 'all_combinations', 'pairwise', 'state_transition'])

/** 生成条件と結果。同じ definition と seed から同じケースを再生成できる */
export const caseGeneration = pgTable(
  'case_generation',
  {
    id: id(),
    projectId: uuid('project_id').notNull(),
    specId: uuid('spec_id').notNull(),
    method: generationMethod('method').notNull(),
    algorithmVersion: integer('algorithm_version').notNull(),
    seed: integer('seed').notNull(),
    definition: json('definition').notNull(),
    /** 除外した組合せと理由 */
    excluded: json('excluded').notNull().default(emptyArray),
    createdBy: uuid('created_by').references(() => appUser.id),
    createdAt: createdAt(),
  },
  (t) => [unique().on(t.projectId, t.id), foreignKey({ columns: [t.projectId, t.specId], foreignColumns: [testSpec.projectId, testSpec.id] })],
)

// ---- スイート・計画 ----

export const testSuite = pgTable(
  'test_suite',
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

/** 仕様全体(case_id が null)または個別ケースを含める */
export const suiteItem = pgTable(
  'suite_item',
  {
    id: id(),
    projectId: uuid('project_id').notNull(),
    suiteId: uuid('suite_id').notNull(),
    specId: uuid('spec_id').notNull(),
    caseId: uuid('case_id'),
    position: doublePrecision('position').notNull().default(0),
  },
  (t) => [
    unique().on(t.suiteId, t.specId, t.caseId).nullsNotDistinct(),
    foreignKey({ columns: [t.projectId, t.suiteId], foreignColumns: [testSuite.projectId, testSuite.id] }).onDelete('cascade'),
    foreignKey({ columns: [t.projectId, t.specId], foreignColumns: [testSpec.projectId, testSpec.id] }),
    foreignKey({ columns: [t.projectId, t.caseId], foreignColumns: [testCase.projectId, testCase.id] }),
  ],
)

export const planStatus = pgEnum('plan_status', ['draft', 'active', 'closed'])

export const testPlan = pgTable(
  'test_plan',
  {
    id: id(),
    projectId: uuid('project_id').notNull().references(() => project.id),
    code: text('code').notNull(),
    name: text('name').notNull(),
    environmentId: uuid('environment_id').notNull(),
    targetBuild: text('target_build'),
    /** この計画で同時に動かす操作の数。NULL は接続先ごとの上限だけで決まる */
    maxConcurrency: integer('max_concurrency'),
    status: planStatus('status').notNull().default('draft'),
    startsOn: date('starts_on'),
    endsOn: date('ends_on'),
    version: version(),
  },
  (t) => [
    unique().on(t.projectId, t.code),
    unique().on(t.projectId, t.id),
    foreignKey({ columns: [t.projectId, t.environmentId], foreignColumns: [environment.projectId, environment.id] }),
    check('test_plan_concurrency', sql`${t.maxConcurrency} between 1 and 100`),
    check('test_plan_period', sql`${t.endsOn} >= ${t.startsOn}`),
  ],
)

/** 計画対象。固定版は計画の開始時に入る。改訂を取り込むときは行を差し替えず版を更新し履歴を残す */
export const planItem = pgTable(
  'plan_item',
  {
    id: id(),
    projectId: uuid('project_id').notNull(),
    planId: uuid('plan_id').notNull(),
    caseId: uuid('case_id').notNull(),
    specRevisionId: uuid('spec_revision_id'),
    caseRevisionId: uuid('case_revision_id'),
    assigneeId: uuid('assignee_id').references(() => appUser.id),
    plannedOn: date('planned_on'),
    removedAt: at('removed_at'),
    version: version(),
  },
  (t) => [
    unique().on(t.planId, t.caseId),
    index().on(t.caseId),
    unique().on(t.projectId, t.id),
    foreignKey({ columns: [t.projectId, t.planId], foreignColumns: [testPlan.projectId, testPlan.id] }),
    foreignKey({ columns: [t.projectId, t.caseId], foreignColumns: [testCase.projectId, testCase.id] }),
    foreignKey({ columns: [t.projectId, t.specRevisionId], foreignColumns: [assetRevision.projectId, assetRevision.id] }),
    foreignKey({ columns: [t.projectId, t.caseRevisionId], foreignColumns: [assetRevision.projectId, assetRevision.id] }),
    check('plan_item_frozen_together', sql`(${t.specRevisionId} is null) = (${t.caseRevisionId} is null)`),
  ],
)

/** 計画で固定した子手順・共通データ・環境値の版。日をまたぐ実行でも同じ版を使う */
export const planAsset = pgTable(
  'plan_asset',
  {
    projectId: uuid('project_id').notNull(),
    planId: uuid('plan_id').notNull(),
    revisionId: uuid('revision_id').notNull(),
    /** 計画の改訂で差し替えた日時。過去の実行の根拠として行は残す */
    supersededAt: at('superseded_at'),
  },
  (t) => [
    primaryKey({ columns: [t.planId, t.revisionId] }),
    foreignKey({ columns: [t.projectId, t.planId], foreignColumns: [testPlan.projectId, testPlan.id] }),
    foreignKey({ columns: [t.projectId, t.revisionId], foreignColumns: [assetRevision.projectId, assetRevision.id] }),
  ],
)
