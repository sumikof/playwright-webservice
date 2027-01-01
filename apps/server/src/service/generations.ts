import { type Generated, generate, type Generation, GENERATION_VERSION, GenerationError, type GenerationMethod } from '@pws/shared'
import { and, desc, eq, sql } from 'drizzle-orm'
import { appUser, caseGeneration } from '../db/schema/index.js'
import { requireSpec } from './cases.js'
import { audit, type Ctx, requireRole } from './context.js'
import { AppError } from './errors.js'
import { loadColumns } from './specs.js'

export type GenerationView = { id: string; method: GenerationMethod; seed: number; algorithmVersion: number; definition: Generation; createdAt: Date; actor: string | null; cases: number }

/** 条件からケースを作り、条件・種・版・除外を記録する。ケースは保存しない。表に出して、人が確かめてから保存する */
export async function createGeneration(ctx: Ctx, projectId: string, specId: string, { definition, seed }: { definition: Generation; seed: number }): Promise<{ id: string } & Generated> {
  const { db, actor } = ctx
  await requireRole(db, actor, projectId, 'designer')
  await requireSpec(db, projectId, specId)
  let result: Generated
  try {
    result = generate(definition, await loadColumns(db, specId), seed)
  } catch (err) {
    if (err instanceof GenerationError) throw new AppError('VALIDATION_FAILED', err.message)
    throw err
  }
  if (result.cases.length === 0) throw new AppError('VALIDATION_FAILED', '作るケースがありません')
  return db.transaction(async (tx) => {
    const [row] = await tx.insert(caseGeneration).values({
      projectId, specId, method: definition.method, algorithmVersion: GENERATION_VERSION, seed, definition, excluded: { generated: result.cases.length, reasons: result.excluded, infeasible: result.infeasible }, createdBy: actor.userId,
    }).returning({ id: caseGeneration.id })
    await audit(tx, actor, { action: 'case.generate', projectId, targetType: 'spec', targetId: specId, detail: { generationId: row!.id, method: definition.method, cases: result.cases.length } })
    return { id: row!.id, ...result }
  })
}

/** これまでの生成の条件。機密の列の値を含みうるため、設計者以上だけが見られる */
export async function listGenerations({ db, actor }: Ctx, projectId: string, specId: string): Promise<GenerationView[]> {
  await requireRole(db, actor, projectId, 'designer')
  await requireSpec(db, projectId, specId)
  return db.select({
    id: caseGeneration.id, method: caseGeneration.method, seed: caseGeneration.seed, algorithmVersion: caseGeneration.algorithmVersion, definition: caseGeneration.definition, createdAt: caseGeneration.createdAt, actor: appUser.displayName,
    cases: sql<number>`(select count(*)::int from test_case c where c.generation_id = case_generation.id and c.deleted_at is null)`,
  }).from(caseGeneration).leftJoin(appUser, eq(appUser.id, caseGeneration.createdBy)).where(and(eq(caseGeneration.projectId, projectId), eq(caseGeneration.specId, specId))).orderBy(desc(caseGeneration.createdAt)).limit(50) as Promise<GenerationView[]>
}
