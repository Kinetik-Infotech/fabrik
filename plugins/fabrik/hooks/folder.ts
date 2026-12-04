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

/** What fabrik work is doing, from the lock file's text at time now: { jobs, kinds, done, failed, started, startedAt },
 * startedAt the local time the run wrote, such as 7:35 pm, as a hook knows no time zone; or null
 * when no run holds it or it helps with no job. */
export function workStatus(
  text: unknown,
  now: number,
): { jobs: number; kinds: Record<string, number>; done: number; failed: number; started: number; startedAt: string } | null {
  try {
    const lock = JSON.parse(String(text))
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

    const startedAt = typeof lock.started_at === 'string' ? lock.started_at.slice(0, 20) : ''

    return { jobs, kinds, done: count(lock.done), failed: count(lock.failed), started: lock.started, startedAt }
  } catch {
    return null
  }
}

const plural = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`

/** The dashboard row's line for n jobs. */
export const workingLine = (n: number): string => `fabrik doing ${plural(n, 'job', 'jobs')}`

/** What each kind of device job does, in the person's words, as the work pane lists them. */
const KIND_LABELS: Record<string, string> = {
  embed: 'Getting files ready for search',
  profile: "Studying a connected system's data",
  match: 'Matching records across your systems',
  drift: 'Checking connected systems for changes',
}

/** The work pane's line for a kind of job; a kind it doesn't know is named as fabrik names it. */
export const kindLabel = (kind: string): string => KIND_LABELS[kind] ?? `Other jobs (${kind})`
