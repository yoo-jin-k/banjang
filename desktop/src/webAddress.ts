export function webAddress(value: unknown, enginePort?: number) {
  if (typeof value !== 'string' || !/^https?:\/\/[^/\s]/i.test(value) || /[\s\\]/.test(value)) return
  try {
    const url = new URL(value)
    if (url.username || url.password || value.split('/')[2].split(/[?#]/)[0].includes('@')) return
    // DNS 별칭으로도 엔진에 접근할 수 없도록 호스트와 관계없이 포트를 비교합니다.
    if (Number(url.port || (url.protocol === 'https:' ? 443 : 80)) === enginePort) return
    return url.href
  } catch {
    return
  }
}

const candidate = /(?<![\w@.:/+-])(?:https?:\/\/|(?:localhost|127\.0\.0\.1):(?=\d))[^\s<>"'“”‘’]+/gi
const particle = /(?<!\p{Script=Hangul})(?:에서는|에서도|에서|으로는|으로|까지|부터|에게|이나|처럼|입니다|이에요|예요|은|는|이|가|을|를|와|과|에|로|도|만|의|랑)$/u
const pairs: Record<string, string> = { ')': '(', ']': '[', '}': '{' }

export function messageLinks(text: string) {
  const links: { index: number; label: string; href: string }[] = []
  for (const match of text.matchAll(candidate)) {
    let label = match[0]
    const balance: Record<string, number> = {}
    for (const char of label) balance[char] = (balance[char] ?? 0) + 1
    const punctuation = /[.,!?;:。，…*`]+$/
    for (;;) {
      label = label.replace(punctuation, '').replace(particle, '').replace(punctuation, '')
      const end = label.at(-1) ?? ''
      if (!pairs[end] || balance[end] <= (balance[pairs[end]] ?? 0)) break
      balance[end]--
      label = label.slice(0, -1)
    }
    if (!/^https?:/i.test(label) && !/^[^:]+:\d+(?:[/?#]|$)/.test(label)) continue
    const href = webAddress(/^https?:/i.test(label) ? label : 'http://' + label)
    if (href) links.push({ index: match.index, label, href })
  }
  return links
}
