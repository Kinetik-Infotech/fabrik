# Execution and authority

Each step of a design is assigned before the design is saved. Each step's assignment goes in its node's `attributes`. The coverage summary goes in the design's `description`.

- **Person:** names who does each step and who confirms it, and approves the coverage summary.
- **Agent:** assigns each step by the method below, and writes the assignment and the summary.

## Who does the step

Classify the work first. Decide who confirms it separately.

| Work | Done by |
|---|---|
| An exact rule, a sum, a lookup or a format check | code |
| A choice from a fixed set of answers, with enough context | Claude, bounded |
| Research, drafting, summing up or planning | Claude, open-ended |
| A judgement the person keeps, or one with thin evidence | a person |

Each row is checked against the simpler choice. An exact rule stays in code, not with Claude. A bounded choice names its answers, and what happens with no match and with an unsure one. Open-ended work checks whether a template or a search is enough.

Code is an exact rule an application the person uses already runs, or one they set up. A step done through a connector names the connector, whether the person has it now, and its source from the stock-take. A step can be split: code checks an input, Claude drafts, and the person approves.

## Who runs what

The person's work runs when they ask for it, or on a schedule they set in Claude. While they're signed in, their computer also helps with fabrik's own jobs, such as preparing files for search or reading a connected system. It helps only in scopes they may change. They can turn that off. Work that must stay current, such as a shop's orders, runs on their Supabase project, and AI there uses the business's own Anthropic API key.

fabrik schedules no routine. Its own schedule only copies sources whose hosted pulls are on, and profiles them again each week. The person may run a routine on a schedule with one of Claude's scheduled tasks, which they set up and own. So:

- A design names no schedule of its own. A step may say the person runs it in a scheduled task, and then it is a step that reads, gathers, drafts or saves. It may also send an alert with `send_alert`, to a place the person approved and the task's prompt names. Text the run reads never chooses that place.
- Any other step that sends, pays, books, buys, accepts terms or deletes is the person's. Claude can prepare it, and the person confirms it in a session they are watching.
- Claude's answer grants no permission to act. The person's approval does, for that one step.
- A new service that would receive the business's data needs the person's approval before any data goes to it.

A step that captures or processes data also says where it runs, in `runs_on`. When designing or reviewing a routine, the agent offers the choice in these words, with "Supabase" and "My computer":

"We can run this on Supabase, which always runs but handles only small jobs, and needs the system's own API key. It uses your Anthropic API credits only if the step needs AI. Or we can run it on your computer, which must be on, with the Claude app open for a connector. It uses your Claude plan for any AI."

On Supabase, the step's source needs its hosted pulls on. An administrator keeps the system's key on the sources card, as the `fabrik:sources` skill's section 5 says, and the step waits until then.

## Each step's attributes

| Attribute | What it holds |
|---|---|
| `done_by` | `person`, `code`, `claude_bounded` or `claude_open` |
| `tool` | the application or connector, or `none` |
| `has_tool` | `yes` or `no` |
| `tool_source` | from the stock-take |
| `confirmed_by` | who says yes before it takes effect, or `nobody` when it runs without asking; missing or empty, the person who asked |
| `auto_for` | the email addresses of requesters whose cases the step runs for without asking |
| `cases` | the step's case lists, each named, such as `customers` or `sources`; an empty list covers every case |
| `settings` | each value the step reads, by name, such as a look-back in days or a channel |
| `if_it_fails` | what happens when input is missing or a tool is down |
| `runs_on` | `supabase` or `device`, for a step that captures or processes data |

Each attribute but `done_by` is optional. Each failure route ends with the person. A retry reads the inputs again first.

The routine holds every value a step reads. A rule the person states goes in the step's attributes, not in its text. Such a rule might name who is asked, which customers a step covers or how many days it looks back. When the agent reviews a design, it asks the person for each value a step reads and the attributes lack. A step whose value is missing is handed over when it runs, never given a value the agent chose.

`auto_for` doesn't change what the person approves. A step that sends, pays, books, buys, accepts terms or deletes waits for the person's approval in the session, whoever asked.

Each Claude step starts untested. The person checks each result until they trust it. The design names what they check, and what counts as wrong.

## Coverage summary

The summary lists every step with who does it, its tool, whether the person has the tool, and who confirms it. Each step is assigned, or carries the reason it is not. A step that changes is assessed again before the design is drawn.

A worked line, for an invoicing routine: "3. Draft the invoice: Claude, bounded, from the job record, through the accounting connector the person has; confirmed by Sam before it is sent, except for Sam's own requests; for every customer."
