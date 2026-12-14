import { lazy, StrictMode, Suspense } from 'react'
import { createRoot } from 'react-dom/client'
import { App } from './App'
import { DrawFailure, loadDraws } from './data/drawApi'
import { LiveDraws } from './features/LiveDraws'
import './styles.css'
import './features/marks.css'
import './features/picker.css'
import './features/book.css'
import './features/export.css'
import './features/archive.css'

const root = createRoot(document.getElementById('root')!)

// Select the data source before loading any sample, clock or issue history.
// The first replay build is only available on the local API integration page.
const replayEnabled = import.meta.env.DEV && import.meta.env.MODE === 'development'
const Replay = replayEnabled ? lazy(() => import('./features/Replay')) : null

function startReplay(code: string) {
  if (!Replay) return
  delete document.documentElement.dataset.drawSource
  window.history.replaceState(null, '', '?replay=' + encodeURIComponent(code))
  window.scrollTo(0, 0)
  root.render(<StrictMode>
    <Suspense fallback={<main className="shell overview" role="status">正在进入历史回放…</main>}>
      <Replay code={code} exit={() => {
        window.history.replaceState(null, '', '?source=api')
        void connect()
      }} />
    </Suspense>
  </StrictMode>)
}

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
        <LiveDraws initial={data} retry={connect} trial={trial}
          replay={replayEnabled && !trial ? startReplay : undefined} />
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

const params = new URLSearchParams(location.search)
if (replayEnabled && params.has('replay')) {
  startReplay(params.getAll('replay').length === 1 ? params.get('replay')! : '')
} else if (import.meta.env.MODE === 'guest' ||
    (import.meta.env.DEV && ['api', 'rollover'].includes(params.get('source') ?? ''))) {
  void connect()
} else {
  void import('./data/preview').then(({ previewHistory, previewNext }) => {
    root.render(<StrictMode><App data={{
      history: previewHistory, next: previewNext, latest: previewHistory.at(-1)!,
      source: 'offline', generation: 0, serverNow: null,
    }} /></StrictMode>)
  })
}
