import { useEffect, useState } from 'react'
import { ArrowLeft, ArrowUpRight, ChartSpline, ChevronRight, Grid3X3, NotebookPen } from 'lucide-react'
import type { ReadonlyDataset } from '../data/draws'
import { listAnalyses, readAnalysis, type Analysis, type AnalysisSummary } from '../data/markStore'
import { exampleAnalysis } from '../domain/archive'
import { AnalysisView } from './AnalysisView'
import { Dialog } from './PreviewDialog'

type ArchiveProps = { data: ReadonlyDataset; close: () => void; unsaved?: boolean }
type Page = { list: AnalysisSummary[] } | { record: Analysis } | { error: string }

const timestamp = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Asia/Shanghai', dateStyle: 'medium', timeStyle: 'short', hour12: false,
})

export function AnalysisArchive({ data, close, unsaved }: ArchiveProps) {
  const [target, setTarget] = useState<string | null>(null)
  const [content, setContent] = useState<Page | null>(null)
  const [query, setQuery] = useState('')
  const [attempt, setAttempt] = useState(0)
  const example = import.meta.env.MODE !== 'guest' && target === 'example'
  function open(code: string | null) {
    setContent(null)
    setTarget(code)
  }

  useEffect(() => {
    let ignore = false
    async function load(): Promise<Page> {
      if (!target) return { list: await listAnalyses() }
      const record = example ? exampleAnalysis(data.history) : await readAnalysis(target)
      if (!record?.marks.length) return { error: '这期标记已清空，请返回列表查看其他记录。' }
      return { record }
    }
    load().then(next => {
      if (!ignore) setContent(next)
    }).catch(() => {
      if (!ignore) setContent({ error: target ? '这期分析记录读取失败，请重试或查看其他期。' :
        '暂时无法读取分析记录，请检查浏览器的本机存储权限。' })
    })
    return () => { ignore = true }
  }, [target, example, data.history, attempt])

  const record = content && 'record' in content ? content.record : null
  const list = content && 'list' in content ? content.list : null
  const title = record ? (example ? '示例 · ' : '') + '第 ' + record.target + ' 期分析' : '分析记录'
  const filtered = list?.filter(item => item.target.includes(query.trim()))

  return <Dialog title={title} className={'archive-dialog' + (record ? ' is-viewing' : '')} close={close}>
    {target && !record && <button className="archive-back" onClick={() => open(null)}><ArrowLeft size={15} />返回列表</button>}
    {!content && <p className="archive-feedback" role="status">正在读取分析记录…</p>}
    {content && 'error' in content && <div className="archive-feedback" role="alert">
      <p>{content.error}</p>
      <button className="secondary" onClick={() => { setContent(null); setAttempt(n => n + 1) }}>重试</button>
    </div>}
    {list && <div className="archive-list">
      {unsaved && <p className="archive-alert">这里只展示已保存的标记。本页未保存的修改仍留在走势图中。</p>}
      {list.length === 0 ? <div className="archive-empty">
        <NotebookPen size={28} />
        <h3>还没有保存的分析</h3>
        <p>{data.next && data.history.length
          ? '在走势图上圈号或画线，标记会按目标期保存在本机。无需加入号码单。'
          : '有明确目标期时，圈号和画线会按期保存在本机。临时试选的标记仅本页有效。'}</p>
        {import.meta.env.MODE !== 'guest' && data.history.length >= 2 && <button className="secondary" onClick={() => open('example')}>
          查看示例<ArrowUpRight size={15} /></button>}
      </div> : <>
        <div className="archive-lead">
          <p>本机已保存 {list.length} 期 · 按目标期排列</p>
          {(list.length > 5 || query) && <input type="search" inputMode="numeric" placeholder="搜索期号"
            aria-label="搜索期号" value={query} onChange={e => setQuery(e.target.value)} />}
        </div>
        {filtered?.map(item => <button key={item.target} data-testid="analysis-record" data-target={item.target}
          className="archive-record" onClick={() => open(item.target)}>
          <span className="archive-symbol">{item.connected ? <ChartSpline size={20} /> : <Grid3X3 size={19} />}</span>
          <span>
            <strong>第 {item.target} 期</strong>
            <small>{item.connected ? '七线走势' : '号码分布'} · {item.startCode} – {item.endCode}</small>
            <small>保存于 {timestamp.format(item.updatedAt)}</small>
          </span>
          <span className="archive-total">{item.count} 个标记</span>
          <ChevronRight size={16} />
        </button>)}
        {!filtered?.length && <p className="archive-feedback">没有匹配的目标期</p>}
        <p className="archive-local">记录只保存在当前浏览器。清除网站数据后无法找回。</p>
      </>}
    </div>}
    {record && <AnalysisView record={record} available={data.history} example={example} back={() => open(null)} />}
  </Dialog>
}
