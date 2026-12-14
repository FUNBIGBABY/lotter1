import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { App } from './App'
import { previewHistory, previewNext } from './data/preview'
import { DrawFailure, loadDraws } from './data/drawApi'
import { LiveDraws } from './features/LiveDraws'
import './styles.css'
import './features/marks.css'
import './features/picker.css'
import './features/book.css'
import './features/export.css'
import './features/archive.css'

const root = createRoot(document.getElementById('root')!)

async function connect() {
  root.render(<main className="shell overview flex items-center" role="status">正在读取开奖数据…</main>)
  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), 10000)
  try {
    const trial = import.meta.env.DEV && import.meta.env.MODE !== 'guest' &&
      new URLSearchParams(location.search).get('source') === 'rollover'
      ? await import('./data/rolloverTrial') : undefined
    if (trial) document.documentElement.dataset.rolloverTrial = ''
    const data = await loadDraws(controller.signal)
    document.documentElement.dataset.drawSource = data.source
    root.render(
      <StrictMode>
        <LiveDraws initial={data} retry={connect} trial={trial} />
      </StrictMode>,
    )
  } catch (error) {
    root.render(<main className="shell surface my-8 p-6">
      <h1>拾彩 · 开奖数据</h1>
      <p role="alert" className="my-4">{error instanceof DrawFailure ? error.message :
        '未能连接开奖服务，请检查本机服务和网络后重试。'}</p>
      <div className="flex flex-wrap gap-3">
        <button className="primary" onClick={connect}>重试</button>
        {import.meta.env.MODE === 'guest' && <a className="secondary" href="/readonly.html">查看本机号码单</a>}
      </div>
    </main>)
  } finally {
    clearTimeout(timeout)
  }
}

if (import.meta.env.MODE === 'guest' ||
    (import.meta.env.DEV && ['api', 'rollover'].includes(new URLSearchParams(location.search).get('source') ?? ''))) {
  void connect()
} else {
  root.render(<StrictMode><App data={{
    history: previewHistory, next: previewNext, latest: previewHistory.at(-1)!,
    source: 'offline', generation: 0, serverNow: null,
  }} /></StrictMode>)
}
