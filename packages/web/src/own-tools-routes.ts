/**
 * The tools that she made for herself, for the owner to look at, switch off and delete.
 * @module @nyx-os/web/own-tools-routes
 */

import { isHttpJsonSpec, isShellTemplateSpec, type ForgedToolRecord, type NyxForgeService } from '@nyx-os/forge'
import type { Disposer, NyxHttpServer, NyxKernel } from '@nyx-os/kernel'
import { RequestError, readJson, sendJson, text, type JsonBody } from './json-route.ts'

/** What it really does: the command, or the address that it calls. Keys stand in there only by their name. */
const whatItDoes = ({ kind, spec }: ForgedToolRecord): string => isShellTemplateSpec(kind, spec) ? spec.command : isHttpJsonSpec(kind, spec) ? `${spec.method} ${spec.url}${spec.bodyTemplate === undefined ? '' : `\n${spec.bodyTemplate}`}` : ''

export function registerOwnToolRoutes(kernel: NyxKernel, http: NyxHttpServer): Disposer[] {
  const forge = (): NyxForgeService => kernel.require<NyxForgeService>('forge')
  const post = (path: string, run: (body: JsonBody) => object): Disposer => http.register({
    kind: 'exact', method: 'POST', path, auth: 'required',
    handler: async (req, res) => { await sendJson(res, async () => run(await readJson(req, 16_384))) },
  })
  const need = (body: JsonBody): string => {
    const name = text(body.name)
    if (!forge().listTools().some(tool => tool.name === name)) throw new RequestError('This tool is gone.', 404)
    return name
  }

  return [
    http.register({
      kind: 'exact', method: 'GET', path: '/api/own-tools', auth: 'required',
      handler: async (_req, res) => {
        await sendJson(res, () => ({
          tools: forge().listTools().map(tool => ({
            name: tool.name, about: tool.description, runsCommand: tool.kind === 'shell-template', does: whatItDoes(tool), isOn: tool.enabled,
            used: tool.totalCalls, failed: tool.failedCalls, problem: tool.quarantinedReason || (tool.failedCalls > 0 ? tool.lastError : ''),
          })),
        }))
      },
    }),
    post('/api/own-tools/switch', (body) => {
      const { enabled } = forge().toggleTool(need(body), body.on === true)
      return { isOn: enabled }
    }),
    post('/api/own-tools/delete', body => ({ removed: forge().deleteTool(need(body)) })),
  ]
}
