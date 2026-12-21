import { livePeriodPattern, periodCount } from './assistantQuestion'
import { unifiedEntry } from '../trialModes'

// Facts about the request, independent of the selected provider and of how
// many turns are available. A draw window describes evidence, never an action.
export type Output = 'ticket' | 'analysis'
export type RequestFrame = ReturnType<typeof readRequest>

export const denial = /不(?:要|想|用|需(?:要)?|必|能|许|准|可|允许|希望|可以)?|(?<!分)别|无需|拒绝|禁止|请勿|切勿/
const external = /deepseek|深度求索|ai|模型|联网|上网|(?:对外|往外|向外|外)(?:传|发|送|交|联)|(?:传|发|送|交)(?:给|到|往|出|上)|发送|外部|第三方|云端|在线|上传|付费|花钱|扣费|收费|调用|消耗|扣次|走接口|请求接口|api/i
const local = /本机|本地|免费|离线|不发|零费用|0元/
export function localOnly(text: string) {
  const clauses = compact(text).split(/[,;。!?\n]/)
  return clauses.some(part => {
    if (local.test(part)) return true
    const index = part.search(denial)
    if (index < 0) return false
    // A negative selection constraint after a provider name is not a
    // refusal. A provider followed by a negated call ("AI 不要用") is.
    const denied = part.slice(index)
    return external.test(denied) || /(?:让|交给|委托|发给|请).{1,16}(?:回答|处理|分析|推理|计算|参与)/.test(denied) ||
      (external.test(part.slice(0, index)) && /用|调|走|发|联网|参与|接入/.test(part.slice(index)))
  })
}

function compact(text: string) {
  return text.normalize('NFKC').replace(/(\d)[ \t]+(?=\d)/g, '$1、').replace(/[^\S\n]/g, '')
}

const repeatRules = /(?:同样|相同|一样)的?(?:要求|条件|规则)|(?:要求|条件|规则)(?:照旧|一样|不变|相同|同上)|(?:沿用|照搬|照|按|用)(?:上次|上一?[注组]|刚才|之前|原来|刚刚)的?(?:要求|条件|规则)/
const fresh = /(?:不要|不想|不用|无需|别|不再|忽略|忘掉)(?:再)?(?:按|沿用|重复|用|照|参考)?(?:之前|刚才|刚刚|上次|上一?注|原来|同样)的?(?:要求|条件|规则|号码|思路)|重新开始/
const replay = /^(?:请|那)?(?:再)?(?:给我|帮我|为我)?(?:再)?(?:来|配|选|挑|生成|推荐|给|凑)?[一1]注(?:吧|呗|好吗)?$/
const verb = /挑|选|配|凑|来|生成|推荐|给我|想要|求|预测|买|组|出|提供|要|机选|组装|搭配|安排|整/
const quantity = /(?<![上这那每第该下前同另任\w]|任意|任何|任选|其中)([\d零一二三四五六七八九十百两]+)[注组]/g
const stopPick = new RegExp('(?:' + denial.source + ')(?:再|给我|帮我|为我|你|替我|让|用|提供|任何|直接|也|去|做|进行)*(?:(?:给|发|出|选|推荐|生成|提供|挑|配|凑|来|买|预测)(?:我|新|任何|一组|一注|个|出|参考|双色球)*(?:选号|号码|球号|球码|号|[一两二三四五1-5][注组])|选号|出号|荐号|新号码|号码)(?![红蓝\\d])', 'g')
const pickVerb = /(?:选(?:出|取)?|推荐|挑(?:选|出)?|生成|预测|配|提供|搭配|组合)(?:给我|一下|新|参考|一套|一份|一串|一批|一组|个|双色球|的)*(?:号码|球号|球码|方案)|(?:请|帮我|给我|为我|想|要|来|去)选号/
const query = /统计|查询|查一?下|查查|开奖|分析|解读|解释|说明|介绍|看看|什么|为何|为什么|如何|走势|次数|遗漏|几次|多少次|频次|出过|开过|出现|区别|意思|规律/
const readOnly = /只(?:想|需要|需|要)?(?:查|统计|分析|解读|解释|了解|问)/
const existing = /生日|记住|偏好|号码单|已存|查重|第.+[注组]|(?:上|这|那)一?[注组]|刚才|刚刚|不变|不动|别动|换掉|改成|改为/

// Only the command grammar sees equivalent ticket units. Keep the actual
// message intact for privacy checks, consent, the API and every quotation.
export function ticketUnits(line: string) {
  return line.replace(/([\d零一二三四五六七八九十百两每各])[张份套](?!图|表|纸|数据|记录|报告)/g, '$1注')
}

export function readRequest(text: string, unified = unifiedEntry) {
  const line = compact(text)
  const restricted = localOnly(line)
  const commands = unified ? ticketUnits(line) : line
  const clauses = commands.split(/[,;。!?\n]/).filter(Boolean)
  const clean: string[] = []
  let declined = false
  let wants = false
  let count: number | undefined
  for (const clause of clauses) {
    const positive = clause.replace(stopPick, '')
    if (positive !== clause || readOnly.test(clause)) declined = true
    // Preserve the user's complete label. Only the local lookup parser sees
    // text with a pure negative or a delivery-only clause removed.
    if (/^(?:然后|也|先|请|并|就|了|吧|哈|啊|谢谢)*$/.test(positive)) continue
    if (restricted && localOnly(positive) && !query.test(positive) && !/期|[红蓝]|注|组/.test(positive)) continue
    clean.push(positive)
    const amount = [...positive.matchAll(quantity)][0]
    if (amount && !/是否|能中|中了|中奖的|之前的|选的|刚才的/.test(positive)) {
      count ??= periodCount(amount[1])
      const prefix = positive.slice(0, amount.index)
      if (verb.test(prefix) || !prefix || unified && /(?:做|弄|搭|开)$/.test(prefix) ||
          /^(?:请|麻烦|帮忙|劳驾|随机|随便|双色球|想试试)$/.test(prefix)) wants = true
    }
    if (pickVerb.test(positive) || /(?:帮我|给我|为我)(?:挑|配|选)(?!的|过)|生成一期|预测最有可能的[一1]注/.test(positive)) wants = true
  }
  const reset = fresh.test(line)
  const remainder = line.replace(/[,。!?\n]/g, '').replace(repeatRules, '')
  const repeating = !reset && (repeatRules.test(line) ||
    /(?:跟|和)(?:刚才|上次|上一?[注组])一样/.test(line) && /再来|再选|要求|条件|规则/.test(line) ||
    remainder.includes('再') && replay.test(remainder))
  const generate = wants && !declined && !existing.test(commands)
  const output: Output | undefined = declined ? 'analysis' : generate ? 'ticket' :
    !wants && count === undefined && query.test(line) ? 'analysis' : undefined
  return { line, unified, wants, localOnly: restricted, declined, generate, count, output, reset, repeating,
    repeatOnly: repeating && replay.test(remainder), lookupText: clean.join('，') }
}

// Resolve a follow-up as a change of dimensions on the last query. Accept
// only a complete delta, so new instructions never silently inherit context.
export function queryDelta(text: string) {
  const line = compact(text).replace(/[。!?,]/g, '')
  if (/换|改/.test(line) && !/看|查|统计|比较|对比|期|呢/.test(line)) return
  const ranges = [...line.matchAll(livePeriodPattern)]
  if (ranges.length > 1) return
  const rest = line.replace(livePeriodPattern, '').replace(/(?:那么?|还是|如果|这次|继续|只|再|请|就|改成|改为|换成|换到|改用|换|改|用|按|看|查|一下|统计|比较|对比|的|呢|吧|试试|怎么样|如何|最近|最|近)/g, '')
  const subject = /^([红蓝])球?(\d{1,2})?$/.exec(rest)
  if (!subject && (rest || !ranges.length)) return
  return { color: subject ? subject[1] === '红' ? 'red' as const : 'blue' as const : undefined,
    number: subject?.[2] ? Number(subject[2]) : undefined, count: ranges.length ? periodCount(ranges[0][1]) : undefined }
}
