import { type Binding, type CellValue, type Check, type ColumnDef, CSV_MASK, formatCell, NULL, OP_TEXT, ruleOf, type Rule, STEP_KIND_TEXT, type StepDef, UNSET } from '@pws/shared'
import { cellAt, type ReadSheet } from '../../xlsx/read.js'
import { type Cell, MAX_CELL, type Sheet, sheetNames } from '../../xlsx/write.js'
import { AppError, type Issue } from '../errors.js'
import { type Bundle, type BundleInput, FOLDER_SEPARATOR, FORMAT, KEPT_SPEC, type RawStep, TOO_LONG } from './bundle.js'

// ---- 表記 ----
const label = <K extends string>(map: Record<K, string>) => ({ of: (k: K): string => map[k], all: Object.values<string>(map), parse: (s: string): K | undefined => (Object.keys(map) as K[]).find((k) => map[k] === s || k === s) })
const KIND = label({ integration: '結合テスト', scenario: 'シナリオ', procedure: '共通手順' })
const ROLE = label({ input: '入力', expected: '期待値', attribute: '属性' })
const TYPE = label({ text: '文字', number: '数値', boolean: '真偽', date: '日付', select: '選択' })
const STEP = label(STEP_KIND_TEXT)
const OP = label(OP_TEXT)
const YES = label({ yes: 'はい', no: 'いいえ' })
const FIRST = '（最初から始める）'
const BY_DETAIL = '（詳細の列）'
const VALUE_KINDS = ['文字', '数値', '日付', '真偽', 'NULL', '未設定', '参照', '詳細']

/** 値の指定を、種類と文字の2列にする。計算などは、詳細として構造をそのまま書く */
function bindingCells(b: Binding): [string, string] {
  if (b.from === 'ref') return ['参照', `\${${b.path}}`]
  if (b.from === 'const') {
    const v = b.value
    switch (v.k) {
      case 'text': if (v.v.length <= MAX_CELL) return ['文字', v.v]; break
      case 'number': return ['数値', v.v]
      case 'date': return ['日付', v.v]
      case 'boolean': return ['真偽', String(v.v)]
      case 'null': return ['NULL', '']
      case 'unset': return ['未設定', '']
      case 'ref': case 'invalid': break
    }
  }
  return ['詳細', JSON.stringify(b)]
}
const REF = /^\s*(?:\$\{([^{}]+)\}|([^${}]+))\s*$/
/** 両方とも空なら undefined。読めなければ、理由を投げる */
function parseBinding(kind: string, text: string): Binding | undefined {
  const value = (v: CellValue): Binding => ({ from: 'const', value: v })
  switch (kind) {
    case '': {
      const m = /^\$\{([^{}]+)\}$/.exec(text)
      return text === '' ? undefined : m ? { from: 'ref', path: m[1]! } : value({ k: 'text', v: text })
    }
    case '文字': return value({ k: 'text', v: text })
    case '数値': return value({ k: 'number', v: text.trim().replaceAll(',', '') })
    case '日付': return value({ k: 'date', v: text.trim().replaceAll('/', '-') })
    case '真偽': {
      const t = text.trim().toLowerCase()
      if (t !== 'true' && t !== 'false') throw new Error('真偽は true か false で入力してください')
      return value({ k: 'boolean', v: t === 'true' })
    }
    case 'NULL': return value(NULL)
    case '未設定': return value(UNSET)
    case '参照': { const m = REF.exec(text); if (!m) throw new Error('参照は ${steps.工程.項目} の形で入力してください'); return { from: 'ref', path: (m[1] ?? m[2])!.trim() } }
    case '詳細': return json(text) as Binding
    default: throw new Error(`「${kind}」は、値の種類にありません（${VALUE_KINDS.join('・')}）`)
  }
}
const json = (s: string): unknown => { try { return JSON.parse(s) } catch { throw new Error('詳細の内容が壊れています。出力したときの内容に戻してください') } }

/** 検証のうち、1行で書けるもの。それ以外は詳細に書く */
const simple = (r: Rule): r is Check => 'op' in r && r.actual.from === 'ref' && r.to === undefined && r.list === undefined && r.options === undefined && (r.expected === undefined || bindingCells(r.expected)[0] !== '詳細')

// ---- シートの決まり ----
const [ID, VERSION] = ['変更不可 [_id]', '変更不可 [_version]']
const HEADS = {
  仕様: ['仕様ID', '種別', '名称', 'フォルダ', 'タグ', '説明', ID, VERSION],
  列: ['仕様ID', '参照名', '題名', '役割', '型', '必須', '機密', '選択肢'],
  手順: ['仕様ID', '工程', '名称', '種類', '営業日', '先に終わる工程', '操作・共通手順', '詳細'],
  手順の入力: ['仕様ID', '工程', '項目', '値の種類', '値'],
  検証: ['仕様ID', '工程', '番号', '名称', '有効', '実測', '比較', '期待値の種類', '期待値', '詳細'],
  共通データ: ['コード', '名称', ID, VERSION],
  共通データの列: ['コード', '参照名', '題名', '型', '必須', '機密', '選択肢'],
  要求: ['要求ID', '題名', '内容', '親の要求', '対象外の理由', ID, VERSION],
  観点: ['観点ID', '題名', '技法', '要求ID', '仕様ID', '対象外の理由', ID, VERSION],
  観点のケース: ['観点ID', '仕様ID', 'ケースID'],
  スイート: ['スイートID', '名称', ID, VERSION],
  スイートのケース: ['スイートID', '仕様ID', 'ケースID'],
  計画: ['計画ID', '名称', '環境', '対象のビルド', '開始日', '終了日', ID, VERSION, '同時に動かす操作の数'],
  計画のケース: ['計画ID', '仕様ID', 'ケースID', '担当', '予定日', VERSION],
} as const
type Fixed = keyof typeof HEADS
const INDEX = 'はじめに'
const [CASE_SHEET, ROW_SHEET] = ['ケース', '共通データの行']
const GUIDE = [
  'このファイルを直して取り込むと、変わる内容を確かめてから反映できます。',
  '書かれていない行・工程・列は、そのまま残ります。消すときは、画面で操作してください。',
  '末尾の「変更不可」の列は、行を見分けるために使います。行を複写して追加するときは、複写した行のこの列を空にしてください。シート「検証」の行は、「番号」を空にします。',
  '空のセルは「未設定」です。空文字は ""、NULL は NULL、参照は ${shared.customer.A.code} の形で書きます。',
  `「${CSV_MASK}」は、機密の値を伏せた印です。そのままにすれば、今の値が残ります。`,
  '数式のセルは取り込めません。値として貼り付けてください。',
]
/** 絵文字などの、2つで1文字になるものを途中で切らない */
function chunks(s: string): string[] {
  const out: string[] = []
  for (let i = 0; i < s.length;) {
    let end = Math.min(s.length, i + MAX_CELL)
    if (end < s.length && /[\uD800-\uDBFF]/.test(s[end - 1]!)) end--
    out.push(s.slice(i, end))
    i = end
  }
  return out
}
const cut = (s: string): string => (s.length > MAX_CELL ? TOO_LONG : s)
const head = (title: string, key: string): string => `${title.replace(/\s+/g, ' ')} [${key}]`

/** 中間の形を、シートにする */
export function toSheets(b: BundleInput): Sheet[] {
  const out: { name: string; about: string; id: string; sheet: Omit<Sheet, 'name'> }[] = []
  const add = (name: Fixed, rows: Cell[][], about: string, options?: Record<number, readonly string[]>): void => {
    if (rows.length === 0) return
    // 長い詳細は、続きの列に分けて書く
    const width = Math.max(...rows.map((r) => r.length), HEADS[name].length)
    out.push({ name, about, id: '', sheet: { head: [...HEADS[name], ...Array.from({ length: width - HEADS[name].length }, () => '詳細の続き')], rows: rows.map((r) => r.map((v) => (typeof v === 'string' ? cut(v) : v))), ...(options && { options }) } })
  }
  const yes = (v: boolean | undefined): string => YES.of(v ? 'yes' : 'no')
  const same = (o: { id?: string | undefined; version?: number | undefined }): Cell[] => [o.id, o.version === undefined ? null : String(o.version)]
  const columnCells = (c: Omit<ColumnDef, 'role'>): string[] => [TYPE.of(c.type), yes(c.required), yes(c.sensitive), (c.options ?? []).join('\n')]
  const specs = b.specs ?? []
  const defined = specs.filter((s) => s.name !== undefined)
  add('仕様', defined.map((s) => [s.code, KIND.of(s.kind!), s.name, (s.folder ?? []).join(FOLDER_SEPARATOR), (s.tags ?? []).join(', '), s.description, ...same(s)]), 'テスト仕様・シナリオ・共通手順の一覧', { 1: KIND.all })
  add('列', defined.flatMap((s) => (s.columns ?? []).map((c) => [s.code, c.key, c.title, ROLE.of(c.role), ...columnCells(c)])), '入力と期待値の列の定義。選択肢は改行で区切る', { 3: ROLE.all, 4: TYPE.all, 5: YES.all, 6: YES.all })
  const steps = defined.flatMap((s) => (s.steps ?? []).map((step) => ({ code: s.code, step: step as RawStep & Record<string, unknown> })))
  add('手順', steps.map(({ code, step }) => {
    const { key, name, kind, day, after, operationId, procedureId, inputs: _i, assertions: _a, at: _at, ...rest } = step
    const before = after as { key: string; branch?: string }[] | undefined
    return [code, key, name, STEP.of(kind as StepDef['kind']), day === undefined ? '' : String(day), before === undefined ? '' : before.length === 0 ? FIRST : before.map((e) => (e.branch ? `${e.key}:${e.branch}` : e.key)).join('\n'), (operationId ?? procedureId ?? '') as string, ...(Object.keys(rest).length > 0 ? chunks(JSON.stringify(rest)) : [''])]
  }), '工程。「先に終わる工程」が空なら、1つ前の工程に続く。分岐の枝は「工程:枝」と書く', { 3: STEP.all })
  add('手順の入力', steps.flatMap(({ code, step }) => Object.entries((step.inputs ?? {}) as Record<string, Binding>).map(([k, v]) => { const [kind, text] = bindingCells(v); return [code, step.key, k, kind, ...(text === '' ? [''] : chunks(text))] })), '操作と共通手順に渡す値', { 3: VALUE_KINDS })
  add('検証', steps.flatMap(({ code, step }) => ((step.assertions ?? []) as { name: string; rule: Rule; enabled: boolean }[]).map(({ name, rule, enabled }, i) => {
    const start = [code, step.key, String(i + 1), name, yes(enabled)]
    if (!simple(rule)) return [...start, '', BY_DETAIL, '', '', ...chunks(JSON.stringify(rule))]
    return [...start, bindingCells(rule.actual)[1], OP.of(rule.op), ...(rule.expected ? bindingCells(rule.expected) : ['', '']), '']
  })), '工程の結果を確かめる条件。1行で書けないものは「詳細」に構造を書く', { 4: YES.all, 6: [...OP.all, BY_DETAIL], 7: VALUE_KINDS })
  const shared = b.shared ?? []
  add('共通データ', shared.map((s) => [s.code, s.name, ...same(s)]), '共通データの一覧')
  add('共通データの列', shared.flatMap((s) => (s.columns ?? []).map((c) => [s.code, c.key, c.title, ...columnCells(c)])), '共通データの列の定義', { 3: TYPE.all, 4: YES.all, 5: YES.all })
  add('要求', (b.requirements ?? []).map((r) => [r.code, r.title, r.body, r.parent, r.excludedReason, ...same(r)]), '要求')
  add('観点', (b.conditions ?? []).map((c) => [c.code, c.title, c.technique, c.requirement, c.spec === undefined ? KEPT_SPEC : c.spec, c.excludedReason, ...same(c)]), 'テスト観点')
  add('観点のケース', (b.conditions ?? []).flatMap((c) => (c.cases ?? []).map((k) => [c.code, k.spec, k.case])), '観点を確かめるケース')
  add('スイート', (b.suites ?? []).map((s) => [s.code, s.name, ...same(s)]), '繰り返し使うケースのまとまり')
  add('スイートのケース', (b.suites ?? []).flatMap((s) => (s.items ?? []).map((i) => [s.code, i.spec, i.case])), 'ケースIDが空の行は、その仕様の全ケース')
  add('計画', (b.plans ?? []).map((p) => [p.code, p.name, p.environment, p.targetBuild, p.startsOn, p.endsOn, ...same(p), p.maxConcurrency == null ? null : String(p.maxConcurrency)]), 'テスト計画')
  add('計画のケース', (b.plans ?? []).flatMap((p) => (p.items ?? []).map((i) => [p.code, i.spec, i.case, i.assignee, i.plannedOn, i.version === undefined ? null : String(i.version)])), '計画の対象と、担当・予定日')

  const table = (name: string, about: string, columns: readonly Omit<ColumnDef, 'role'>[], lead: string[], tail: string[], rows: { values?: Record<string, CellValue> | undefined; keep?: string[] | undefined; lead: Cell[]; tail: Cell[] }[]): void => {
    out.push({ name, about, id: name, sheet: {
      head: [...lead, ...columns.map((c) => head(c.title, c.key)), ...tail],
      rows: rows.map((r) => [...r.lead, ...columns.map((c) => (r.keep?.includes(c.key) ? CSV_MASK : cut(formatCell(r.values?.[c.key] ?? UNSET, ruleOf(c))))), ...r.tail].map((v) => (typeof v === 'string' ? cut(v) : v))),
      options: Object.fromEntries(columns.flatMap((c, i) => (c.type === 'select' ? [[lead.length + i, c.options ?? []]] : []))),
    } })
  }
  for (const s of specs) {
    if (!s.cases) continue
    table(s.code, CASE_SHEET, s.columns ?? [], [head('ケースID', 'code'), head('名称', 'name')], [head('タグ', 'tags'), head('備考', 'note'), ID, VERSION],
      s.cases.map((c) => ({ ...c, lead: [c.code, c.name], tail: [(c.tags ?? []).join(', '), c.note, ...same(c)] })))
  }
  for (const s of shared) table(s.code, ROW_SHEET, s.columns ?? [], [head('行の名前', 'key'), head('環境', 'environment')], [ID, VERSION], (s.rows ?? []).map((r) => ({ ...r, lead: [r.key, r.environment], tail: same(r) })))

  // 仕様IDが「手順」などのときも、決まりのシートと取り違えない名前にする
  const fixed = [INDEX, ...Object.keys(HEADS)]
  const tables = out.filter((o) => o.id !== '')
  const free = sheetNames([...fixed, ...tables.map((o) => o.name)]).slice(fixed.length)
  const names = [INDEX, ...out.map((o) => (o.id === '' ? o.name : free[tables.indexOf(o)]!))]
  return [
    { name: names[0]!, head: ['シート', '内容', 'ID'], widths: [34, 80, 40], rows: [...out.map((o, i) => [names[i + 1]!, o.about, o.id]), [], ...GUIDE.map((g) => [null, g])] },
    ...out.map((o, i) => ({ ...o.sheet, name: names[i + 1]! })),
  ]
}
// ---- 読み取り ----
/** 見出しの数 × 行の数の上限。空のセルも読むため、値が少なくても時間がかかる */
const MAX_AREA = 3_000_000
const MAX_ROWS = 20_001
type Row = { at: string; get: (title: string) => string | undefined; rest: (title: string) => string }

/** シートを、中間の形にする。形の誤りは、場所を付けてまとめて返す */
export function fromSheets(sheets: readonly ReadSheet[]): { raw: unknown; notes: string[] } {
  const issues: Issue[] = []
  const notes: string[] = []
  const fail = (path: string, message: string): void => void issues.push({ path, message })
  const attempt = <T>(path: string, work: () => T): T | undefined => { try { return work() } catch (err) { fail(path, (err as Error).message); return undefined } }

  const index = new Map<string, { about: string; id: string }>()
  for (const r of sheets.find((s) => s.name === INDEX)?.rows.slice(1) ?? []) { const [name, about, id] = [0, 1, 2].map((i) => r.cells[i]?.text ?? ''); if (name && id) index.set(name, { about: about!, id: id! }) }

  let area = 0
  /** 見出しの行と、中身のある行 */
  const open = (s: ReadSheet): { heads: string[]; rows: (Row & { cells: (string | undefined)[] })[] } => {
    const first = s.rows[0]
    const heads = first?.line === 1 ? Array.from(first.cells, (c) => c?.text.trim() ?? '') : []
    area += heads.length * s.rows.length
    if (area > MAX_AREA) throw new AppError('VALIDATION_FAILED', `シート「${s.name}」までの表が大きすぎます。使っていない見出しの列と行を消すか、ファイルを分けてください`)
    const twice = heads.filter((h, i) => h !== '' && h !== '詳細の続き' && heads.indexOf(h) !== i)
    if (twice.length > 0) fail(s.name, `同じ見出しが複数あります: ${[...new Set(twice)].join('、')}`)
    const rows = s.rows.slice(1).flatMap((r) => {
      for (const [i, c] of r.cells.entries()) {
        if (c?.bad) fail(cellAt(s.name, r.line, i), c.bad === 'formula' ? '数式は取り込めません。値として貼り付けてください' : `セルがエラー（${c.text}）になっています`)
        else if (c && c.text !== '' && !heads[i]) fail(cellAt(s.name, r.line, i), '見出しのない列に値があります')
      }
      if (!r.cells.some((c) => c && c.text.trim() !== '')) return []
      const text = (i: number): string => r.cells[i]?.text ?? ''
      return [{ at: `${s.name} ${r.line}行目`, cells: heads.map((_, i) => text(i)), get: (t: string) => { const i = heads.indexOf(t); return i < 0 ? undefined : text(i) }, rest: (t: string) => { const i = heads.indexOf(t); if (i < 0) return ''; let all = text(i); for (let k = i + 1; heads[k] === '詳細の続き'; k++) all += text(k); return all } }]
    })
    return { heads, rows }
  }
  const read = (name: Fixed): Row[] => {
    const s = sheets.find((x) => x.name === name)
    if (!s) return []
    const { heads, rows } = open(s)
    const needed = HEADS[name][0]
    if (rows.length > 0 && !heads.includes(needed)) { fail(name, `1行目に、見出し「${needed}」がありません`); return [] }
    const unknown = heads.filter((h) => h !== '' && h !== '詳細の続き' && !(HEADS[name] as readonly string[]).includes(h))
    if (unknown.length > 0) notes.push(`シート「${name}」の、決まりにない列は取り込みません: ${unknown.join('、')}`)
    return rows
  }
  // 長すぎて省いた文字は、書かれていないものとして扱う
  const given = (r: Row, t: string): string | undefined => { const v = r.get(t); return v === TOO_LONG ? undefined : v }
  const orNull = (r: Row, t: string): string | null | undefined => { const v = given(r, t)?.trim(); return v === '' ? null : v }
  const word = (r: Row, t: string): string => r.get(t)?.trim() ?? ''
  const tagsOf = (s: string | undefined): string[] | undefined => s?.split(/[,、]/).map((t) => t.trim()).filter((t) => t !== '')
  const identity = (r: Row) => {
    const [id, version] = [word(r, ID), word(r, VERSION)]
    return { at: r.at, ...(/^[0-9a-f-]{36}$/i.test(id) && { id: id.toLowerCase(), ...(/^\d{1,9}$/.test(version) && { version: Number(version) }) }) }
  }
  const choose = <K extends string>(r: Row, t: string, l: { parse: (s: string) => K | undefined; all: string[] }): K | undefined => {
    const v = r.get(t)?.trim()
    if (v === undefined || v === '') return undefined
    const k = l.parse(v)
    if (!k) fail(`${r.at} ${t}`, `「${v}」は選べません（${l.all.join('・')}）`)
    return k
  }
  const columnOf = (r: Row) => ({
    key: word(r, '参照名'), title: word(r, '題名') || word(r, '参照名'), type: choose(r, '型', TYPE) ?? 'text', required: choose(r, '必須', YES) === 'yes', sensitive: choose(r, '機密', YES) === 'yes',
    ...(word(r, '選択肢') !== '' && { options: r.get('選択肢')!.split(/\r?\n/).filter((o) => o.trim() !== '') }),
  })

  const specs = new Map<string, Record<string, unknown> & { code: string; at?: string; cases?: unknown[] }>()
  const specOf = (code: string, at: string) => { let s = specs.get(code); if (!s) specs.set(code, s = { code, at }); return s }
  for (const r of read('仕様')) {
    const code = word(r, '仕様ID')
    if (specs.has(code)) { fail(r.at, `仕様ID ${code} が重複しています`); continue }
    const folder = given(r, 'フォルダ')
    specs.set(code, { code, ...identity(r), kind: choose(r, '種別', KIND), name: given(r, '名称'), folder: folder?.split(FOLDER_SEPARATOR).map((f) => f.trim()).filter((f) => f !== ''), tags: tagsOf(given(r, 'タグ')), description: given(r, '説明') })
  }
  for (const [code, rows] of Map.groupBy(read('列'), (r) => word(r, '仕様ID'))) specOf(code, rows[0]!.at).columns = rows.map((r) => ({ ...columnOf(r), role: choose(r, '役割', ROLE) ?? 'input' }))
  const byStep = (name: Fixed): Map<string, Row[]> => Map.groupBy(read(name), (r) => `${word(r, '仕様ID')}\n${word(r, '工程')}`)
  const [inputs, checks] = [byStep('手順の入力'), byStep('検証')]
  const seen = new Set<string>()
  for (const [code, rows] of Map.groupBy(read('手順'), (r) => word(r, '仕様ID'))) {
    specOf(code, rows[0]!.at).steps = rows.flatMap((r) => attempt(r.at, () => {
      const [key, kind, day, after] = [word(r, '工程'), choose(r, '種類', STEP), word(r, '営業日'), word(r, '先に終わる工程')]
      const id = `${code}\n${key}`
      if (key === '') throw new Error('工程の参照名がありません')
      if (seen.has(id)) throw new Error(`工程 ${key} が重複しています`)
      seen.add(id)
      if (!kind) throw new Error('種類を選んでください')
      if (day !== '' && !/^\d{1,3}$/.test(day)) throw new Error('営業日は、0以上の整数で入力してください')
      const target = word(r, '操作・共通手順')
      const rest = r.rest('詳細')
      const given = inputs.get(id) ?? []
      return {
        ...(rest !== '' && (json(rest) as object)), key, name: word(r, '名称') || key, kind, at: r.at, ...(day !== '' && { day: Number(day) }),
        ...(after === FIRST ? { after: [] } : after !== '' && { after: after.split(/\r?\n/).map((e) => e.trim()).filter((e) => e !== '').map((e) => { const i = e.indexOf(':'); return i < 0 ? { key: e } : { key: e.slice(0, i), branch: e.slice(i + 1) } }) }),
        ...(target !== '' && { [kind === 'procedure' ? 'procedureId' : 'operationId']: target }),
        ...((kind === 'operation' || kind === 'procedure') && { inputs: Object.fromEntries(given.flatMap((x) => { const b = attempt(x.at, () => parseBinding(word(x, '値の種類'), x.rest('値'))); return [[word(x, '項目'), b ?? null]] })) }),
        assertions: (checks.get(id) ?? []).flatMap((x, i, all) => attempt(x.at, () => {
          const [op, n] = [word(x, '比較'), word(x, '番号')]
          const same = n === '' ? undefined : all.slice(0, i).find((y) => word(y, '番号') === n)
          if (same) throw new Error(`検証の番号 ${n} が、${same.at} と重複しています。複写して追加するときは、番号を空にしてください`)
          const detail = x.rest('詳細')
          const base = { ...(/^\d{1,4}$/.test(n) && { no: Number(n) }), name: word(x, '名称'), enabled: choose(x, '有効', YES) !== 'no' }
          if (op === BY_DETAIL || (op === '' && detail !== '')) return { ...base, rule: json(detail) }
          const key = OP.parse(op)
          if (!key) throw new Error(`「${op}」は、比較にありません（${OP.all.join('・')}）`)
          const expected = parseBinding(word(x, '期待値の種類'), x.get('期待値') ?? '')
          return { ...base, rule: { op: key, actual: parseBinding('参照', x.get('実測') ?? ''), ...(expected && { expected }) } }
        }) ?? []),
      }
    }) ?? [])
  }
  for (const [name, rows] of [['手順の入力', inputs], ['検証', checks]] as const) for (const [id, list] of rows) if (!seen.has(id)) fail(list[0]!.at, `シート「手順」に、工程 ${id.split('\n')[1]} がありません。「手順」の行を戻すか、シート「${name}」の行も消してください`)

  const shared = new Map<string, Record<string, unknown> & { code: string; rows?: unknown[] }>()
  const sharedOf = (code: string, at: string) => { let s = shared.get(code); if (!s) shared.set(code, s = { code, at }); return s }
  for (const r of read('共通データ')) {
    const code = word(r, 'コード')
    if (shared.has(code)) fail(r.at, `コード ${code} が重複しています`)
    shared.set(code, { code, ...identity(r), name: given(r, '名称') })
  }
  for (const [code, rows] of Map.groupBy(read('共通データの列'), (r) => word(r, 'コード'))) sharedOf(code, rows[0]!.at).columns = rows.map(columnOf)

  const fixed = new Set<string>([INDEX, ...Object.keys(HEADS)])
  for (const s of sheets) {
    if (fixed.has(s.name)) continue
    if (s.rows.length > MAX_ROWS) throw new AppError('VALIDATION_FAILED', `シート「${s.name}」の行が多すぎます。1枚に20,000行までにしてください`)
    const { heads, rows } = open(s)
    const known = index.get(s.name)
    const code = known?.id ?? s.name
    const find = (key: string, title: string): number => heads.findIndex((h) => h === title || h.endsWith(`[${key}]`))
    const isRows = known ? known.about === ROW_SHEET : shared.has(code) && find('key', '行の名前') >= 0
    const lead = isRows ? [['key', '行の名前'], ['environment', '環境']] as const : [['code', 'ケースID'], ['name', '名称'], ['tags', 'タグ'], ['note', '備考']] as const
    if (!known && lead.every(([k, t]) => find(k, t) < 0)) { notes.push(`シート「${s.name}」は、決まりにないため取り込みません`); continue }
    const at = new Map<string, number>(lead.map(([k, t]) => [k, find(k, t)]))
    const taken = new Set([...at.values(), heads.indexOf(ID), heads.indexOf(VERSION)])
    const list = rows.map((r) => {
      const field = (k: string): string | undefined => { const i = at.get(k)!; const v = i < 0 ? undefined : r.cells[i]; return v === TOO_LONG ? undefined : v }
      return {
        ...identity(r), raw: Object.fromEntries(heads.flatMap((h, i) => (h === '' || taken.has(i) ? [] : [[h, r.cells[i] ?? '']]))),
        ...(isRows ? { key: field('key')?.trim(), environment: field('environment') === undefined ? undefined : field('environment')!.trim() || null } : { code: field('code')?.trim(), name: field('name'), note: field('note'), tags: tagsOf(field('tags')) }),
      }
    })
    if (isRows) { const set = sharedOf(code, s.name); set.rows = [...(set.rows ?? []), ...list] } else { const spec = specOf(code, s.name); spec.cases = [...(spec.cases ?? []), ...list] }
  }

  const children = <T>(name: Fixed, key: string, owners: Map<string, object>, make: (r: Row) => T): Map<string, T[]> => {
    const groups = Map.groupBy(read(name), (r) => word(r, key))
    for (const [code, list] of groups) if (!owners.has(code)) fail(list[0]!.at, `${key} ${code} が、シート「${name.replace('のケース', '')}」にありません`)
    return new Map([...groups].map(([code, list]) => [code, list.map(make)]))
  }
  const owners = (name: Fixed, key: string, make: (r: Row) => object): Map<string, object> => {
    const out = new Map<string, object>()
    for (const r of read(name)) { const code = word(r, key); if (out.has(code)) fail(r.at, `${key} ${code} が重複しています`); out.set(code, { code, ...identity(r), ...make(r) }) }
    return out
  }
  const caseRef = (r: Row) => ({ at: r.at, spec: word(r, '仕様ID'), case: word(r, 'ケースID') })
  const requirements = owners('要求', '要求ID', (r) => ({ title: given(r, '題名'), body: given(r, '内容'), parent: orNull(r, '親の要求'), excludedReason: orNull(r, '対象外の理由') }))
  const conditions = owners('観点', '観点ID', (r) => ({ title: given(r, '題名'), technique: orNull(r, '技法'), requirement: orNull(r, '要求ID'), spec: r.get('仕様ID') === KEPT_SPEC ? undefined : orNull(r, '仕様ID'), excludedReason: orNull(r, '対象外の理由') }))
  const links = children('観点のケース', '観点ID', conditions, caseRef)
  const suites = owners('スイート', 'スイートID', (r) => ({ name: given(r, '名称') }))
  const suiteItems = children('スイートのケース', 'スイートID', suites, (r) => ({ ...caseRef(r), case: word(r, 'ケースID') || null }))
  const date = (r: Row, t: string): string | null | undefined => orNull(r, t)?.replaceAll('/', '-').replace(/-(\d)(?=-|$)/g, '-0$1') ?? orNull(r, t)
  const count = (r: Row, t: string): number | null | undefined => { const v = orNull(r, t); return v == null ? v : Number(v) }
  const plans = owners('計画', '計画ID', (r) => ({ name: given(r, '名称'), environment: word(r, '環境') || undefined, targetBuild: orNull(r, '対象のビルド'), startsOn: date(r, '開始日'), endsOn: date(r, '終了日'), maxConcurrency: count(r, '同時に動かす操作の数') }))
  const planItems = children('計画のケース', '計画ID', plans, (r) => ({ ...caseRef(r), assignee: orNull(r, '担当'), plannedOn: date(r, '予定日'), ...(/^\d{1,9}$/.test(word(r, VERSION)) && { version: Number(word(r, VERSION)) }) }))

  if (issues.length > 0) throw new AppError('VALIDATION_FAILED', `取り込めない箇所が${issues.length.toLocaleString()}件あります。何も変更していません`, { issues: issues.slice(0, 100) })
  const withItems = (map: Map<string, object>, items: Map<string, unknown[]>, key: string): object[] => [...map].map(([code, o]) => ({ ...o, ...(items.has(code) && { [key]: items.get(code) }) }))
  const raw = {
    format: FORMAT, formatVersion: 1, partial: true, specs: [...specs.values()], shared: [...shared.values()], requirements: [...requirements.values()],
    conditions: withItems(conditions, links, 'cases'), suites: withItems(suites, suiteItems, 'items'), plans: withItems(plans, planItems, 'items'),
  }
  if (Object.values(raw).every((v) => !Array.isArray(v) || v.length === 0)) throw new AppError('VALIDATION_FAILED', '取り込めるシートがありません。「ファイルへ出力」で作ったファイルを直してください')
  return { raw, notes }
}
export type { Bundle }
