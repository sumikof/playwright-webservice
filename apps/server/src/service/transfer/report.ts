import { CAUSE_TEXT, CONDITION_STATE_TEXT, type FailureCause, OUTCOME_TEXT, outcomeOf, percent, type Ratio, type Totals, VERDICT_TEXT, type Verdict } from '@pws/shared'
import { sql } from 'drizzle-orm'
import { type Cell, type Sheet, writeWorkbook } from '../../xlsx/write.js'
import { masker, plainOf } from '../../run/mask.js'
import { getCoverage } from '../coverage.js'
import { audit, type Ctx } from '../context.js'
import { getPlan, getPlanProgress, listPlanItems } from '../plans.js'
import { ATTEMPT_NO, evidenceSheet, listEvidence, safeName } from './evidence.js'

const STATUS: Record<string, string> = { READY: '順番待ち', RUNNING: '実行中', WAITING: '待機中', PAUSING: '中断中', PAUSED: '中断中', RECONCILE: '結果確認', CANCELLING: '取消中', CANCELLED: '取消', COMPLETED: '完了' }
const PLAN_STATUS = { draft: '準備中', active: '実施中', closed: '終了' }
const TOKYO = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Tokyo', dateStyle: 'short', timeStyle: 'medium' })
const time = (d: Date | string | null): string | null => (d === null ? null : TOKYO.format(new Date(d)))
const ratio = (r: Ratio): string => `${percent(r)}（${r.n.toLocaleString()} / ${r.of.toLocaleString()}）`

interface AttemptRow extends Record<string, unknown> {
  caseId: string; spec: string; caseCode: string; caseName: string; attemptNo: number; status: string; verdict: Verdict; manual: Verdict | null; startedAt: string | null; finishedAt: string | null; by: string; reason: string | null
  review: string | null; reviewer: string | null; cause: FailureCause | null; ticket: string | null; url: string | null; note: string | null; builds: string | null
  /** 今の定義で機密の列の、この試行での値 */ hidden: unknown[] | null
}

/** 計画の結果報告書。画面の集計と同じ計算を使う。ケースの入力値は含めない */
export async function planReport(ctx: Ctx, projectId: string, planId: string): Promise<{ name: string; bytes: Uint8Array }> {
  const report = await ctx.db.transaction(async (tx) => {
    const c = { ...ctx, db: tx as unknown as Ctx['db'] }
    const plan = await getPlan(c, projectId, planId)
    const items = await listPlanItems(c, projectId, planId)
    const progress = await getPlanProgress(c, projectId, planId)
    const coverage = await getCoverage(c, projectId, { planId })
    const evidence = await listEvidence(c, projectId, planId)
    const { rows: attempts } = await tx.execute<AttemptRow>(sql`
      select c.id as "caseId", s.code as spec, c.code as "caseCode", c.name as "caseName", num.no as "attemptNo", a.status, a.verdict, a.manual_verdict as manual, a.started_at as "startedAt", a.finished_at as "finishedAt", u.display_name as by,
        f.reason, r.comment as review, r.reviewer, n.cause, n.ticket_id as ticket, n.ticket_url as url, n.comment as note, v.builds,
        (select jsonb_agg(cr.content->'values'->k.key) from asset_revision cr join spec_column k on k.spec_id = s.id and k.sensitive where cr.id = a.case_revision_id and cr.content->'values' ? k.key) as hidden
      from plan_item i join execution e on e.plan_item_id = i.id join execution_attempt a on a.execution_id = e.id join ${ATTEMPT_NO(planId)} num on num.id = a.id join app_user u on u.id = a.requested_by join test_case c on c.id = i.case_id join test_spec s on s.id = c.spec_id
      left join lateral (select x.step_path || ': ' || coalesce((select g.name || ' — ' || g.reason from assertion_result g where g.step_execution_id = x.id and g.verdict in ('FAIL', 'ERROR') order by g.created_at, g.id limit 1), x.error->>'message', x.reason, '') as reason
        from step_execution x where x.attempt_id = a.id and x.verdict in ('FAIL', 'ERROR') order by x.finished_at, x.step_path limit 1) f on true
      left join lateral (select m.comment, v.display_name as reviewer from manual_review m join app_user v on v.id = m.reviewer_id where m.attempt_id = a.id and m.step_execution_id is null order by m.reviewed_at desc, m.id desc limit 1) r on a.manual_verdict is not null
      left join lateral (select * from failure_note o where o.attempt_id = a.id order by o.at desc, o.id desc limit 1) n on true
      left join lateral (select string_agg(distinct d.line, '、') as builds from step_execution x cross join lateral (select array_to_string(array['対象 ' || (x.builds->>'system'), 'DB ' || (x.builds->>'db'), '自動化 ' || (x.builds->>'api')], ' / ') as line) d where x.attempt_id = a.id and x.builds is not null) v on true
      where i.plan_id = ${planId} and i.removed_at is null order by s.code, c.position, c.id, num.no`)
    // 実行した後に機密へ変えた列の値が、理由の中に残っている
    for (const a of attempts) if (a.hidden) a.reason = masker(a.hidden.flatMap(plainOf))(a.reason)
    const latest = new Map(attempts.map((a) => [a.caseId, a]))
    const t = progress.totals
    const failed = (a: AttemptRow): boolean => a.verdict === 'FAIL' || a.verdict === 'ERROR' || a.manual === 'FAIL'
    const totalsHead = ['対象', '合格', '不合格・エラー', '要確認', '未実行', '確かめない', '予定を過ぎて未実行', '初回の成功', '最新の成功', '試行']
    const totals = (x: Totals): Cell[] => [x.total, x.cases.pass, x.cases.fail, x.cases.review, x.cases.none, x.cases.skip, x.late, ratio(x.firstPassed), ratio(x.passed), x.attempts]

    const sheets: Sheet[] = [
      { name: '概要', head: ['項目', '内容', '数え方'], widths: [24, 44, 70], rows: [
        ['計画', `${plan.code} ${plan.name}`], ['状態', PLAN_STATUS[plan.status]], ['環境', plan.environmentName], ['対象のビルド', plan.targetBuild], ['期間', plan.startsOn || plan.endsOn ? `${plan.startsOn ?? ''} 〜 ${plan.endsOn ?? ''}` : null], ['集計した時刻', time(new Date())], [],
        ['対象のケース', t.total, '何度実行しても、1ケースを1件と数える'],
        ['実行', ratio(t.executed), '合否の出たケース / 対象'],
        ['最新の成功', ratio(t.passed), '最新の結果が合格 / 合否の出たケース。手動判定を反映する'],
        ['初回の成功', ratio(t.firstPassed), '最初の結果が合格 / 初回に合否の出たケース。自動の判定だけで数える'],
        ['合格', t.cases.pass], ['不合格・エラー', t.cases.fail], ['要確認', t.cases.review], ['未実行', t.cases.none, '固定し直した後に、まだ実行していないものを含む'], ['確かめない', t.cases.skip], ['実行中・待機中', t.running], ['手動で判定', t.manual], ['試行', t.attempts, 'やり直しを含む、実行した回数'], [],
        ['予定を過ぎて未実行', t.late], ['担当なし', t.unassigned], ['予定なし', t.unplanned], [],
        ['設計した観点', ratio(coverage.summary.designed), 'ケースのある観点 / 対象の観点'],
        ['検証済みの観点', ratio(coverage.summary.verified), '結び付けたケースがすべて合格した観点 / 対象の観点'],
        ['対象外の観点', coverage.summary.excluded, '理由はシート「網羅性」'],
      ] },
      { name: 'ケース結果', head: ['仕様ID', '仕様', 'ケースID', 'ケース', '結果', '判定', '初回の結果', '試行', '状態', '終了', '担当', '予定日', '最初に判定した日', '失敗の箇所と理由', '原因', '障害票', '手動判定の理由', '対象の版'], rows: items.map((i): Cell[] => {
        const a = latest.get(i.caseId)
        return [i.specCode, i.specName, i.caseCode, i.caseName, VERDICT_TEXT(i.latest), `${i.manual ? '手動' : i.attempts > 0 ? '自動' : ''}${i.stale ? '（固定し直す前の内容）' : ''}`, i.attempts > 0 ? VERDICT_TEXT(i.first) : null, i.attempts, a ? STATUS[a.status] ?? a.status : null, time(i.finishedAt), i.assignee, i.plannedOn, i.judgedOn, a?.reason, a?.cause && CAUSE_TEXT[a.cause], a?.ticket, a?.review, a?.builds]
      }) },
      { name: '日別', head: ['日付', '予定', '実績', '予定の累計', '実績の累計'], rows: progress.days.map((d) => [d.day, d.planned, d.actual, d.plannedTotal, d.day > progress.today ? null : d.actualTotal]) },
      { name: '担当別', head: ['担当', ...totalsHead], rows: progress.assignees.map((a) => [a.id === null ? '担当なし' : a.name, ...totals(a)]) },
      { name: '仕様別', head: ['仕様', ...totalsHead], rows: progress.specs.map((s) => [s.name, ...totals(s)]) },
      { name: '網羅性', head: ['状態', '観点ID', '観点', '要求ID', 'ケース', '結果の内訳', '対象外の理由'], rows: coverage.conditions.map((x): Cell[] => {
        const by = Map.groupBy(x.cases.map((n) => coverage.cases[n]!), (k) => (k.outside ? '計画に含まれない' : OUTCOME_TEXT[outcomeOf(k)]))
        return [CONDITION_STATE_TEXT[x.state], x.code, x.title, x.requirement, x.cases.length, [...by].map(([k, l]) => `${k} ${l.length.toLocaleString()}`).join('、'), x.excluded]
      }) },
      { name: '失敗の原因', head: ['仕様ID', 'ケースID', 'ケース', '試行', '結果', '失敗の箇所と理由', '原因', '障害票', '障害票のURL', 'メモ', '最新の結果'], rows: attempts.filter((a) => failed(a) || a.cause).map((a): Cell[] => {
        const now = latest.get(a.caseId)!
        return [a.spec, a.caseCode, a.caseName, a.attemptNo, VERDICT_TEXT(a.manual ?? a.verdict), a.reason, a.cause && CAUSE_TEXT[a.cause], a.ticket, a.url, a.note, VERDICT_TEXT(now.manual ?? now.verdict)]
      }) },
      { name: '再テスト', head: ['仕様ID', 'ケースID', 'ケース', '試行', '自動の結果', '手動の結果', '手動判定の理由', '判定した人', '状態', '開始', '終了', '実行した人'], rows: [...Map.groupBy(attempts, (a) => a.caseId).values()].filter((l) => l.length > 1).flat().map((a): Cell[] => [a.spec, a.caseCode, a.caseName, a.attemptNo, VERDICT_TEXT(a.verdict), a.manual && VERDICT_TEXT(a.manual), a.review, a.reviewer, STATUS[a.status] ?? a.status, time(a.startedAt), time(a.finishedAt), a.by]) },
      evidenceSheet(evidence),
    ]
    return { name: `${safeName(plan.code)}_結果_${progress.today}.xlsx`, bytes: writeWorkbook(sheets) }
  }, { isolationLevel: 'repeatable read', accessMode: 'read only' })
  await audit(ctx.db, ctx.actor, { action: 'plan.export_report', projectId, targetType: 'plan', targetId: planId })
  return report
}
