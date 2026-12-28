import { describe, expect, it } from 'vitest'
import { describeShape, extractFields, readFields, type ReportShape } from '../src/structured.ts'
import type { AgentChatRequest, AgentChatResult } from '../src/types.ts'

describe('typed extraction', () => {
  const schema = { ports:'integer[]', confirmed:'boolean' } as const
  const ok = '{"ports":[80,443],"confirmed":false}'
  it('rejects invalid types, missing or added fields and unsafe keys without coercion', () => {
    expect(readFields(ok,schema)).toEqual({ports:[80,443],confirmed:false})
    for (const invalid of [ok.replace('80','80.2'),ok.replace('80','1e99'),ok.replace('false','"false"'),ok.replace('false','null'),ok.replace('}',',"x":0}'),'{}','[]','not json']) {
      expect(readFields(invalid,schema)).toBeUndefined()
    }
    for (const bad of [{}, {constructor:'number'}, {foo:'object'}, {'do this':'number'}]) {
      expect(()=>describeShape(bad as unknown as ReportShape)).toThrow()
    }
  })
  it('requests at most one reformat, in the original session with no tools', async () => {
    for (const responses of [[ok],['no',ok],['no','still no']]) {
      const requests: AgentChatRequest[] = []
      const { fields, repaired } = await extractFields(async req => {
        requests.push(req)
        return {text:responses[requests.length-1]} as AgentChatResult
      }, {message:'Read the list',sessionId:'owner',allowedTools:new Set(['fs_read'])},schema)
      expect(repaired).toBe(responses.length===2)
      expect(requests).toHaveLength(responses.length)
      expect(fields!==undefined).toBe(responses.includes(ok))
      if (repaired) expect(requests[1]).toMatchObject({sessionId:'owner',allowedTools:new Set(),exactTools:true,maxSteps:1})
    }
  })
})
