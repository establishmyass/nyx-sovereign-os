/** One foreground job. Keep command text off the host command line and all output files inside the namespace. */
import { WorkspaceJobs } from '../jobs.ts'

const jobs = new WorkspaceJobs({ root: process.cwd(), env: process.env })
let input = ''
process.stdin.setEncoding('utf8')
for await (const chunk of process.stdin) input += String(chunk)
const result = await jobs.run('bash_exec', { ...JSON.parse(input), background: false })
process.stdout.write(JSON.stringify(result))
