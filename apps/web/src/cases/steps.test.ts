import { edgesOf, type StepDef } from '@pws/shared'
import { describe, expect, it } from 'vitest'
import { lacksBranch, moveStep, removeStep, renameBranch } from './StepKinds'

const step = (key: string, more: object = {}): StepDef => ({ key, name: key, kind: 'verify', assertions: [], ...more }) as StepDef
const branch = (key: string, more: object = {}): StepDef => step(key, { kind: 'branch', cases: [{ branch: 'はい', when: { op: 'isSet', actual: { from: 'ref', path: 'input.a' } } }], otherwise: 'いいえ', ...more })
const edges = (steps: readonly StepDef[]): Record<string, string[]> => Object.fromEntries([...edgesOf(steps)].map(([k, v]) => [k, v.map((e) => (e.branch ? `${e.key}:${e.branch}` : e.key))]))

describe('工程の編集', () => {
  const line = [step('a'), step('b'), step('c')]
  const split = [step('a'), branch('q'), step('yes', { after: [{ key: 'q', branch: 'はい' }] }), step('yes2'), step('no', { after: [{ key: 'q', branch: 'いいえ' }] }), step('end', { after: [{ key: 'yes2' }, { key: 'no' }] })]
  it('一列の手順は、並べ替えると動く順も変わる', () => expect(edges(moveStep(line, 2, 1))).toEqual({ a: [], c: ['a'], b: ['c'] }))
  it('分岐のある手順は、並べ替えてもつながりが変わらない', () => {
    for (let i = 0; i < split.length - 1; i++) expect(edges(moveStep(split, i, i + 1))).toEqual(edges(split))
  })
  it('削除した工程の後は、その前の工程に続く。直前に続くだけの工程も、別の枝へ付け替わらない', () => {
    expect(edges(removeStep(line, 'b'))).toEqual({ a: [], c: ['a'] })
    expect(edges(removeStep(line, 'a'))).toEqual({ b: [], c: ['b'] })
    expect(edges(removeStep(split, 'yes'))).toMatchObject({ yes2: ['q:はい'], no: ['q:いいえ'] })
    expect(edges(removeStep(split, 'yes2')).end).toEqual(['yes', 'no'])
    expect(edges(removeStep([step('a'), step('p', { after: [] }), step('z')], 'p'))).toEqual({ a: [], z: [] })
  })
  it('枝の名前を変えると、続く工程も合わせる。枝を消すか指定がないと知らせる', () => {
    const next = renameBranch(split, 'q', 'はい', '承認')
    expect(edges(next)).toMatchObject({ yes: ['q:承認'], no: ['q:いいえ'] })
    expect([next, [...split.slice(0, 2), step('x')], split.map((s) => (s.kind === 'branch' ? { ...s, otherwise: '他' } : s))].map((l) => l.filter((s) => lacksBranch(l, s.key)).map((s) => s.key))).toEqual([[], ['x'], ['no']])
  })
})
