import { readFile } from 'node:fs/promises'
import { expect, type Page } from '@playwright/test'
import { unzipSync } from 'fflate'
import { expectNumberPng } from './numberPng'

// Exercise the actual standalone bundle without a dev server or a network.
export async function verifyOfflineArchive(page: Page) {
  const button = (name: string) => page.getByRole('dialog').getByRole('button', { name, exact: true })
  const image = page.getByTestId('export-preview')
  await expect(image).toHaveAttribute('alt', /第1注.*第15注/)
  const [file] = await Promise.all([page.waitForEvent('download'), button('下载全部 ZIP').tap()])
  expect(file.suggestedFilename()).toBe('号码.zip')
  const archive = unzipSync(await readFile(await file.path()))
  const names = ['号码-01.png', '号码-02.png', '号码-03.png']
  expect(Object.keys(archive)).toEqual(names)
  for (const [i, name] of names.entries()) {
    if (i) await button('下一张').tap()
    await expect(image).toHaveAttribute('alt', new RegExp('第' + (i * 15 + 1) + '注'))
    const bytes = Buffer.from(archive[name])
    expectNumberPng(bytes, i < 2 ? 15 : 1)
    const [single] = await Promise.all([page.waitForEvent('download'), button('下载当前图片').tap()])
    expect(single.suggestedFilename()).toBe(name)
    expect(bytes.equals(await readFile(await single.path()))).toBe(true)
  }
  await button('上一张').tap()
  await button('上一张').tap()
  await expect(image).toHaveAttribute('alt', /第1注.*第15注/)
}
