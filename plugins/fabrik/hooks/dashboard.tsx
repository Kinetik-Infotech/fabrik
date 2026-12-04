import { atom, read, update } from 'claude-code'
import type { Register } from 'claude-code'

import type { WorkStatus } from '../types'
import { kindLabel, namesFabrikAgent, settingsPath, workingLine, workLockPath, workStatus, workStopPath } from './folder.ts'
import { FABRIK_ICON_PNG, FABRIK_ICON_SVG } from './icon.ts'
import { makeColors } from './make-colors.js'
import { definition, HELP_TEXT, HOME_TEXT } from './look.mjs'

const { theme } = makeColors(definition)

// fabrik's look and its row above the prompt, drawn only in a folder whose .claude/settings.json names fabrik:assistant.
// The row starts with fabrik's icon, then the Dashboard button, which sends "What is outstanding?" as the person and
// draws the home card, and the Help button, which sends "Help" as the person and draws the help card: what the person can
// do with fabrik, each a tile that sends its request. While fabrik work runs device jobs on this computer, the row ends with
// "fabrik doing N jobs", read from the lock file it holds in the folder every few seconds. A press on that line opens
// the work pane: what each kind of job is, how many wait, how many are done, and a Stop button that asks the run to
// hand its job back and end.
const LOOK_EVERY_MS = 3000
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
    const { Box, Button, Text } = $.ui.resolve(e)
    const status = await read($, work)
    const mark =
      e.surface === 'terminal'
        ? $.ui.resolve(e).Image({ key: 'icon', source: { png: FABRIK_ICON_PNG }, columns: 2, rows: 1, alt: ' ' })
        : $.ui.resolve(e).Svg({ source: FABRIK_ICON_SVG, alt: 'fabrik', width: 20, height: 20 })
    const width = Math.max(30, Math.min(60, e.props.bodyColumns - 2))
    const row = (label: string, n: number, key: string) => {
      const value = String(n)
      const dots = Math.max(2, width - label.length - value.length - 2)

      return (
        <Text key={key}>
          {label} <Text dimColor>{'.'.repeat(dots)}</Text> {value}
        </Text>
      )
    }

    if (!status) {
      return (
        <Box flexDirection="column">
          <Text>fabrik has nothing to do on this computer right now.</Text>
          <Text dimColor>It picks up its jobs again after your next message.</Text>
        </Box>
      )
    }
    const kinds = Object.entries(status.kinds).sort((a, b) => b[1] - a[1])

    return (
      <Box flexDirection="column">
        <Box flexDirection="row">
          {mark}
          <Text> fabrik is using this computer to keep your knowledge base up to date.</Text>
        </Box>
        <Text> </Text>
        {kinds.length > 0 ? kinds.map(([kind, n]) => row(kindLabel(kind), n, kind)) : row('Jobs', status.jobs, 'jobs')}
        <Text dimColor>{'─'.repeat(width)}</Text>
        <Text>
          {status.startedAt ? `Done since ${status.startedAt}: ` : 'Done so far: '}
          {status.done}
          {status.failed > 0 ? <Text dimColor>{`   Failed: ${status.failed}`}</Text> : null}
          {`   Left: ${status.jobs}`}
        </Text>
        <Text> </Text>
        <Text dimColor>It only works in scopes you can change, and pauses while this computer runs on its battery.</Text>
        <Text> </Text>
        <Button
          key="stop"
          label="Stop for now"
          onPress={async () => {
            await $.fs.write(workStopPath(cwd), '')
            $.ui.toast('fabrik will stop after the step it is on, and start again after your next message.')
          }}
        />
      </Box>
    )
  })
}
