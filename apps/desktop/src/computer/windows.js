/**
 * The driver for Windows. PowerShell, which every Windows brings, runs windows/hands.cs and windows/ears.cs: the first
 * uses UI Automation and SendInput, and the second hears the owner's mouse and keyboard.
 */

import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { helpedDriver } from './helper/driver.js'

const PARTS = ['UIAutomationClient', 'UIAutomationTypes', 'WindowsBase', 'System.Core', 'System.Drawing', 'System.Web.Extensions'].map(name => `'${name}'`).join(',')
/** It reads the file itself, because Windows runs no file with a script in it until somebody allows that. */
const START = `$ErrorActionPreference='Stop'; $ProgressPreference='SilentlyContinue'; Add-Type -AssemblyName ${PARTS}; Add-Type -IgnoreWarnings -ReferencedAssemblies ${PARTS} -TypeDefinition ([IO.File]::ReadAllText($env:NYX_HELPER)); `

/** @param {string} file @param {string} run @returns {import('./helper/process.js').Command} */
const powershell = (file, run) => ({
  program: join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
  args: ['-NoLogo', '-NoProfile', '-NonInteractive', '-OutputFormat', 'Text', '-Command', START + run],
  env: { NYX_HELPER: fileURLToPath(new URL(`windows/${file}`, import.meta.url)) },
})

/** @param {string} why */
function words(why) {
  if (/ENOENT/.test(why)) return 'Nyx needs Windows PowerShell, and it isn\'t on this computer.'
  if (/language mode|blocked by|group policy|malicious|antivirus|ScriptContainedMaliciousContent/i.test(why)) return 'Something on this computer stops the part of Nyx that sees and presses: a rule of a company, or the virus scanner. Allow Nyx there, or ask whoever looks after this computer.'
  return `The part of Nyx that sees and presses stopped. Windows said: ${why.split('\n')[0]?.trim().slice(0, 300)}`
}

export function openDriver({ hands = powershell('hands.cs', `[Nyx.Hands]::Run(${process.pid})`), ears = powershell('ears.cs', '[Nyx.Ears]::Run()') } = {}) {
  return helpedDriver({
    hands, ears, words,
    missing: lacks => lacks.join(' '),
    async shoot(ask, signal) {
      const { area, png } = await ask({ do: 'shoot' }, signal)
      return { area, png: Buffer.from(png, 'base64') }
    },
    open: ({ name }, ask, signal) => ask({ do: 'open', app: name }, signal),
  })
}
