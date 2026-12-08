import assert from 'node:assert/strict'
import test from 'node:test'
import { writeFile } from 'node:fs/promises'
import { pickDirectory, pickerSupported } from '../server/pickDirectory.ts'

/**
 * 选目录：能带回路经、取消是 null、连点不叠两个框。
 *
 * 不真的弹窗 —— 执行器是注入的，测试里替换成一个「假装用户选了」的函数。
 * 真对话框只能手动验（会阻塞在用户点确定那一步）。
 */

test('只支持 Windows，其他系统明确说不支持', () => {
  assert.equal(pickerSupported('win32'), true)
  assert.equal(pickerSupported('darwin'), false)
  assert.equal(pickerSupported('linux'), false)
})

test('选中：把中文路径原样带回来', async () => {
  const fake = async (env) => {
    await writeFile(env.SAGENT_OUT, 'D:/素材/天文摄影', 'utf8')
    return 0
  }
  assert.equal(await pickDirectory('D:/素材', fake), 'D:/素材/天文摄影')
})

test('取消：返回 null，不报错', async () => {
  const fake = async () => 0
  assert.equal(await pickDirectory(undefined, fake), null)
})

test('选择框崩了：明确抛错，不吞掉', async () => {
  const fake = async () => 1
  await assert.rejects(() => pickDirectory(undefined, fake), /退出码 1/)
})

test('连点：第二个请求直接拒绝，不叠窗口', async () => {
  let release
  const gate = new Promise((resolve) => { release = resolve })
  const slow = async (env) => {
    await gate
    await writeFile(env.SAGENT_OUT, 'D:/x', 'utf8')
    return 0
  }

  const first = pickDirectory(undefined, slow)
  await assert.rejects(() => pickDirectory(undefined, slow), /busy/)
  release()
  assert.equal(await first, 'D:/x')
})
