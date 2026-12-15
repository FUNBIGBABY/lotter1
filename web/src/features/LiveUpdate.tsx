import { useEffect, useRef, useState } from 'react'
import { ChevronDown, ShieldCheck } from 'lucide-react'
import type { ReadonlyDataset } from '../data/draws'
import { readDrawUpdate, updateLabels, type DrawUpdate } from '../data/drawUpdate'

const beijing = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Asia/Shanghai', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
})

function time(value: string | null) {
  return value ? <time dateTime={value}>{beijing.format(new Date(value))}</time> : '暂无'
}

export function LiveUpdate({ data, refresh }: { data?: ReadonlyDataset; refresh?: () => void }) {
  const [update, setUpdate] = useState<DrawUpdate | null>()
  const requested = useRef<number | null>(null)
  const generation = data?.generation

  // Follow the issue clock, including focus and reconnect checks. A newer
  // generation must go through the same rollover and unsaved-work guards.
  useEffect(() => {
    const controller = new AbortController()
    const timeout = window.setTimeout(() => controller.abort(), 8000)
    // Before the first snapshot exists, there is no running issue clock yet.
    const retry = generation === undefined && refresh ? window.setTimeout(refresh, 60000) : undefined
    let active = true
    void readDrawUpdate(controller.signal).then(result => {
      if (!active) return
      setUpdate(result)
      if (generation !== undefined && result.generation > generation && requested.current !== result.generation) {
        requested.current = result.generation
        refresh?.()
      }
    }).catch(() => {
      if (active) setUpdate(null)
    }).finally(() => window.clearTimeout(timeout))
    return () => {
      active = false
      controller.abort()
      window.clearTimeout(retry)
      window.clearTimeout(timeout)
    }
  }, [data?.serverNow, generation, refresh])

  const current = generation === undefined || update?.generation === generation ? update : undefined
  const label = current?.generation === 0 && current.status === 'offline' ? '尚未获取开奖数据' :
    current ? updateLabels[current.status] : update === null ? '暂时无法读取更新状态' :
    update ? '正在同步开奖版本' : '正在读取更新状态'
  return <details className="live-update" data-testid="draw-update" data-status={current?.status ?? 'unknown'}>
    <summary>
      <ShieldCheck size={16} aria-hidden /><strong>真实开奖</strong>
      <span role="status">{label}{current?.status === 'ok' && ` ${current.verified_count} 期`}</span>
      <span>更新详情<ChevronDown size={15} aria-hidden /></span>
    </summary>
    <div>
      {current && <>
        <p>北京时间 · 上次检查 {time(current.checked_at)}　上次成功 {time(current.last_success_at)}　下次自动检查 {time(current.next_check_at)}</p>
        {current.issues.length > 0 && <p className="live-warning">{current.issues.join('、')}</p>}
      </>}
      <p>开奖来源　<a href="https://www.gxcaipiao.com.cn/notice/list/ssq/1.html" target="_blank" rel="noreferrer">广西福彩</a>
        {' · '}<a href="https://www.swlc.net.cn/lottery/ssq.html?limit=100&view=previous" target="_blank" rel="noreferrer">上海福彩</a>
        {'　'}下期期号和日期按开奖日历估算，临时调整以官方公告为准。</p>
      <p>个人选号截止仅用于本机记录，实际停售时间请查看官方公告。</p>
    </div>
  </details>
}
