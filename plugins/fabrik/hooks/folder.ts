// Whether the session's folder is a fabrik agent folder: its .claude/settings.json names fabrik's assistant as its agent.
// The fabrik plugin is installed at user scope, so it loads in every folder on the computer, and the Dashboard button and
// fabrik's look are drawn only in such a folder. Each hook reads the settings file with $.fs.read itself: Claude Code's
// validator refuses $ passed to a function in another file.
const AGENT = 'fabrik:assistant'

/** The settings file of the session's folder, cwd. */
export function settingsPath(cwd: string): string {
  return `${cwd.replace(/\/$/, '')}/.claude/settings.json`
}

/** True when the settings file's text names fabrik's assistant. Text that is not JSON gives false. */
export function namesFabrikAgent(text: unknown): boolean {
  try {
    return JSON.parse(String(text))?.agent === AGENT
  } catch {
    return false
  }
}

/** The folder's actor file, as cli/lib/actor-file.mjs writes it. Its `brand` gives the look. */
export function actorPath(cwd: string): string {
  return `${cwd.replace(/\/$/, '')}/.fabrik-actor.json`
}

/** The brand the actor file's text holds: `beagle` when it says so, and `fabrik` for anything else, a missing file,
 * text that is not JSON and a file with no brand included. */
export function brandOf(text: unknown): 'fabrik' | 'beagle' {
  try {
    return JSON.parse(String(text))?.brand === 'beagle' ? 'beagle' : 'fabrik'
  } catch {
    return 'fabrik'
  }
}

/** The product's name a person reads for a brand: Beagle or fabrik. */
export const productOf = (brand: string): string => (brand === 'beagle' ? 'Beagle' : 'fabrik')

/** The lock file fabrik work holds in the agent folder while it runs device jobs, as cli/work.mjs writes it. */
export function workLockPath(cwd: string): string {
  return `${cwd.replace(/\/$/, '')}/.fabrik-work.json`
}

/** How long a lock may be held before it counts as left by a run that ended: work.mjs's 5 minutes, and 5 more. */
const STALE_MS = 10 * 60 * 1000

/** The file the work pane's Stop button writes, which fabrik work looks for before each job, as cli/work.mjs reads it. */
export function workStopPath(cwd: string): string {
  return `${cwd.replace(/\/$/, '')}/.fabrik-work.stop`
}

const count = (v: unknown): number => (Number.isInteger(v) && (v as number) > 0 ? (v as number) : 0)

/** The job fabrik work holds, as the pane draws it. It has its kind, its file's path or subject, and the step it is on.
 * It also has the parts made so far, or null, and the seconds it has run. */
export type WorkJob = { kind: string; name: string; stage: string; made: number | null; seconds: number; calls?: number }
/** A job fabrik work ended: its kind, its name, whether it was done, the parts it made, or null, and its seconds. */
export type WorkEnded = { kind: string; name: string; ok: boolean; made: number | null; seconds: number }

const text = (v: unknown, max: number): string => (typeof v === 'string' ? v.slice(0, max) : '')
const madeOf = (v: unknown): number | null => (Number.isInteger(v) && (v as number) >= 0 ? (v as number) : null)

/** What fabrik work is doing, from the lock file's text at time now: { jobs, kinds, done, failed, started, startedAt,
 * current, recent }. startedAt is the local time the run wrote, such as 7:35 pm, as a hook knows no time zone. It
 * gives null when no run holds the lock or the run helps with no job. */
export function workStatus(
  text_: unknown,
  now: number,
): {
  jobs: number
  kinds: Record<string, number>
  done: number
  failed: number
  started: number
  startedAt: string
  current: WorkJob | null
  recent: WorkEnded[]
} | null {
  try {
    const lock = JSON.parse(String(text_))
    const jobs = count(lock?.jobs)
    if (typeof lock?.started !== 'number' || now - lock.started > STALE_MS || jobs < 1) {
      return null
    }
    const kinds: Record<string, number> = {}
    for (const [kind, n] of Object.entries(lock.kinds ?? {})) {
      if (count(n) > 0) {
        kinds[kind] = count(n)
      }
    }

    const startedAt = text(lock.started_at, 20)
    const c = lock.current
    const current: WorkJob | null =
      c && typeof c === 'object' && typeof c.kind === 'string'
        ? {
            kind: text(c.kind, 40),
            name: text(c.name, 300),
            stage: text(c.stage, 20) || 'start',
            made: madeOf(c.made),
            seconds: typeof c.since === 'number' ? Math.max(0, Math.round((now - c.since) / 1000)) : 0,
            // How many calls of Claude Code read the job's parts side by side, for a connections job.
            ...(madeOf(c.calls) ? { calls: madeOf(c.calls) as number } : {}),
          }
        : null
    const recent: WorkEnded[] = (Array.isArray(lock.recent) ? lock.recent : [])
      .filter((r: unknown) => r && typeof r === 'object' && typeof (r as { kind?: unknown }).kind === 'string')
      .slice(0, 6)
      .map((r: Record<string, unknown>) => ({
        kind: text(r.kind, 40),
        name: text(r.name, 300),
        ok: r.ok === true,
        made: madeOf(r.made),
        seconds: count(r.seconds),
      }))

    return { jobs, kinds, done: count(lock.done), failed: count(lock.failed), started: lock.started, startedAt, current, recent }
  } catch {
    return null
  }
}

const plural = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`

/** The dashboard row's line for n jobs, with the product's name. */
export const workingLine = (n: number, product = 'fabrik'): string => `${product} doing ${plural(n, 'job', 'jobs')}`

/** What each kind of device job does, in the person's words, as the work pane lists them. */
const KIND_LABELS: Record<string, string> = {
  extract: 'Reading files',
  embed: 'Getting files ready for search',
  profile: "Studying a connected system's data",
  match: 'Matching records across your systems',
  drift: 'Checking connected systems for changes',
  connections: 'Reading connections',
}

/** The work pane's line for a kind of job; a kind it doesn't know is named as fabrik names it. */
export const kindLabel = (kind: string): string => KIND_LABELS[kind] ?? `Other jobs (${kind})`

/** A file's path split into its name and the folder it is in, as the pane shows them. */
export function splitPath(path: string): { name: string; folder: string } {
  const at = path.lastIndexOf('/')

  return at < 0 ? { name: path, folder: '' } : { name: path.slice(at + 1), folder: path.slice(0, at) }
}

/** The steps of each kind of job the pane draws, in order: [stage, the step's name]. */
export const KIND_STEPS: Record<string, [string, string][]> = {
  extract: [
    ['download', 'Download'],
    ['read', 'Read its text'],
    ['save', 'Split into parts'],
  ],
  embed: [
    ['model', 'Load the model'],
    ['vectors', 'Make vectors'],
    ['search', 'Ready for search'],
  ],
  connections: [
    ['check', 'Check Claude Code'],
    ['connections', 'Read connections'],
  ],
}

/** Which of a kind's steps the job is on, from its stage: an index into KIND_STEPS[kind], or -1 for a kind with none.
 * A job that has not said its stage yet is on the first, so the drawing never moves back. */
export function stepIndex(kind: string, stage: string): number {
  const steps = KIND_STEPS[kind]
  if (!steps) {
    return -1
  }
  const at = steps.findIndex(([s]) => s === stage)

  return at < 0 ? 0 : at
}

/** What the job is doing now, in the person's words. */
export function stepLine(job: WorkJob): string {
  const parts = (n: number) => plural(n, 'part', 'parts')
  switch (`${job.kind}:${job.stage}`) {
    case 'extract:download':
      return 'Downloading it from your storage'
    case 'extract:read':
      return 'Reading its text on this computer'
    case 'extract:save':
      return job.made !== null ? `Saving its text as ${parts(job.made)}` : 'Saving its text'
    case 'embed:model':
      return 'Loading the search model'
    case 'embed:vectors':
      return job.made !== null ? `Making vectors: ${parts(job.made)} done` : 'Making vectors'
    case 'connections:check':
      return 'Checking that Claude Code is signed in'
    case 'connections:connections': {
      const side = job.calls && job.calls > 1 ? `, ${job.calls} calls at once` : ''
      return job.made !== null ? `Reading connections${side}: ${parts(job.made)} read` : `Reading connections${side}`
    }
    default:
      return job.kind === 'embed' ? 'Making vectors' : job.kind === 'connections' ? 'Reading connections' : 'Working on it'
  }
}

/** Seconds as the pane says them: 42 s, 3 min 5 s. */
export function duration(seconds: number): string {
  return seconds < 60 ? `${seconds} s` : `${Math.floor(seconds / 60)} min ${seconds % 60} s`
}

/** The fabrik command's file, from the fabrik plugin's own folder, CLAUDE_PLUGIN_ROOT. null when the folder is not given. */
export function fabrikCli(root: string): string | null {
  return root ? `${root.replace(/\/$/, '')}/cli/fabrik.mjs` : null
}

/** One kind of fabrik's own work as the pane draws it, from fabrik_work_status: its words, what waits, whether the
 * count stopped at its cap, how many were done in the last hour, and who does it now. */
export type ProjectLine = { kind: string; label: string; unit: string; waiting: number; atLeast: boolean; done: number; now: string[] }

/** fabrik_work_status's answer, as the fabrik command prints it, as the pane's lines: each kind that waits or was done
 * in the last hour. null when the answer is not fabrik_work_status's. */
export function projectWork(stdout: unknown): ProjectLine[] | null {
  try {
    const work = JSON.parse(String(stdout))?.work
    if (!Array.isArray(work)) {
      return null
    }

    return work
      .filter(w => w && typeof w === 'object' && typeof w.kind === 'string')
      .map(w => ({
        kind: text(w.kind, 40),
        label: text(w.label, 60) || text(w.kind, 40),
        unit: text(w.unit, 20),
        waiting: count(w.waiting),
        atLeast: w.at_least === true,
        done: count(w.done_last_hour),
        now: (Array.isArray(w.now) ? w.now : []).filter((d: unknown) => typeof d === 'string').slice(0, 4),
      }))
      .filter(l => l.waiting > 0 || l.done > 0)
  } catch {
    return null
  }
}

/** Who does a kind of work, in the person's words, as fabrik_work_status names them. */
const DOERS: Record<string, string> = {
  you: 'your computer',
  other: "another person's computer",
  database: 'your {product} project',
  session: 'a Claude Code session',
}

/** How many of one kind of fabrik's own work wait, as the pane's row gives it. */
export function projectWaiting(l: ProjectLine): string {
  return `${l.waiting.toLocaleString('en-GB')}${l.atLeast ? '+' : ''}`
}

/** The pane's line under a kind's row: how many were done in the last hour, and who does it, with the product's name. */
export function projectDetail(l: ProjectLine, product = 'fabrik'): string {
  const by = l.now.map(d => DOERS[d]?.replace('{product}', product)).filter(Boolean)
  const unit = l.done === 1 ? l.unit.replace(/s$/, '') : l.unit

  return `${l.done.toLocaleString('en-GB')} ${unit} done in the last hour${by.length ? ` · by ${by.join(' and ')}` : ''}`
}
