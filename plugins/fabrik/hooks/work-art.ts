// The work pane's drawing on the desktop app: the steps of the job fabrik work holds, left to right, as a document
// moving through them. Steps done are green with a tick, the step it is on is gold and pulses, and parts flow along the
// line into it. With reduced motion asked for, the drawing stands still.
const GOLD = '#E3A82B'
const GREEN = '#3F7D4E'
const GREY = '#8A8F98'

const esc = (s: string): string => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')

/** The drawing for steps, the names of a kind's steps, with the job on step at (0-based), width wide. */
export function stepsSvg(steps: string[], at: number, width = 420): string {
  const h = 72
  const left = 86
  const right = width - 62
  const gap = steps.length > 1 ? (right - left) / (steps.length - 1) : 0
  const x = (i: number) => left + i * gap
  const cy = 34
  const parts: string[] = []

  // The document the job is about, at the start of the line.
  parts.push(
    `<g class="doc"><path d="M8 18h16l8 8v22H8z" fill="none" stroke="${GOLD}" stroke-width="2" stroke-linejoin="round"/>` +
      `<path d="M24 18v8h8" fill="none" stroke="${GOLD}" stroke-width="2" stroke-linejoin="round"/>` +
      `<path d="M13 33h14M13 38h14M13 43h9" stroke="${GOLD}" stroke-width="1.6" stroke-linecap="round"/></g>`,
  )
  // The line, grey ahead of the job and green behind it, with parts flowing into the step it is on.
  parts.push(`<line x1="40" y1="${cy}" x2="${right}" y2="${cy}" stroke="${GREY}" stroke-opacity=".35" stroke-width="3" stroke-linecap="round"/>`)
  parts.push(`<line x1="40" y1="${cy}" x2="${x(at)}" y2="${cy}" stroke="${GREEN}" stroke-width="3" stroke-linecap="round"/>`)
  const from = at > 0 ? x(at - 1) : 40
  parts.push(
    `<line class="flow" x1="${from}" y1="${cy}" x2="${x(at) - 12}" y2="${cy}" stroke="${GOLD}" stroke-width="3" stroke-linecap="round" stroke-dasharray="2 9"/>`,
  )

  steps.forEach((label, i) => {
    const cx = x(i)
    if (i < at) {
      parts.push(
        `<circle cx="${cx}" cy="${cy}" r="11" fill="${GREEN}"/>` +
          `<path d="M${cx - 5} ${cy}l3.5 3.5 6.5-7" fill="none" stroke="#fff" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/>`,
      )
    } else if (i === at) {
      parts.push(
        `<circle class="pulse" cx="${cx}" cy="${cy}" r="11" fill="none" stroke="${GOLD}" stroke-width="2"/>` +
          `<circle cx="${cx}" cy="${cy}" r="11" fill="${GOLD}"/>` +
          dots(cx, cy, '#fff', 2.2, 5),
      )
    } else {
      parts.push(`<circle cx="${cx}" cy="${cy}" r="10" fill="none" stroke="${GREY}" stroke-opacity=".6" stroke-width="2"/>`)
    }
    const weight = i === at ? '600' : '400'
    const fill = i < at ? GREEN : i === at ? GOLD : GREY
    parts.push(
      `<text x="${cx}" y="${cy + 30}" text-anchor="middle" font-family="-apple-system,system-ui,sans-serif" font-size="12" font-weight="${weight}" fill="${fill}">${esc(label)}</text>`,
    )
  })

  const motion = `<style>
.flow{animation:flow .9s linear infinite}
@keyframes flow{to{stroke-dashoffset:-11}}
.pulse{transform-box:fill-box;transform-origin:center;animation:pulse 1.6s ease-out infinite}
@keyframes pulse{0%{transform:scale(1);opacity:.9}100%{transform:scale(1.9);opacity:0}}
.dot{animation:dot 1.2s ease-in-out infinite}
.d2{animation-delay:.2s}.d3{animation-delay:.4s}
@keyframes dot{0%,80%,100%{opacity:.35}40%{opacity:1}}
.doc{animation:bob 2.4s ease-in-out infinite}
@keyframes bob{50%{transform:translateY(-2px)}}
@media (prefers-reduced-motion:reduce){.flow,.pulse,.dot,.doc{animation:none;opacity:1}}
</style>`

  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${h}" width="${width}" height="${h}">${motion}${parts.join('')}</svg>`
}

/** The drawing while fabrik has nothing to do on this computer: the document at the start of the line, the line all
 * green, and a green tick at its end that glows slowly, width wide. With reduced motion asked for, it stands still. */
export function restSvg(width = 420): string {
  const h = 72
  const cy = 34
  const end = width - 62
  const motion = `<style>
.glow{transform-box:fill-box;transform-origin:center;animation:glow 3.2s ease-in-out infinite}
@keyframes glow{0%,100%{transform:scale(1);opacity:.5}50%{transform:scale(1.35);opacity:0}}
@media (prefers-reduced-motion:reduce){.glow{animation:none;opacity:0}}
</style>`

  return (
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${h}" width="${width}" height="${h}">${motion}` +
    `<path d="M8 18h16l8 8v22H8z" fill="none" stroke="${GREEN}" stroke-width="2" stroke-linejoin="round"/>` +
    `<path d="M24 18v8h8" fill="none" stroke="${GREEN}" stroke-width="2" stroke-linejoin="round"/>` +
    `<path d="M13 33h14M13 38h14M13 43h9" stroke="${GREEN}" stroke-width="1.6" stroke-linecap="round"/>` +
    `<line x1="40" y1="${cy}" x2="${end}" y2="${cy}" stroke="${GREEN}" stroke-width="3" stroke-linecap="round"/>` +
    `<circle class="glow" cx="${end}" cy="${cy}" r="13" fill="none" stroke="${GREEN}" stroke-width="2"/>` +
    `<circle cx="${end}" cy="${cy}" r="13" fill="${GREEN}"/>` +
    `<path d="M${end - 6} ${cy}l4 4 8-8.5" fill="none" stroke="#fff" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"/>` +
    `<text x="${end}" y="${cy + 32}" text-anchor="middle" font-family="-apple-system,system-ui,sans-serif" font-size="12" font-weight="600" fill="${GREEN}">Up to date</text>` +
    `</svg>`
  )
}

/** Three dots in a row centred on (cx, cy), r across, gap apart, that light up in turn. */
function dots(cx: number, cy: number, fill: string, r: number, gap: number): string {
  return [-1, 0, 1].map((k, i) => `<circle class="dot d${i + 1}" cx="${cx + k * gap}" cy="${cy}" r="${r}" fill="${fill}"/>`).join('')
}

/** For a kind with no steps of its own: three gold dots that light up in turn. */
export function busySvg(): string {
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 40 16" width="40" height="16"><style>` +
    `.dot{animation:dot 1.2s ease-in-out infinite}.d2{animation-delay:.2s}.d3{animation-delay:.4s}` +
    `@keyframes dot{0%,80%,100%{opacity:.35}40%{opacity:1}}@media (prefers-reduced-motion:reduce){.dot{animation:none;opacity:1}}</style>` +
    `${dots(20, 8, GOLD, 4, 12)}</svg>`
  )
}
