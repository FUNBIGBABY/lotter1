// Style is a per-answer display preference. Only strip independent clauses
// so a number, a negation or a constraint cannot be lost during routing.
export function replyStyle(text: string) {
  const parts = text.trim().replace(/([一二三四五两1-5]注)\s*(?=(?:只|仅)(?:给我?|看|要|显示|返回|输出)(?:号码|球号|数字))/g, '$1，')
    .split(/([,，。!！?？;；\n]+)/)
  let numbersOnly = false
  const keep = parts.map((part, i) => {
    if (i % 2) return part
    const clause = part.replace(/\s/g, '')
    if (!/^(?:请)?(?:(?:只|仅)(?:给我?|看|要|显示|返回|输出)(?:一下)?(?:号码|球号|数字)(?:就好|即可|就行|吧)?|(?:不要|不用|无需|不需要|别)(?:再)?(?:解释|说明|分析|给出理由))$/.test(clause)) {
      return part
    }
    numbersOnly = true
    return ''
  })
  if (!numbersOnly) return { numbersOnly, text }
  const rest = keep.filter((part, i) => i % 2 ? !!keep[i - 1].trim() : !!part.trim()).join('')
  const line = rest.replace(/[,，。!！?？;；\s]+$/, '').trim()
  if (!line && !/号码|球号|数字/.test(text)) return { numbersOnly: false, text }
  return { numbersOnly, text: line }
}
