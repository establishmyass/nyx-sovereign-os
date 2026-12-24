/** A very small calendar server for tests, with one calendar that can be written and one that can't. */

import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'

export async function startCalDavStandin(): Promise<{ readonly url: string, readonly files: Map<string, string>, close(): Promise<void> }> {
  const files = new Map<string, string>()
  const response = (href: string, inside: string): string => `<D:response><D:href>${href}</D:href><D:propstat><D:prop>${inside}</D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>`
  const server = createServer((request, answer) => {
    const chunks: Buffer[] = []
    request.on('data', (chunk: Buffer) => { chunks.push(chunk) })
    request.on('end', () => {
      const path = decodeURIComponent(request.url ?? '')
      const body = Buffer.concat(chunks).toString()
      const say = (inside: string): void => { answer.writeHead(207).end(`<?xml version="1.0"?><D:multistatus xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav">${inside}</D:multistatus>`) }
      if (request.headers.authorization !== `Basic ${Buffer.from('owner@example.com:app-pass').toString('base64')}`) answer.writeHead(401).end()
      else if (path === '/.well-known/caldav') answer.writeHead(301, { location: '/dav/' }).end()
      else if (request.method === 'PROPFIND' && path === '/dav/me/') {
        const calendar = (name: string, rights: string): string => response(`/dav/me/${name}/`, `<D:displayname>${name} &amp; Co</D:displayname><D:resourcetype><D:collection/><C:calendar/></D:resourcetype><D:current-user-privilege-set><D:privilege><D:${rights}/></D:privilege></D:current-user-privilege-set><C:supported-calendar-component-set><C:comp name="VEVENT"/></C:supported-calendar-component-set>`)
        say(`${response('/dav/me/', '<D:resourcetype><D:collection/></D:resourcetype>')}${calendar('work', 'all')}${calendar('holidays', 'read')}`)
      } else if (request.method === 'PROPFIND') say(body.includes('current-user-principal') ? response('/dav/', '<D:current-user-principal><D:href>/dav/principal/</D:href></D:current-user-principal>') : response(path, '<C:calendar-home-set><D:href>/dav/me/</D:href></C:calendar-home-set>'))
      else if (request.method === 'REPORT') say([...files].filter(([name]) => name.startsWith(path)).map(([name, source]) => response(name, `<D:getetag>"1"</D:getetag><C:calendar-data>${source.replaceAll('&', '&amp;').replaceAll('<', '&lt;')}</C:calendar-data>`)).join(''))
      else if (request.method === 'PUT') { files.set(path, body); answer.writeHead(201).end() }
      else if (request.method === 'DELETE') answer.writeHead(files.delete(path) ? 204 : 404).end()
      else answer.writeHead(405).end()
    })
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/`, files, close: () => new Promise((resolve) => { server.closeAllConnections(); server.close(() => { resolve() }) }) }
}
