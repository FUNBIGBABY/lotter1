import { useEffect, useState } from 'react'
import { Undo2 } from 'lucide-react'
import { BookConflictError, readFavorites, writeFavorites } from '../data/bookStore'
import { saveFavorite, type Favorite, type Library } from '../domain/book'
import type { Ticket } from '../domain/tickets'
import { EditForm, Favorites, type FavoriteForm } from './BookPanel'
import { Dialog } from './PreviewDialog'

type Props = {
  current: Ticket | null
  review: (item: Favorite) => void
  close: () => void
  personal?: ReturnType<typeof import('./useAccountBook').usePersonalRecords>
}

// No issue is open. Mount only on demand, with no sheet or draft access.
export function TrialFavorites({ current, review, close, personal }: Props) {
  const [stored, setLibrary] = useState<Library | null>(null)
  const library = personal ? personal.snapshot.loading ? null : {
    favorites: personal.favorites, favoritesVersion: 0, sourceId: null,
  } : stored
  const [form, setForm] = useState<FavoriteForm | null>(null)
  const [undo, setUndo] = useState<readonly Favorite[] | null>(null)
  const [attempt, setAttempt] = useState(0)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [conflict, setConflict] = useState(false)

  useEffect(() => {
    if (personal) return
    let ignore = false
    readFavorites().then(data => {
      if (!ignore) setLibrary(data)
    }).catch(() => {
      if (!ignore) setError('无法读取常用号码，请检查浏览器存储设置后重试。')
    })
    return () => { ignore = true }
  }, [attempt, !!personal])

  function reload() {
    setForm(null)
    setUndo(null)
    setError('')
    setConflict(false)
    setLibrary(null)
    setAttempt(n => n + 1)
  }

  async function commit(next: Library | string, removed?: readonly Favorite[]) {
    if (typeof next === 'string') return next
    if (personal) {
      const original = form?.page === 'editFavorite' ? form.entry : null
      if (original && !personal.favorites.some(f => f.id === original.id && f.name === original.name &&
        f.blue === original.blue && f.reds.join() === original.reds.join())) {
        return '其他设备已修改这组常用号码，请返回列表核对。'
      }
      const deleted = removed?.find(item => !next.favorites.includes(item))
      if (deleted) {
        personal.sync.set('favorite', deleted.id, null)
        setUndo([deleted])
      } else {
        const item = original ? next.favorites.find(f => f.id === original.id) : next.favorites.at(-1)
        if (!item) return '请返回列表核对这组常用号码。'
        personal.sync.set('favorite', item.id, { name: item.name, reds: item.reds, blue: item.blue })
        setUndo(null)
      }
      return ''
    }
    setBusy(true)
    setError('')
    try {
      const favoritesVersion = await writeFavorites(next)
      setLibrary({ ...next, favoritesVersion })
      setUndo(removed ?? null)
      return ''
    } catch (reason) {
      if (reason instanceof BookConflictError) {
        setConflict(true)
        setError('本机收藏已变化，本次操作未保存。重新载入将放弃未保存的编辑。')
      } else {
        setError('常用号码未保存，请检查本机存储后重试。')
      }
      return '操作未完成，原记录已保留'
    } finally {
      setBusy(false)
    }
  }

  const back = () => { setForm(null); if (!conflict) setError('') }
  const title = !form ? '常用号码' : form.page === 'favorite' ? '收藏号码' : '编辑常用号码'
  return <Dialog className="book-dialog" title={title} close={close}>
    <div className="dialog-list">
      {personal?.notice}
      {error && <div role="alert" className="book-warning">
        <p>{error}</p>
        {(!library || conflict) && <button onClick={reload}>重新载入</button>}
      </div>}
      {!library && !error && <p>正在读取常用号码…</p>}
      {library && (form ?
        <EditForm form={form} blocked={busy} warning={conflict} back={back} done={back}
          save={(ticket, name) => commit(saveFavorite(library, name, ticket,
            form.page === 'editFavorite' ? form.entry.id : undefined))} /> :
        <Favorites favorites={library.favorites} current={current} blocked={busy} warning={conflict} trial synced={!!personal}
          show={setForm} review={review} remove={id => void commit({
            ...library, favorites: library.favorites.filter(favorite => favorite.id !== id),
          }, library.favorites)}>
          {undo && <div className="undo-removal">
            已删除一组常用号码
            <button disabled={busy || conflict} onClick={() => void commit({ ...library, favorites: undo })}>
              <Undo2 size={15} />撤销删除
            </button>
          </div>}
        </Favorites>)}
    </div>
  </Dialog>
}
