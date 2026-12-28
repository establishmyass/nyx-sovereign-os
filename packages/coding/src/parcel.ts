/**
 * Carries a project to a coding agent and its work back. Both ways it is a bundle of Git with one commit in it, so
 * neither side ever gets into the folder of the other. The agent sees the project as it stands, and nothing of its past.
 * What Git ignores, and files that hold keys by their name, stay with her.
 *
 * The scripts run where the files are: with her rights on her side, and with those of the agent's own user on the other.
 * @module @nyx-os/coding/parcel
 */

import type { ProgramCall, ProgramLine } from '@nyx-os/slots'
import type { Workspace } from '@nyx-os/workspace'

/** As much as goes there or back at once. */
const MOST = 200_000_000
const ON_THE_WAY = '.nyx-parcels'
/** How long a job can go on with its copy. */
const KEPT_DAYS = 60
/** Files that by their name hold keys. They stay with her, also when the project keeps them in Git. */
const KEPT_BACK = [
  '.env', '.env.*', '.env-*', '.envrc', '*.env', '.npmrc', '.pypirc', '.netrc', '.git-credentials', '.htpasswd', '.vault_pass*', '.aws/**', '.docker/config.json', '.kube/config',
  '*.pem', '*.key', '*.ppk', '*.p12', '*.pfx', '*.keystore', '*.jks', '*.kdbx', '*.tfstate', '*.tfstate.*', 'id_rsa', 'id_dsa', 'id_ecdsa', 'id_ecdsa_sk', 'id_ed25519', 'id_ed25519_sk',
  'credentials.json', 'service-account*.json', 'service_account*.json', 'serviceaccount*.json', 'secrets.yml', 'secrets.yaml', 'secrets.json', 'secrets.toml', '.secrets',
]
/** An example of such a file holds none, and an agent needs it to know what goes there. */
const EXAMPLES = ['.env.example', '.env.sample', '.env.template']

const quoted = (word: string): string => `'${word.replaceAll('\'', '\'\\\'\'')}'`
const hers = [...KEPT_BACK.map(name => `:(icase,glob)**/${name}`), ...EXAMPLES.map(name => `:(exclude,icase,glob)**/${name}`)].map(quoted).join(' ')
const notHers = KEPT_BACK.map(name => quoted(`:(exclude,icase,glob)**/${name}`)).join(' ')
const examples = EXAMPLES.map(name => quoted(`:(icase,glob)**/${name}`)).join(' ')

/** Git asks nobody, runs no hook of the project, and takes the owner's name only for what she commits. */
const GIT = `set -euo pipefail
export GIT_TERMINAL_PROMPT=0 GIT_OPTIONAL_LOCKS=0 LC_ALL=C
unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE
g() { git -c core.pager=cat -c credential.helper= -c core.sshCommand=/bin/false -c safe.bareRepository=explicit -c core.fsmonitor=false -c core.hooksPath=/dev/null -c commit.gpgSign=false -c gc.auto=0 -c maintenance.auto=false -c protocol.ext.allow=never -c submodule.recurse=false "$@"; }
`
/** The folder itself and nothing that a link leads to. The settings of a project can name programs that Git starts for each file. */
const inHere = (root: string, project: string): string => `[ "$(pwd -P)" = "$(cd ${quoted(root)} && pwd -P)/"${quoted(project)} ] || { echo 'A link leads to this folder. Name the project where it really is.' >&2; exit 3; }
if g config --local --includes --get-regexp '^(filter\\..*\\.(clean|smudge|process)|url\\..*)$' | grep -vE '^filter\\.lfs\\.[a-z]+ git-lfs [a-z-]+( --)?( %f)?$' > /dev/null; then echo 'The Git settings of this project (filter or url) start programs or lead elsewhere. No agent gets a copy of it like that.' >&2; exit 3; fi
`
const AS_HER = `if ! { g config user.email && g config user.name; } > /dev/null; then export GIT_AUTHOR_NAME=Nyx GIT_AUTHOR_EMAIL=nyx@localhost GIT_COMMITTER_NAME=Nyx GIT_COMMITTER_EMAIL=nyx@localhost; fi
`

export interface Packed {
  readonly bundle: Buffer
  /** The commit that the agent begins with. */
  readonly given: string
}

async function inProject(workspace: Workspace, project: string, script: string, signal?: AbortSignal): Promise<string> {
  const said = await workspace.run('bash_exec', { command: script, cwd: project, timeoutMs: 300_000 }, signal) as { ok?: unknown, stdout?: unknown, stderr?: unknown, stopped?: unknown }
  if (said.ok !== true) throw new Error(String(said.stderr || said.stopped || 'Git didn\'t say why.').trim().slice(-600))
  return String(said.stdout ?? '')
}

/** Pack what stands in the folder now, also what isn't committed yet. Nothing in the folder changes. */
export async function packProject(workspace: Workspace, project: string, id: string, signal?: AbortSignal): Promise<Packed> {
  const said = await inProject(workspace, project, `${GIT}${AS_HER}
top=$(g rev-parse --show-toplevel 2> /dev/null) || { echo 'This folder is no Git project yet. Start one there with git init, and try again.' >&2; exit 3; }
[ "$top" = "$(pwd -P)" ] || { echo "The project begins at $top. Name that folder." >&2; exit 3; }
${inHere(workspace.root, project)}dir=$(g rev-parse --absolute-git-dir)
export GIT_INDEX_FILE="$dir/nyx-${id}"
trap 'rm -f "$GIT_INDEX_FILE" "$GIT_INDEX_FILE.lock"' EXIT
rm -f "$GIT_INDEX_FILE"
head=$(g rev-parse -q --verify HEAD || true)
if [ -n "$head" ]; then g read-tree "$head"; else g read-tree --empty; fi
g add -A -- . ${notHers}
g ls-files -c -o -z --exclude-standard -- ${examples} | g update-index -z --add --remove --stdin
# Who told Git not to look at a file has something in it that nobody else should see. The one from the last commit goes.
if [ -f "$dir/index" ]; then (export GIT_INDEX_FILE="$dir/index"; g ls-files -s -v -z) | sed -z -n 's/^[a-zS] //p' | g update-index -z --index-info; fi
base=$(g commit-tree "$(g write-tree)" \${head:+-p "$head"} -m 'As it stood before a coding agent worked on it')
g ls-files -z -- ${hers} | g update-index -z --force-remove --stdin
# Who works with it needn't know the owner's name.
given=$(GIT_AUTHOR_NAME=Nyx GIT_AUTHOR_EMAIL=nyx@localhost GIT_COMMITTER_NAME=Nyx GIT_COMMITTER_EMAIL=nyx@localhost g commit-tree "$(g write-tree)" -m 'The project as it stands')
old=$(($(date +%s) - ${KEPT_DAYS * 86_400}))
g for-each-ref --format='%(refname) %(committerdate:unix)' refs/nyx/ | while read -r ref at; do [ "\${at:-0}" -ge "$old" ] || g update-ref -d "$ref"; done
g update-ref "refs/nyx/${id}/base" "$base"
g update-ref "refs/nyx/${id}/given" "$given"
mkdir -p ${quoted(workspace.root)}/${ON_THE_WAY}
g bundle create -q ${quoted(workspace.root)}/${ON_THE_WAY}/${id}.there "refs/nyx/${id}/given"
[ "$(stat -c %s ${quoted(workspace.root)}/${ON_THE_WAY}/${id}.there)" -le ${MOST} ] || { rm -f ${quoted(workspace.root)}/${ON_THE_WAY}/${id}.there; echo 'It is more than ${MOST / 1_000_000} MB, which is too much to hand over. What is built or fetched belongs into .gitignore.' >&2; exit 3; }
echo "given $given"
`, signal)
  const given = /^given ([0-9a-f]{40,64})$/m.exec(said)?.[1]
  if (given === undefined) throw new Error('The workspace didn\'t say what it packed.')
  try {
    const { content } = await workspace.take(`${ON_THE_WAY}/${id}.there`, MOST)
    return { bundle: content, given }
  } finally {
    await inProject(workspace, '.', `rm -f -- ${ON_THE_WAY}/${id}.there`).catch(() => undefined)
  }
}

/** Whether her side still knows what the agent got. Without it, nothing can come back. */
export async function needParcel(workspace: Workspace, project: string, id: string, signal?: AbortSignal): Promise<void> {
  await inProject(workspace, project, `${GIT}${inHere(workspace.root, project)}g rev-parse -q --verify "refs/nyx/${id}/base" > /dev/null || { echo 'The project no longer knows what this job began with. Start a new one.' >&2; exit 3; }`, signal)
}

/**
 * Put the agent's work on a branch of its own. A branch that somebody went on with stays as it is, and the work goes on
 * another one. Undefined when the agent changed nothing.
 */
export async function landWork(workspace: Workspace, project: string, id: string, agent: string, bundle: Buffer): Promise<{ readonly branch: string, readonly commit: string, readonly changed: string, readonly left: string } | undefined> {
  const path = await workspace.save(ON_THE_WAY, `${id}.back`, bundle)
  try {
    const said = await inProject(workspace, project, `${GIT}${AS_HER}${inHere(workspace.root, project)}
export GIT_INDEX_FILE="$(g rev-parse --absolute-git-dir)/nyx-${id}"
trap 'rm -f "$GIT_INDEX_FILE" "$GIT_INDEX_FILE.lock" "$GIT_INDEX_FILE.kept" "$GIT_INDEX_FILE.left"; g update-ref -d "refs/nyx/${id}/back" 2> /dev/null || true' EXIT
g -c transfer.fsckObjects=true fetch -q --no-tags --no-recurse-submodules --no-write-fetch-head ${quoted(`${workspace.root}/${path}`)} "+refs/nyx/result:refs/nyx/${id}/back"
rm -f "$GIT_INDEX_FILE"
g read-tree "refs/nyx/${id}/base"
g ls-files -s -z -- ${hers} > "$GIT_INDEX_FILE.kept"
g read-tree "refs/nyx/${id}/back"
# A merge replaces a file that Git ignores without a word. So what would do that stays out, and so does any new file for keys.
g ls-files -z -- ${hers} > "$GIT_INDEX_FILE.left"
g diff-tree -r -z --name-only --no-renames --diff-filter=A "refs/nyx/${id}/base" "refs/nyx/${id}/back" | { g check-ignore --no-index -z --stdin || [ $? = 1 ]; } | while IFS= read -r -d '' name; do if [ -e "$name" ] || [ -L "$name" ]; then printf '%s\\0' "$name"; fi; done >> "$GIT_INDEX_FILE.left"
g update-index -z --force-remove --stdin < "$GIT_INDEX_FILE.left"
g update-index -z --index-info < "$GIT_INDEX_FILE.kept"
sed -z 's/^[^\\t]*\\t//' "$GIT_INDEX_FILE.kept" | sort -z > "$GIT_INDEX_FILE.lock"
sort -zu "$GIT_INDEX_FILE.left" | comm -z -23 - "$GIT_INDEX_FILE.lock" | sed -z -n '1,20p' | tr '\\n\\0' '  ' | sed 's/^/nyx left /;s/$/\\n/'
rm -f "$GIT_INDEX_FILE.lock"
tree=$(g write-tree)
if [ "$tree" = "$(g rev-parse "refs/nyx/${id}/base^{tree}")" ]; then echo 'nyx nothing'; exit 0; fi
work=$(g commit-tree "$tree" -p "refs/nyx/${id}/base" -m ${quoted(`Work of ${agent} (${id})`)})
# With a branch called "agent" there can't be any "agent/...".
name=agent/${id}
if g show-ref -q --verify refs/heads/agent; then name=agent-${id}; fi
branch=$name
before=$(g rev-parse -q --verify "refs/nyx/${id}/landed" || true)
n=1
while at=$(g rev-parse -q --verify "refs/heads/$branch") && { [ "$at" != "$before" ] || g worktree list --porcelain | grep -xF "branch refs/heads/$branch" > /dev/null; }; do n=$((n + 1)); branch=$name-$n; done
g update-ref "refs/heads/$branch" "$work" "$at"
g update-ref "refs/nyx/${id}/landed" "$work"
echo "nyx landed $branch $work"
g diff --stat=100 --no-ext-diff --no-textconv "refs/nyx/${id}/base" "$work" | tail -n 60
`)
    if (/^nyx nothing$/m.test(said)) return undefined
    const [whole = '', branch = '', commit = ''] = /^nyx landed (\S+) ([a-f0-9]{40,64})\n?/m.exec(said) ?? []
    if (branch === '') throw new Error('The workspace didn\'t say on which branch it is.')
    return { branch, commit, changed: said.slice(said.indexOf(whole) + whole.length).trimEnd().slice(0, 6000), left: /^nyx left (.*)$/m.exec(said)?.[1]?.trim().slice(0, 1000) ?? '' }
  } finally {
    await inProject(workspace, '.', `rm -f -- ${quoted(path)}`).catch(() => undefined)
  }
}

/**
 * Show only a stored job commit against its parent. Never use the current working tree or a branch
 * chosen by the HTTP caller. No hook, pager, external diff driver or text converter runs here.
 */
export async function previewChanges(workspace: Workspace, project: string, commit: string): Promise<{ text: string, truncated: boolean }> {
  if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(commit) || !workspace.isSeparate()) throw new Error('This change preview is unavailable.')
  const output = await inProject(workspace, project, `${GIT}${inHere(workspace.root, project)}
g --no-pager diff --no-color --no-ext-diff --no-textconv --no-renames "${commit}^" "${commit}" -- | { head -c 24001; cat > /dev/null; }
echo
echo 'nyx end of changes'
`)
  const end = '\nnyx end of changes'
  const complete = output.trimEnd().endsWith(end)
  const text = complete ? output.slice(0, output.lastIndexOf(end)) : output
  return { text: text.slice(0, 24000), truncated: !complete || Buffer.byteLength(text) > 24000 }
}

/** The agent's side: a folder for each job. Those of old jobs go. */
const UNPACK = `${GIT}cd "$HOME"
mkdir -p work
find work -mindepth 1 -maxdepth 1 -mtime +${KEPT_DAYS} -exec rm -rf {} +
rm -rf "work/$1"
head -c "$2" > "work/$1.there"
g init -q --object-format="$3" "work/$1"
g -C "work/$1" fetch -q --no-tags "$HOME/work/$1.there" "refs/nyx/$1/given"
rm -f "work/$1.there"
g -C "work/$1" checkout -q -B work FETCH_HEAD
g -C "work/$1" config user.name Agent
g -C "work/$1" config user.email agent@localhost
cd "work/$1"
pwd -P
`
const PACK_UP = `${GIT}cd "$HOME/work/$1"
export GIT_AUTHOR_NAME=Agent GIT_AUTHOR_EMAIL=agent@localhost GIT_COMMITTER_NAME=Agent GIT_COMMITTER_EMAIL=agent@localhost
export GIT_INDEX_FILE="$(g rev-parse --absolute-git-dir)/nyx-index"
rm -f "$GIT_INDEX_FILE"
g read-tree "$2"
g add -A
g update-ref refs/nyx/result "$(g commit-tree "$(g write-tree)" -p "$2" -m 'The work')"
g bundle create -q - refs/nyx/result "^$2"
`

/** Run a small script as the agent's user, and read what it says. */
async function there(start: (program: ProgramCall) => Promise<ProgramLine>, script: string, args: readonly string[], input: Buffer | undefined, most: number, signal?: AbortSignal): Promise<Buffer> {
  const program = await start({ command: 'bash', args: ['-c', script, 'parcel', ...args], env: {} })
  const stop = (): void => { program.kill() }
  signal?.addEventListener('abort', stop, { once: true })
  if (signal?.aborted === true) stop()
  const timer = setTimeout(stop, 120_000)
  const parts: Buffer[] = []
  let size = 0
  let why = ''
  program.stdin.on('error', () => undefined)
  program.stderr.on('data', (chunk: Buffer) => { why = (why + chunk.toString()).slice(-600) })
  program.stdout.on('data', (chunk: Buffer) => { size += chunk.length; if (size > most) { why = 'It is more than fits in one parcel. What is built or fetched belongs into .gitignore.'; stop(); return } parts.push(chunk) })
  if (input !== undefined) program.stdin.write(input)
  const { code, problem } = await program.ended
  clearTimeout(timer)
  signal?.removeEventListener('abort', stop)
  if (signal?.aborted === true) throw new Error('It was stopped.')
  if (size > most || code !== 0) throw new Error((why.trim() || problem) ?? `It ended with ${code}.`)
  return Buffer.concat(parts)
}

/** @returns the folder, as the agent sees it */
export async function unpackThere(start: (program: ProgramCall) => Promise<ProgramLine>, id: string, { bundle, given }: Packed, signal?: AbortSignal): Promise<string> {
  const folder = (await there(start, UNPACK, [id, String(bundle.length), given.length === 64 ? 'sha256' : 'sha1'], bundle, 10_000, signal)).toString().trim()
  if (!folder.startsWith('/') || folder.includes('\n')) throw new Error('The agent\'s place didn\'t say where the project is.')
  return folder
}
export const packUpThere = (start: (program: ProgramCall) => Promise<ProgramLine>, id: string, given: string): Promise<Buffer> => there(start, PACK_UP, [id, given], undefined, MOST)

/** The folder of an earlier job, or nothing when it is gone. */
export const folderThere = async (start: (program: ProgramCall) => Promise<ProgramLine>, id: string, signal?: AbortSignal): Promise<string | undefined> => {
  const said = await there(start, 'cd "$HOME/work/$1" && touch . && pwd -P', [id], undefined, 10_000, signal).catch(() => undefined)
  return said?.toString().trim()
}
