import type { Draw } from '../domain/draw'

const beijing = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Asia/Shanghai', dateStyle: 'short', timeStyle: 'medium', hour12: false,
})

export function ResultStamp({ draw }: { draw: Draw }) {
  const { resultCheckedAt, resultVersion } = draw
  if (draw.resultState !== 'verified' || !resultVersion) return null
  return <span className="result-stamp">
    {resultVersion > 1 && <b className="revised">已更正</b>}
    <span>版本 {resultVersion}</span>
    {resultCheckedAt && <time dateTime={resultCheckedAt}>
      核验于 {beijing.format(new Date(resultCheckedAt))}（北京时间）
    </time>}
  </span>
}
