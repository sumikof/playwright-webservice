import { randomUUID } from 'node:crypto'
import { expect } from 'vitest'
import { Engine, type TIMING } from '../src/run/engine.js'
import { addOrderOperations, type FakeEngine, startFakeEngine } from './fake-engine.js'
import { createHarness, createTestDb, jobs, settings } from './harness.js'

export const text = (v: string) => ({ k: 'text', v })
export const num = (v: string) => ({ k: 'number', v })
export const ref = (path: string) => ({ from: 'ref', path })
export const constant = (value: object) => ({ from: 'const', value })
export const eq = (actual: string, expected: object) => ({ op: 'eq', actual: ref(actual), expected })
export const check = (name: string, rule: object) => ({ name, enabled: true, rule })
export const column = (key: string, o = {}) => ({ key, title: key, role: 'input', type: 'text', required: false, sensitive: false, ...o })
const FAST = { pollMin: 0.01, pollMax: 0.02, readRetryDelay: 0.01, backoffMin: 0.01, backoffMax: 0.02 }

/** 業務シナリオの試験の土台。シナリオ・共通手順を何種類も作れる */
export async function createScenarioWorld() {
  const t = await createTestDb()
  const h = createHarness(t)
  const api: FakeEngine = await startFakeEngine()
  addOrderOperations(api)
  const engineWith = (timing: Partial<typeof TIMING> = {}): Engine => new Engine({ db: t.db, settings, timing: { ...FAST, ...timing } })
  const engine = engineWith()
  const drain = async (until: () => boolean | Promise<boolean> = () => false, max = 2000): Promise<void> => {
    for (let n = 0; jobs.length > 0 && n < max; n++) {
      if (await until()) return
      jobs.sort((a, b) => a.at - b.at)
      // 遠い予定は、時刻が来ていないので処理しない
      if (jobs[0]!.at - Date.now() > 2000) return
      const job = jobs.shift()!
      await new Promise((ok) => setTimeout(ok, Math.max(0, job.at - Date.now())))
      await engine.handle(job.id)
    }
  }
  const sql = async (q: string, values: unknown[] = []): Promise<any[]> => (await t.pool.query(q, values)).rows // eslint-disable-line @typescript-eslint/no-explicit-any

  const setup = async (o: { maxConcurrency?: number } = {}) => {
    const p = await h.project()
    const systemId = (await p.admin.post(`${p.base}/systems`, { code: 'sales', name: '販売管理' })).body.id as string
    const envId = (await p.admin.post(`${p.base}/environments`, { name: 'ST' })).body.id as string
    const endpoint = `${p.base}/environments/${envId}/endpoints/${systemId}`
    await p.admin.put(endpoint, { apiBaseUrl: api.url, maxConcurrency: o.maxConcurrency ?? 5, allowSensitive: true, enabled: true }, 0)
    await p.designer.post(`${endpoint}/sync`)
    const ops = (await p.viewer.get(`${p.base}/operations`)).body.items as { id: string; externalId: string }[]
    const op = (id: string): string => ops.find((x) => x.externalId === id)!.id
    const order = (key: string, customer: object, more = {}) => ({ key, name: key, kind: 'operation', operationId: op('order-create'), inputs: { customer }, assertions: [], ...more })
    const spec = async (kind: 'scenario' | 'procedure' | 'integration', columns: object[], steps: object[]) => {
      const id = (await p.designer.post(`${p.base}/specs`, { kind, folderId: null, code: randomUUID().slice(0, 8), name: kind })).body.id as string
      const base = `${p.base}/specs/${id}`
      let version = 1
      const save = async (next: { columns?: object[]; steps?: object[] }) => {
        const r = await p.designer.put(`${base}/definition`, { columns: next.columns ?? columns, steps: next.steps ?? steps }, version)
        if (r.status === 200) version = r.body.version
        return r
      }
      const first = await save({})
      if (kind === 'procedure') expect(first.status, JSON.stringify(first.body)).toBe(200)
      const addCase = async (values: object): Promise<string> => {
        const caseId = randomUUID()
        expect((await p.designer.batch(`${base}/cases/batchUpdate`, { creates: [{ id: caseId, afterId: null, values }] })).status).toBe(200)
        return caseId
      }
      const run = (caseIds: string[], more = {}) => p.executor.batch(`${p.base}/batches`, { specId: id, environmentId: envId, caseIds, ...more })
      const state = async (caseId: string) => (await p.viewer.post(`${base}/cases/query`, {})).body.items.find((c: { id: string }) => c.id === caseId)
      const attempt = async (caseId: string) => (await p.viewer.get(`${p.base}/attempts/${(await state(caseId)).attemptId}`)).body
      /** 工程の参照名 → 状態 */
      const statuses = async (caseId: string): Promise<Record<string, string>> => Object.fromEntries((await attempt(caseId)).steps.map((s: { key: string; status: string }) => [s.key, s.status]))
      return { id, base, first, save, addCase, run, state, attempt, statuses }
    }
    const act = (stepId: string, action: string, body: object = {}) => p.executor.post(`${p.base}/step-executions/${stepId}/${action}`, body)
    return { p, envId, systemId, endpoint, op, order, spec, act }
  }
  return { t, h, api, engine, engineWith, drain, sql, setup, close: async () => { await api.close(); await t.drop() } }
}
export type ScenarioWorld = Awaited<ReturnType<typeof createScenarioWorld>>
