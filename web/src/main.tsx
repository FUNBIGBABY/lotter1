import { lazy, StrictMode, Suspense } from 'react'
import { createRoot } from 'react-dom/client'
import { App } from './App'
import { DrawFailure, loadDraws } from './data/drawApi'
import { LiveDraws, type LiveReturn } from './features/LiveDraws'
import { LiveUpdate } from './features/LiveUpdate'
import { replayEnabled } from './replayEnabled'
import { accountEnabled, assistantEnabled, live } from './trialModes'
import './styles.css'
import './features/marks.css'
import './features/picker.css'
import './features/book.css'
import './features/export.css'
import './features/archive.css'

const root = createRoot(document.getElementById('root')!)

// Select the data source before loading any sample, clock or issue history.
const Replay = replayEnabled ? lazy(() => import('./features/Replay')) : null

// Keep only the chart bounds and view in the originating tab. Temporary picks and
// marks stay in memory, and real issue records are always re-read after rechecking.
const returnKey = 'shicai-live-view'
function rememberView({ source, startCode, endCode, connected }: LiveReturn) {
  try {
    const id = crypto.randomUUID()
    sessionStorage.setItem(returnKey, JSON.stringify({ id, source, startCode, endCode, connected }))
    return { id }
  } catch { return null }
}

function takeView(): LiveReturn | undefined {
  try {
    const view = JSON.parse(sessionStorage.getItem(returnKey) ?? 'null')
    if (!view?.id || view.id !== window.history.state?.id) return
    sessionStorage.removeItem(returnKey)
    const { source, startCode, endCode, connected } = view
    if (typeof startCode === 'string' && typeof endCode === 'string' && typeof connected === 'boolean') {
      return { source, startCode, endCode, connected }
    }
  } catch { /* A blocked tab store does not prevent returning to the live page. */ }
}

function startReplay(code: string, bookmark?: LiveReturn) {
  if (!Replay) return
  delete document.documentElement.dataset.drawSource
  window.history.replaceState(bookmark ? rememberView(bookmark) : window.history.state, '', '?replay=' + encodeURIComponent(code))
  window.scrollTo(0, 0)
  root.render(<StrictMode>
    <Suspense fallback={<main className="shell overview" role="status">正在进入历史回放…</main>}>
      <Replay code={code} exit={() => {
        const view = takeView()
        window.history.replaceState(null, '', import.meta.env.DEV ? '?source=api' : location.pathname)
        window.scrollTo(0, 0)
        void connect(bookmark ?? view)
      }} />
    </Suspense>
  </StrictMode>)
}

async function connect(bookmark?: LiveReturn) {
  root.render(<main className="shell overview flex items-center" role="status">正在读取开奖数据…</main>)
  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), 10000)
  try {
    const trial = import.meta.env.DEV && !live && import.meta.env.MODE !== 'guest' &&
      new URLSearchParams(location.search).get('source') === 'rollover'
      ? await import('./data/rolloverTrial') : undefined
    if (trial) document.documentElement.dataset.rolloverTrial = ''
    const data = await loadDraws(controller.signal)
    document.documentElement.dataset.drawSource = data.source
    root.render(
      <StrictMode>
        <LiveDraws initial={data} retry={() => void connect()} trial={trial} bookmark={bookmark}
          replay={replayEnabled && !trial ? startReplay : undefined} />
      </StrictMode>,
    )
  } catch (error) {
    if (live) void import('./features/personal.css')
    root.render(<main className="shell surface my-8 p-6">
      <h1>拾彩 · 开奖数据</h1>
      <p role="alert" className="my-4">{error instanceof DrawFailure ? error.message :
        '未能连接开奖服务，请检查本机服务和网络后重试。'}</p>
      {live && <LiveUpdate refresh={() => void connect(bookmark)} />}
      <div className="flex flex-wrap gap-3">
        <button className="primary" onClick={() => void connect(bookmark)}>重试</button>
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
} else if (import.meta.env.MODE === 'guest' && params.has('replay')) {
  // An old bookmark after rollback must not open live results behind the user's back.
  root.render(<main className="shell surface my-8 p-6 max-w-lg">
    <div className="brand flex items-center"><img src="/shicai.svg" alt="" />拾彩</div>
    <h1 className="mt-6">历史回放已关闭</h1>
    <p className="my-4">已保存的回放进度仍在本机。返回当期后会显示最新的开奖结果。</p>
    <a className="primary" href="/">返回当期</a>
  </main>)
} else if (import.meta.env.MODE === 'guest' || accountEnabled || assistantEnabled ||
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
