import { useCallback, useLayoutEffect, useRef, useState } from 'react'
import { personal } from '../trialModes'
import { ChevronLeft, History, MessageCircleDashed, MessageSquarePlus, Trash2 } from 'lucide-react'
import { AccountError } from '../data/accountRequest'
import { AssistantTrial, type TrialProps } from './AssistantTrial'
import {
  accountQuota, deleteConversation, listConversations, openConversation, readPlanTurns, reviseBatch, sendTurn, type Conversation,
} from './conversationApi'
import type { Turn } from './AssistantChat'
import { cost, fields, privacy } from './DeepSeekConsent'
import { preview } from './agentBudget'
import { PreferencePanel } from './PreferencePanel'
import { TemporaryPreferences, useTemporaryMemory } from './TemporaryPreferences'
import { usePreferenceMemory } from './usePreferenceMemory'
import { MemoryError } from './preferenceApi'
import './conversations.css'

type Thread = {
  current: Conversation | null
  archived: Turn[]
  before: number | null
  temporary: boolean
  notice: string
  serial: number
}
const empty = { current: null, archived: [], before: null, temporary: false, notice: '', serial: 0 }
const date = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Asia/Shanghai', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit',
})
const problem = (error: unknown) => error instanceof AccountError ? error.message : '读取会话失败，请重试。'

type NavProps = {
  csrf: string
  thread: Thread
  sending: boolean
  switchTo: (next: Partial<Thread>) => void
}

function HistoryDialog({ csrf, thread, switchTo, onClose }: NavProps & { onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null)
  const active = useRef<AbortController | null>(null)
  const [items, setItems] = useState<Conversation[]>([])
  const [next, setNext] = useState<number | null>(null)
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState('')
  const [deleting, setDeleting] = useState<string | null>(null)
  const [removedActive, setRemovedActive] = useState(false)
  const close = () => removedActive ? switchTo({ notice: '原会话已删除，已保存的选注不变。' }) : onClose()

  async function run(action: (signal: AbortSignal) => Promise<void>) {
    if (active.current) return
    const request = new AbortController()
    active.current = request
    setBusy(true)
    setNotice('')
    try {
      await action(request.signal)
    } catch (error) {
      if (!request.signal.aborted) setNotice(problem(error))
    } finally {
      if (active.current === request) {
        active.current = null
        setBusy(false)
      }
    }
  }
  async function load(signal: AbortSignal, offset = 0) {
    const page = await listConversations(csrf, offset, signal)
    signal.throwIfAborted()
    setDeleting(null)
    setItems(old => [...(offset ? old.filter(item => !page.items.some(c => c.id === item.id)) : []), ...page.items])
    setNext(page.next_offset)
  }
  useLayoutEffect(() => {
    const element = dialog.current!
    element.showModal()
    void run(load)
    return () => {
      active.current?.abort()
      active.current = null
      element.close()
    }
  }, [])

  function select(item: Conversation) {
    void run(async signal => {
      const page = await openConversation(csrf, item, signal)
      signal.throwIfAborted()
      switchTo({ current: page.conversation, archived: page.archived, before: page.before })
    })
  }
  function remove(item: Conversation) {
    void run(async signal => {
      await deleteConversation(csrf, item, signal)
      signal.throwIfAborted()
      if (item.id === thread.current?.id) setRemovedActive(true)
      setItems(previous => previous.filter(row => row.id !== item.id))
      setNext(n => n === null ? null : n - 1)
      setDeleting(null)
    })
  }

  return <dialog ref={dialog} className="conversation-browser" aria-label="会话历史"
    onCancel={event => { event.preventDefault(); if (!busy || !deleting) close() }}>
    <header>
      <button aria-label="返回聊天" disabled={busy && !!deleting} onClick={close}><ChevronLeft size={19} /></button>
      <h2>会话历史</h2>
      <button disabled={busy} onClick={() => void run(load)}>刷新</button>
    </header>
    <p>{personal ? '本机只保存普通会话。' : '仅保存账号普通会话。'}删除会话会清除其中的消息，已确认的号码不受影响。</p>
    {notice && <p role="alert">{notice}</p>}
    <div className="conversation-list" aria-busy={busy}>
      {items.map((item, i) => <div key={item.id} data-testid="conversation-item">
        <button className="conversation-title" aria-label={'继续对话第' + (i + 1) + '项'} disabled={busy}
          onClick={() => select(item)}>
          <strong>{item.title}</strong>
          <span>{date.format(Date.parse(item.updated_at))} · {item.version} 轮{item.id === thread.current?.id ? ' · 当前' : ''}</span>
        </button>
        {item.id === deleting ? <div className="conversation-delete">
          <button disabled={busy} onClick={() => setDeleting(null)}>取消</button>
          <button disabled={busy} onClick={() => remove(item)}>确认删除</button>
        </div> : <button aria-label={'删除对话第' + (i + 1) + '项'} disabled={busy}
          onClick={() => setDeleting(item.id)}><Trash2 size={17} /></button>}
      </div>)}
      {busy && <p role="status">正在核实会话…</p>}
      {!busy && !notice && !items.length && <div className="conversation-empty"><History size={28} />
        <strong>还没有普通会话</strong><p>第一条选号或走势请求成功后，回来这里继续聊。</p>
      </div>}
      {next !== null && <button disabled={busy} onClick={() => void run(signal => load(signal, next))}>加载更多会话</button>}
    </div>
  </dialog>
}

function Navigation(props: NavProps) {
  const { thread, sending, switchTo } = props
  const [history, setHistory] = useState(false)
  return thread.temporary ? <div className="conversation-nav transient">
    <div><strong>临时对话</strong><span>不存历史，不修改偏好</span></div>
    <button onClick={() => switchTo({ notice: '临时对话已结束，已确认的选注仍保留。' })}>结束临时对话</button>
  </div> : <>
    <div className="conversation-nav" role="group" aria-label="管理会话">
      <button disabled={sending} onClick={() => setHistory(true)}><History size={15} />会话历史</button>
      <button disabled={sending} onClick={() => switchTo({})}><MessageSquarePlus size={15} />新建对话</button>
      <button disabled={sending} onClick={() => switchTo({ temporary: true })}>
        <MessageCircleDashed size={15} />临时对话
      </button>
    </div>
    <div className="conversation-current">{thread.current?.title || '新普通对话'} · {personal ? '本机保存' : '账号保存'}</div>
    {history && <HistoryDialog {...props} onClose={() => setHistory(false)} />}
  </>
}

function AccountAssistant({ csrf, ...props }: TrialProps & { csrf: string }) {
  const [thread, setThread] = useState<Thread>(() => ({
    ...empty, notice: props.changed ? '期次或开奖版本已变化，可在会话历史中继续普通对话。' : '',
  }))
  const [more, setMore] = useState('')
  const reader = useRef<AbortController | null>(null)
  const read = useCallback((signal: AbortSignal) => accountQuota(csrf, signal), [csrf])
  const memory = usePreferenceMemory(thread.temporary ? undefined : csrf)
  const access = useTemporaryMemory(thread.temporary ? csrf : undefined)
  const state = thread.temporary ? access.current : memory.error ? undefined : memory.current
  const saved = state?.enabled && state.items.length ? state : undefined
  useLayoutEffect(() => () => reader.current?.abort(), [])

  function switchTo(next: Partial<Thread>) {
    reader.current?.abort()
    reader.current = null
    setMore('')
    props.switchTemporary(!!next.temporary)
    setThread({ ...empty, ...next, serial: thread.serial + 1 })
  }
  async function earlier() {
    if (reader.current || !thread.before || !thread.current) return
    const request = new AbortController()
    reader.current = request
    setMore('读取中…')
    try {
      const page = await openConversation(csrf, thread.current, request.signal, thread.before)
      if (request.signal.aborted) return
      setThread(old => ({ ...old, archived: [...page.archived, ...old.archived], before: page.before }))
      setMore('')
    } catch (error) {
      if (!request.signal.aborted) setMore(problem(error))
    } finally {
      if (reader.current === request) reader.current = null
    }
  }

  // A fresh subtree cancels outstanding requests and discards the previous
  // input, comparison results and in-memory cards, including on temporary exit.
  return <AssistantTrial {...props} csrf={csrf} key={thread.serial} conversation={{
    startOpen: thread.serial > 0, temporary: thread.temporary, archived: thread.archived,
    variant: (thread.current?.version ?? 0) % 100, notice: thread.notice, read,
    readPlans: thread.current ? signal => readPlanTurns(csrf, thread.current!, signal) : undefined,
    revise: thread.current ? async (preview, draft, signal) => {
      const { turn, conversation } = await reviseBatch(csrf, thread.current!, preview, draft, signal)
      signal.throwIfAborted()
      setThread(old => old.serial === thread.serial ? { ...old, current: conversation } : old)
      return turn
    } : undefined,
    earlier: thread.before && <button className="chat-earlier" onClick={earlier}>{more || '查看更早消息'}</button>,
    navigation: sending => <Navigation csrf={csrf} thread={thread} sending={sending} switchTo={switchTo} />,
    memoryVersion: saved?.version, memoryBusy: thread.temporary ? access.busy : memory.busy,
    memoryUnavailable: !thread.temporary && !!memory.error,
    verifyPreferences: saved && (async () => {
      // Check the exact version the user had when asking. A temporary read
      // must inspect the existing grant and can never create or renew one.
      const checked = await (thread.temporary ? access.verify() : memory.refresh())
      if (checked?.enabled && checked.version === saved.version) return checked.items
    }),
    viewTemporary: thread.temporary && access.current ? access.view : undefined,
    preferences: panel => thread.temporary ? <TemporaryPreferences {...panel} access={access} />
      : <PreferencePanel {...panel} memory={memory} saved={props.paused ? undefined : props.saved} />,
    suggest: async (input, signal) => {
      if (thread.temporary) access.hideDetails()
      const rules = input.action === 'complete' || input.action === 'suggest' ? saved : undefined
      const submit = (confirmed = false) => sendTurn(csrf, thread, input, signal, rules, confirmed)
      const { conversation, result, note } = await submit()
        .catch(error => {
          signal.throwIfAborted()
          if (!(error instanceof MemoryError) || error.code !== 'MEMORY_LOCK_CONFLICT') throw error
          const disclosure = input.provider_consent === 'deepseek'
            ? '\n\n确认后将向 DeepSeek 发送' + fields + '，可能包含合并后的偏好号码。' + privacy +
              (input.agent_mode ? preview(input.agent_mode) : cost) : ''
          if (!window.confirm(error.message + disclosure)) throw new AccountError('已取消本次选号，锁定号码和偏好未变。')
          signal.throwIfAborted()
          return submit(true)
        })
        .catch(error => {
          signal.throwIfAborted()
          if (error instanceof MemoryError) {
            if (thread.temporary) access.reject(error)
            else void memory.refresh()
          }
          throw error
        })
      signal.throwIfAborted()
      if (conversation) setThread(old => old.serial === thread.serial ? { ...old, current: conversation } : old)
      return { result, note }
    },
  }} />
}

export default function ConversationTrial(props: TrialProps) {
  return props.csrf ? <AccountAssistant {...props} csrf={props.csrf} /> : null
}
