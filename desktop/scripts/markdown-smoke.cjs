const assert = require('node:assert/strict')

async function verifyDesktopMarkdown(window) {
  const text = ['### 凑热闹者', '', '\\| 文件名 | 大小 | 修改时间 |', '\\|---|---|---|',
    '\\| FixPagefile.bat | 320 B | 11/7 22:35 |'].join('\n')
  const entry = { id: 'markdown-smoke', title: '凑热闹者', text }
  await window.webContents.executeJavaScript(`(() => {
    const stored = JSON.parse(localStorage.getItem('sagent-workspace-v1'))
    const conversation = stored.workspaces[0].conversations[0]
    const entry = ${JSON.stringify(entry)}
    conversation.entries.chat = [
      { id: 'markdown-user', title: '你', text: '帮我看下这个目录里的批处理文件，顺便整理成表格。', kind: 'user', at: Date.now() - 72000 },
      { ...entry, kind: 'reply', at: Date.now() - 60000, ms: 12400, model: 'deepseek-chat' },
    ]
    conversation.entries.meeting = [{ ...entry, kind: 'result' }]
    conversation.entries.flow = [{ ...entry, kind: 'handoff' }]
    localStorage.setItem('sagent-workspace-v1', JSON.stringify(stored))
  })()`)
  await window.loadURL(window.webContents.getURL())
  const verified = await window.webContents.executeJavaScript(`(async () => {
    const tableIsRendered = (selector) => {
      const table = document.querySelector(selector)
      return table?.querySelector('th')?.textContent === '文件名'
        && table.querySelector('td')?.textContent === 'FixPagefile.bat'
    }
    for (let index = 0; index < 50 && !tableIsRendered('.transcript table'); index++) {
      await new Promise((done) => setTimeout(done, 50))
    }
    const chat = tableIsRendered('.transcript table')
    for (const [mode, selector] of [['会议室', '.meeting-board table'], ['工作流', '.transcript table']]) {
      const button = [...document.querySelectorAll('.segmented button')].find((item) => item.textContent === mode)
      button.click()
      for (let index = 0; index < 50 && !tableIsRendered(selector); index++) {
        await new Promise((done) => setTimeout(done, 50))
      }
      if (!tableIsRendered(selector)) return false
    }
    return chat
  })()`)
  assert.equal(verified, true, 'Markdown file table did not render in all three desktop modes')
}

module.exports = { verifyDesktopMarkdown }
