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

export type ProjectWork = {
  lines: { kind: string; label: string; unit: string; waiting: number; atLeast: boolean; done: number; now: string[] }[]
  at: number
  failed: boolean
} | null

export type Brand = 'fabrik' | 'beagle'

declare module 'claude-code' {
  interface PluginState {
    fabrik: { work: WorkStatus; project: ProjectWork; brand: Brand }
  }
}
