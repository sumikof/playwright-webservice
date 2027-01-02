import { expect, it } from 'vitest'
import type { Binding, Rule, StepDef } from './definition.js'
import { bindingText, ruleText, stepLines } from './rule-text.js'

const ref = (path: string): Binding => ({ from: 'ref', path })
const text = (v: string): Binding => ({ from: 'const', value: { k: 'text', v } })

it('値の指定と条件を、1行で読める', () => {
  expect(bindingText({ from: 'calc', fn: 'add', args: [ref('input.qty'), { from: 'const', value: { k: 'number', v: '1' } }] })).toBe('({input.qty} + 1)')
  expect(bindingText({ from: 'calc', fn: 'monthEndBusinessDay', args: [ref('dates.D0'), { from: 'const', value: { k: 'number', v: '1' } }] })).toBe('月末営業日({dates.D0}, 1)')
  const rule: Rule = { all: [{ op: 'eq', actual: ref('steps.a.x'), expected: text('OK') }, { not: { op: 'isNull', actual: ref('steps.a.y') } }] }
  expect(ruleText(rule)).toMatch(/^すべて: \{steps\.a\.x\}.*OK \/ 次が成り立たない: \{steps\.a\.y\}/)
})
it('工程の前後と、分岐の条件を示す', () => {
  const a = { key: 'a', name: '受注', kind: 'operation', operationId: 'x', inputs: { who: ref('input.who') }, assertions: [] } as unknown as StepDef
  const b = { key: 'b', name: '分岐', kind: 'branch', after: [{ key: 'a' }], cases: [{ branch: '承認', when: { op: 'eq', actual: ref('steps.a.x'), expected: text('1') } }], otherwise: '却下', assertions: [] } as unknown as StepDef
  expect(stepLines(a)).toEqual(['who ← {input.who}'])
  const lines = stepLines(b, { steps: [a, b] })
  expect(lines[0]).toBe('前の工程: 受注')
  expect(lines[1]).toContain('「承認」: {steps.a.x}')
  expect(lines.at(-1)).toBe('それ以外は「却下」')
})
