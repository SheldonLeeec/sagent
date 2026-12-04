const assert = require('node:assert/strict')
const { mkdir, writeFile } = require('node:fs/promises')
const { join } = require('node:path')

async function verifyDesktopLayout(window, output) {
  await mkdir(output, { recursive: true })
  const evaluate = (source) => window.webContents.executeJavaScript(source)
  const shot = async (name) => {
    await window.webContents.capturePage()
    const image = await window.webContents.capturePage()
    assert.ok(!image.isEmpty(), 'Desktop capture failed')
    await writeFile(join(output, name + '.png'), image.toPNG())
  }
  const mode = async (name) => evaluate(`(() => {
    const button = [...document.querySelectorAll('.segmented button')].find((item) => item.textContent === ${JSON.stringify(name)})
    button.click()
  })()`)
  const settle = () => evaluate('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))')
  const click = async (label, source) => {
    const hit = await evaluate(`(() => {
      const button = ${source}
      if (!button) return false
      button.click()
      return true
    })()`)
    if (!hit) throw new Error('找不到按钮：' + label)
  }

  await window.loadURL(window.webContents.getURL())
  // 开机动画的入场在 1.4 秒左右演完，此时 logo、字标、轨道都到齐。
  await new Promise((done) => setTimeout(done, 1150))
  await shot('splash')
  window.setContentSize(1360, 850)
  await mode('对话')
  await settle()
  await shot('chat')
  // 悬停才出现的消息操作条，截图时强制显示，方便人工核验。
  await evaluate(`(() => {
    const style = document.createElement('style')
    style.id = 'force-actions'
    style.textContent = '.msg-actions{opacity:1 !important}'
    document.head.append(style)
  })()`)
  await settle()
  await shot('chat-actions')
  await evaluate("document.getElementById('force-actions')?.remove()")
  await mode('会议室')
  await settle()
  await shot('meeting')
  await mode('工作流')
  await settle()
  await shot('workflow')
  window.setContentSize(880, 640)
  await settle()
  const geometry = await evaluate(`(() => {
    const tabs = document.querySelector('.segmented').getBoundingClientRect()
    const toolbar = document.querySelector('.canvas-actions')
    const buttons = [...toolbar.querySelectorAll('button')]
    const colors = (s) => s.match(/\\d+(?:\\.\\d+)?/g).slice(0, 3).map(Number)
    const luminance = (s) => colors(s).map(n => {
      const v = n / 255
      return v <= .04045 ? v / 12.92 : ((v + .055) / 1.055) ** 2.4
    }).reduce((sum, v, i) => sum + v * [.2126, .7152, .0722][i], 0)
    const contrast = (button) => {
      const style = getComputedStyle(button)
      const first = luminance(style.color)
      const second = luminance(style.backgroundColor)
      return (Math.max(first, second) + .05) / (Math.min(first, second) + .05)
    }
    return {
      width: window.innerWidth,
      labelCount: buttons.length,
      buttonText: buttons.map((button) => button.textContent),
      allUncovered: buttons.every((button) => {
        const rect = button.getBoundingClientRect()
        return rect.top >= tabs.bottom && rect.right <= innerWidth
          && button.contains(document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2))
      }),
      minimumContrast: Math.min(...buttons.map(contrast), contrast(document.querySelector('.send-btn'))),
    }
  })()`)
  assert.equal(geometry.width, 880)
  assert.ok(geometry.labelCount >= 4, JSON.stringify(geometry))
  assert.ok(geometry.allUncovered, JSON.stringify(geometry))
  assert.ok(geometry.minimumContrast >= 4.5, JSON.stringify(geometry))
  await shot('workflow-narrow')
  await click('会话设置', "[...document.querySelectorAll('button')].find(button => button.textContent === '会话设置')")
  await settle()
  await shot('workspace-panel')
  await click('编辑工作区', "[...document.querySelectorAll('button')].find(button => button.textContent === '编辑工作区')")
  await settle()
  assert.ok(await evaluate("Boolean(window.sagentDesktop?.chooseDirectory && [...document.querySelectorAll('button')].some(button => button.textContent === '浏览文件夹'))"))
  await shot('workspace-picker')
  await click('关闭工作区弹窗', "document.querySelector('.modal header button')")
  await click('关闭会话设置', "document.querySelector('.inspector-head button')")
  await click('工作区菜单', "document.querySelector('.ws-more')")
  await settle()
  assert.ok(await evaluate("Boolean(document.querySelector('.popover [role=menuitem]'))"), '工作区菜单没有展开')
  await shot('workspace-menu')
  await evaluate("document.querySelector('.ws-more').click()")
  await click('角色与 API', "[...document.querySelectorAll('button')].find(button => button.textContent.startsWith('角色与 API'))")
  assert.ok(await evaluate(`(async () => {
    for (let index = 0; index < 30 && !document.querySelector('.settings-view input[type=password]'); index++) {
      await new Promise((done) => setTimeout(done, 50))
    }
    return Boolean(document.querySelector('.settings-view input[type=password]'))
  })()`))
  await settle()
  await shot('settings')
  await click('更新', "[...document.querySelectorAll('button')].find(button => button.textContent.trim() === '更新')")
  await settle()
  assert.ok(await evaluate("Boolean(document.querySelector('.update-card'))"), '设置里缺少更新面板')
  await shot('update')
  await click('账户', "[...document.querySelectorAll('button')].find(button => button.textContent.trim() === '账户与工作区')")
  await settle()
  assert.equal(await evaluate("document.querySelector('.settings-nav .nav-row.on')?.textContent.trim()"), '账户与工作区')
  await shot('settings-account')
  await click('关闭设置', "document.querySelector('.settings-nav-head button')")
  // 假按钮审计：凡是长得像可点控件的元素，都必须是 button 或 label，不能是纯 span/div。
  const fake = await evaluate(`(() => [...document.querySelectorAll('.chip, .account, .leaf, .nav-row, .ws-toggle, .stage-folder')]
    .filter((element) => !['BUTTON', 'LABEL', 'A'].includes(element.tagName))
    .map((element) => element.className + ':' + element.tagName))()`)
  assert.deepEqual(fake, [], '存在看着能点但不是按钮的元素：' + fake.join(', '))
  // 最后清空本地状态重新加载，拍一张空会话的欢迎界面。
  // 造第二个工作区，核对两个分组行是否在同一缩进。
  await evaluate(`(() => {
    const stored = JSON.parse(localStorage.getItem('sagent-workspace-v1'))
    const base = stored.workspaces[0]
    stored.workspaces.push({
      ...base, id: 'ws-two', name: 'astrophoto',
      conversations: [{ ...base.conversations[0], id: 'chat-two', title: '调试赤道仪', updatedAt: Date.now() - 86400000 }],
    })
    localStorage.setItem('sagent-workspace-v1', JSON.stringify(stored))
  })()`)
  await window.loadURL(window.webContents.getURL())
  await evaluate(`(async () => {
    for (let index = 0; index < 80 && document.querySelector('.splash'); index++) {
      await new Promise((done) => setTimeout(done, 100))
    }
  })()`)
  await settle()
  await shot('sidebar-two')
  // 两个分组必须落在同一缩进上，否则说明分组被错误地嵌套了。
  const offsetDelta = await evaluate(`(function () {
    var toggles = [].slice.call(document.querySelectorAll('.ws-group > .ws-head > .ws-toggle'))
    var lefts = toggles.map(function (toggle) { return Math.round(toggle.getBoundingClientRect().left) })
    return lefts.length < 2 ? 0 : Math.max.apply(null, lefts) - Math.min.apply(null, lefts)
  })()`)
  assert.ok(offsetDelta <= 1, '分组行缩进不一致：相差 ' + offsetDelta + 'px')
  await evaluate('localStorage.clear()')
  await window.loadURL(window.webContents.getURL())
  // 等开机动画退场，再拍空会话欢迎区。
  await evaluate(`(async () => {
    for (let index = 0; index < 80 && document.querySelector('.splash'); index++) {
      await new Promise((done) => setTimeout(done, 100))
    }
  })()`)
  await settle()
  await settle()
  await shot('welcome')
  await writeFile(join(output, 'layout-check.json'), JSON.stringify(geometry, null, 2))
}

module.exports = { verifyDesktopLayout }

