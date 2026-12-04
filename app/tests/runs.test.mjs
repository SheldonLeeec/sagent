import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'

const worker = fileURLToPath(new URL('./fixtures/run-worker.mjs', import.meta.url))

for (const mode of ['crash-model', 'crash-tool']) {
  test(`durable run recovers safely after ${mode}`, async () => {
    const directory = await mkdtemp(join(tmpdir(), 'sagent-run-'))
    try {
      const launch = (step) => spawnSync(process.execPath, [worker, step, directory, 'run-test'], {
        encoding: 'utf8', timeout: 15000,
      })
      const crashed = launch(mode)
      assert.equal(crashed.status, 73, crashed.stderr)
      const recovered = launch('recover')
      assert.equal(recovered.status, 0, recovered.stderr)
      const result = JSON.parse(recovered.stdout)
      if (mode === 'crash-model') {
        assert.equal(result.status, 'completed')
        assert.equal(result.entries.filter((entry) => entry.kind === 'agenda').length, 1)
        assert.equal(await readFile(join(directory, 'agendas'), 'utf8'), 'x')
        assert.equal(result.entries.at(-1).kind, 'result')
      } else {
        assert.equal(result.status, 'failed')
        assert.match(result.entries.at(-1).text, /结果未知/)
        assert.equal(await readFile(join(directory, 'release-note.md'), 'utf8'), '# Release note\n')
      }
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })
}

