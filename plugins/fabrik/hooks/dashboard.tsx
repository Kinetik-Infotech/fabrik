import { atom, read, update } from 'claude-code'
import type { Register } from 'claude-code'

import type { WorkStatus } from '../types'
import {
  duration,
  KIND_STEPS,
  kindLabel,
  namesFabrikAgent,
  settingsPath,
  splitPath,
  stepIndex,
  stepLine,
  workingLine,
  workLockPath,
  workStatus,
  workStopPath,
} from './folder.ts'
import { busySvg, stepsSvg } from './work-art.ts'
import { FABRIK_ICON_PNG, FABRIK_ICON_SVG } from './icon.ts'
import { makeColors } from './make-colors.js'
import { definition, HELP_TEXT, HOME_TEXT } from './look.mjs'

const { theme } = makeColors(definition)

// fabrik's look and its row above the prompt, drawn only in a folder whose .claude/settings.json names fabrik:assistant.
// The row starts with fabrik's icon, then the Dashboard button, which sends "What is outstanding?" as the person and
// draws the home card, and the Help button, which sends "Help" as the person and draws the help card: what the person can
// do with fabrik, each a tile that sends its request. While fabrik work runs device jobs on this computer, the row ends with
// "fabrik doing N jobs", read from the lock file it holds in the folder every second. A press on that line opens the
// work pane. It shows the file fabrik is working on and the step it is on, drawn moving on the desktop app. It shows
// how far the run has gone, what waits of each kind and the files it finished last. Its Stop button asks the run to
// hand its job back and end.
const LOOK_EVERY_MS = 1000
const PANE = 'fabrik-work'
const PANE_TITLE = 'fabrik at work'
const work = atom({ plugin: 'fabrik', key: 'work' } as const, null as WorkStatus)
const same = (a: WorkStatus, b: WorkStatus): boolean => JSON.stringify(a) === JSON.stringify(b)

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
    $.clock.every(LOOK_EVERY_MS, async () => {
      let text: unknown = ''
      try {
        text = await $.fs.read(lock)
      } catch {}
      const status = workStatus(text, await $.clock.now())
      if (!same(status, await read($, work))) {
        await update($, work, () => status)
      }
    })
    // A host that draws no theme, such as `claude plugin test`, has no $.theme.
    try {
      const set = await $.theme.set({ colors: theme })
      if (!set.isDrawn && (await $.session.surfaces()).some(s => s === 'desktop' || s === 'mobile')) {
        $.ui.status(set.reason)
      }
    } catch {}

    return next(e)
  })

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    if (!shown || e.props.hasSurvey) {
      return next(e)
    }
    const { Box, Button } = $.ui.resolve(e)
    const status = await read($, work)
    const mark =
      e.surface === 'terminal'
        ? $.ui.resolve(e).Image({ key: 'icon', source: { png: FABRIK_ICON_PNG }, columns: 2, rows: 1, alt: ' ' })
        : $.ui.resolve(e).Svg({ source: FABRIK_ICON_SVG, alt: 'fabrik', width: 18, height: 18 })

    return (
      <Box flexDirection="row" alignItems="center" gap="sm">
        {mark}
        <Button key="dashboard" label="Dashboard" onPress={() => void $.prompt.submit({ text: HOME_TEXT, asUser: true })} />
        <Button key="help" label="Help" onPress={() => void $.prompt.submit({ text: HELP_TEXT, asUser: true })} />
        {status ? (
          <Button key="work" label={workingLine(status.jobs)} onPress={() => void $.ui.open({ id: PANE, title: PANE_TITLE })} />
        ) : null}
      </Box>
    )
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const { Box, Button, Text, Progress } = $.ui.resolve(e)
    const status = await read($, work)
    const drawn = e.surface !== 'terminal'
    const Svg = drawn ? ($.ui.resolve(e) as { Svg?: typeof Box }).Svg : undefined
    const width = Math.max(30, Math.min(60, e.props.bodyColumns - 2))
    const tick = (ok: boolean) => (ok ? <Text color="success">✓</Text> : <Text color="error">✗</Text>)

    if (!status) {
      return (
        <Box flexDirection="column" gap="xs" paddingY="sm">
          <Text>fabrik has nothing to do on this computer right now.</Text>
          <Text dimColor>It picks up its jobs again after your next message.</Text>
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
          <Svg source={stepsSvg(steps.map(([, l]) => l), at)} alt={`Step ${at + 1} of ${steps.length}: ${steps[at]?.[1] ?? ''}`} />
        ) : Svg ? (
          <Svg source={busySvg()} alt="Working" width={40} height={16} />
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
    const waitRow = ([kind, n]: [string, number]) => {
      const value = String(n)
      const label = kindLabel(kind)
      const dots = Math.max(2, width - label.length - value.length - 2)

      return (
        <Text key={`k-${kind}`}>
          {label} <Text dimColor>{'.'.repeat(dots)}</Text> {value}
        </Text>
      )
    }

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
        <Text>fabrik is using this computer to keep your knowledge base up to date.</Text>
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
        <Text dimColor>It only works in scopes you can change, and pauses while this computer runs on its battery.</Text>
        <Box flexDirection="row" paddingBottom="sm">
          <Button
            key="stop"
            label="Stop for now"
            onPress={async () => {
              await $.fs.write(workStopPath(cwd), '')
              $.ui.toast('fabrik will stop after the step it is on, and start again after your next message.')
            }}
          />
        </Box>
      </Box>
    )
  })
}
