import { atom, read, update } from 'claude-code'
import type { Register } from 'claude-code'

import type { Brand, ProjectWork, WorkStatus } from '../types'
import {
  actorPath,
  brandOf,
  duration,
  fabrikCli,
  KIND_STEPS,
  kindLabel,
  namesFabrikAgent,
  projectDetail,
  projectWaiting,
  projectWork,
  productOf,
  settingsPath,
  splitPath,
  stepIndex,
  stepLine,
  workingLine,
  workLockPath,
  workStatus,
  workStopPath,
} from './folder.ts'
import { accentFor, busySvg, restSvg, stepsSvg } from './work-art.ts'
import { iconFor } from './icon.ts'
import { makeColors } from './make-colors.js'
import { definitionFor, HELP_TEXT, HOME_TEXT } from './look.mjs'

// fabrik's look and its row above the prompt, drawn only in a folder whose .claude/settings.json names fabrik:assistant.
// The folder's actor file names its brand, fabrik or Beagle. The brand gives the look, the icon and the product's
// name in the row and the pane. A file with no brand, or no file, is fabrik. The hook reads the brand at the session's
// start and then each second. A sign-in or whoami that changes it shows without a new session.
// The row starts with fabrik's icon, then the Dashboard button, which sends "What is outstanding?" as the person and
// draws the home card, and the Help button, which sends "Help" as the person and draws the help card: what the person can
// do with fabrik, each a tile that sends its request. While fabrik work runs device jobs on this computer, the row ends with
// "fabrik doing N jobs", read from the lock file it holds in the folder every second. A press on that line opens the
// work pane. It shows the file fabrik is working on and the step it is on, drawn moving on the desktop app. It shows
// how far the run has gone, what waits of each kind and the files it finished last. Its Stop button asks the run to
// hand its job back and end. Under this computer's jobs it shows "In your fabrik project": each kind of fabrik's own work
// still waiting in the scopes the person reads, as fabrik_work_status gives it, with how many were done in the last hour
// and who does it. The pane runs the plugin's fabrik command in the folder, with its saved sign-in, when it opens and
// once a minute while it is open. A read that fails keeps the last good one and says how long ago it was.
const LOOK_EVERY_MS = 1000
const PROJECT_EVERY_MS = 60_000
const PROJECT_TIMEOUT_MS = 30_000
const PANE = 'fabrik-work'
/** The work pane's title, with the product's name. */
const paneTitle = (product: string): string => `${product} at work`
const work = atom({ plugin: 'fabrik', key: 'work' } as const, null as WorkStatus)
const same = (a: WorkStatus, b: WorkStatus): boolean => JSON.stringify(a) === JSON.stringify(b)
const project = atom({ plugin: 'fabrik', key: 'project' } as const, null as ProjectWork)
const brandAtom = atom({ plugin: 'fabrik', key: 'brand' } as const, 'fabrik' as Brand)

/** Reads fabrik_work_status as the folder's person, with the plugin's fabrik command, and keeps it. A read that fails
 * keeps the last good lines, marked failed. */
async function readProject($: any, cwd: string): Promise<void> {
  let lines: ReturnType<typeof projectWork> = null
  try {
    const env: Record<string, string> = await $.process.hookEnv()
    const cli = fabrikCli(env.CLAUDE_PLUGIN_ROOT ?? '')
    if (cli) {
      const ran = await $.process.run(['node', cli, 'fabrik_work_status'], { cwd, timeoutMs: PROJECT_TIMEOUT_MS })
      lines = ran.exitCode === 0 ? projectWork(ran.stdout) : null
    }
  } catch {}
  const at = await $.clock.now()
  await update($, project, (old: ProjectWork) => (lines ? { lines, at, failed: false } : { lines: old?.lines ?? [], at: old?.at ?? 0, failed: true }))
}

/** How long ago a time was, in minutes, as the pane says it. */
const ago = (then: number, now: number): string => {
  const minutes = Math.max(0, Math.round((now - then) / 60_000))

  return minutes < 1 ? 'just now' : `${minutes} ${minutes === 1 ? 'minute' : 'minutes'} ago`
}

export const register: Register = on => {
  let shown = false
  let cwd = ''

  on('session.start', async ($, e, next) => {
    cwd = e.cwd
    try {
      shown = namesFabrikAgent(await $.fs.read(settingsPath(e.cwd)))
    } catch {
      shown = false
    }
    if (!shown) {
      return next(e)
    }
    const lock = workLockPath(e.cwd)
    const actor = actorPath(e.cwd)
    /** Reads the actor file's brand, keeps it when it changed, and gives whether it did. */
    const readBrand = async (): Promise<boolean> => {
      let text: unknown = ''
      try {
        text = await $.fs.read(actor)
      } catch {}
      const brand = brandOf(text)
      if (brand === (await read($, brandAtom))) {
        return false
      }
      await update($, brandAtom, () => brand)

      return true
    }
    /** Sets the brand's look. A host that draws no theme, such as `claude plugin test`, has no $.theme. */
    const setLook = async (): Promise<void> => {
      try {
        const { theme } = makeColors(definitionFor(await read($, brandAtom)))
        const set = await $.theme.set({ colors: theme })
        if (!set.isDrawn && (await $.session.surfaces()).some(s => s === 'desktop' || s === 'mobile')) {
          $.ui.status(set.reason)
        }
      } catch {}
    }
    await readBrand()
    $.clock.every(LOOK_EVERY_MS, async () => {
      if (await readBrand()) {
        await setLook()
      }
      let text: unknown = ''
      try {
        text = await $.fs.read(lock)
      } catch {}
      const status = workStatus(text, await $.clock.now())
      if (!same(status, await read($, work))) {
        await update($, work, () => status)
      }
    })
    // fabrik's own work, once a minute while the work pane is open.
    $.clock.every(PROJECT_EVERY_MS, async () => {
      if ((await $.ui.panes()).some(p => p.id === PANE)) {
        await readProject($, cwd)
      }
    })
    await setLook()

    return next(e)
  })

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    if (!shown || e.props.hasSurvey) {
      return next(e)
    }
    const { Box, Button } = $.ui.resolve(e)
    const status = await read($, work)
    const brand = await read($, brandAtom)
    const product = productOf(brand)
    const icon = iconFor(brand)
    const mark =
      e.surface === 'terminal'
        ? $.ui.resolve(e).Image({ key: 'icon', source: { png: icon.png }, columns: 2, rows: 1, alt: ' ' })
        : $.ui.resolve(e).Svg({ source: icon.svg, alt: product, width: 18, height: 18 })

    return (
      <Box flexDirection="row" alignItems="center" gap="sm">
        {mark}
        <Button key="dashboard" label="Dashboard" onPress={() => void $.prompt.submit({ text: HOME_TEXT, asUser: true })} />
        <Button key="help" label="Help" onPress={() => void $.prompt.submit({ text: HELP_TEXT, asUser: true })} />
        {status ? (
          <Button
            key="work"
            label={workingLine(status.jobs, product)}
            onPress={() => {
              void readProject($, cwd)
              void $.ui.open({ id: PANE, title: paneTitle(product) })
            }}
          />
        ) : null}
      </Box>
    )
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const { Box, Button, Text, Progress } = $.ui.resolve(e)
    const status = await read($, work)
    const brand = await read($, brandAtom)
    const product = productOf(brand)
    const accent = accentFor(brand)
    const drawn = e.surface !== 'terminal'
    const Svg = drawn ? ($.ui.resolve(e) as { Svg?: typeof Box }).Svg : undefined
    const width = Math.max(30, Math.min(60, e.props.bodyColumns - 2))
    const tick = (ok: boolean) => (ok ? <Text color="success">✓</Text> : <Text color="error">✗</Text>)
    // A row with its label, a dotted leader and its value, as WAITING draws them.
    const leader = (key: string, label: string, value: string) => (
      <Text key={key}>
        {label} <Text dimColor>{'.'.repeat(Math.max(2, width - label.length - value.length - 2))}</Text> {value}
      </Text>
    )
    // fabrik's own work, under this computer's jobs: each kind a row, with what was done and who does it under it.
    const owned = await read($, project)
    const now_ = await $.clock.now()
    const inProject = owned ? (
      <Box key="project" flexDirection="column" gap="xs" borderStyle="round" borderColor="subtle" paddingX="md" paddingY="sm">
        <Text dimColor size="footnote">
          {`IN YOUR ${product.toUpperCase()} PROJECT`}
        </Text>
        {owned.lines.length ? (
          owned.lines.map(l => (
            <Box key={`p-${l.kind}`} flexDirection="column">
              <Progress
                label={l.label}
                value={l.done}
                max={l.done + l.waiting}
                valueText={`${projectWaiting(l)} waiting`}
                color={l.waiting === 0 ? 'success' : 'claude'}
              />
              <Text dimColor size="footnote">
                {projectDetail(l, product)}
              </Text>
            </Box>
          ))
        ) : owned.failed ? null : (
          <Text>
            <Text color="success">✓</Text> Nothing waits.
          </Text>
        )}
        {owned.failed ? (
          <Text dimColor>
            {owned.at ? `It couldn't be read just now. The last good read was ${ago(owned.at, now_)}.` : "It couldn't be read yet."}
          </Text>
        ) : null}
      </Box>
    ) : null

    // With nothing to do here, the pane keeps the busy pane's shape. A card shows this computer at rest, and the work in
    // the person's fabrik project follows it.
    if (!status) {
      return (
        <Box flexDirection="column" gap="sm" paddingY="sm">
          <Text>{`${product} is keeping your knowledge base up to date.`}</Text>
          <Box key="rest" flexDirection="column" gap="xs" borderStyle="round" borderColor="success" paddingX="md" paddingY="sm">
            <Text dimColor size="footnote">
              THIS COMPUTER  ·  ALL DONE
            </Text>
            <Text bold>{`${product} has nothing to do on this computer right now.`}</Text>
            {Svg ? (
              <Svg source={restSvg()} alt="Up to date" />
            ) : (
              <Text color="success">✓ Up to date</Text>
            )}
            <Text dimColor>It picks up its jobs again after your next message.</Text>
          </Box>
          {inProject}
          <Text dimColor>It only works in scopes you can change, and pauses while this computer runs on its battery.</Text>
        </Box>
      )
    }
    const job = status.current
    const steps = job ? (KIND_STEPS[job.kind] ?? []) : []
    const at = job ? stepIndex(job.kind, job.stage) : -1
    const total = status.done + status.failed + status.jobs
    const kinds = Object.entries(status.kinds).sort((a, b) => b[1] - a[1])

    // The job fabrik holds: its file and the step it is on. The desktop app draws the steps moving, and the terminal
    // writes them as a line of words. A bar runs while the step has no known end.
    const now = job ? (
      <Box key="now" flexDirection="column" gap="xs" borderStyle="round" borderColor="claude" paddingX="md" paddingY="sm">
        <Text dimColor size="footnote">
          {`${kindLabel(job.kind).toUpperCase()}  ·  ${duration(job.seconds)}`}
        </Text>
        {job.name ? (
          <Box flexDirection="row" gap="xs">
            <Text bold wrap="truncate-middle">
              {splitPath(job.name).name}
            </Text>
            {splitPath(job.name).folder ? (
              <Text dimColor wrap="truncate-start">
                {`in ${splitPath(job.name).folder}`}
              </Text>
            ) : null}
          </Box>
        ) : null}
        {/* With no width given, the drawing takes its own 420 pixels, or the pane's width where the pane is narrower. */}
        {Svg && steps.length ? (
          <Svg source={stepsSvg(steps.map(([, l]) => l), at, undefined, accent)} alt={`Step ${at + 1} of ${steps.length}: ${steps[at]?.[1] ?? ''}`} />
        ) : Svg ? (
          <Svg source={busySvg(accent)} alt="Working" width={40} height={16} />
        ) : steps.length ? (
          <Text>
            {steps.map(([, l], i) => (
              <Text key={`s${i}`} color={i < at ? 'success' : i === at ? 'claude' : undefined} dimColor={i > at} bold={i === at}>
                {`${i < at ? '✓' : i === at ? '●' : '○'} ${l}${i < steps.length - 1 ? '  ─  ' : ''}`}
              </Text>
            ))}
          </Text>
        ) : null}
        <Text color="claude">{stepLine(job)}</Text>
        <Progress label="In progress" color="claude" />
      </Box>
    ) : null

    // Each kind of job that waits, and how many.
    const waitRow = ([kind, n]: [string, number]) => leader(`k-${kind}`, kindLabel(kind), String(n))

    // The files the run finished last, newest first.
    const ended = status.recent.map((r, i) => (
      <Box key={`r${i}`} flexDirection="row" gap="sm">
        {tick(r.ok)}
        <Text wrap="truncate-middle">{r.name ? splitPath(r.name).name : kindLabel(r.kind)}</Text>
        <Text dimColor>{[r.made !== null ? `${r.made} ${r.made === 1 ? 'part' : 'parts'}` : '', duration(r.seconds)].filter(Boolean).join(' · ')}</Text>
      </Box>
    ))

    return (
      <Box flexDirection="column" gap="sm" paddingY="sm">
        <Text>{`${product} is using this computer to keep your knowledge base up to date.`}</Text>
        {now}
        <Box flexDirection="column" gap="xs">
          <Progress
            label="Jobs in this run"
            value={status.done + status.failed}
            max={total}
            valueText={`${status.done + status.failed} of ${total}`}
            color="success"
          />
          <Text>
            {status.startedAt ? `Done since ${status.startedAt}: ` : 'Done so far: '}
            {status.done}
            {status.failed > 0 ? <Text color="error">{`   Failed: ${status.failed}`}</Text> : null}
            {`   Left: ${status.jobs}`}
          </Text>
        </Box>
        {kinds.length > 0 ? (
          <Box flexDirection="column">
            <Text dimColor size="footnote">
              WAITING
            </Text>
            {kinds.map(waitRow)}
          </Box>
        ) : null}
        {ended.length > 0 ? (
          <Box flexDirection="column">
            <Text dimColor size="footnote">
              FINISHED
            </Text>
            {ended}
          </Box>
        ) : null}
        {inProject}
        <Text dimColor>It only works in scopes you can change, and pauses while this computer runs on its battery.</Text>
        <Box flexDirection="row" paddingBottom="sm">
          <Button
            key="stop"
            label="Stop for now"
            onPress={async () => {
              await $.fs.write(workStopPath(cwd), '')
              $.ui.toast(`${product} will stop after the step it is on, and start again after your next message.`)
            }}
          />
        </Box>
      </Box>
    )
  })
}
