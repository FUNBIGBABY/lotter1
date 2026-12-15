// I10. Reuse the 99 published draws and tickets in the offline chat walkthroughs.
import { expect } from '@playwright/test'

const button = (root, name) => root.getByRole('button', { name, exact: true })
const chat = page => page.getByRole('dialog', { name: '拾彩选号助手', exact: true })

async function locally(page, check) {
  const panel = chat(page)
  const cards = panel.locator('.trend-local')
  const input = panel.getByRole('textbox', { name: '输入选号指令' })
  await expect(button(panel, '刷新额度')).toBeEnabled()
  const credit = panel.locator('.chat-credit strong')
  const remaining = await credit.textContent()
  const replies = await panel.locator('.chat-reply').allTextContents()
  const requests = []
  const watch = request => requests.push(request.method() + ' ' + new URL(request.url()).pathname)
  page.on('request', watch)
  try {
    async function ask(question, error) {
      const before = await cards.count()
      await input.fill(question)
      if (!error) await expect(panel.locator('.chat-credit')).toContainText('本机统计 · 不计次数')
      await button(panel, '发送指令').click()
      await expect(page.locator('.provider-consent')).toHaveCount(0)
      if (error) {
        await expect(panel.locator('.chat-notice')).toContainText(error)
        await expect(cards).toHaveCount(before)
        await expect(input).toHaveValue(question)
        return
      }
      await expect(input).toHaveValue('')
      await expect(cards).toHaveCount(before + 1)
      await expect(cards.last()).toContainText('本机统计 · 不计次数')
      return cards.last().locator('.trend-answer')
    }
    await check({ panel, cards, input, ask })
    await expect(credit).toHaveText(remaining)
    expect(await panel.locator('.chat-reply').allTextContents()).toEqual(replies)
    expect(await panel.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true)
    expect(requests).toEqual([])
  } finally {
    page.off('request', watch)
  }
}

export async function checkLocalTrends(page, shot) {
  await locally(page, async ({ panel, cards, input, ask }) => {
    const detail = page.getByRole('dialog', { name: '走势统计与历史查询' })
    await input.fill('保留红球 08')
    await button(panel, '走势统计').click()
    await expect(cards.last()).toContainText(/2026122.*2026141/)
    await expect(input).toHaveValue('保留红球 08')
    await expect(await ask('最近10期红球02出现了几次')).toHaveText(/红球\s*02.*5\s*次/)
    await expect(cards.last()).toContainText(/2026132.*2026141/)
    await expect(await ask('最近10期红球08遗漏多少期')).toHaveText(/红球\s*08.*遗漏\s*2\s*期/)
    await shot('trend-answer')
    const shape = await ask('最近30期的和值、奇偶比和三区分布')
    await expect(shape).toContainText('54–138，平均 95.53')
    await expect(cards.last()).toContainText(/2026112.*2026141/)
    await button(cards.last(), '查看明细').click()
    await expect(detail).toBeVisible()
    await button(detail, '号码分布').click()
    await expect(detail.locator('.trend-ratio')).toContainText(['94∶86', '73∶56∶51'])
    await shot('trend-shape')
    await button(detail, '冷热遗漏').click()
    await button(detail, '近 10 期').click()
    const start = detail.getByRole('combobox', { name: '起始期' })
    const end = detail.getByRole('combobox', { name: '结束期' })
    await expect(start.locator('option:checked')).toHaveText('2026132')
    await expect(end.locator('option:checked')).toHaveText('2026141')
    await expect(detail.locator('.trend-grid button')).toHaveCount(33)
    await button(detail, '红球 02 开出 5 次').click()
    await expect(detail.locator('.trend-note')).toContainText('2026139')
    await shot('trend-heat')
    await button(detail, '蓝球').click()
    await expect(detail.locator('.trend-grid button')).toHaveCount(16)
    await button(detail, '当前遗漏').click()
    await button(detail, '蓝球 02 遗漏 1 期').click()
    await expect(detail.locator('.trend-note')).toContainText('2026140')
    await start.selectOption({ label: '2026139' })
    await end.selectOption({ label: '2026140' })
    await expect(detail.locator('.trend-range')).toContainText('已核实 2 / 2 期')
    await button(detail, '当前范围').click()
    await expect(start.locator('option:checked')).toHaveText('2026122')
    await expect(end.locator('option:checked')).toHaveText('2026141')
    await button(detail, '逐期开奖').click()
    const rows = detail.locator('.trend-list li')
    await expect(rows).toHaveCount(10)
    await expect(rows.first()).toContainText('2026141')
    await shot('trend-draws')
    await detail.locator('.trend-more').click()
    await expect(rows).toHaveCount(20)
    await expect(rows.last()).toContainText('2026122')
    expect(await detail.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true)
    await button(detail, '关闭统计').click()
    await expect(detail).toHaveCount(0)
    // The inspector's range controls must not mutate the original reply or chart.
    await expect(cards.last()).toContainText(/2026112.*2026141/)
    await expect(panel.locator('.chat-context')).toContainText('当前 20 期')
    await expect(await ask('第2026141期开了什么号码')).toContainText('2026141')
    await expect(cards.last().locator('.ball')).toHaveText(['10', '15', '20', '28', '32', '33', '01'])
    await ask('上一注在过去100期出现过吗', '本机最多可查 99 期')
    await ask('第2026142期开了什么号码', '所查期号不在本机')
    const match = await ask('10 15 20 28 32 33 + 01 在过去99期出现过吗')
    await expect(match).toContainText(/1 期完全相同.*2026141/)
    await shot('trend-exact')
  })
}

export async function checkLocalOverlap(page, most, shot) {
  await locally(page, async ({ panel, cards, ask }) => {
    // The first ticket matches four reds in 2026080. The edited last one matches at most three balls.
    const latest = await ask('上一注在过去99期出现过吗')
    await expect(cards.last()).toContainText(/2026043.*2026141/)
    await expect(cards.last()).toContainText('上一注')
    await expect(latest).toContainText('最多重合 ' + most + ' 球')
    await button(panel.locator('.chat-reply:has(.numbers)').first(), '查历史').click()
    await expect(cards.last().locator('.trend-answer')).toContainText(/最多重合 4 球.*2026080/)
    await button(cards.last(), '查看明细').click()
    const detail = page.getByRole('dialog', { name: '走势统计与历史查询' })
    await button(detail, '历史重合').click()
    await expect(detail.locator('.trend-list li').first()).toContainText('2026080')
    expect(await detail.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true)
    if (shot) await shot('trend-overlap')
    await button(detail, '关闭统计').click()
  })
}

// The next period extends the fixture to 100 rows, but its result is still pending.
export async function checkPendingDraw(page, draft) {
  await locally(page, async ({ cards, ask }) => {
    await expect(cards).toHaveCount(0)
    await expect(await ask('近100期红球08遗漏多少期')).toContainText(/遗漏\s*未知/)
    await expect(cards.last()).toContainText('跳过 1 期')
    await ask('当前试选在过去100期出现过吗')
    await expect(cards.last()).toContainText(/2026043.*2026142.*已核实 99 期/)
    await expect(cards.last().locator('.ball')).toHaveText(draft)
  })
}
