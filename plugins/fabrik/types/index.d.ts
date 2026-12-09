// The values fabrik's hooks module keeps in the session's state. The first is what fabrik work is doing on this
// computer, read from its lock file, which the dashboard row and the work pane draw from. The second is the work
// fabrik's own project does, which the work pane reads from fabrik_work_status. The third is the folder's brand.

/** A run of fabrik work as its lock file names it: the jobs it is helping with, those waiting of each kind, those done
 * and failed so far, and when it started, in milliseconds since 1970 and as the local time the run wrote, such as 7:35 pm. null while no run holds the lock. */
export type WorkStatus = {
  jobs: number
  kinds: Record<string, number>
  done: number
  failed: number
  started: number
  startedAt: string
  current: { kind: string; name: string; stage: string; made: number | null; seconds: number } | null
  recent: { kind: string; name: string; ok: boolean; made: number | null; seconds: number }[]
} | null

/** The work fabrik's own project does, from fabrik_work_status, read once a minute while the work pane is open: each
 * kind that waits or was done in the last hour, when the last good read was, in milliseconds since 1970, and whether the
 * latest read failed. null until the pane's first read. */
export type ProjectWork = {
  lines: { kind: string; label: string; unit: string; waiting: number; atLeast: boolean; done: number; now: string[] }[]
  at: number
  failed: boolean
} | null

/** The folder's brand, from its actor file: `beagle` for Beagle's look and name, and `fabrik` otherwise. */
export type Brand = 'fabrik' | 'beagle'

declare module 'claude-code' {
  interface PluginState {
    fabrik: { work: WorkStatus; project: ProjectWork; brand: Brand }
  }
}
