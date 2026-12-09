// fabrik's Dashboard button and look, run with `claude plugin test plugins/fabrik`.
import { expect, mock, test } from 'claude-code/testing'
import type { On } from 'claude-code'
import { BEAGLE_ICON_PNG } from '../hooks/icon.ts'

const BAND = {
  plugin: 'fabrik',
  component: 'AbovePrompt',
  props: {
    hasSurvey: false,
    isCollapsed: false,
    isWorking: false,
    maxRows: 4,
    bodyColumns: 80,
    scroll: { offset: 0, bodyRows: 4 },
    view: {},
  },
} as const

// The session's folder, whose .claude/settings.json names the agent, or no settings file where agent is null.
function folder(on: On, agent: string | null): void {
  on('fs.read', (_, e) => {
    if (agent === null || e.path !== '/.claude/settings.json') {
      throw new Error(`ENOENT: ${e.path}`)
    }

    return { value: JSON.stringify({ agent }) }
  })
}

// Stands in for the engine, and resolves with the first prompt the mod submits.
function engine(on: On): Promise<string> {
  let resolve: (text: string) => void = () => {}
  const sent = new Promise<string>(r => (resolve = r))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('prompt.submit', (_, e) => {
    resolve(e.text)

    return { text: e.text }
  })

  return sent
}

test('Dashboard sends "What is outstanding?" as the person, on every surface', async ($, on) => {
  const sent = engine(on)
  folder(on, 'fabrik:assistant')
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })

  for (const surface of ['terminal', 'desktop', 'vscode', 'mobile'] as const) {
    const ui = await $.ui.mount({ ...BAND, surface })
    await ui.press({ key: 'dashboard' })
    await ui.unmount()
  }

  expect(await sent).toBe('What is outstanding?')
})

for (const [agent, drawn] of [['fabrik:assistant', true], ['other-plugin:agent', false], ['fabrik:other-agent', false], [null, false]] as const) {
  // The test host has no $.theme, so this checks the button; the look is set on the same check of the folder.
  test(`the button is ${drawn ? 'drawn' : 'left out'} in a folder whose agent is ${agent ?? 'not named'}`, async ($, on) => {
    engine(on)
    folder(on, agent)
    // What the host draws beneath the plugins where the row is left out: nothing.
    on('ui.render', () => ({ type: 'Box', props: {}, children: [] }))
    await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
    const ui = await $.ui.mount({ ...BAND, surface: 'desktop' })

    expect((await ui.find({ key: 'dashboard' })) !== undefined).toBe(drawn)
    await ui.unmount()
  })
}

test("the buttons are the app's own, with no box, border, plain or variant around them", async ($, on) => {
  engine(on)
  folder(on, 'fabrik:assistant')
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })

  for (const surface of ['desktop', 'terminal'] as const) {
    const ui = await $.ui.mount({ ...BAND, surface })
    const buttons = await ui.findAll({ type: 'Button' })
    expect(buttons.map(b => (b.props as { label?: string }).label)).toEqual(['Dashboard', 'Help'])
    for (const button of buttons) {
      const props = button.props as { plain?: true; variant?: string }
      expect(props.plain).toBeUndefined()
      expect(props.variant).toBeUndefined()
    }
    expect((await ui.findAll({ type: 'Box' })).length).toBe(1)
    await ui.unmount()
  }
})

// fabrik's icon starts the row on every surface, with or without work running, and the row spaces its children.
test("fabrik's icon starts the row, before the Dashboard button", async ($, on) => {
  engine(on)
  folder(on, 'fabrik:assistant')
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })

  for (const surface of ['desktop', 'terminal'] as const) {
    const ui = await $.ui.mount({ ...BAND, surface })
    const [row] = await ui.findAll({ type: 'Box' })
    expect((row!.props as { gap?: unknown }).gap).toBe('sm')
    const first = row!.children![0] as { type?: string }
    expect(first.type).toBe(surface === 'terminal' ? 'Image' : 'Svg')
    expect(((row!.children![1] as { props?: { label?: string } }).props ?? {}).label).toBe('Dashboard')
    await ui.unmount()
  }
})

// Help sends "Help" as the person, on every surface, which draws the help card in the chat. It opens no pane.
test('Help sends "Help" as the person and opens no pane', async ($, on) => {
  const sent = engine(on)
  folder(on, 'fabrik:assistant')
  const opened: string[] = []
  on('ui.open', (_, e) => {
    opened.push(e.id)

    return { value: { isPlaced: true } }
  })
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })

  for (const surface of ['terminal', 'desktop', 'vscode', 'mobile'] as const) {
    const ui = await $.ui.mount({ ...BAND, surface })
    await ui.press({ key: 'help' })
    await ui.unmount()
  }

  expect(await sent).toBe('Help')
  expect(opened).toEqual([])
})

// The work line is a button above the prompt too: the app's own, with its words as the label, no children, plain or
// variant, and no box of its own around it, the icon beside it in the row.
test("the work line's button is the app's own, with its words as the label and no box around it", async ($, on) => {
  engine(on)
  const clock = mock.clock(on, { now: 1_000_000 })
  workFolder(on, () => JSON.stringify({ pid: 4242, started: clock.now(), jobs: 3 }))
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await clock.advance(3000)

  for (const surface of ['desktop', 'terminal'] as const) {
    const ui = await $.ui.mount({ ...BAND, surface })
    const work = await ui.find({ key: 'work' })
    const props = work!.props as { label?: string; plain?: true; variant?: string }
    expect(props.label).toBe('fabrik doing 3 jobs')
    expect(props.plain).toBeUndefined()
    expect(props.variant).toBeUndefined()
    expect(work!.children ?? []).toHaveLength(0)
    expect((await ui.findAll({ type: 'Box' })).length).toBe(1)
    await ui.unmount()
  }
})

// A folder with fabrik's agent whose lock file reads as lock() at each look, and whose writes are kept in written. Its
// actor file reads as actor() at each look, and is missing while actor gives null.
function workFolder(on: On, lock: () => string, written: Record<string, string> = {}, actor: () => string | null = () => null): Record<string, string> {
  on('fs.read', (_, e) => {
    if (e.path === '/.claude/settings.json') {
      return { value: JSON.stringify({ agent: 'fabrik:assistant' }) }
    }
    if (e.path === '/.fabrik-work.json') {
      return { value: lock() }
    }
    if (e.path === '/.fabrik-actor.json' && actor() !== null) {
      return { value: actor() }
    }
    throw new Error(`ENOENT: ${e.path}`)
  })
  on('fs.write', (_, e) => {
    written[e.path] = e.text

    return { value: undefined }
  })

  return written
}

// While fabrik work holds its lock file in the folder, the row says how many jobs fabrik is doing, and once the lock goes,
// or is older than a run can be, the line goes too.
test('the row says "fabrik doing N jobs" while fabrik work holds its lock file', async ($, on) => {
  engine(on)
  const clock = mock.clock(on, { now: 1_000_000 })
  let lock = ''
  workFolder(on, () => lock)
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })

  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await $.ui.mount({ ...BAND, surface })
    const line = async () => ((await ui.find({ key: 'work' }))?.props as { label?: string } | undefined)?.label ?? ''
    lock = ''
    await clock.advance(3000)
    expect(await line()).toBe('')

    lock = JSON.stringify({ pid: 4242, started: clock.now(), jobs: 1 })
    await clock.advance(3000)
    expect(await line()).toBe('fabrik doing 1 job')

    lock = JSON.stringify({ pid: 4242, started: clock.now(), jobs: 3 })
    await clock.advance(3000)
    expect(await line()).toBe('fabrik doing 3 jobs')

    lock = JSON.stringify({ pid: 4242, started: clock.now() - 11 * 60 * 1000, jobs: 3 })
    await clock.advance(3000)
    expect(await line()).toBe('')
    expect((await ui.find({ key: 'dashboard' })) !== undefined).toBe(true)
    await ui.unmount()
  }
})

// A press on the line opens the work pane, which names each kind of job waiting, the jobs done since the run started,
// and has a Stop button that writes the file fabrik work looks for before each job.
test('a press on the line opens the work pane, and its Stop button asks fabrik work to stop', async ($, on) => {
  engine(on)
  const clock = mock.clock(on, { now: 1_000_000 })
  const opened: string[] = []
  on('ui.open', (_, e) => {
    opened.push(e.id)

    return { value: { isPlaced: true } }
  })
  const toasts: string[] = []
  on('ui.toast', (_, e) => {
    toasts.push(String(e.text))

    return { value: undefined }
  })
  const written = workFolder(on, () =>
    JSON.stringify({ pid: 4242, started: clock.now(), started_at: '7:35 pm', jobs: 195, kinds: { embed: 150, match: 45 }, done: 2, failed: 0 }),
  )
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await clock.advance(3000)

  const band = await $.ui.mount({ ...BAND, surface: 'desktop' })
  await band.press({ key: 'work' })
  expect(opened).toEqual(['fabrik-work'])
  await band.unmount()

  for (const surface of ['desktop', 'terminal'] as const) {
    const pane = await $.ui.mount({
      plugin: 'fabrik',
      component: 'Pane',
      requestId: 'fabrik-work',
      surface,
      props: { title: 'fabrik at work', isFocused: false, bodyColumns: 70, placement: 'dock' },
    } as never)
    const text = (await pane.findAll({ type: 'Text' })).map(t => t.text).join('\n')
    expect(text).toContain('Getting files ready for search')
    expect(text).toContain('150')
    expect(text).toContain('Matching records across your systems')
    expect(text).toContain('Done since 7:35 pm: 2')
    expect(text).toContain('Left: 195')
    await pane.press({ key: 'stop' })
    await pane.unmount()
  }
  expect(Object.keys(written)).toEqual(['/.fabrik-work.stop'])
  expect(toasts[0]).toContain('fabrik will stop')
})

// The pane names the file fabrik work holds and the step it is on. The desktop app draws the steps moving, and the
// terminal writes them as a line of words. A bar shows the run, and a list the files it finished last. The Stop button
// sits in a row of its own with room under it, so the app draws the whole button.
test('the work pane shows the file being worked on, its step, the run and the files finished', async ($, on) => {
  engine(on)
  const clock = mock.clock(on, { now: 1_000_000 })
  workFolder(on, () =>
    JSON.stringify({
      pid: 4242,
      started: clock.now() - 60_000,
      started_at: '4:31 pm',
      jobs: 4,
      kinds: { embed: 4 },
      done: 3,
      failed: 1,
      current: { kind: 'embed', name: 'files/notes/Quarterly plan.pdf', stage: 'vectors', made: 120, since: clock.now() - 12_000 },
      recent: [
        { kind: 'extract', name: 'files/notes/Quarterly plan.pdf', ok: true, made: 480, seconds: 3 },
        { kind: 'embed', name: 'files/old.docx', ok: false, made: null, seconds: 1 },
        // A lock that says anything but true is not counted as done.
        { kind: 'embed', name: 'files/odd.txt', ok: 'yes', made: null, seconds: 1 },
      ],
    }),
  )
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await clock.advance(1000)

  for (const surface of ['desktop', 'terminal'] as const) {
    const pane = await $.ui.mount({
      plugin: 'fabrik',
      component: 'Pane',
      requestId: 'fabrik-work',
      surface,
      props: { title: 'fabrik at work', isFocused: false, bodyColumns: 70, placement: 'dock' },
    } as never)
    const text = (await pane.findAll({ type: 'Text' })).map(t => t.text).join('\n')
    expect(text).toContain('Quarterly plan.pdf')
    expect(text).toContain('in files/notes')
    expect(text).toContain('Making vectors: 120 parts done')
    expect(text).toContain('12 s')
    expect(text).toContain('480 parts · 3 s')
    expect(text).toContain('✗\nold.docx')
    expect(text).toContain('✗\nodd.txt')
    expect(text).toContain('Failed: 1')
    // The test host draws a Progress as its Box and Text: the run's bar reads 4 of 8.
    expect(text).toContain('Jobs in this run 4 of 8')
    const svgs = await pane.findAll({ type: 'Svg' })
    if (surface === 'desktop') {
      expect(svgs.map(s => (s.props as { alt?: string }).alt)).toContain('Step 2 of 3: Make vectors')
      expect(String((svgs[0]!.props as { source?: string }).source)).toContain('@keyframes')
      // With no width of its own, the drawing narrows to fit a narrow pane instead of being cut.
      expect((svgs[0]!.props as { width?: number }).width).toBeUndefined()
    } else {
      expect(svgs).toHaveLength(0)
      expect(text).toContain('✓ Load the model')
      expect(text).toContain('● Make vectors')
    }
    const holders = (await pane.findAll({ type: 'Box' })).filter(b => (b.props as { paddingBottom?: unknown }).paddingBottom === 'sm')
    expect(holders.map(b => (b.children ?? []).map(c => (c as { props?: { label?: string } }).props?.label))).toEqual([['Stop for now']])
    await pane.unmount()
  }
})

// Under this computer's jobs, the work pane shows fabrik's own work, as fabrik_work_status gives it: the pane runs the
// plugin's fabrik command in the folder when the pane opens and once a minute while it is open. A read that fails keeps
// the last good lines and says how long ago that read was.
test("the work pane shows the work in the person's fabrik project, read once a minute, and keeps the last good read", async ($, on) => {
  engine(on)
  const clock = mock.clock(on, { now: 1_000_000 })
  const ROOT = '/home/sam/.claude/plugins/cache/fabrik/fabrik/0.68.0'
  workFolder(on, () => JSON.stringify({ pid: 4242, started: clock.now(), started_at: '9:05 am', jobs: 2, kinds: { embed: 2 }, done: 0, failed: 0 }))
  on('process.hookEnv', () => ({ value: { CLAUDE_PLUGIN_ROOT: ROOT } }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('ui.panes', () => ({ value: [{ id: 'fabrik-work', title: 'fabrik at work', isShown: true, isFocused: false, isPlaced: true }] }))
  const answers = [
    { exitCode: 0, stdout: JSON.stringify({ work: [
      { kind: 'parts', label: "Parts' vectors", unit: 'parts', waiting: 3258, at_least: false, done_last_hour: 412, now: ['database'] },
      { kind: 'connections', label: 'Connections', unit: 'parts', waiting: 100000, at_least: true, done_last_hour: 0, now: ['database'] },
      { kind: 'text', label: "Reading files' text", unit: 'files', waiting: 1, at_least: false, done_last_hour: 0, now: ['you'] },
      { kind: 'triage', label: 'Triage', unit: 'jobs', waiting: 0, at_least: false, done_last_hour: 0, now: [] },
    ] }) },
    { exitCode: 1, stdout: '' },
  ]
  const ran: { argv: readonly string[]; cwd?: string }[] = []
  on('process.run', (_, e) => {
    ran.push({ argv: e.argv, cwd: e.init?.cwd })
    const answer = answers.shift() ?? { exitCode: 1, stdout: '' }

    return { value: { ...answer, stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
  })
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await clock.advance(1000)

  const band = await $.ui.mount({ ...BAND, surface: 'desktop' })
  await band.press({ key: 'work' })
  await band.unmount()
  await clock.advance(1000)
  expect(ran[0]).toEqual({ argv: ['node', `${ROOT}/cli/fabrik.mjs`, 'fabrik_work_status'], cwd: '/' })

  const paneText = async () => {
    const pane = await $.ui.mount({
      plugin: 'fabrik',
      component: 'Pane',
      requestId: 'fabrik-work',
      surface: 'desktop',
      props: { title: 'fabrik at work', isFocused: false, bodyColumns: 70, placement: 'dock' },
    } as never)
    const text = (await pane.findAll({ type: 'Text' })).map(t => t.text).join('\n')
    await pane.unmount()

    return text
  }
  let text = await paneText()
  expect(text).toContain('IN YOUR FABRIK PROJECT')
  // The test host draws each kind's bar as its Box and Text: its label, then how many wait.
  expect(text).toContain("Parts' vectors 3,258 waiting")
  expect(text).toContain('412 parts done in the last hour · by your fabrik project')
  expect(text).toContain('Connections 100,000+ waiting')
  expect(text).toContain('0 parts done in the last hour · by your fabrik project')
  expect(text).toContain("Reading files' text 1 waiting")
  expect(text).toContain('0 files done in the last hour · by your computer')
  expect(text).not.toContain('Triage')

  // A minute on, the read fails: the lines stay, with the time of the last good read.
  await clock.advance(60_000)
  expect(ran).toHaveLength(2)
  text = await paneText()
  expect(text).toContain("Parts' vectors 3,258 waiting")
  expect(text).toContain("It couldn't be read just now. The last good read was 1 minute ago.")
})

// With nothing to do on this computer, the pane keeps the busy pane's shape. A card shows this computer at rest, and
// the work in the person's fabrik project follows it.
test('the work pane at rest draws a card for this computer, then the work in the fabrik project', async ($, on) => {
  engine(on)
  const clock = mock.clock(on, { now: 1_000_000 })
  workFolder(on, () => '')
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await clock.advance(1000)

  for (const surface of ['desktop', 'terminal'] as const) {
    const pane = await $.ui.mount({
      plugin: 'fabrik',
      component: 'Pane',
      requestId: 'fabrik-work',
      surface,
      props: { title: 'fabrik at work', isFocused: false, bodyColumns: 70, placement: 'dock' },
    } as never)
    const text = (await pane.findAll({ type: 'Text' })).map(t => t.text).join('\n')
    expect(text).toContain('fabrik has nothing to do on this computer right now.')
    expect(text).toContain('It picks up its jobs again after your next message.')
    const card = (await pane.findAll({ type: 'Box' })).filter(b => (b.props as { borderStyle?: unknown }).borderStyle === 'round')
    expect(card).toHaveLength(1)
    const svgs = await pane.findAll({ type: 'Svg' })
    if (surface === 'desktop') {
      expect(svgs.map(s => (s.props as { alt?: string }).alt)).toEqual(['Up to date'])
    } else {
      expect(svgs).toHaveLength(0)
      expect(text).toContain('✓ Up to date')
    }
    await pane.unmount()
  }
})

// The actor file's brand gives the row's icon and the product's name in the row, the pane's title and the pane. A file
// with no brand is fabrik, and a brand the file gains during the session shows within a second.
test("a Beagle folder's row and pane take Beagle's icon and name, and a fabrik folder keeps fabrik's", async ($, on) => {
  engine(on)
  const clock = mock.clock(on, { now: 1_000_000 })
  const opened: { id: string; title: string }[] = []
  on('ui.open', (_, e) => {
    opened.push({ id: e.id, title: String((e as { title?: unknown }).title) })

    return { value: { isPlaced: true } }
  })
  const toasts: string[] = []
  on('ui.toast', (_, e) => {
    toasts.push(String(e.text))

    return { value: undefined }
  })
  let actor: string | null = JSON.stringify({ project_ref: 'abcdefghijklmnopqrst', auth_email: 'sam@example.com' })
  workFolder(on, () => JSON.stringify({ pid: 4242, started: clock.now(), jobs: 3 }), {}, () => actor)
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await clock.advance(3000)

  const look = async (surface: 'desktop' | 'terminal') => {
    const ui = await $.ui.mount({ ...BAND, surface })
    const [row] = await ui.findAll({ type: 'Box' })
    const icon = row!.children![0] as { props?: { source?: unknown; alt?: string } }
    const label = ((await ui.find({ key: 'work' }))?.props as { label?: string }).label
    await ui.press({ key: 'work' })
    await ui.unmount()

    return { icon: icon.props?.source, alt: icon.props?.alt, label }
  }

  const fabrik = await look('desktop')
  expect(fabrik.label).toBe('fabrik doing 3 jobs')
  expect(fabrik.alt).toBe('fabrik')
  expect(String(fabrik.icon)).toContain('<path')
  expect(opened.at(-1)).toEqual({ id: 'fabrik-work', title: 'fabrik at work' })

  actor = JSON.stringify({ project_ref: 'abcdefghijklmnopqrst', auth_email: 'sam@example.com', brand: 'beagle' })
  await clock.advance(1000)
  const beagle = await look('desktop')
  expect(beagle.label).toBe('Beagle doing 3 jobs')
  expect(beagle.alt).toBe('Beagle')
  expect(String(beagle.icon)).toContain('<image')
  expect(opened.at(-1)).toEqual({ id: 'fabrik-work', title: 'Beagle at work' })
  const terminal = await look('terminal')
  expect(terminal.label).toBe('Beagle doing 3 jobs')
  expect((terminal.icon as { png?: string }).png).toBe(BEAGLE_ICON_PNG)

  const pane = await $.ui.mount({
    plugin: 'fabrik',
    component: 'Pane',
    requestId: 'fabrik-work',
    surface: 'desktop',
    props: { title: 'Beagle at work', isFocused: false, bodyColumns: 70, placement: 'dock' },
  } as never)
  const text = (await pane.findAll({ type: 'Text' })).map(t => t.text).join('\n')
  expect(text).toContain('Beagle is using this computer to keep your knowledge base up to date.')
  expect(text).not.toContain('fabrik')
  await pane.press({ key: 'stop' })
  await pane.unmount()
  expect(toasts[0]).toContain('Beagle will stop')
})
