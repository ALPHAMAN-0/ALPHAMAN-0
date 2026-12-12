// Swarm Rebuild: a cast of labelled agent cursors draws a wireframe of the
// profile, rebuilds it into each other layout and back, then rests.
//
// A README image cannot run script or take a click, so the whole show is
// planned here, at build time, and written out as CSS keyframes. The engine is
// split the way an interactive version would be:
//
//   plan(before, after)        pure: the tasks that turn one layout into the next
//   schedule(tasks, cast, ...)  pure: who does each task and when, inside a budget
//   path / fitts / ease         pure: hand-like motion (Fitts's-law timing, a
//                               curved path, a small overshoot, seeded jitter)
//   swarm(spec, theme)          tracks -> keyframes -> one SVG document
//
// What the output keeps to:
// - Only transform and opacity are animated, so one copy of the CSS serves
//   both colour themes (the narrow file shares its CSS between them).
// - The resting state is the finished frame: every block is drawn where the
//   first layout puts it and every animation ends on that, so a renderer that
//   never animates, or a reader with reduced motion, sees the finished page
//   and no cursors.
// - A block's frame scales (with a non-scaling stroke and square corners,
//   which a scale cannot distort) while its contents only move, so nothing
//   inside a block is ever stretched.
// - Every random choice comes from a seeded generator, so a re-run writes the
//   same bytes and the CI drift check holds.
//
// The block with id `hero` carries the headline: the Writer clears and
// retypes it, and the Designer restyles it, whenever the layout changes.

import { measure, text, rect, panel, doc } from './design.mjs'
import { icon } from './icons.mjs'

const f2 = (n) => +Number(n).toFixed(2)

// --------------------------------------------------------------- presets -----
// Motion feel, in seconds unless named otherwise. `budget` caps a rebuild and
// `intro` the first build; a plan that runs longer is squeezed to fit.

export const PRESETS = {
  brisk: {
    lead: 0.4, swarm: 0.25, budget: 2.4, intro: 1.8, hold: 1.4, tail: 0.2,
    fitts: { a: 0.08, b: 0.09 }, bend: 0.16, overshoot: 5,
    press: 0.08, release: 0.06, draw: 0.34, drag: 0.44, steps: 8,
    select: 0.18, restyle: 0.24, guide: 0.45, typeMin: 0.025, typeMax: 0.05,
    reviewLead: 0.2, check: 0.3, fade: 0.25, roleBias: 0.15,
  },
  default: {
    lead: 0.6, swarm: 0.3, budget: 3, intro: 2, hold: 1.8, tail: 0.2,
    fitts: { a: 0.08, b: 0.1 }, bend: 0.18, overshoot: 6,
    press: 0.09, release: 0.07, draw: 0.34, drag: 0.5, steps: 9,
    select: 0.2, restyle: 0.26, guide: 0.5, typeMin: 0.025, typeMax: 0.06,
    reviewLead: 0.4, check: 0.3, fade: 0.3, roleBias: 0.15,
  },
  showcase: {
    lead: 0.8, swarm: 0.3, budget: 4.2, intro: 2.8, hold: 2.4, tail: 0.2,
    fitts: { a: 0.14, b: 0.14 }, bend: 0.22, overshoot: 8,
    press: 0.12, release: 0.1, draw: 0.55, drag: 0.7, steps: 10,
    select: 0.3, restyle: 0.4, guide: 0.7, typeMin: 0.04, typeMax: 0.07,
    reviewLead: 0.3, check: 0.45, fade: 0.35, roleBias: 0.2,
  },
}

// -------------------------------------------------------------- geometry -----
// Panel geometry for the desktop column (860) and phones (430). Rects in the
// layouts are in these panel coordinates. Points a cursor rests on stay
// about 80px clear of the right edge, so its flag is never cut off. A phone gets no background clicks
// (too easy to trigger by accident on touch), so every rebuild starts on the
// button there.

export const GEOMETRY = {
  wide: {
    w: 860, h: 420, margin: 24, barY: 16, subtitle: true, chipsAt: 'bar',
    board: { x: 24, y: 64, w: 812, h: 332 },
    content: { x: 40, y: 80, w: 780, h: 300 },
    columns: 12, pad: 12, headY: 38, headSize: 14, grip: { x: 22, y: 9 },
    introOrigin: { x: 430, y: 236 },
    origins: [{ x: 95, y: 300 }, 'button', 'button'],
    guideAt: { x: 46, y: 86 },
    watch: { x: 46, y: 366 },
    sweep: [{ x: 770, y: 98 }],
  },
  narrow: {
    w: 430, h: 512, margin: 18, barY: 14, subtitle: false, chipsAt: 'row',
    board: { x: 12, y: 84, w: 406, h: 416 },
    content: { x: 24, y: 96, w: 382, h: 392 },
    columns: 6, pad: 12, headY: 38, headSize: 12, grip: { x: 20, y: 9 },
    introOrigin: { x: 215, y: 292 },
    origins: ['button'],
    guideAt: { x: 30, y: 102 },
    watch: { x: 30, y: 474 },
    sweep: [{ x: 336, y: 106 }],
  },
}

// ------------------------------------------------------------------ seed -----

function rng(seed) {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

// ---------------------------------------------------------------- motion -----

/** Minimum-jerk easing: how a hand starts and stops. */
export const ease = (u) => u * u * u * (10 - 15 * u + 6 * u * u)

/** Fitts's law: seconds to reach a target `w` wide at distance `d`. */
export const fitts = (d, w, { a, b }) => a + b * Math.log2(1 + d / Math.max(w, 1))

const lerp = (p, q, u) => ({ x: p.x + (q.x - p.x) * u, y: p.y + (q.y - p.y) * u })

/**
 * A hand path from p to q: a quadratic Bézier bowed `bend` of its length off
 * the straight line, sampled at `n` eased steps as { u, x, y } with u in
 * (0, 1]. With `overshoot` (px) it runs past q and settles back.
 */
export function path(p, q, { n = 7, bend = 0, overshoot = 0 } = {}) {
  const dx = q.x - p.x
  const dy = q.y - p.y
  const len = Math.hypot(dx, dy) || 1
  const c = { x: (p.x + q.x) / 2 - dy * bend, y: (p.y + q.y) / 2 + dx * bend }
  const end = overshoot ? { x: q.x + (dx / len) * overshoot, y: q.y + (dy / len) * overshoot } : q
  const m = overshoot ? n - 1 : n
  const pts = []
  for (let i = 1; i <= m; i++) {
    const e = ease(i / m)
    pts.push({ u: (i / m) * (overshoot ? 0.84 : 1), ...lerp(lerp(p, c, e), lerp(c, end, e), e) })
  }
  if (overshoot) pts.push({ u: 1, x: q.x, y: q.y })
  return pts
}

// ------------------------------------------------------------------ plan -----

/** Glyphs, not UTF-16 units: one per keystroke. */
const glyphs = (s) => [...s]

const same = (a, b) => a.x === b.x && a.y === b.y && a.w === b.w && a.h === b.h

/**
 * The tasks that turn layout `before` into `after`. With no `before` (the
 * first build) every block is drawn; afterwards only the blocks whose place
 * or size changes are moved.
 */
export function plan(before, after, blocks) {
  // The headline's colour belongs to the layout, so a new layout always
  // clears and retypes it, even when the words stay the same.
  const tasks = [{ kind: 'guide' }]
  if (before && before.id !== after.id) tasks.push({ kind: 'clear' })
  if (before && before.id !== after.id) tasks.push({ kind: 'restyle' })
  for (const b of blocks) {
    const to = after.rects[b.id]
    const from = before?.rects[b.id]
    if (!from) tasks.push({ kind: 'draw', block: b.id, to, structural: b.structural })
    else if (!same(from, to)) tasks.push({ kind: 'move', block: b.id, from, to, structural: b.structural })
  }
  if (before?.id !== after.id) tasks.push({ kind: 'type', copy: after.copy })
  tasks.push({ kind: 'review' })
  return tasks
}

// -------------------------------------------------------------- schedule -----
//
// Roles own their kind of task: the Planner flashes the grid, the Designer
// restyles, the Writer clears and types, the Reviewer sweeps last. The others
// carry blocks (the Writer only while it waits for the hero, the Reviewer only
// in a small cast); each block goes to whoever can reach it soonest, the
// Architect with a head start on the structural ones. The hero is
// one chain: clear its copy, restyle it, move it, retype it. If the result
// runs over the budget, the whole build is squeezed to fit, keeping its shape.

const ORDER = ['guide', 'clear', 'restyle', 'draw', 'move', 'type', 'review']
const rank = (k) => ORDER.indexOf(k.kind) * 4 - (k.block === 'hero' ? 2 : 0) - (k.structural ? 1 : 0)

export function schedule(tasks, cast, ctx) {
  const { preset: P, origin, grip, typeAt, before, after } = ctx
  const rand = rng(ctx.seed)
  const jit = (s) => (rand() - 0.5) * 2 * s
  const st = {}
  cast.forEach((c, i) => {
    const at = { x: f2(origin.x + (i - (cast.length - 1) / 2) * 9 + jit(3)), y: f2(origin.y + jit(6)) }
    st[c.id] = { t: P.swarm, at, segs: [] }
  })
  const spawn = Object.fromEntries(cast.map((c) => [c.id, st[c.id].at]))
  const role = (r) => cast.find((c) => c.role === r)
  // A small cast (a phone's three) is short of hands: the Reviewer carries
  // blocks too, before its sweep.
  const shortHanded = cast.filter((c) => c.role !== 'reviewer' && c.role !== 'writer').length < 2
  const events = []
  const done = { clear: 0, restyle: 0, hero: 0 }

  const travel = (c, to, w = 40) => {
    const s = st[c.id]
    const d = Math.hypot(to.x - s.at.x, to.y - s.at.y)
    if (d < 1) return
    const dur = fitts(d, w, P.fitts) / c.speed
    s.segs.push({ kind: 'travel', t0: s.t, t1: s.t + dur, from: s.at, pts: path(s.at, to, { bend: jit(P.bend), overshoot: d > 80 ? P.overshoot : 0 }) })
    s.t += dur
    s.at = { x: to.x, y: to.y }
  }
  const press = (c, dur) => {
    const s = st[c.id]
    s.segs.push({ kind: 'press', t0: s.t, t1: s.t + dur })
    s.t += dur
  }
  const wait = (c, until) => {
    st[c.id].t = Math.max(st[c.id].t, until)
  }

  for (const task of [...tasks].sort((a, b) => rank(a) - rank(b))) {
    if (task.kind === 'guide') {
      const c = role('planner')
      if (!c) continue
      travel(c, ctx.guideAt)
      const t0 = st[c.id].t
      press(c, P.press)
      events.push({ kind: 'guide', t0, t1: t0 + P.guide, cast: c.id })
    } else if (task.kind === 'clear') {
      const c = role('writer')
      const tail = typeAt(before, glyphs(before.copy).length)
      travel(c, { x: tail.x + 2, y: tail.y }, 20)
      const t0 = st[c.id].t
      press(c, P.select)
      events.push({ kind: 'select', t0, t1: st[c.id].t, cast: c.id, copy: before.copy, layout: before.id })
      done.clear = st[c.id].t
    } else if (task.kind === 'restyle') {
      const c = role('designer')
      if (!c) {
        // No Designer in this cast: the new tokens arrive as the hero lands.
        events.push({ kind: 'restyle', deferred: true, to: after.id })
        continue
      }
      const r = before.rects.hero
      const at = { x: r.x + r.w - 12, y: r.y + 12 }
      travel(c, at, 24)
      wait(c, done.clear)
      const t0 = st[c.id].t
      press(c, P.restyle)
      events.push({ kind: 'restyle', t0, t1: st[c.id].t, at, cast: c.id, to: after.id })
      done.restyle = st[c.id].t
    } else if (task.kind === 'draw' || task.kind === 'move') {
      const from = task.from ?? task.to
      const hero = task.block === 'hero'
      const ready = hero ? Math.max(done.clear, done.restyle) : 0
      const g = task.kind === 'draw' ? { x: from.x, y: from.y } : grip(from)
      const work = (task.kind === 'draw' ? P.draw : P.drag)
      const head = typeAt(after, 0)
      const drop = task.kind === 'draw' ? { x: task.to.x + task.to.w, y: task.to.y + task.to.h } : grip(task.to)
      let best = null
      for (const c of cast) {
        if ((c.role === 'reviewer' && !shortHanded) || (hero && c.role === 'writer')) continue
        const s = st[c.id]
        const reach = s.t + fitts(Math.hypot(g.x - s.at.x, g.y - s.at.y), 40, P.fitts) / c.speed
        // The Writer only lends a hand if it is free again before the hero
        // lands, since retyping the hero is on the critical path.
        if (c.role === 'writer' && !hero) {
          const back = fitts(Math.hypot(head.x - drop.x, head.y - drop.y), 20, P.fitts) / c.speed
          if (reach + P.press + work / c.speed + P.release + back > done.hero + 0.1) continue
        }
        const cost = Math.max(reach, ready) - (task.structural && c.role === 'architect' ? P.roleBias : 0)
        if (!best || cost < best.cost) best = { c, cost }
      }
      const c = best.c
      const s = st[c.id]
      travel(c, g)
      wait(c, ready)
      press(c, P.press)
      // The block and the hand share these samples, so the block moves exactly
      // while it is dragged: a draw grows the frame from its top-left corner,
      // a move carries it by its grip.
      const n = P.steps
      const lane = task.kind === 'move' ? path(from, task.to, { n, bend: jit(P.bend / 2) }) : null
      const pts = []
      for (let i = 1; i <= n; i++) {
        const e = ease(i / n)
        const r = lane
          ? { x: lane[i - 1].x, y: lane[i - 1].y, w: from.w + (task.to.w - from.w) * e, h: from.h + (task.to.h - from.h) * e }
          : { x: from.x, y: from.y, w: Math.max(1, from.w * e), h: Math.max(1, from.h * e) }
        pts.push({ u: i / n, ...(lane ? grip(r) : { x: r.x + r.w, y: r.y + r.h }), rect: r })
      }
      const t0 = s.t
      const dur = (task.kind === 'draw' ? P.draw : P.drag) / c.speed
      s.segs.push({ kind: 'drag', t0, t1: t0 + dur, from: s.at, pts })
      s.t = t0 + dur
      s.at = { x: pts.at(-1).x, y: pts.at(-1).y }
      events.push({ kind: task.kind, block: task.block, t0, t1: s.t, pts, from: task.from, to: task.to, cast: c.id })
      press(c, P.release)
      if (hero) done.hero = s.t
    } else if (task.kind === 'type') {
      const c = role('writer')
      const head = typeAt(after, 0)
      travel(c, { x: head.x + 2, y: head.y }, 20)
      wait(c, Math.max(done.hero, done.restyle))
      const s = st[c.id]
      const from = s.at
      const t0 = s.t
      const times = []
      const pts = []
      for (let i = 0; i < glyphs(task.copy).length; i++) {
        s.t += P.typeMin + rand() * (P.typeMax - P.typeMin)
        times.push(s.t)
        const p = typeAt(after, i + 1)
        pts.push({ t: s.t, x: p.x + 2, y: p.y })
      }
      s.segs.push({ kind: 'type', t0, t1: s.t, from, pts })
      s.at = { x: pts.at(-1).x, y: pts.at(-1).y }
      events.push({ kind: 'type', t0: times[0], t1: s.t, times, cast: c.id, copy: task.copy, layout: after.id })
    } else if (task.kind === 'review') {
      const c = role('reviewer')
      // It waits out of the way, then sweeps the board corner to corner.
      travel(c, ctx.watch)
      const busy = Math.max(0, ...cast.filter((x) => x !== c).map((x) => st[x.id].t))
      wait(c, busy - P.reviewLead)
      for (const p of ctx.sweep) travel(c, p, 200)
      const t0 = st[c.id].t
      press(c, P.check)
      events.push({ kind: 'review', t0, t1: st[c.id].t, cast: c.id })
    }
  }

  // Everyone stops where they finished and fades together.
  const stop = Math.max(...cast.map((c) => st[c.id].t))
  const k = Math.min(1, (ctx.budget - P.fade) / stop)
  const at = (x) => ctx.start + x * k
  const timed = (o) => ({
    ...o,
    ...(o.t0 !== undefined && { t0: at(o.t0) }),
    ...(o.t1 !== undefined && { t1: at(o.t1) }),
    ...(o.times && { times: o.times.map(at) }),
    ...(o.pts && { pts: o.pts.map((p) => (p.t !== undefined ? { ...p, t: at(p.t) } : p)) }),
  })
  return {
    start: ctx.start,
    swarmEnd: at(P.swarm),
    stop: at(stop),
    end: at(stop) + P.fade,
    origin,
    spawn,
    cursors: Object.fromEntries(cast.map((c) => [c.id, st[c.id].segs.map(timed)])),
    events: events.map(timed),
  }
}

// ------------------------------------------------------------------- show -----

/**
 * The whole timeline: the first build, then `cycles` rounds through every
 * other layout and back to the first, which is where it rests.
 */
export function show(spec) {
  const { layouts, blocks, cast, preset: P, geo } = spec
  for (const r of ['architect', 'writer', 'reviewer']) {
    if (!cast.some((c) => c.role === r)) throw new Error(`swarm: the cast needs a ${r}`)
  }
  if (!blocks.some((b) => b.id === 'hero')) throw new Error('swarm: the blocks need a hero, which carries the headline')
  for (const l of layouts) {
    for (const b of blocks) if (!l.rects[b.id]) throw new Error(`swarm: layout "${l.id}" has no rect for block "${b.id}"`)
  }
  const glyph = geo.headSize * 0.6
  const typeAt = (layout, n) => {
    const r = layout.rects.hero
    return { x: r.x + geo.pad + n * glyph, y: r.y + geo.headY - geo.headSize * 0.35 }
  }
  const grip = (r) => ({ x: r.x + Math.min(geo.grip.x, r.w / 2), y: r.y + Math.min(geo.grip.y, r.h / 2) })
  const seq = [layouts[0]]
  for (let i = 0; i < spec.cycles; i++) seq.push(...layouts.slice(1), layouts[0])
  const builds = []
  let t = P.lead
  seq.forEach((to, i) => {
    const from = seq[i - 1] ?? null
    const s = schedule(plan(from, to, blocks), cast, {
      start: t,
      origin: from ? geo.origins[(i - 1) % geo.origins.length] : geo.introOrigin,
      budget: from ? P.budget : P.intro,
      preset: P,
      seed: spec.seed + i * 7919,
      grip,
      typeAt,
      before: from,
      after: to,
      guideAt: geo.guideAt,
      watch: geo.watch,
      sweep: geo.sweep,
    })
    builds.push({ ...s, from, to })
    t = s.end + P.hold
  })
  return { builds, total: f2(builds.at(-1).end + P.tail) }
}

// ---------------------------------------------------------------- tracks -----
//
// A track is a list of [time, value] stops for one element. It becomes one
// @keyframes rule over the whole show, timed linear: the easing is already in
// the spacing of the stops.

const pct = (t, total) => +((Math.min(Math.max(t, 0), total) / total) * 100).toFixed(3)

function frames(stops, total, fmt) {
  const out = []
  for (const [t, v] of [...stops].sort((a, b) => a[0] - b[0])) {
    const p = pct(t, total)
    const s = fmt(v)
    if (out.length && out.at(-1).p === p) out.at(-1).s = s
    else out.push({ p, s })
  }
  // Drop the middle of any run of equal values.
  const lean = out.filter((o, i) => i === 0 || i === out.length - 1 || out[i - 1].s !== o.s || out[i + 1].s !== o.s)
  if (lean[0].p > 0) lean.unshift({ p: 0, s: lean[0].s })
  if (lean.at(-1).p < 100) lean.push({ p: 100, s: lean.at(-1).s })
  return lean.map((o) => `${o.p}%{${o.s}}`).join('')
}

/** Visible inside each [t0, t1] window (t1 may be Infinity), hidden elsewhere. */
function windows(list, total, { fadeIn = 0.06, fadeOut = 0.06 } = {}) {
  const stops = [[0, 0]]
  for (const [a, b] of list) {
    stops.push([a - 0.002, 0], [a + fadeIn, 1])
    if (b !== Infinity) stops.push([b, 1], [b + fadeOut, 0])
  }
  const rest = list.length && list.at(-1)[1] === Infinity ? 1 : 0
  stops.push([total, rest])
  return { body: frames(stops, total, (v) => `opacity:${v}`), rest }
}

// ----------------------------------------------------------------- draw -----

/** The cursor: a dart, not an arrow, flying its name on a swallowtail flag. */
const flag = (c) => f2(measure(c.name, 10, { mono: true }) + 19)

function cursorShape(c, col, t, k) {
  const w = flag(c)
  return `<g class="${k}-q o0"><path d="M0 0L13.5 5.4 7 7.2 5.2 13.6Z" fill="${col.fill}" stroke="${t.bg}" stroke-width="1.6" stroke-linejoin="round"/></g>
<g class="${k}-f"><g transform="translate(10 14)"><path d="M0 2a2 2 0 0 1 2-2H${w}l-5 9 5 9H2a2 2 0 0 1-2-2Z" fill="${col.fill}"/>${text(c.name, { x: 7, y: 12.6, size: 10, weight: 600, fill: col.ink, mono: true })}</g></g>`
}

// The hero's own layer: its label, accent and avatar per layout token set,
// drawn at the smallest size any layout gives it. `tl` is pinned to the
// top-left corner, `tr` to the top-right. Other blocks carry only their label
// here; their contents are fitted per size below.
function contents(b, base, t, look, layouts, about = []) {
  const label = (fill, y = 16) => text(b.label, { x: 12, y, size: 10, weight: 600, fill, mono: true })
  const bar = (x, y, w, h, fill) => rect({ x, y, w, h, r: h / 2, fill })
  if (b.id !== 'hero') return { tl: label(t.muted) }
  // Two lines under the headline, fitted to the narrowest hero any layout
  // gives (minus the avatar): the role, then the next fact if there is room.
  const narrowest = Math.min(...layouts.map((l) => l.rects.hero.w))
  const n = Math.floor((narrowest - 24) / (9.5 * GLYPH))
  const sub = about.length ? lines(about[0], n, 2) : []
  if (sub.length < 2 && about[1]) sub.push(cut(about[1], n))
  const tl = layouts
    .map((l) => {
      const k = look.tokens[l.id]
      const body = sub.length
        ? sub.map((line, i) => text(line, { x: 12, y: 64 + i * 12, size: 9.5, fill: k.label, mono: true })).join('')
        : `${bar(12, 60, 150, 5, k.bar)}${bar(12, 70, 104, 5, k.bar)}`
      return `<g class="tk-${l.id}"${l === layouts[0] ? '' : ' opacity="0"'}>${label(k.label, 17)}${bar(12, 50, 28, 3, t.accent)}${body}</g>`
    })
    .join('')
  const tr = layouts.map((l) => `<g class="tk-${l.id}"${l === layouts[0] ? '' : ' opacity="0"'}><circle cx="-24" cy="24" r="13" fill="${look.tokens[l.id].bar}"/></g>`).join('')
  return { tl, tr }
}

// ------------------------------------------------------------- contents -----
//
// A block's real contents (link names, project titles, topics, logos, the
// app's figures), drawn once for each size the layouts give it and fitted to
// that size: chips flow and wrap, cards fill a grid, and whatever does not
// fit is counted in a "+N" chip. A block shows the version for the size it
// rests at; while it is carried only its label shows.

const GLYPH = 0.6 // mono advance, in em
const mw = (s, size) => glyphs(s).length * size * GLYPH

/** Up to `max` lines of at most `n` glyphs, broken at spaces; a cut ends in … */
function lines(s, n, max) {
  const out = []
  let line = ''
  const words = String(s).split(' ')
  for (let i = 0; i < words.length; i++) {
    const next = line ? `${line} ${words[i]}` : words[i]
    if (glyphs(next).length <= n) {
      line = next
      continue
    }
    if (line) out.push(line)
    line = words[i]
    if (out.length === max) {
      line = ''
      out[max - 1] = cut(`${out[max - 1]} ${words.slice(i).join(' ')}`, n)
      break
    }
  }
  if (line) out.push(line)
  if (out.length > max) out.splice(max - 1, out.length, cut(out.slice(max - 1).join(' '), n))
  return out.map((l) => cut(l, n))
}
const cut = (s, n) => (glyphs(s).length <= n ? s : `${glyphs(s).slice(0, Math.max(1, n - 1)).join('').trimEnd()}…`)

/**
 * Flow boxes of width `w` left to right inside `box`, wrapping rows; if they
 * do not all fit, the last places are given up for a "+N" box of width
 * `more(N)`. Returns the placed items, and `rest` (N) with its position.
 */
function flow(items, box, more) {
  const { x0, y0, x1, y1, h, gap } = box
  const out = []
  let x = x0
  let y = y0
  for (const it of items) {
    if (x + it.w > x1 && x > x0) {
      x = x0
      y += h + gap
    }
    if (y + h > y1 || x + it.w > x1) break
    out.push({ ...it, x, y })
    x += it.w + gap
  }
  let rest = null
  while (out.length < items.length) {
    const n = items.length - out.length
    const last = out.at(-1)
    const at = last ? { x: last.x + last.w + gap, y: last.y } : { x: x0, y: y0 }
    if (at.x + more(n) <= x1 || !last) {
      rest = { n, ...at }
      break
    }
    out.pop()
  }
  return { out, rest }
}

function fill(id, w, h, t, data, logo) {
  // A thin block puts its contents on the label's line.
  const inline = h < 52
  const labelW = { links: mw('Links', 10), projects: mw('Projects', 10), learning: mw('Learning', 10), stack: mw('Stack', 10), shasroi: mw('Shasroi Bazar', 10) }[id] ?? 0
  const area = inline ? { x0: 12 + labelW + 10, y0: 0, x1: w - 10, y1: h } : { x0: 12, y0: 26, x1: w - 12, y1: h - 8 }
  const aw = area.x1 - area.x0
  const ah = area.y1 - area.y0
  const chip = (label, x, y, ch, { strong = false } = {}) =>
    `${rect({ x, y, w: mw(label, 9) + 12, h: ch, r: ch / 2, fill: strong ? t.accentSoft : t.surface, stroke: strong ? undefined : t.line })}${text(label, { x: x + 6, y: y + ch / 2 + 3.2, size: 9, weight: strong ? 600 : 400, fill: strong ? t.accent : t.muted, mono: true })}`
  const moreChip = (n, x, y, ch) => `${rect({ x, y, w: mw(`+${n}`, 9) + 12, h: ch, r: ch / 2, fill: 'none', stroke: t.border, style: 'stroke-dasharray:2 2' })}${text(`+${n}`, { x: x + 6, y: y + ch / 2 + 3.2, size: 9, fill: t.muted, mono: true })}`
  const chipRow = (labels, strong = () => false) => {
    const ch = 14
    const top = Math.min((h - ch) / 2, 5)
    const box = inline ? { ...area, y0: top, y1: top + ch, h: ch, gap: 4 } : { ...area, h: ch, gap: 4 }
    const items = labels.map((label, i) => ({ label, i, w: mw(label, 9) + 12 }))
    const { out, rest } = flow(items, box, (n) => mw(`+${n}`, 9) + 12)
    return out.map((it) => chip(it.label, it.x, it.y, ch, { strong: strong(it.i) })).join('') + (rest ? moreChip(rest.n, rest.x, rest.y, ch) : '')
  }

  if (id === 'links') return chipRow(data.links.map((l) => l.label), (i) => data.links[i].primary)

  if (id === 'learning') {
    if (inline || ah < 34) return chipRow(data.learning)
    const rowH = 16
    const rows = Math.max(1, Math.floor((ah + 2) / rowH))
    const shown = data.learning.length > rows ? rows - 1 : data.learning.length
    const n = Math.floor((aw - 14) / (9.5 * GLYPH))
    const out = data.learning.slice(0, shown).map((topic, i) => {
      const y = area.y0 + i * rowH
      return `${rect({ x: area.x0, y: y + 3, w: 6, h: 6, r: 1.5, fill: t.accent })}${text(cut(topic, n), { x: area.x0 + 13, y: y + 9.5, size: 9.5, fill: t.ink, mono: true })}`
    })
    if (shown < data.learning.length) out.push(text(`+${data.learning.length - shown} more`, { x: area.x0 + 13, y: area.y0 + shown * rowH + 9.5, size: 9, fill: t.muted, mono: true }))
    return out.join('')
  }

  if (id === 'projects') {
    if (inline || ah < 56) return chipRow(data.projects)
    const gap = 6
    const cols = Math.max(1, Math.floor((aw + gap) / (76 + gap)))
    const maxRows = Math.max(1, Math.floor((ah + gap) / (30 + gap)))
    const cells = cols * maxRows
    const n = data.projects.length
    const rows = Math.min(maxRows, Math.ceil(n / cols))
    const cw = (aw - (cols - 1) * gap) / cols
    const chh = Math.min((ah - (rows - 1) * gap) / rows, 64)
    const shown = n > cells ? cells - 1 : n
    const per = Math.floor((cw - 12) / (9 * GLYPH))
    const out = []
    for (let i = 0; i < Math.min(n, cells); i++) {
      const x = area.x0 + (i % cols) * (cw + gap)
      const y = area.y0 + Math.floor(i / cols) * (chh + gap)
      if (i === shown) {
        out.push(`${rect({ x, y, w: f2(cw), h: f2(chh), r: 3, fill: 'none', stroke: t.border, style: 'stroke-dasharray:3 3' })}${text(`+${n - shown} more`, { x: x + 6, y: y + 13, size: 9, fill: t.muted, mono: true })}`)
        break
      }
      const title = lines(data.projects[i], per, chh >= 30 ? 2 : 1)
      const bars = chh >= 27 + 11 * title.length ? rect({ x: x + 6, y: f2(y + chh - 9), w: f2(cw * 0.45), h: 3, r: 1.5, fill: t.line }) : ''
      out.push(`${rect({ x, y, w: f2(cw), h: f2(chh), r: 3, fill: t.surface, stroke: t.line })}${title.map((l, j) => text(l, { x: x + 6, y: y + 13 + j * 11, size: 9, weight: 600, fill: t.ink, mono: true })).join('')}${bars}`)
    }
    return out.join('')
  }

  if (id === 'stack') {
    const size = inline ? Math.min(16, h - 8) : ah >= 60 ? 22 : 18
    const top = Math.min((h - size) / 2, 4)
    const box = inline ? { ...area, y0: top, y1: top + size, h: size, gap: 4 } : { ...area, h: size, gap: 6 }
    const items = data.stack.logos.map((name) => ({ name, w: size }))
    const extra = data.stack.total - data.stack.logos.length
    const moreW = (n) => mw(`+${n}`, 9) + 12
    const { out, rest } = flow(items, box, (n) => moreW(n + extra))
    const pad = Math.round(size * 0.16)
    const tiles = out.map((it) => `${rect({ x: it.x, y: it.y, w: size, h: size, r: 4, fill: t.tile, stroke: t.tileStroke === 'none' ? undefined : t.tileStroke })}${logo(it.name, it.x + pad, it.y + pad, size - 2 * pad)}`)
    const left = (rest?.n ?? 0) + extra
    const tail = out.at(-1)
    const at = rest ?? (tail ? { x: tail.x + size + box.gap, y: tail.y } : { x: area.x0, y: box.y0 })
    const fits = at.x + moreW(left) <= area.x1
    const more = left && fits ? `${rect({ x: at.x, y: at.y + (size - 14) / 2, w: moreW(left), h: 14, r: 7, fill: 'none', stroke: t.border, style: 'stroke-dasharray:2 2' })}${text(`+${left}`, { x: at.x + 6, y: at.y + size / 2 + 3.2, size: 9, fill: t.muted, mono: true })}` : ''
    return tiles.join('') + more
  }

  if (id === 'shasroi') {
    const rowH = 15
    const colW = 160
    const cols = Math.max(1, Math.floor((aw + 16) / (colW + 16)))
    const rows = Math.max(1, Math.floor((ah + 3) / rowH))
    const cw = (aw - (cols - 1) * 16) / cols
    const out = data.shasroi.slice(0, cols * rows).map(([key, value], i) => {
      const x = area.x0 + Math.floor(i / rows) * (cw + 16)
      const y = area.y0 + (i % rows) * rowH + 9
      return `${text(key, { x, y, size: 9, fill: t.muted, mono: true })}${text(value, { x: f2(x + cw), y, size: 9, weight: 600, fill: t.ink, anchor: 'end', mono: true })}`
    })
    const badge = `${rect({ x: w - 54, y: 8, w: 42, h: 15, r: 7.5, fill: t.accent })}${text('Spike', { x: w - 33, y: 18.6, size: 9, weight: 600, fill: t.accentInk, anchor: 'middle', mono: true })}`
    return out.join('') + badge
  }
  return ''
}

/**
 * One theme's drawing of the show. `spec` carries the cast, blocks, layouts
 * (with rects for this geometry), preset, seed and geometry; `look` the
 * cast colours and each layout's tokens for this theme.
 */
export function swarm(spec, t, look) {
  const { blocks, cast, layouts } = spec
  const first = layouts[0]

  // Chrome first: the button is where most rebuilds start.
  const g0 = spec.geo
  const btn = { w: f2(12 + measure('Rebuild', 12.5, { weight: 500 }) + 8 + 16 + 8), h: 28, y: g0.barY }
  btn.x = f2(g0.w - g0.margin - btn.w)
  // The click lands on the button's word, left of centre, so the cast's
  // flags fit inside the panel when they converge on it.
  const press = { x: f2(btn.x + 14), y: btn.y + btn.h / 2, button: true }
  const geo = { ...g0, origins: g0.origins.map((o) => (o === 'button' ? press : o)) }
  const { builds, total } = show({ ...spec, geo })
  const glyph = geo.headSize * 0.6
  const css = []
  const anim = (k, body, extra = '') => css.push(`.${k}{animation:${k} ${total}s linear both${extra}}@keyframes ${k}{${body}}`)
  const shown = (k, list, opts) => {
    const w = windows(list, total, opts)
    anim(k, w.body, w.rest ? '' : ';opacity:0')
  }
  const colOf = (id) => look.cast[id]
  // Each logo is defined once and placed with <use>, however often it shows.
  const logos = new Map()
  const logo = (name, x, y, size) => {
    if (!logos.has(name)) logos.set(name, icon(name, { x: 0, y: 0, size: 16, t, onLight: true }).replace(/^<svg x="0" y="0" width="16" height="16"/, `<svg id="lg-${name}"`))
    return `<use href="#lg-${name}" x="${f2(x)}" y="${f2(y)}" width="${size}" height="${size}"/>`
  }
  const events = builds.flatMap((bd) => bd.events.map((e) => ({ ...e, bd })))

  // ---- blocks: position (frame and contents), size (frame only), rings.
  const blockEls = blocks.map((b) => {
    const base = first.rects[b.id]
    const k = `b-${b.id}`
    const stops = [[0, base]]
    const rings = new Map()
    let drawn = 0
    let ready = 0
    for (const e of events) {
      if (e.block !== b.id) continue
      if (e.kind === 'draw') {
        drawn = e.t0
        ready = e.t1
        stops.push([e.t0 - 0.002, { ...base, w: 1, h: 1 }])
      } else stops.push([e.t0, e.from])
      e.pts.forEach((p) => stops.push([e.t0 + (e.t1 - e.t0) * p.u, p.rect]))
      if (!rings.has(e.cast)) rings.set(e.cast, [])
      rings.get(e.cast).push([e.t0 - 0.06, e.t1 + 0.12])
    }
    stops.push([total, base])
    anim(`${k}-m`, frames(stops, total, (r) => `transform:translate(${f2(r.x - base.x)}px,${f2(r.y - base.y)}px)`))
    anim(`${k}-s`, frames(stops, total, (r) => `transform:scale(${+(r.w / base.w).toFixed(4)},${+(r.h / base.h).toFixed(4)})`))
    const { tl, tr } = contents(b, base, t, look, layouts, spec.content?.hero)
    if (tr) anim(`${k}-r`, frames(stops, total, (r) => `transform:translate(${f2(r.x + r.w - base.x - base.w)}px,${f2(r.y - base.y)}px)`))
    shown(`${k}-v`, [[drawn, Infinity]], { fadeIn: 0.01 })
    shown(`${k}-c`, [[ready, Infinity]], { fadeIn: 0.2 })
    // Fitted contents, one version per size, swapped while the block is
    // carried: the old one folds away at the press, the new one fills in at
    // the drop.
    let fitted = ''
    if (spec.content && b.id !== 'hero') {
      const sizes = [...new Set(layouts.map((l) => `${l.rects[b.id].w}x${l.rects[b.id].h}`))]
      const open = new Map(sizes.map((z) => [z, []]))
      const sz = (r) => `${r.w}x${r.h}`
      for (const e of events) {
        if (e.block !== b.id) continue
        if (e.kind === 'draw') open.get(sz(e.to)).push([e.t1, Infinity])
        else {
          const cur = open.get(sz(e.from)).at(-1)
          if (cur) cur[1] = e.t0 - 0.04
          open.get(sz(e.to)).push([e.t1, Infinity])
        }
      }
      fitted = sizes
        .map((z, i) => {
          const [w, h] = z.split('x').map(Number)
          shown(`${k}-x${i}`, open.get(z), { fadeIn: 0.2, fadeOut: 0.08 })
          const rest = open.get(z).at(-1)?.[1] === Infinity
          return `<g class="${k}-x${i}"${rest ? '' : ' opacity="0"'}>${fill(b.id, w, h, t, spec.content, logo)}</g>`
        })
        .join('')
    }
    const ringEls = [...rings].map(([id, list]) => {
      shown(`${k}-g-${id}`, list, { fadeIn: 0.05, fadeOut: 0.12 })
      return `<rect class="${k}-g-${id}" width="${base.w}" height="${base.h}" fill="none" stroke="${colOf(id).fill}" stroke-width="2" vector-effect="non-scaling-stroke"/>`
    })
    const frame =
      b.id === 'hero'
        ? layouts.map((l) => `<rect class="tk-${l.id}"${l === first ? '' : ' opacity="0"'} width="${base.w}" height="${base.h}" fill="${look.tokens[l.id].fill}" stroke="${t.border}" vector-effect="non-scaling-stroke"/>`).join('')
        : `<rect width="${base.w}" height="${base.h}" fill="${t.bg}" stroke="${t.border}" vector-effect="non-scaling-stroke"/>`
    return `<g class="${k}-v" transform="translate(${base.x} ${base.y})">
<g class="${k}-m"><g class="${k}-s o0">${frame}${ringEls.join('')}</g></g>
<g class="${k}-m"><g class="${k}-c">${tl}</g>${fitted}</g>${tr ? `\n<g class="${k}-r"><g class="${k}-c" transform="translate(${base.w} 0)">${tr}</g></g>` : ''}
</g>`
  })

  // ---- hero tokens, crossfaded when the Designer restyles (or, with no
  // Designer, when the hero lands).
  const tokenAt = [[0, first.id]]
  for (const e of events) {
    if (e.kind !== 'restyle') continue
    const land = e.deferred ? events.find((x) => x.bd === e.bd && x.kind === 'move' && x.block === 'hero') : null
    const cleared = events.find((x) => x.bd === e.bd && x.kind === 'select')
    tokenAt.push([e.deferred ? (land?.t1 ?? cleared?.t1 ?? e.bd.swarmEnd) : e.t1 - 0.1, e.to])
  }
  for (const l of layouts) {
    shown(`tk-${l.id}`, tokenAt.flatMap(([at, id], i) => (id === l.id ? [[at, tokenAt[i + 1]?.[0] ?? Infinity]] : [])), { fadeIn: 0.16, fadeOut: 0.16 })
  }

  // ---- the headline, one glyph per element: each shows from its keystroke
  // until the Writer clears it, and the copy of the resting layout stays.
  const runs = new Map(layouts.map((l) => [l.id, []]))
  const selects = []
  const typing = []
  for (const e of events) {
    if (e.kind === 'type') {
      runs.get(e.layout).push({ times: e.times, clear: Infinity })
      typing.push(e)
    }
    if (e.kind === 'select') {
      // Close whatever is on screen, whichever layout typed it.
      for (const list of runs.values()) for (const r of list) if (r.clear === Infinity && r.times[0] < e.t0) r.clear = e.t1
      selects.push(e)
    }
  }
  const glyphEls = layouts.flatMap((l) =>
    glyphs(l.copy).flatMap((ch, i) => {
      if (ch === ' ') return []
      const k = `ch-${l.id}-${i}`
      shown(k, runs.get(l.id).map((r) => [r.times[i], r.clear]), { fadeIn: 0.002, fadeOut: 0.002 })
      return [text(ch, { x: geo.pad + i * glyph, y: geo.headY, size: geo.headSize, weight: 600, fill: look.tokens[l.id].ink, mono: true, cls: k })]
    }),
  )
  const selEls = selects.map((e, i) => {
    shown(`sel-${i}`, [[e.t0, e.t1]], { fadeIn: 0.05, fadeOut: 0.002 })
    return rect({ x: geo.pad - 2, y: geo.headY - geo.headSize * 0.85, w: f2(glyphs(e.copy).length * glyph + 4), h: f2(geo.headSize * 1.15), r: 2, fill: colOf(e.cast).fill, cls: `sel-${i}`, style: 'fill-opacity:.32' })
  })
  // The Writer's caret steps one glyph per keystroke.
  const writer = cast.find((c) => c.role === 'writer')
  const caretStops = [[0, 0]]
  for (const e of typing) {
    caretStops.push([e.t0 - 0.15, 0])
    e.times.forEach((tt, i) => caretStops.push([tt - 0.002, i], [tt, i + 1]))
  }
  caretStops.push([total, 0])
  shown('caret-v', typing.map((e) => [e.t0 - 0.15, e.t1 + 0.35]), { fadeIn: 0.002, fadeOut: 0.002 })
  anim('caret-x', frames(caretStops, total, (n) => `transform:translateX(${f2(n * glyph)}px)`))
  const caretEl = `<g class="caret-v"><g class="caret-x">${rect({ x: geo.pad, y: geo.headY - geo.headSize * 0.85, w: 2, h: f2(geo.headSize * 1.1), fill: colOf(writer.id).fill })}</g></g>`
  const hb = first.rects.hero
  const copyEl = `<g transform="translate(${hb.x} ${hb.y})"><g class="b-hero-m">${selEls.join('')}${glyphEls.join('')}${caretEl}</g></g>`

  // ---- the Planner's grid, the Designer's swatches, the Reviewer's tick.
  const planner = cast.find((c) => c.role === 'planner')
  const guideEvents = events.filter((e) => e.kind === 'guide')
  let guideEl = ''
  if (planner && guideEvents.length) {
    shown('guides', guideEvents.map((e) => [e.t0, e.t1]), { fadeIn: 0.1, fadeOut: 0.25 })
    const { x, y, w, h } = geo.content
    const cols = geo.columns
    const cw = (w - (cols - 1) * 8) / cols
    const fill = colOf(planner.id).fill
    guideEl = `<g class="guides">${Array.from({ length: cols }, (_, i) => rect({ x: f2(x + i * (cw + 8)), y, w: f2(cw), h, fill, style: 'fill-opacity:.07' })).join('')}${rect({ x: x - 0.5, y: y - 0.5, w: w + 1, h: h + 1, r: 2, stroke: fill, sw: 1, style: 'stroke-dasharray:4 4' })}</g>`
  }
  const popEls = events
    .filter((e) => e.kind === 'restyle' && !e.deferred)
    .map((e, i) => {
      shown(`pop-${i}`, [[e.t0 - 0.06, e.t1 + 0.1]], { fadeIn: 0.08, fadeOut: 0.12 })
      const ring = colOf(e.cast).fill
      const dots = layouts.map((l, j) => `<circle cx="${13 + j * 16}" cy="12" r="5.5" fill="${look.tokens[l.id].swatch}" stroke="${l.id === e.to ? ring : t.border}" stroke-width="${l.id === e.to ? 2 : 1}"/>`)
      return `<g class="pop-${i}" transform="translate(${f2(e.at.x - 70)} ${f2(e.at.y + 16)})">${rect({ x: 0, y: 0, w: 26 + (layouts.length - 1) * 16, h: 24, r: 6, fill: t.pill, stroke: t.pillStroke })}${dots.join('')}</g>`
    })
  const reviewer = cast.find((c) => c.role === 'reviewer')
  shown('tick', events.filter((e) => e.kind === 'review').map((e) => [e.t0, e.bd.stop + 0.2]), { fadeIn: 0.08, fadeOut: 0.25 })
  const tickLabel = '✓ Reviewed'
  const tickW = f2(measure(tickLabel, 10, { mono: true }) + 16)
  const tickEl = (x, y) => `<g class="tick" transform="translate(${x} ${y})">${rect({ x: 0, y: 0, w: tickW, h: 20, r: 10, fill: colOf(reviewer.id).fill })}${text(tickLabel, { x: 8, y: 13.6, size: 10, weight: 600, fill: colOf(reviewer.id).ink, mono: true })}</g>`

  // ---- the click that starts each rebuild: a ripple where it lands, and the
  // Rebuild button pressed when it lands there.
  const clicks = builds.slice(1).map((bd, i) => ({ at: bd.origin, t: bd.start, k: `rip-${i}` }))
  const rippleEls = clicks.map((c) => {
    anim(c.k, frames([[0, 0], [c.t - 0.002, 0], [c.t, 1], [c.t + 0.5, 2], [total, 2]], total, (s) => (s === 1 ? 'opacity:.9;transform:scale(.25)' : s === 2 ? 'opacity:0;transform:scale(1.7)' : 'opacity:0;transform:scale(.25)')), ';opacity:0')
    return `<g transform="translate(${c.at.x} ${c.at.y})"><circle class="${c.k} o0" r="16" fill="none" stroke="${t.accent}" stroke-width="2"/></g>`
  })
  const onButton = clicks.filter((c) => c.at.button)
  anim('rb', frames([[0, 1], ...onButton.flatMap((c) => [[c.t - 0.002, 1], [c.t + 0.06, 0.94], [c.t + 0.2, 1]]), [total, 1]], total, (s) => `transform:scale(${s})`), ';transform-box:fill-box;transform-origin:center')

  // ---- the layout chips: the active one switches at the click.
  // Its plain label shows only while it is inactive, so the two never overlap.
  const chipAt = [[0, first.id], ...builds.slice(1).map((bd) => [bd.start, bd.to.id])]
  for (const l of layouts) {
    const on = chipAt.flatMap(([at, id], i) => (id === l.id ? [[at, chipAt[i + 1]?.[0] ?? Infinity]] : []))
    const off = []
    let from = 0
    for (const [a, b] of on) {
      if (a > from) off.push([from, a])
      from = b
    }
    if (from !== Infinity) off.push([from, Infinity])
    shown(`chip-${l.id}`, on, { fadeIn: 0.12, fadeOut: 0.12 })
    shown(`chip-off-${l.id}`, off, { fadeIn: 0.12, fadeOut: 0.12 })
  }

  // ---- cursors
  const cursorEls = cast.map((c, ci) => {
    const k = `cur-${c.id}`
    // The first build: each cursor flies in from below the board.
    let last = { x: f2(geo.board.x + ((ci + 1) * geo.board.w) / (cast.length + 1)), y: geo.board.y + geo.board.h + 6 }
    const pos = [[0, last]]
    const vis = []
    const downs = []
    for (const bd of builds) {
      const segs = bd.cursors[c.id]
      pos.push([bd.start - 0.002, last], [bd.swarmEnd, bd.spawn[c.id]])
      for (const sg of segs) {
        if (sg.from) pos.push([sg.t0, sg.from])
        if (sg.kind === 'travel' || sg.kind === 'drag') sg.pts.forEach((p) => pos.push([sg.t0 + (sg.t1 - sg.t0) * p.u, p]))
        if (sg.kind === 'type') sg.pts.forEach((p) => pos.push([p.t, p]))
        if (sg.kind === 'press' || sg.kind === 'drag') {
          const prev = downs.at(-1)
          if (prev && sg.t0 <= prev[1] + 0.001) prev[1] = sg.t1
          else downs.push([sg.t0, sg.t1])
        }
        if (sg.pts?.length) last = sg.pts.at(-1)
      }
      vis.push([bd.start, bd.stop])
    }
    pos.push([total, last])
    const squash = [[0, 1], ...downs.flatMap(([a, b]) => [[a, 1], [a + 0.05, 0.84], [b, 0.84], [b + 0.06, 1]]), [total, 1]]
    // The flag flips left of the pointer near the right edge, and above it
    // near the bottom, so it is never cut off.
    const flagW = flag(c)
    const side = (p) => ({ x: p.x + 10 + flagW > geo.w - 6 ? -(flagW + 16) : 0, y: p.y + 32 > geo.h - 6 ? -38 : 0 })
    anim(`${k}-f`, frames(pos, total, (p) => {
      const o = side(p)
      return `transform:translate(${o.x}px,${o.y}px)`
    }))
    anim(`${k}-p`, frames(pos, total, (p) => `transform:translate(${f2(p.x)}px,${f2(p.y)}px)`))
    anim(`${k}-q`, frames(squash, total, (s) => `transform:scale(${s})`))
    shown(`${k}-v`, vis, { fadeIn: 0.1, fadeOut: spec.preset.fade })
    return `<g class="${k}-v"><g class="${k}-p">${cursorShape(c, colOf(c.id), t, k)}</g></g>`
  })

  // ---- chrome: the panel, its title, the layout chips and the button.
  const { board } = geo
  const titleW = measure(spec.title, 15, { weight: 600 })
  const chipW = layouts.map((l) => f2(measure(l.label, 11, { mono: true }) + 20))
  const chipsW = chipW.reduce((a, b) => a + b, 0) + (layouts.length - 1) * 4
  let cx = geo.chipsAt === 'row' ? geo.margin : btn.x - 12 - chipsW
  const cy = geo.chipsAt === 'row' ? geo.barY + 40 : geo.barY + 2
  const chipEls = layouts.map((l, i) => {
    const x = cx
    cx += chipW[i] + 4
    return `<g class="chip-off-${l.id}"${l === first ? ' opacity="0"' : ''}>${text(l.label, { x: x + 10, y: cy + 16, size: 11, fill: t.muted, mono: true })}</g>
<g class="chip-${l.id}"${l === first ? '' : ' opacity="0"'}>${rect({ x, y: cy, w: chipW[i], h: 24, r: 12, fill: t.accentSoft })}${text(l.label, { x: x + 10, y: cy + 16, size: 11, weight: 600, fill: t.accent, mono: true })}</g>`
  })
  const sub = `${cast.length} agents rebuild this profile`
  const subX = f2(geo.margin + 4 + titleW + 12)
  const subtitle = geo.subtitle ? text(sub, { x: subX, y: geo.barY + 19, size: 11, fill: t.muted, mono: true }) : ''
  // The Reviewer's tick: after the subtitle, or at the end of the chip row.
  const tickAt = geo.subtitle
    ? { x: f2(subX + measure(sub, 11, { mono: true }) + 12), y: geo.barY + 4 }
    : { x: f2(geo.w - geo.margin - tickW), y: cy + 2 }

  return doc({
    w: geo.w,
    h: geo.h,
    label: spec.label,
    css: `.o0{transform-origin:0 0}\n${css.join('\n')}`,
    defs: `${[...logos.values()].join('')}<pattern id="dots" width="16" height="16" patternUnits="userSpaceOnUse"><circle cx="1" cy="1" r="1" fill="${t.line}"/></pattern>`,
    body: `${panel(t, { w: geo.w, h: geo.h, r: 18 })}
${text(spec.title, { x: geo.margin + 4, y: geo.barY + 19, size: 15, weight: 600, fill: t.ink })}
${subtitle}
${chipEls.join('\n')}
<g class="rb">${rect({ x: btn.x, y: btn.y, w: btn.w, h: btn.h, r: 8, fill: t.pill, stroke: t.pillStroke })}${text('Rebuild', { x: btn.x + 12, y: btn.y + 18.5, size: 12.5, weight: 500, fill: t.ink })}${rect({ x: f2(btn.x + btn.w - 24), y: btn.y + 6, w: 16, h: 16, r: 4, fill: t.surface, stroke: t.line })}${text('R', { x: f2(btn.x + btn.w - 16), y: btn.y + 17.5, size: 10, weight: 600, fill: t.muted, anchor: 'middle', mono: true })}</g>
${rect({ x: board.x, y: board.y, w: board.w, h: board.h, r: 12, fill: t.surface })}
${rect({ x: board.x, y: board.y, w: board.w, h: board.h, r: 12, fill: 'url(#dots)' })}
${guideEl}
${blockEls.join('\n')}
${copyEl}
${popEls.join('\n')}
${rippleEls.join('\n')}
${tickEl(tickAt.x, tickAt.y)}
${cursorEls.join('\n')}`,
  })
}
