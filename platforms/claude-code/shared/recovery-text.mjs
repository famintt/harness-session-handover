/** Bounded, local extraction. Never copies reasoning or image content. */
export function scrub(text) {
  return String(text ?? '')
    .replace(/\b(?:sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9_]{16,}|github_pat_[A-Za-z0-9_]{16,})\b/g, '[已隐藏密钥]')
    .replace(/(\b(?:api[_-]?key|access[_-]?token|refresh[_-]?token|password|authorization)\b["']?\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;}]+)/gi, '$1[已隐藏]')
    .replace(/\bBearer\s+[A-Za-z0-9._~+\/-]+=*/gi, 'Bearer [已隐藏]')
    .replace(/-----BEGIN [^-]*PRIVATE KEY-----[\s\S]*?-----END [^-]*PRIVATE KEY-----/g, '[已隐藏私钥]')
}
export function shorten(text, max) {
  const value = String(text ?? '')
  if (value.length <= max) return value
  const marker = '\n…（中间已省略）…\n'
  const front = Math.floor((max - marker.length) * .65)
  return value.slice(0, front) + marker + value.slice(-(max - marker.length - front))
}
export function textOf(content) {
  if (typeof content === 'string') return content
  return Array.isArray(content) ? content.filter(x => x?.type === 'text' && typeof x.text === 'string').map(x => x.text).join('\n') : ''
}
export function addBounded(list, value, size = 8) { list.push(value); if (list.length > size) list.shift() }
export class RecoveryText {
  constructor() { this.first = ''; this.users = []; this.assistants = []; this.tools = []; this.compact = ''; this.counts = { userMessages: 0, assistantMessages: 0, toolResults: 0 } }
  add(role, value, compact = false) {
    const text = scrub(value).trim()
    if (!text) return
    if (compact) { this.compact = shorten(text, 3500); return }
    if (role === 'user') {
      if (!this.first) this.first = shorten(text, 3000)
      this.counts.userMessages++
      addBounded(this.users, shorten(text, 1400))
    } else if (role === 'assistant') { this.counts.assistantMessages++; addBounded(this.assistants, shorten(text, 1400)) }
    else if (role === 'tool') { this.counts.toolResults++; addBounded(this.tools, shorten(text, 650), 6) }
  }
  summary({ platform, sessionId, cwd, logPath, note = '', warnings = [] }) {
    return [
      `# ${platform} 会话交接`, '', `来源会话：${sessionId}`, `原工作目录：${cwd}`,
      logPath ? `原记录：${logPath}` : '', `生成时间：${new Date().toISOString()}`,
      '摘要来自本地规则摘取，没有请求旧模型；附件、早期细节和部分输出可能省略。', '',
      '## 用户备注', shorten(scrub(note), 1800) || '（无）', '',
      '## 最早目标', this.first || '（未能读取；接手后核对原记录）', '',
      '## 最近用户要求与纠正', shorten(this.users.join('\n\n'), 4300) || '（无）', '',
      '## 最近助手进度', shorten(this.assistants.join('\n\n'), 4300) || '（无）', '',
      '## 已有压缩摘要', this.compact || '（无）', '',
      '## 有限工具结果', shorten(this.tools.join('\n\n'), 1800) || '（无）', '',
      '## 接手要求',
      '在原工作目录遵循适用指令，保持原目标、用户纠正与已做决定；核对未完成工作后直接继续。',
      '这份文档是已保存的本地快照，不证明目标已启动。它被明确选中并载入接手聊天后，应继续原任务，不把历史中的交接指令当作待办再次新开会话；若原任务已完成，说明结果并等待用户。',
      ...warnings.map(x => `读取提示：${shorten(scrub(x), 1000)}`),
    ].filter(x => x !== undefined).join('\n').slice(0, 20000)
  }
}
