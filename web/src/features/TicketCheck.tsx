import { useState } from 'react'
import { ArrowLeft, FlaskConical } from 'lucide-react'
import type { Draw } from '../domain/draw'
import { digits } from '../domain/chart'
import { checkSheet, parseSample, type Hits, type Sheet, type Ticket } from '../domain/tickets'
import { Numbers } from './Numbers'

type Props = { sheet: Sheet; next: Draw; back: () => void }

const example = '02 05 08 12 17 26 + 09'

export function CheckedTicket({ pick, hits, index, past = false }: {
  pick: Ticket; hits: Hits; index: number; past?: boolean
}) {
  return <div className="check-entry" data-testid={past ? 'past-ticket' : 'check-entry'}>
    <div className="check-caption">
      <span>第 {digits(index + 1)} 注</span>
      <strong className={hits.reds.length ? undefined : 'no-red-hits'}>命中 {hits.reds.length} 个红球</strong>
      <span className={hits.blue ? 'is-blue-hit' : undefined}>{hits.blue ? '蓝球命中' : '蓝球未中'}</span>
    </div>
    <Numbers pick={pick} hits={hits} />
  </div>
}

export function TicketCheck({ sheet, next, back }: Props) {
  const [text, setText] = useState('')
  const [error, setError] = useState(false)
  const [sample, setSample] = useState<Ticket | null>(null)
  // This panel never publishes a result or writes to the real ticket list.
  const { code, date, previousCode } = next
  const matches = sample && checkSheet(sheet, { code, date, previousCode, ...sample })

  function edit(value: string) {
    setText(value)
    setError(false)
    setSample(null)
  }

  return <div className="dialog-list check-panel">
    <button type="button" className="check-back" onClick={back}><ArrowLeft size={15} />返回号码单</button>
    <div className="check-summary">
      <span>第 {sheet.code} 期 · 共 {sheet.picks.length} 注</span>
      <span><FlaskConical size={14} />仅供模拟</span>
    </div>
    <form onSubmit={e => {
      e.preventDefault()
      const parsed = parseSample(text)
      setSample(parsed)
      setError(!parsed)
    }}>
      <div className="check-label">
        <label htmlFor="sample-draw">模拟开奖号码</label>
        <button type="button" onClick={() => edit(example)}>填入示例</button>
      </div>
      <div className="check-input">
        <input id="sample-draw" type="text" value={text} placeholder={example} maxLength={60}
          autoComplete="off" aria-invalid={error} aria-describedby="check-help"
          onChange={e => edit(e.target.value)} />
        <button className="primary" type="submit">核对</button>
      </div>
      <p id="check-help" className={error ? 'check-error' : undefined} aria-live="polite">
        {error ? '请输入 6 个不同的红球（01–33）和 1 个蓝球（01–16），用空格分隔。' :
          '前六个为红球，最后一个为蓝球。结果只在本次模拟中显示。'}
      </p>
    </form>
    {matches && sample && <div aria-live="polite">
      <div className="check-result">
        <strong>模拟开奖</strong><Numbers pick={sample} />
      </div>
      {matches.map((hits, i) => <CheckedTicket key={i} index={i} pick={sheet.picks[i]} hits={hits} />)}
    </div>}
  </div>
}
