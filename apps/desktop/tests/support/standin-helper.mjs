/** A helper of a system that exists only here. It answers what it was told to, in the way of its first word. */

import { createInterface } from 'node:readline'

const [, , way = 'answers', words = '{}'] = process.argv
const answers = JSON.parse(words)
const say = said => { process.stdout.write(JSON.stringify(said) + '\n') }
if (way === 'fails') { process.stderr.write(answers.words); process.exit(1) }
console.log('A greeting that nobody asked for')
if (way === 'ears' || way === 'ears that end') {
  say({ isReady: true })
  say({ hand: { kind: 'press' } })
  if (way === 'ears that end') setTimeout(() => { process.stderr.write('The hook is gone.\nMore words.'); process.exit(1) }, 50)
}
let count = 0
createInterface({ input: process.stdin }).on('line', (line) => {
  const { id, ...question } = JSON.parse(line)
  count += 1
  if (question.do === 'crash') process.exit(3)
  say({ id, ...(question.do in answers ? { ok: answers[question.do] } : { ok: { question, isPlain: /^[ -~]*$/.test(line), count } }) })
}).on('close', () => process.exit(0))
