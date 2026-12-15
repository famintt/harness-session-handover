// Claude Code mods API: user-triggered local commands, without an old-model turn.
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const display = text => ({ text, isTextDisplayOnly: true })
const detail = value => String(value?.message ?? value ?? '未知错误').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '').slice(0, 2000)

async function picker($, args) {
  const result = await $.process.run(['node', `${$.plugin.root}/bin/handoff-picker.mjs`, ...args], { timeoutMs: 30000 })
  if (result.exitCode !== 0) throw new Error(detail(result.stderr || result.stdout || `本地选择器退出码 ${result.exitCode}`))
  if (result.isStdoutTruncated) throw new Error('本地选择器输出被截断；未发送接手提示。')
  try { return JSON.parse(result.stdout) } catch { throw new Error('本地选择器未返回有效 JSON；未发送接手提示。') }
}

async function openPanel($) {
  const result = await $.process.run(['node', `${$.plugin.root}/bin/open-handoff-panel.mjs`], { timeoutMs: 15000 })
  let receipt
  try { receipt = JSON.parse(result.stdout) } catch { throw new Error(detail(result.stderr || '面板启动器未返回有效 JSON。')) }
  const url = typeof receipt.url === 'string' && /^http:[/][/]127\.0\.0\.1:\d+[/]#/.test(receipt.url) ? receipt.url : null
  if (result.exitCode !== 0 || receipt.ok !== true || receipt.ready !== true) return display(`面板未能完整打开：${detail(receipt.error || result.stderr || '服务尚未就绪')}。${receipt.ready && url ? `\n服务已就绪，可手动打开：${url}` : ''}`)
  return display(`本地恢复面板已就绪，已请求系统打开浏览器。请在面板明确选择来源聊天；没有自动选择当前或最近聊天。${url ? `\n${url}` : ''}`)
}

export function register(on) {
  let ownsCommand = false
  on('session.start', async ($, event, next) => {
    const started = await next(event)
    ownsCommand = false
    try {
      const conflict = (await $.command.list()).find(item => item.name.toLowerCase() === 'handoff' && !(item.source === 'plugin' && item.plugin === $.plugin.name))
      if (conflict) {
        $.ui.log('未注册原生 /handoff：已有其他同名命令。请从当前插件目录运行 node bin/install-handoff.mjs 迁移本插件旧别名；其他用户命令会保留。')
        return started
      }
      await $.command.register({ name: 'handoff', description: '列出本地未归档聊天，按序号在当前新聊天接手', argumentHint: '[序号 | panel]' })
      ownsCommand = true
    } catch (error) {
      $.ui.log(`原生 /handoff 注册失败：${detail(error)}`)
    }
    return started
  })

  on('command.run', { command: 'handoff' }, async ($, event, next) => {
    if (!ownsCommand) return next(event)
    try {
      const active = (await $.command.list()).find(item => item.name.toLowerCase() === 'handoff')
      if (active && !(active.source === 'plugin' && active.plugin === $.plugin.name)) return next(event)
      const selection = String(event.args ?? '').trim()
      if (selection === 'panel') return await openPanel($)
      if (selection && !/^[1-9]\d{0,5}$/.test(selection)) return display('输入 /handoff 查看未归档聊天，再用 /handoff 序号 继续所选聊天，例如 /handoff 3。使用 /handoff panel 打开本地恢复面板。')
      const sessionId = await $.session.id()
      if (typeof sessionId !== 'string' || !UUID.test(sessionId)) return display('无法确认当前接手聊天 ID；未读取来源或发送接手提示。请新建本地 Claude 聊天后重试。')
      const target = sessionId.toLowerCase()
      if (!selection) {
        const listed = await picker($, ['list', '--target-session', target])
        if (typeof listed.text !== 'string' || !UUID.test(listed.snapshotId)) throw new Error('本地选择器未返回有效列表快照。')
        const context = typeof listed.context === 'string' ? [listed.context] : listed.context
        return { ...display(listed.text), ...(Array.isArray(context) && context.every(item => typeof item === 'string') ? { context } : {}) }
      }
      const chosen = await picker($, ['choose', '--target-session', target, '--selection', selection])
      if (chosen.status === 'already-selected') return display('这个来源已经选择或尝试接手；为避免重复，本次没有再次发送。请查看当前聊天已有接手记录。')
      if (chosen.status !== 'prepared' || !UUID.test(chosen.recordId) || chosen.targetSessionId !== target || !UUID.test(chosen.sourceSessionId) || chosen.sourceSessionId.toLowerCase() === target || typeof chosen.prompt !== 'string' || !chosen.prompt.trim()) throw new Error('本地选择器返回的来源或接手记录无效；未发送接手提示。')
      let accepted = false, keepContext = false, submitError = null, markError = null
      try {
        const submitted = await $.prompt.submit({ text: chosen.prompt, consent: `用户输入 /handoff ${selection}，要求在当前新聊天继续所选来源。` })
        if (submitted?.drop) submitError = detail(submitted.drop)
        else if (!submitted || typeof submitted.text !== 'string') submitError = '宿主没有确认接手提示进入队列。'
        else accepted = true
      } catch (error) {
        submitError = detail(error)
        // This host rejects before dispatch. Keep the selected context for the
        // person's next ordinary message; actual drops and other failures stay closed.
        keepContext = submitError.includes('called from a command.run hook') && submitError.includes('wait on the turn') && submitError.includes('(host check)')
      }
      try { await picker($, ['mark', '--target-session', target, '--record', chosen.recordId, '--outcome', accepted ? 'accepted' : 'uncertain']) }
      catch (error) { markError = detail(error) }
      if (keepContext) return { ...display(`所选摘要已载入当前聊天；发送“继续”即可开始。已保留选择记录，重复编号不会再次载入。${markError ? ` 状态回写失败：${markError}` : ''}`), context: [chosen.prompt] }
      if (!accepted) return display(`接手提示未确认进入当前聊天：${submitError}。已保留尝试记录，不会自动重发。${markError ? ` 状态回写失败：${markError}` : ''}`)
      return display(`已将 ${chosen.title || chosen.sourceSessionId} 的接手提示送入当前聊天队列，等待本聊天继续。${markError ? ` 状态回写失败：${markError}；请勿重复发送，已有尝试记录会阻止重复。` : ''}`)
    } catch (error) {
      return display(`本地交接未完成：${detail(error)}\n没有调用旧模型，也不会自动重试。`)
    }
  })
}
