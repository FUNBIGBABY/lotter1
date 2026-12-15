import { accountEnabled, personal } from '../trialModes'
import { useEffect } from 'react'
import { Check, Circle, Eraser, Eye, EyeOff, PenLine, Redo2, Undo2, X } from 'lucide-react'
import { pointLabel, type Tool } from '../domain/marks'
import type { AnalysisControls } from './useAnalysis'

const tools = [
  { name: '圈号', tool: 'circle', icon: Circle },
  { name: '画线', tool: 'line', icon: LinkIcon },
  { name: '擦除', tool: 'erase', icon: Eraser },
] as const

function LinkIcon({ size }: { size: number }) {
  return <svg width={size} height={size} viewBox="0 0 24 24" aria-hidden="true"
    stroke="currentColor" fill="none" strokeWidth={2}>
    <circle cx="5" cy="18" r="3" /><path d="M7.3 16.1 16.7 7.9" /><circle cx="19" cy="6" r="3" />
  </svg>
}

const instructions: Record<Tool, string> = {
  circle: '点击号码圈选，再点一次取消',
  line: '依次点选起点和终点，可连到试选行',
  erase: '点击圈、线或端点，逐个擦除',
}

const statusLabel = {
  temporary: '标记仅在本页保留',
  loading: '读取中',
  ready: '标记自动保存在本机',
  saving: '保存中…',
  saved: '已保存到本机',
  unavailable: '本机存储不可用，标记仅本页可见',
  conflict: '其他页面已修改，本页标记未保存',
}

export function MarkButton({ analysis }: { analysis: AnalysisControls }) {
  const { editor, dispatch, status } = analysis
  const active = editor.tool !== null
  return (
    <button type="button" aria-label="标记工具" title="标记工具" disabled={status === 'loading' || analysis.locked}
      className="mark-button" aria-expanded={active} aria-controls={active ? 'mark-tools' : undefined}
      onClick={() => dispatch({ type: 'tool', tool: active ? null : 'circle' })}>
      <PenLine size={16} /><span>标记</span>
      {!!editor.marks.length && <small>{editor.hidden ? <EyeOff size={13} /> : editor.marks.length}</small>}
    </button>
  )
}

export function MarkTools({ analysis }: { analysis: AnalysisControls }) {
  const { editor, dispatch, status, target, visible } = analysis
  const { tool, start, hidden, marks } = editor

  useEffect(() => {
    if (!tool) return
    function shortcut(e: KeyboardEvent) {
      if (e.defaultPrevented || document.querySelector('dialog[open]') ||
        (e.target instanceof Element && e.target.closest('input,select,textarea,[contenteditable]'))) return
      if (e.key === 'Escape') {
        e.preventDefault()
        dispatch(start ? { type: 'cancel' } : { type: 'tool', tool: null })
      } else if ((e.ctrlKey || e.metaKey) && !e.altKey && ['z','y'].includes(e.key.toLowerCase())) {
        e.preventDefault()
        dispatch({ type: e.shiftKey || e.key.toLowerCase() === 'y' ? 'redo' : 'undo' })
      }
    }
    window.addEventListener('keydown', shortcut)
    return () => window.removeEventListener('keydown', shortcut)
  }, [dispatch, tool, start])

  const warning = status === 'unavailable' || status === 'conflict'
  const label = accountEnabled && analysis.account ? {
    ...statusLabel, ready: personal ? '标记在本次服务内保留' : '标记自动同步到账号', saving: '同步中…',
    saved: personal ? '标记已同步' : '已同步到账号',
    unavailable: '标记待同步，请保持页面打开', conflict: '标记有冲突，请选择要保留的版本',
  }[status] : statusLabel[status]
  if (!tool) return warning && (marks.length > 0 || editor.undo.length > 0)
    ? <div className="mark-warning" role="alert">{label}</div> : null

  const toggle = hidden ? '显示标记' : '隐藏标记'
  return (
    <div id="mark-tools" className="mark-tools" role="group" aria-label="自定义标记">
      <div className="mark-actions">
        {tools.map(({ name, tool: choice, icon: Icon }) =>
          <button key={choice} type="button" aria-label={name} aria-pressed={choice === tool && !hidden}
            className="draw-tool" onClick={() => dispatch({ type: 'tool', tool: choice })}>
            <Icon size={16} /><span>{name}</span>
          </button>)}
        <span className="divider" />
        <button type="button" aria-label="撤销标记" title="撤销标记 (Ctrl+Z)"
          disabled={hidden || (!editor.undo.length && !start)}
          onClick={() => dispatch({ type: 'undo' })}><Undo2 size={17} /></button>
        <button type="button" aria-label="恢复标记" title="恢复标记 (Ctrl+Shift+Z)"
          disabled={hidden || !editor.redo.length || !!start}
          onClick={() => dispatch({ type: 'redo' })}><Redo2 size={17} /></button>
        <button type="button" aria-label={toggle} title={toggle} disabled={!marks.length}
          onClick={() => dispatch({ type: 'visibility' })}>{hidden ? <EyeOff size={17} /> : <Eye size={17} />}</button>
      </div>
      <div className="mark-hint" aria-live="polite">
        {hidden ? '标记已隐藏，点击眼睛重新显示' :
          start ? <button type="button" aria-label="取消起点" onClick={() => dispatch({ type: 'cancel' })}>
            {pointLabel(start, target)} · 请选择终点<X size={13} />
          </button> : instructions[tool]}
      </div>
      <div className={'mark-save' + (warning ? ' warning' : '')} aria-live="polite">
        {!warning && !hidden && marks.length > visible.length && <span>{marks.length - visible.length} 个在范围外 · </span>}
        {analysis.replay ? '标记仅用于本期回放' : label}
      </div>
      <button type="button" aria-label="完成标记" className="finish-marks"
        onClick={() => dispatch({ type: 'tool', tool: null })}><Check size={16} />完成</button>
    </div>
  )
}
