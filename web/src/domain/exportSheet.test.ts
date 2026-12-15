import { describe, expect, it } from 'vitest'
import { previewNext } from '../data/preview'
import { exportPage, exportSheet, pageSize } from './exportSheet'

const { code, date } = previewNext
const first = { reds: [1, 5, 8, 15, 23, 30], blue: 8 }
const sheet = { code, picks: [first] }

describe('方案图片', () => {
  it('A07 五注按保存顺序独立导出，排除半注草稿、完整 AI 候选、收藏和个人信息', () => {
    const picks = [8, 2, 15, 1, 9].map(blue => ({ ...first, blue }))
    const book = {
      code,
      picks: picks.map((p, i) => ({ ...p, reds: [...p.reds], id: 'local-' + i, origin: 'manual' })),
      draft: { pick: { reds: [2, 4], blue: null } },
      candidates: [{ reds: [3, 7, 8, 14, 22, 32], blue: 12, origin: 'ai' }],
      favorites: [{ ...first, name: '常用' }],
      email: 'guest@example.test', preferences: { birthday: '01-01' }, chat: ['偏好号码'], marks: ['圈号'],
    }
    const result = exportSheet(book, previewNext)
    book.picks[0].reds[0] = 2
    book.picks.reverse()
    expect(result).toStrictEqual({ code, date, picks, demo: true })
    expect(exportPage(result, 1)).toStrictEqual({
      code, date, picks, demo: true, total: 5, offset: 0, page: 1, pages: 1, filename: '号码.png',
    })
  })

  it('保留日历日期与红蓝同号，拒绝无效日期或带时间的字符串', () => {
    const leap = exportSheet(sheet, { code, date: '2024-02-29' })
    expect(exportPage(leap, 1)).toMatchObject({ picks: [first], date: '2024-02-29', total: 1 })
    for (const invalid of ['2025-02-29', '2026-04-31', '2026-13-01', '2026-1-3', '', date + 'T00:00:00Z']) {
      expect(() => exportSheet(sheet, { code, date: invalid })).toThrow('开奖日期')
    }
  })

  it('错期、非法期号、空单或无效选注不生成图片，也不跳过问题行', () => {
    expect(() => exportSheet({ ...sheet, code: '2026142' }, previewNext)).toThrow('期号')
    expect(() => exportSheet({ ...sheet, code: '../' }, { code: '../', date })).toThrow('期号')
    expect(() => exportSheet({ code, picks: [] }, previewNext)).toThrow('请先加入至少一注号码')
    for (const invalid of [{ ...first, reds: [2] }, { ...first, blue: 17 }, { ...first, reds: [1, 2, 2, 3, 4, 5] }]) {
      expect(() => exportSheet({ code, picks: [first, invalid] }, previewNext)).toThrow('第 2 注')
    }
  })

  it('满页不生成空白尾页，多张图片连续编号且不漏注', () => {
    const picks = Array.from({ length: 31 }, (_, i) => ({
      reds: [1, 5, 8, 15, 23, 30 + Math.floor(i / 16)], blue: i % 16 + 1,
    }))
    const long = exportSheet({ code, picks }, previewNext, false)
    expect(pageSize).toBe(15)
    const pages = [1, 2, 3].map(n => exportPage(long, n))
    expect(pages.every(p => !p.demo)).toBe(true)
    expect(pages.map(p => p.offset)).toEqual([0, 15, 30])
    expect(pages.flatMap(p => p.picks)).toEqual(picks)
    expect(pages.map(p => p.filename)).toEqual(['号码-01.png', '号码-02.png', '号码-03.png'])
    expect(pages[2]).toMatchObject({ code, date, total: 31, pages: 3, page: 3 })
    const exact = exportSheet({ code, picks: picks.slice(0, 30) }, previewNext)
    expect(exportPage(exact, 2).pages).toBe(2)
    for (const page of [0, -1, 1.5, NaN, 3]) expect(() => exportPage(exact, page)).toThrow('页码')
  })
})
