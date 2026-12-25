/** The tests from outside start the built program, so it has to be the one that these sources make. */
import { execFileSync } from 'node:child_process'
import { resolve } from 'node:path'

export default (): void => {
  if (process.env.NYX_OUTSIDE_BIN !== undefined) return
  const root = resolve(import.meta.dirname, '../../../../..')
  execFileSync(process.execPath, [resolve(root, 'node_modules/typescript/bin/tsc'), '-b', 'tsconfig.build.json'], { cwd: root, stdio: 'inherit' })
}
