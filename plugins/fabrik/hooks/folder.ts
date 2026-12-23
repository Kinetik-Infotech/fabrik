const AGENT = 'fabrik:assistant'

export function settingsPath(cwd: string): string {
  return `${cwd.replace(/\/$/, '')}/.claude/settings.json`
}

export function namesFabrikAgent(text: unknown): boolean {
  try {
    return JSON.parse(String(text))?.agent === AGENT
  } catch {
    return false
  }
}

export function actorPath(cwd: string): string {
  return `${cwd.replace(/\/$/, '')}/.fabrik-actor.json`
}

export function brandOf(text: unknown): 'fabrik' | 'beagle' {
  try {
    return JSON.parse(String(text))?.brand === 'beagle' ? 'beagle' : 'fabrik'
  } catch {
    return 'fabrik'
  }
}

export const productOf = (brand: string): string => (brand === 'beagle' ? 'Beagle' : 'fabrik')

export function workLockPath(cwd: string): string {
  return `${cwd.replace(/\/$/, '')}/.fabrik-work.json`
}

const STALE_MS = 10 * 60 * 1000

export function workStopPath(cwd: string): string {
  return `${cwd.replace(/\/$/, '')}/.fabrik-work.stop`
}

const count = (v: unknown): number => (Number.isInteger(v) && (v as number) > 0 ? (v as number) : 0)

export type WorkJob = { kind: string; name: string; stage: string; made: number | null; seconds: number; calls?: number }
export type WorkEnded = { kind: string; name: string; ok: boolean; made: number | null; seconds: number }

const text = (v: unknown, max: number): string => (typeof v === 'string' ? v.slice(0, max) : '')
const madeOf = (v: unknown): number | null => (Number.isInteger(v) && (v as number) >= 0 ? (v as number) : null)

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

export const workingLine = (n: number, product = 'fabrik'): string => `${product} doing ${plural(n, 'job', 'jobs')}`

const KIND_LABELS: Record<string, string> = {
  extract: 'Reading files',
  embed: 'Getting files ready for search',
  profile: "Studying a connected system's data",
  match: 'Matching records across your systems',
  drift: 'Checking connected systems for changes',
  connections: 'Reading connections',
}

export const kindLabel = (kind: string): string => KIND_LABELS[kind] ?? `Other jobs (${kind})`

export function splitPath(path: string): { name: string; folder: string } {
  const at = path.lastIndexOf('/')

  return at < 0 ? { name: path, folder: '' } : { name: path.slice(at + 1), folder: path.slice(0, at) }
}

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

export function stepIndex(kind: string, stage: string): number {
  const steps = KIND_STEPS[kind]
  if (!steps) {
    return -1
  }
  const at = steps.findIndex(([s]) => s === stage)

  return at < 0 ? 0 : at
}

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

export function duration(seconds: number): string {
  return seconds < 60 ? `${seconds} s` : `${Math.floor(seconds / 60)} min ${seconds % 60} s`
}

export function fabrikCli(root: string): string | null {
  return root ? `${root.replace(/\/$/, '')}/cli/fabrik.mjs` : null
}

export type ProjectLine = { kind: string; label: string; unit: string; waiting: number; atLeast: boolean; done: number; now: string[] }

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

const DOERS: Record<string, string> = {
  you: 'your computer',
  other: "another person's computer",
  database: 'your {product} project',
  session: 'a Claude Code session',
}

export function projectWaiting(l: ProjectLine): string {
  return `${l.waiting.toLocaleString('en-GB')}${l.atLeast ? '+' : ''}`
}

export function projectDetail(l: ProjectLine, product = 'fabrik'): string {
  const by = l.now.map(d => DOERS[d]?.replace('{product}', product)).filter(Boolean)
  const unit = l.done === 1 ? l.unit.replace(/s$/, '') : l.unit

  return `${l.done.toLocaleString('en-GB')} ${unit} done in the last hour${by.length ? ` · by ${by.join(' and ')}` : ''}`
}
