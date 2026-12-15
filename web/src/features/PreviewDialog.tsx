import { accountEnabled, live, personal } from '../trialModes'
import { useEffect, useId, useRef, type ReactNode } from 'react'
import { X } from 'lucide-react'
import type { ReadonlyDataset } from '../data/draws'
import { hasResult } from '../domain/draw'
import { Numbers } from './Numbers'
import { ResultStamp } from './ResultStamp'

export type Panel = 'history' | 'guide'
const names = { history: '开奖历史', guide: '使用指南' }

type DialogProps = { title: string; close: () => void; children: ReactNode; className?: string; busy?: boolean }
const guest = import.meta.env.MODE === 'guest'
export function Dialog({ title, close, children, className, busy }: DialogProps) {
  const ref = useRef<HTMLDialogElement>(null)
  const titleId = useId()
  useEffect(() => {
    const element = ref.current!
    element.showModal()
    return () => element.close()
  }, [])

  return (
    <dialog ref={ref} className={className} aria-labelledby={titleId}
      onCancel={event => { event.preventDefault(); if (!busy) close() }}
      onClick={e => { if (!busy && e.target === ref.current) close() }}>
      <div className="dialog-header">
        <h2 id={titleId}>{title}</h2>
        <button type="button" disabled={busy} onClick={close} aria-label="关闭" className="icon-button"><X size={19} /></button>
      </div>
      {children}
    </dialog>
  )
}

export function PreviewDialog({ panel, data, close }: { panel: Panel; data: ReadonlyDataset; close: () => void }) {
  return (
    <Dialog title={names[panel]} close={close}>
      {panel === 'guide' && <div className="guide-body">
        <h3>读懂走势图</h3>
        <p>每行代表一期，实心圆是该期开出的号码。红球按从小到大的位置连成六条线，蓝球单独连线。缺期或结果未核实时断开。切换到「号码分布」可查看所选范围内各号码的开出次数。</p>
        {!data.next && <>
          <h3>临时试选与标记</h3>
          <p>下期安排待核实，暂不显示预测虚线，也不能加入号码单。点击「试选」行的号码或随机选一注，可以高亮上方同色同号的列。切换统计范围保留选择。</p>
          <p>点「标记」后可以圈号，或依次点击两个号码画线。点「完成」返回选号。临时试选和标记仅保留在本页，刷新或关闭页面后清除。</p>
          <p>想把一组号码留到以后用，可以选满 6 红 1 蓝后，点「常用号码」里的「收藏当前选号」。收藏可以跨期使用。</p>
          {guest ? <p>点顶部「号码单」可在新页面查看和导出已保存在本机的号码，不会清空当前试选。</p> :
            live ? <p>确认下一期安排后即可继续选号，已保存的号码仍可在「个人历史」查看。</p> :
              <p>点「选号演示」可在新页面体验保存和核对号码，演示数据与本页分开。</p>}
        </>}
        {data.next && <>
          <h3>在图上试选</h3>
          <p>点「下一期」一行的空心圆选号，再点一次取消。选满六个红球和一个蓝球组成一注。红蓝可以同号。开启同号高亮后，你选择的号码会在上方对应列突出显示。</p>
          <p>紧邻上期有结果时，蓝球选中即显示虚线，红球选满六个后显示虚线。横向滑动或使用分段按钮，可以快速定位其他号码。</p>
          <h3>锁定与排除</h3>
          <p>点「锁定」再点下一期号码，可直接选入并锁定。再点一次解锁，保留号码。点「排除」再点未选号码，随机选号时就会跳过它。要恢复手动选号，请点「手选」。</p>
          <p>「随机补齐」保留全部已选号码。「换一注」只保留锁定球，其余球重新组合。点击规则中的号码可以逐个解除。「重置规则」保留选号，「清空」同时清除选号和规则。</p>
          <p>使用弯箭头撤销和恢复当前草稿，快捷键为 Ctrl / ⌘ + Z 和 Ctrl / ⌘ + Shift + Z。进入标记模式后，快捷键只作用于标记。号码加入本期号码单后，下一注重新设置规则。</p>
          <h3>保存和调用号码</h3>
          <p>草稿自动保存已选号码、锁定和排除。加入号码单确认一注后，可在下方查看、编辑、收藏或删除。删除后可撤销最近一次删除。退出页面会清空撤销记录。</p>
          <p>「常用号码」里可以命名、修改和使用收藏。试选或使用收藏只会复制到空白草稿，不会改动原记录。请先确认或清空已有草稿。</p>
          {personal ? <>
            <p>默认使用「个人号码单」。已保存的个人记录、普通对话和偏好保存在这台电脑的个人数据库，重启服务后可继续使用。</p>
            {live ? <p>真实开奖与演示版使用独立的数据库，原有演示记录仍保留在原处。</p> :
              <p>点「数据迁移」，可以预览当前浏览器的本机记录或旧版迁移文件。勾选要导入的内容，再确认导入。原件会保留。</p>}
            <p>「本机号码单」单独保存在当前浏览器，切换号码单不会复制草稿、收藏或标记。清除网站数据会删除浏览器里的记录。</p>
            <p>本期截止后，可在「个人历史」中查看、导出或删除个人号码单。删除时默认保留标记。</p>
          </> : accountEnabled ? <>
            <p>本机号码单和账号号码单各自保留草稿、收藏及标记。账号模式下这些记录会同步，登录时未完成的本机草稿仍在本机。关闭标签页前请确认同步成功。</p>
            <p>在「我的账号」点「导入本机记录」，勾选后确认才会上传。本机原件会保留。同一期有两份不同草稿时，可以把本机版另存到「导入的草稿」里。</p>
            <p>导入时断网，可在同一标签页重新打开「导入本机记录」，点「重试原导入」。本页的「上次导入结果」可查看哪些记录未新增及原因，刷新后清除。</p>
            <p>点刷新图标可读取其他设备的更改。若保存结果不确定，点「重试原操作」核实。若提示版本冲突，请先载入最新号码单，再决定是否修改。截止后可在「账号历史」查看或保存图片。</p>
            <p>打开「账号历史」中的一期，点「删除本期选注」可清除该期全部账号选注。默认保留标记，在「分析记录」仍能按期查看。勾选同时删除时只清除该期的分析，其他期标记、常用号码和本机记录都会保留。</p>
          </> : <p>记录只保存在当前浏览器和访问地址下，清除网站数据会删除记录。看到「已保存」后再离开。遇到其他页面同时编辑，请比较两边的草稿再决定使用哪一份。</p>}
          {data.source !== 'offline' && <>
            <h3>截止与切期</h3>
            {live && <p>个人选号截止时间仅用于本机记录，实际停售时间请以官方公告为准。</p>}
            <p>截止后原期号码单只读，可在「上期号码单」查看和保存图片。下一期安排核实后即可选号，无需等待上期开奖。</p>
            <p>未确认的号码保留在原期。复制到新期只带入号码，不延续锁定或排除，需再次确认才会加入新号码单。放弃草稿不会删除已确认的号码。</p>
          </>}
          <h3>保存方案图片</h3>
          <p>在号码单点「保存图片」。电脑可直接下载单张 PNG，点眼睛图标可先预览。手机先打开预览，点放大镜查看细节，可下载、尝试长按保存或用系统分享。保存后请到文件或相册里确认。</p>
          <p>图片按确认顺序每行显示六个红球和一个蓝球，不带站名、期号、日期或来源。超过 15 注会分成多张，可逐张保存或点「下载全部 ZIP」。期号和页码可在预览中核对。</p>
          {!guest && !live && <>
            <h3>模拟核对</h3>
            <p>打开「号码单」并点「模拟核对」，输入一组模拟开奖号码。系统分别核对每注的红球和蓝球。实心球表示命中，未确认的草稿不参与。</p>
          </>}
          <h3>在走势图上做标记</h3>
          <p>点工具栏的「标记」或笔形图标。用「圈号」点任意号码，再点同一格取消。用「画线」先点起点，再点终点，可连到下一期。再点起点可取消未完成的线。</p>
          <p>用「擦除」点圈、端点或线段。多条线共用端点时，优先移除最后画的标记。左右箭头可撤销和恢复，眼睛按钮可隐藏或显示。点「完成」返回选号。</p>
          <p>标记与最后一次编辑时的范围、视图按目标期保存。超出范围的标记会暂时隐藏，切回原范围即可找回。清除网站数据会删除本机标记。</p>
        </>}
        {data.source !== 'offline' && <>
          <h3>自动核对</h3>
          <p>开奖核实后，打开「上期号码单」查看逐注命中情况。实心球代表命中，空心球代表未中。红球只和红球比较，蓝球单独核对。未确认的草稿不参与。</p>
          <p>结果核验中会暂停显示命中。更正后自动按新版本核对，原期选号和本期草稿保持不变。保存图片仍只导出已确认的号码。</p>
        </>}
        <h3>查看不同期次</h3>
        <p>可切换近期范围或自选起止期。长表上下滚动查看更多记录，点击「回到选号」回到底部。切换范围保留当前选择。</p>
        <h3>回看分析记录</h3>
        <p>有明确目标期时，修改标记会一并保存当时的历史数据、统计范围和视图，无需加入号码单。在「分析记录」中按目标期打开，展开「标记清单」可定位到每个端点。回看只读，切换视图、范围或隐藏标记不会改动原图和当前选号。</p>
        <p>{live ? '个人号码单的标记保存在个人数据库，本机号码单的标记保存在当前浏览器。' :
          '记录仅保存在当前浏览器和数据来源下。清除网站数据会删除记录。'}擦除当期最后一个标记后，该期不再列出。</p>
        <h3>{guest || live ? '数据与记录' : '关于预览'}</h3>
        <p>{guest || live ? '历史快照按核验进度更新，开奖结果以官方公告为准。拾彩只提供记录与核对功能，不提供购票服务。' :
          data.source === 'offline' ? '当前使用固定样本，包含模拟数据，不代表实时开奖。' :
            data.source === 'snapshot' ? '历史快照按发布进度更新，开奖结果以官方公告为准。' : '当前使用演示数据，不代表实时开奖。'}
          号码单为个人记录，非彩票凭证。走势图仅供记录和复盘，不能提高中奖概率。</p>
      </div>}
      {panel === 'history' && <div className="dialog-list">
        <p>共 {data.history.length} 期{guest || data.source === 'snapshot' ? '历史记录' : '演示数据'}，从新到旧排列</p>
        {[...data.history].reverse().map(d => <div key={d.code} className="entry">
          <span><strong>{d.code} 期</strong><small>{d.date}</small>{d.gapBefore && <small>与前期不连续</small>}</span>
          {hasResult(d) ? <Numbers pick={d} /> :
            <span className="pending">{d.resultState === 'review' ? '核验中' : '等待官方结果'}</span>}
          {(d.resultVersion ?? 0) > 1 && <ResultStamp draw={d} />}
        </div>)}
      </div>}
    </Dialog>
  )
}
