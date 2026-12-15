import { afterEach, expect, it, vi } from 'vitest'
import { chooseRecords, compareRecords, countRecords } from './guestImport'
import type { GuestRecords } from './guestRecords'
import { decodeMigrationFile, encodeMigrationFile, MAX_MIGRATION_BYTES, readMigrationFile } from './migrationFile'
import type { Change } from './syncApi'
import { slot } from './syncReplica'

const id = () => crypto.randomUUID()
const issue = '2026142'
const ticket = { reds: [2, 6, 8, 11, 26, 32], blue: 7 }
const shape = {
  id: id(), kind: 'line' as const,
  a: { code: '2026140', color: 'blue' as const, n: 5 },
  b: { code: '2026141', color: 'red' as const, n: 17 },
}
const records: GuestRecords = {
  sourceId: id(),
  picks: [{ id: id(), issue, origin: 'mixed', ...ticket }, { id: id(), issue: '2026141', origin: 'ai', ...ticket }],
  drafts: [{ id: id(), issue, value: { origin: 'manual', pick: { reds: [8], blue: 6 },
    locked: { reds: [8], blue: null }, excluded: { reds: [16], blues: [11] } } }],
  favorites: [{ id: id(), value: { name: '自选号码', ...ticket } }],
  analyses: [{ issue, value: { startCode: '2026140', endCode: '2026141', connected: false, marks: [
    shape, { kind: 'circle', id: id(), a: { code: issue, color: 'blue', n: 5 } },
  ] } }],
}
const frame = { format: 'shicai-records', version: 1, records }

afterEach(() => vi.unstubAllGlobals())

it('只在浏览器中读取文件，保留原来源、编号、规则、期号及标记端点', async () => {
  const network = vi.fn()
  vi.stubGlobal('fetch', network)
  const text = encodeMigrationFile(records)
  expect(JSON.parse(text)).toEqual(frame)
  const file = new File([text], '号码.json', { type: 'application/json' })
  const loaded = await readMigrationFile(file)
  expect(loaded).toEqual(records)
  expect(countRecords(loaded)).toBe(6)
  expect(encodeMigrationFile(loaded)).toBe(text)
  expect(network).not.toHaveBeenCalled()
})

it('文件预览排除重复号码与已截止期，冲突必须由用户选择，原文件保持不变', () => {
  const text = encodeMigrationFile(records)
  const loaded = decodeMigrationFile(text)
  const draft = records.drafts[0].value
  const current: Change = { entity: 'draft', key: issue, version: 8,
    value: { ...draft, excluded: { reds: [27], blues: [11] } } }
  const plan = compareRecords(loaded, new Map([[slot('draft', issue), current]]), issue, [ticket])
  expect(plan).toMatchObject({ repeated: 1, closed: 1, conflict: current.value, picks: [] })
  const choices = { selection: true, favorites: false, analyses: false }
  expect(countRecords(chooseRecords(plan, choices))).toBe(0)
  expect(chooseRecords(plan, { ...choices, draft: 'copy' })).toEqual({
    drafts: [{ ...records.drafts[0], mode: 'copy' }], picks: [], favorites: [], analyses: [],
  })
  expect(encodeMigrationFile(loaded)).toBe(text)
})

it('拒绝超过大小上限的文件，不读取其内容', async () => {
  const file = new File([new Uint8Array(MAX_MIGRATION_BYTES + 1)], '过大.json')
  const read = vi.spyOn(file, 'arrayBuffer')
  await expect(readMigrationFile(file)).rejects.toThrow('4 MB')
  expect(read).not.toHaveBeenCalled()
  expect(() => decodeMigrationFile('测'.repeat(Math.ceil(MAX_MIGRATION_BYTES / 3)))).toThrow('4 MB')
})

it('拒绝损坏的 UTF-8 和错误 JSON，不回显文件内容', async () => {
  await expect(readMigrationFile(new File([new Uint8Array([0xff])], 'bad.json'))).rejects.toThrow('无法读取')
  expect(() => decodeMigrationFile('{"foo":')).toThrow('迁移文件无效')
})

it.each([
  null, [], { ...frame, format: 'other' }, { ...frame, version: '1' }, { ...frame, version: 2 },
  { ...frame, request_id: id() }, { ...frame, records: { ...records, sourceId: null } },
  { ...frame, records: { ...records, sourceId: 'fake' } }, { ...frame, records: { ...records, favorites: null } },
  { ...frame, records: { ...records, conversations: [] } },
])('拒绝非迁移文件、错误版本、错误来源和越界类别 %#', value => {
  expect(() => decodeMigrationFile(JSON.stringify(value))).toThrow('迁移文件无效')
})

const corruptions: ((copy: GuestRecords) => void)[] = [
  r => { r.picks[0].blue = 17 },
  r => { r.picks[0].reds.reverse() },
  r => { r.picks[0].issue = '2026/143' },
  r => { r.picks[1].id = r.picks[0].id },
  r => { r.picks[1].issue = issue },
  r => { r.picks[0].id = '未授权' },
  r => { Object.assign(r.picks[0], { user: 'u' }) },
  r => { r.drafts.push({ ...r.drafts[0], id: id() }) },
  r => { Object.assign(r.drafts[0], { mode: 'replace' }) },
  r => { Object.assign(r.drafts[0].value.pick, { csrf: 'x' }) },
  r => { r.drafts[0].value.excluded.reds = [8] },
  r => { r.drafts[0].value.locked.blue = 8 },
  r => { r.favorites[0].value.name = 'a\0b' },
  r => { r.favorites[0].value.name = '名'.repeat(25) },
  r => { Object.assign(r.favorites[0].value, { id: id() }) },
  r => { r.analyses[0].value.marks = [] },
  r => { r.analyses[0].value.marks[0].a.n = 19 },
  r => { Object.assign(r.analyses[0].value.marks[0].a, { private: true }) },
  r => { r.analyses[0].value.marks.push({ ...shape, id: id(), a: shape.b, b: shape.a }) },
  r => { r.analyses[0].value.marks[1].id = shape.id },
  r => { r.analyses.push(r.analyses[0]) },
]

it.each(corruptions)('拒绝损坏、重复或夹带额外字段的记录 %#', corrupt => {
  const copy = structuredClone(records)
  corrupt(copy)
  expect(() => encodeMigrationFile(copy)).toThrow('迁移文件无效')
  expect(() => decodeMigrationFile(JSON.stringify({ ...frame, records: copy }))).toThrow('迁移文件无效')
})
