import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'
import ts from 'typescript'

export function load(file: string, mocks: Record<string, unknown>, storage = new Map<string, string>()) {
  const timers = new Map<number, () => void>()
  let next = 0
  const exports = {}
  const code = ts.transpileModule(readFileSync(new URL(file, import.meta.url), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 }
  }).outputText
  vm.runInNewContext(
    code,
    {
      exports,
      require: (id: string) => {
        assert.ok(id in mocks, `unexpected dependency: ${id}`)
        return mocks[id]
      },
      URL,
      crypto,
      document: { hasFocus: () => true },
      localStorage: {
        get length() {
          return storage.size
        },
        key: (i: number) => [...storage.keys()][i],
        getItem: (key: string) => storage.get(key) ?? null,
        setItem: (key: string, value: string) => storage.set(key, value),
        removeItem: (key: string) => storage.delete(key)
      },
      console: { warn: () => {} },
      setInterval: () => {},
      window: {
        clearTimeout: (id: number) => timers.delete(id),
        addEventListener: () => {},
        setTimeout: (cb: () => void) => {
          const id = ++next
          timers.set(id, cb)
          return id
        }
      },
      setTimeout: (cb: () => void) => {
        const id = ++next
        timers.set(id, cb)
        return id
      },
      clearTimeout: (id: number) => timers.delete(id)
    },
    { filename: file }
  )
  return {
    api: exports as any,
    expire: () => {
      for (const [id, cb] of [...timers]) {
        timers.delete(id)
        cb()
      }
    },
    timers
  }
}
