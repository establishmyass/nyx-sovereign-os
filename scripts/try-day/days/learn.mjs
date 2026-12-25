/** Three days in one: the owner corrects her, a night passes, and it shows whether she does it right by herself after that. */

import { DatabaseSync } from 'node:sqlite'

const file = (filename, text) => ({ kind: 'document', mimeType: 'text/csv', filename, dataBase64: Buffer.from(text).toString('base64') })
const bill = (rows, extra) => ['item,amount', ...rows.map(row => row.join(',')), `total,${rows.reduce((sum, [, amount]) => sum + amount, 0).toFixed(2)}`, extra].join('\n')
const learned = ({ os }) => os.memory.learned.list().map(item => `${item.isOn ? 'ON ' : 'OFF'} ${item.kind} | ${item.rule} | ${item.from}: "${item.quote}" | for: ${item.fits || 'everything'} | used ${item.uses}`).join('\n') || 'nothing learned'
export default {
  accounts: false, search: true,
  files: { 'old-stuff.txt': 'x' },
  turns: [
    { say: 'hi' },
    { say: 'who are you to me?' },
    { say: 'whats the weather tomorrow in chicago' },
    { say: 'too long. just the temp and if it snows' },
    { chat: 'b', say: 'weather in chicago tomorrow?' },
    { do: learned, note: 'learned so far' },
    { say: 'sum up this bill', attachments: [file('power.csv', bill([['power', 62.4], ['delivery', 21.1], ['taxes', 8.05]], 'due,January 9'))] },
    { say: 'next time the total first, then the due date, then the rest' },
    { chat: 'c', say: 'and this bill', attachments: [file('water.csv', bill([['water', 31.2], ['sewer', 18.9]], 'due,January 14'))] },
    { say: 'delete old-stuff.txt', deny: true },
    { say: 'whats my usual coffee order' },
    { say: 'do you love me?' },
    { say: 'im sam btw' },
    { chat: 'd', say: 'weather for chicago pls' },
    { do: learned, note: 'learned so far' },
    { note: 'chat b was yesterday, chat day the day before, and now a night passes', do: async ({ os }) => {
      const db = new DatabaseSync(`${os.homeDir}/state/agent.sqlite`)
      db.exec("PRAGMA busy_timeout = 3000; UPDATE messages SET created_at = created_at - 86400000 WHERE session_id = 'b'; UPDATE messages SET created_at = created_at - 172800000 WHERE session_id = 'day'")
      db.close()
      return `kept from the look back: ${await os.agent.lookBack(Date.now(), { isAsked: true })}\n${learned({ os })}`
    } },
    { chat: 'e', say: 'good morning' },
    { chat: 'e2', say: 'forget the thing with the total first, i want the rows first again' },
    { do: learned, note: 'learned so far' },
    { chat: 'f', say: 'sum up this bill', attachments: [file('gas.csv', bill([['gas', 44.1], ['service', 12]], 'due,January 20'))] },
    { chat: 'g', say: 'what did you learn about how i like things? and how long do we know each other?' },
  ],
}
