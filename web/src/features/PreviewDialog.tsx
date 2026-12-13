import { useEffect, useRef, useState } from 'react'
import { ArrowUpRight, FlaskConical, Trash2, X } from 'lucide-react'
import { previewHistory } from '../data/preview'
import type { Selection } from '../domain/chart'
import type { Sheet } from '../domain/tickets'
import { TicketCheck } from './TicketCheck'
import { Numbers } from './Numbers'

export type Panel = 'history' | 'tickets' | 'guide'
const names = { history: '开奖历史', tickets: '本期号码单', guide: '使用指南' }
const descending = [...previewHistory].reverse()

type Props = {
  panel: Panel
  sheet: Sheet
  close: () => void
  remove: (index: number) => void
  review: (pick: Selection) => void
}

export function PreviewDialog({ panel, sheet, close, remove, review }: Props) {
  const saved = sheet.picks
  const [checking, setChecking] = useState(false)
  const ref = useRef<HTMLDialogElement>(null)
  useEffect(() => {
    const element = ref.current!
    element.showModal()
    return () => element.close()
  }, [])

  return (
    <dialog ref={ref} aria-labelledby="dialog-title" onCancel={close}
      onClick={e => { if (e.target === ref.current) close() }}>
      <div className="dialog-header">
        <h2 id="dialog-title">{checking ? '模拟核对' : names[panel]}</h2>
        <button type="button" onClick={close} aria-label="关闭" className="icon-button"><X size={19} /></button>
      </div>
      {panel === 'guide' && <div className="guide-body">
        <h3>读懂走势图</h3>
        <p>每行代表一期，实心圆是该期开出的号码。由上向下看，红球按从小到大的位置连成六条线，蓝球单独连线。切换到「号码分布」可隐藏连线。</p>
        <h3>在图上试选</h3>
        <p>点「下一期」一行的空心圆选号，再点一次取消。选满六个红球和一个蓝球组成一注。红蓝可以同号。开启同号高亮后，你选择的号码会在上方对应列突出显示。</p>
        <p>紧邻上期有结果时，蓝球选中即显示虚线，红球选满六个后显示虚线。横向滑动或使用分段按钮，可以快速定位其他号码。</p>
        <h3>锁定与排除</h3>
        <p>点「锁定」再点下一期号码，可直接选入并锁定。再点一次解锁，保留号码。点「排除」再点未选号码，随机选号时就会跳过它。要恢复手动选号，请点「手选」。</p>
        <p>「随机补齐」保留全部已选号码。「换一注」只保留锁定球，其余球重新组合。点击规则中的号码可以逐个解除。「重置规则」保留选号，「清空」同时清除选号和规则。</p>
        <p>使用弯箭头撤销和恢复当前草稿，快捷键为 Ctrl / ⌘ + Z 和 Ctrl / ⌘ + Shift + Z。进入标记模式后，快捷键只作用于标记。号码加入本期号码单后，下一注重新设置规则。</p>
        <h3>模拟核对</h3>
        <p>打开「号码单」并点「模拟核对」，输入一组模拟开奖号码。系统分别核对每注的红球和蓝球。实心球表示命中，未确认的草稿不参与。</p>
        <h3>在走势图上做标记</h3>
        <p>点工具栏的「标记」或笔形图标。用「圈号」点任意号码，再点同一格取消。用「画线」先点起点，再点终点，可连到下一期。再点起点可取消未完成的线。</p>
        <p>用「擦除」点圈、端点或线段。多条线共用端点时，优先移除最后画的标记。左右箭头可撤销和恢复，眼睛按钮可隐藏或显示。点「完成」返回选号。</p>
        <p>标记与最后一次编辑时的范围、视图按目标期保存在本机浏览器。看到「已保存到本机」后可刷新。超出范围的标记会暂时隐藏，切回原范围即可找回。清除网站数据会删除本机标记。</p>
        <h3>查看不同期次</h3>
        <p>可切换近期范围或自选起止期。长表上下滚动查看更多记录，点击「回到选号」回到底部。切换范围保留当前选择。</p>
        <h3>关于预览</h3>
        <p>当前使用固定样本，包含模拟数据，不代表实时开奖。号码单仅在本页面临时保留，刷新后清空。走势图仅供记录和复盘，不能提高中奖概率。</p>
      </div>}
      {panel === 'history' && <div className="dialog-list">
        <p>共 {descending.length} 期演示数据，按期号从新到旧排列</p>
        {descending.map(d => <div key={d.code} className="entry">
          <span><strong>{d.code} 期</strong><small>{d.date}</small></span>
          <Numbers pick={d} />
        </div>)}
      </div>}
      {checking && <TicketCheck sheet={sheet} back={() => setChecking(false)} />}
      {panel === 'tickets' && !checking && <div className="dialog-list">
        <div className="sheet-heading">
          <p>第 {sheet.code} 期 · 共 {saved.length} 注 · 刷新后清空</p>
          {saved.length > 0 && <button type="button" className="check-open" onClick={() => setChecking(true)}>
            <FlaskConical size={14} />模拟核对
          </button>}
        </div>
        {saved.length === 0 && <div className="empty-list">
          <strong>还没有加入号码</strong>
          <button type="button" className="primary" onClick={close}>去选号</button>
        </div>}
        {saved.map((pick, i) => <div key={i} className="entry">
          <Numbers pick={pick} />
          <div className="flex gap-1">
            <button type="button" onClick={() => review(pick)} title="放到图上" aria-label={'试选第' + (i+1) + '注'} className="icon-button"><ArrowUpRight size={18} /></button>
            <button type="button" onClick={() => remove(i)} title="移除" aria-label={'移除第' + (i+1) + '注'} className="icon-button"><Trash2 size={16} /></button>
          </div>
        </div>)}
      </div>}
    </dialog>
  )
}
