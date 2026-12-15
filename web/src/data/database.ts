import { newId } from '../domain/book'
import { live } from '../trialModes'

// Upgrading the stores does not change the serialized format of existing marks.
const databaseVersion = 2

function databaseName() {
  if (live) return 'shicai-personal-live'
  if (import.meta.env.MODE === 'guest') return 'shicai-api-snapshot'
  const root = globalThis.document?.documentElement
  if (root?.hasAttribute('data-mobile-trial')) return 'shicai-mobile-trial'
  if (import.meta.env.DEV && root?.hasAttribute('data-rollover-trial')) return 'shicai-rollover-trial'
  if (root?.dataset.drawSource === 'sample') return 'shicai-api-sample'
  if (root?.dataset.drawSource === 'snapshot') return 'shicai-api-snapshot'
  return 'shicai-demo'
}

// Looking for older sheets should not create a visitor database on a first visit.
// Older browsers without a database list must use the normal open path.
export async function hasDatabase(): Promise<boolean> {
  if (typeof globalThis.indexedDB?.databases !== 'function') return true
  const databases = await indexedDB.databases()
  return databases.some(db => db.name === databaseName())
}

export class NoLocalDatabase extends Error {}

function openDatabase(existingOnly: boolean): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (!globalThis.indexedDB) throw new Error('当前浏览器不支持本机存储')
    const request = indexedDB.open(databaseName(), databaseVersion)
    let blocked = false
    request.onblocked = () => {
      blocked = true
      reject(new Error('请先关闭其他预览页，再重试'))
    }
    request.onupgradeneeded = event => {
      if (blocked || existingOnly) {
        if (existingOnly) reject(event.oldVersion ? new Error('本机数据版本不匹配，未修改原记录。')
          : new NoLocalDatabase('本机还没有号码单。'))
        return request.transaction!.abort()
      }
      const db = request.result
      if (event.oldVersion < 1) {
        db.createObjectStore('analyses', { keyPath: 'target' })
        const marks = db.createObjectStore('marks', { keyPath: ['target', 'mark.id'] })
        marks.createIndex('target', 'target')
      }
      if (event.oldVersion < 2) {
        const meta = db.createObjectStore('meta', { keyPath: 'key' })
        meta.add({
          key: 'visitor', sourceId: newId(), schemaVersion: 1, updatedAt: Date.now(), version: 0, count: 0,
        })
        db.createObjectStore('sheets', { keyPath: 'code' })
        const drafts = db.createObjectStore('drafts', { keyPath: 'data.id' })
        drafts.createIndex('code', 'code')
        const picks = db.createObjectStore('picks', { keyPath: 'data.id' })
        picks.createIndex('code', 'code')
        picks.createIndex('order', ['code', 'position'], { unique: true })
        db.createObjectStore('favorites', { keyPath: 'data.id' })
      }
    }
    request.onerror = () => reject(request.error)
    request.onsuccess = () => {
      const db = request.result
      db.onversionchange = () => db.close()
      if (blocked) db.close()
      else resolve(db)
    }
  })
}

// IndexedDB runs requests in order. Read first, then validate and enqueue all writes
// synchronously in the last read's callback. Success means the transaction committed.
export async function transact<T>(stores: string[], mode: IDBTransactionMode,
  read: (tx: IDBTransaction) => { last: IDBRequest; apply: () => T }, existingOnly = false): Promise<T> {
  const db = await openDatabase(existingOnly)
  try {
    return await new Promise<T>((resolve, reject) => {
      const tx = db.transaction(stores, mode)
      let result: T
      let failure: unknown
      tx.oncomplete = () => resolve(result)
      tx.onabort = () => reject(failure ?? tx.error ?? new Error('本机存储操作中断'))
      const { last, apply } = read(tx)
      last.onsuccess = () => {
        try {
          result = apply()
        } catch (error) {
          failure = error
          try { tx.abort() } catch { /* Already aborting. */ }
        }
      }
    })
  } finally {
    db.close()
  }
}
