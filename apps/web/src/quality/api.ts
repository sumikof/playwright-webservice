import type { Verdict } from '@pws/shared'
import { api } from '../api'

export interface Requirement { id: string; version: number; code: string; title: string; body: string; parentId: string | null; excludedReason: string | null }
export interface Condition { id: string; version: number; code: string; title: string; technique: string | null; requirementId: string | null; specId: string | null; excludedReason: string | null; cases: number }
export interface Link { conditionId: string; caseId: string; specId: string; code: string; name: string; latest: Verdict }
export interface SpecItem { id: string; code: string; name: string; kind: 'integration' | 'scenario' }

const list = async <T>(path: string, signal: AbortSignal): Promise<T[]> => (await api<{ items: T[] }>('GET', path, { signal })).items
export const loadConditions = (projectId: string, signal: AbortSignal): Promise<Condition[]> => list(`/projects/${projectId}/conditions`, signal)
export const loadRequirements = (projectId: string, signal: AbortSignal): Promise<Requirement[]> => list(`/projects/${projectId}/requirements`, signal)
export const loadLinks = (projectId: string, by: string, signal: AbortSignal): Promise<Link[]> => list(`/projects/${projectId}/conditions/links?${by}`, signal)
export const loadSpecs = async (projectId: string, signal: AbortSignal): Promise<SpecItem[]> =>
  (await Promise.all((['integration', 'scenario'] as const).map(async (kind) => (await list<Omit<SpecItem, 'kind'>>(`/projects/${projectId}/specs?kind=${kind}`, signal)).map((s) => ({ ...s, kind }))))).flat()
export const setLinks = (projectId: string, conditionIds: string[], caseIds: string[], linked: boolean): Promise<{ changed: number }> =>
  api('POST', `/projects/${projectId}/conditions/links`, { body: { conditionIds, caseIds, linked } })
