import { expect, test, type Locator, type Page } from '@playwright/test'

const button = (root: Page | Locator, name: string) => root.getByRole('button', { name, exact: true })
const status = (page: Page) => page.getByTestId('book-status')
const red = (page: Page, n: number) => page.getByTestId('pick-row').locator('[data-ball=red-' + n + ']')
const chosen = (page: Page) => page.getByTestId('pick-row').locator('[aria-pressed=true] .digit')
const conflict = /其他页面|本机存储已重建/

// Simulate a rebuilt database whose version counters happen to match the old tab.
// Change only the visitor identity in this test's isolated browser context.
async function replaceSource(page: Page) {
  await page.evaluate(() => new Promise<void>((resolve, reject) => {
    const request = indexedDB.open('shicai-demo')
    request.onerror = () => reject(request.error)
    request.onsuccess = () => {
      const db = request.result
      const tx = db.transaction('meta', 'readwrite')
      const meta = tx.objectStore('meta')
      const visitor = meta.get('visitor')
      visitor.onsuccess = () => meta.put({ ...visitor.result, sourceId: crypto.randomUUID() })
      tx.oncomplete = () => { db.close(); resolve() }
      tx.onabort = () => { db.close(); reject(tx.error) }
    }
  }))
}

async function reloadBook(page: Page) {
  await expect(status(page)).toContainText(conflict)
  await button(page, '载入本机记录').click()
  await expect(status(page)).toContainText('已保存')
}

async function addFavorite(page: Page, name: string) {
  await button(page, '常用号码').click()
  const dialog = page.getByRole('dialog')
  await button(dialog, '新增常用号码').click()
  await dialog.getByLabel('收藏名称').fill(name)
  await dialog.getByLabel('组合号码').fill('01 03 05 15 21 22 + 08')
  await button(dialog, '保存收藏').click()
  await expect(dialog.getByTestId('favorite-entry')).toContainText(name)
  await button(dialog, '关闭').click()
}

test('本机来源变更后，即使号码单版本相同也不能移除原注', async ({ page }) => {
  await page.goto('/')
  await button(page, '随机一注').click()
  await button(page, '加入号码单').click()
  const saved = page.getByTestId('saved-ticket')
  await expect(saved).toHaveCount(1)
  const numbers = await saved.locator('.numbers .ball').allTextContents()
  await replaceSource(page)
  await button(page, '移除第1注').click()
  await reloadBook(page)
  await expect(saved.locator('.numbers .ball')).toHaveText(numbers)
  await button(page, '移除第1注').click()
  await expect(saved).toHaveCount(0)
})

test('本机来源变更后，旧页自动保存不会覆盖同版本草稿', async ({ page }) => {
  await page.goto('/')
  await red(page, 2).click()
  await expect(status(page)).toContainText('已保存')
  await replaceSource(page)
  await red(page, 3).click()
  await expect(chosen(page)).toHaveText(['02', '03'])
  await reloadBook(page)
  await expect(chosen(page)).toHaveText(['02'])
  await red(page, 5).click()
  await expect(status(page)).toContainText('已保存')
  await page.reload()
  await expect(chosen(page)).toHaveText(['02', '05'])
})

test('本机来源变更后，旧页不能删除同版本的收藏', async ({ page }) => {
  await page.goto('/')
  await addFavorite(page, '保留组合')
  await replaceSource(page)
  await button(page, '常用号码').click()
  const dialog = page.getByRole('dialog')
  await button(dialog, '删除收藏第1组').click()
  await expect(dialog).toContainText(conflict)
  await button(dialog, '关闭').click()
  await reloadBook(page)
  await button(page, '常用号码').click()
  await expect(dialog.getByTestId('favorite-entry')).toContainText('保留组合')
})

test('比较草稿期间另一页新增收藏，采用本页草稿后立即看到最新收藏', async ({ page, context }) => {
  const other = await context.newPage()
  for (const tab of [page, other]) {
    await tab.goto('/')
    await expect(status(tab)).toContainText('自动保存')
  }
  await red(other, 5).click()
  await expect(status(other)).toContainText('已保存')
  await red(page, 8).click()
  await expect(status(page)).toContainText('其他页面')
  await addFavorite(other, '比较期间新增')
  await button(page, '采用本页草稿').click()
  await expect(status(page)).toContainText('已保存')
  await expect(chosen(page)).toHaveText(['08'])
  await button(page, '常用号码').click()
  const dialog = page.getByRole('dialog')
  await expect(dialog.getByTestId('favorite-entry')).toContainText('比较期间新增')
  await button(dialog, '编辑收藏第1组').click()
  await dialog.getByLabel('收藏名称').fill('两页同步后的组合')
  await button(dialog, '保存修改').click()
  await expect(dialog.getByTestId('favorite-entry')).toContainText('两页同步后的组合')
  await other.reload()
  await expect(chosen(other)).toHaveText(['08'])
  await button(other, '常用号码').click()
  await expect(other.getByTestId('favorite-entry')).toContainText('两页同步后的组合')
})
