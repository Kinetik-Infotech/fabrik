// The values fabrik's hooks module keeps in the session's state: what fabrik work is doing on this computer, read from
// its lock file, which the dashboard row and the work pane draw from.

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

declare module 'claude-code' {
  interface PluginState {
    fabrik: { work: WorkStatus }
  }
}
