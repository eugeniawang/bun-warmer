import { describe, expect, mock, test, tier } from 'claude-code/testing'
import type { On, PromptOrigin, TurnCompleteInput } from 'claude-code'

tier('user')

const MIN = 60 * 1000
const at = (y: number, mo: number, d: number, h: number, mi = 0) => new Date(y, mo - 1, d, h, mi, 0, 0).getTime()

function world(on: On, env: Record<string, string> = {}) {
  const status: Array<string | undefined> = []
  const uiCalls: Array<string | undefined> = []
  const bySid = new Map<string, Record<string, unknown>>()
  const files = new Map<string, string>()
  let sid = 'S1'
  on('env.get', ($, e) => ({ value: e.name === 'HOME' ? '/home/t' : env[e.name] }))
  let last: Record<string, unknown> = {}
  on('fs.write', ($, e) => {
    if (e.path.endsWith('.tmp')) files.set(e.path.replace(/\/\.([^/]+)\.tmp$/, '/$1'), e.text)
    try { const j = JSON.parse(e.text); if (j.statusText && e.path.endsWith('.tmp')) { status.push(j.statusText); last = j; if (typeof j.sessionId === 'string') bySid.set(j.sessionId, j) } } catch { /* not the state file */ }
    return { value: undefined }
  })
  on('fs.read', ($, e) => {
    const f = files.get(e.path)
    if (f === undefined) throw new Error('ENOENT')
    return { value: f as never }
  })
  on('process.run', () => ({ value: { exitCode: 0, stdout: '', stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }))
  on('session.start', ($, e) => ({ cwd: e.cwd }))
  on('session.id', () => ({ value: sid }))
  let authHook: (() => Promise<{ handle: string; kind: 'bearer' | 'api-key' } | null>) | null = null
  on('session.authorize', async () => ({ value: authHook ? await authHook() : { handle: 'h', kind: 'bearer' } }))
  on('session.messages', () => ({ value: [{ role: 'user', text: 'hi', toolUses: [] }] as never }))
  let usageHook: (() => Promise<{ tokens?: number; rateLimits?: Array<{ kind: string; percentUsed: number }> } | void>) | null = null
  on('session.usage', async () => {
    const over = usageHook ? await usageHook() : undefined
    const tokens = over && 'tokens' in over && over.tokens !== undefined ? over.tokens : 200000
    const rateLimits = over && 'rateLimits' in over && over.rateLimits !== undefined ? over.rateLimits : [{ kind: 'five_hour', percentUsed: 10 }]
    return { value: { startedAt: 0, context: { window: 1000000, tokens }, rateLimits } }
  })
  on('command.register', ($, e) => ({ value: { command: e.name } }))
  let agentsHook: (() => Promise<Array<{ id: string; status: string }>>) | null = null
  on('agent.list', async () => ({ value: (agentsHook ? await agentsHook() : []) as never }))
  on('ui.status', ($, e) => { uiCalls.push(e.text); return { value: undefined } })
  on('ui.log', () => ({ value: undefined }))
  on('turn.complete', ($, e) => ({ text: e.answer }))
  on('turn.step', async function* ($, e) { return { turnId: e.turnId, index: e.index, answer: '', toolUses: [], stopReason: 'end_turn', usage: null } as never })
  on('prompt.submit', ($, e) => ({ text: e.text }))
  on('session.end', ($, e) => ({ sessionId: e.sessionId }))
  on('session.compact', () => ({ messages: [{ role: 'user', text: 'summary', toolUses: [] }] as never }))
  let forkCalls = 0
  let forkHook: ((n: number) => Promise<void>) | null = null
  on('model.fork', async () => {
    const n = ++forkCalls
    if (forkHook) await forkHook(n)
    return { value: { isAnswered: true, text: 'warm', usage: { input_tokens: 2, output_tokens: 1, cache_read_input_tokens: 200000, cache_creation_input_tokens: 10 } } as never }
  })
  return {
    status, uiCalls,
    forks: () => forkCalls,
    state: (id?: string) => (id ? bySid.get(id) ?? {} : last),
    setSid: (id: string) => { sid = id },
    onFork: (f: (n: number) => Promise<void>) => { forkHook = f },
    onUsage: (f: () => Promise<{ tokens?: number; rateLimits?: Array<{ kind: string; percentUsed: number }> } | void>) => { usageHook = f },
    onAuth: (f: () => Promise<{ handle: string; kind: 'bearer' | 'api-key' } | null>) => { authHook = f },
    onAgents: (f: () => Promise<Array<{ id: string; status: string }>>) => { agentsHook = f },
  }
}

const start = { surface: null, isInteractive: false, cwd: '/work' } as const
const answer = () => ({ answer: 'ok', durationMs: 1000, isAborted: false, turnId: 't1', reason: 'answer' }) as TurnCompleteInput
const composer: PromptOrigin = { kind: 'composer' }

describe('status line: state, time left, next ping', () => {
  test('before the first turn: idle, window left, no ping time', async ($, on) => {
    mock.clock(on, { now: at(2026, 10, 14, 10) })
    const w = world(on)
    await $.session.start(start)
    expect(w.status.at(-1)).toBe('bun-warmer · idle · 3h00m left · waiting for the first turn')
  })

  test('right after a turn: warm, window left, ping in the interval', async ($, on) => {
    mock.clock(on, { now: at(2026, 10, 14, 10) })
    const w = world(on)
    await $.session.start(start)
    await $.turn.complete(answer())
    expect(w.status.at(-1)).toBe('bun-warmer · warm · 3h00m left · ping in 50m')
  })

  test('after a successful ping the cache is warm again with a fresh ping countdown and less window left', async ($, on) => {
    const clock = mock.clock(on, { now: at(2026, 10, 14, 10) })
    const w = world(on)
    await $.session.start(start)
    await $.turn.complete(answer())
    await clock.advance(51 * MIN) // the 10:50 ping fired
    expect(w.status.at(-1)).toBe('bun-warmer · warm · 2h10m left · ping in 50m')
  })

  test('a cache with no activity or ping for 60 minutes is cold', async ($, on) => {
    const clock = mock.clock(on, { now: at(2026, 10, 14, 21, 30) })
    const w = world(on, { BUN_WARMER_WINDOW_HOURS: '12', BUN_WARMER_MAX_HOURS: '24' })
    await $.session.start(start)
    await $.turn.complete(answer())
    await clock.advance(8 * 60 * MIN + 1 * MIN) // 05:31 next day, then the 06:00 check
    await clock.advance(30 * MIN)
    expect(w.status.at(-1)).toMatch(/^bun-warmer · cold · /)
  })

  test('quiet hours: a ping due in them is never promised, and the line stays one line', async ($, on) => {
    const clock = mock.clock(on, { now: at(2026, 10, 14, 22, 30) })
    const w = world(on, { BUN_WARMER_WINDOW_HOURS: '3' })
    await $.session.start(start)
    await $.turn.complete(answer()) // 22:30: the ping would be due 23:20, inside quiet hours
    expect(w.status.at(-1)).toBe('bun-warmer · warm · 3h00m left · quiet hours, no ping before the cache goes cold')
    expect(w.state().nextPingAt).toBeNull()
    await clock.advance(51 * MIN) // 23:21: the 23:20 ping was skipped; the cache goes cold at 23:30
    expect(w.status.at(-1)).toBe('bun-warmer · warm · 2h10m left · quiet hours, no ping before the cache goes cold in 10m')
    expect(w.status.at(-1)).not.toContain('\n')
    expect(w.state().nextPingAt).toBeNull()
    expect(w.state().lastPing).toBeNull()
  })

  test('activity during quiet hours with the ping due after them: the countdown is real and the ping goes out', async ($, on) => {
    const clock = mock.clock(on, { now: at(2026, 10, 15, 5, 20) })
    const w = world(on, { BUN_WARMER_WINDOW_HOURS: '3' })
    await $.session.start(start)
    await $.turn.complete(answer()) // 05:20, quiet until 06:00; the ping is due 06:10, warm until 06:20
    expect(w.status.at(-1)).toBe('bun-warmer · warm · 3h00m left · ping in 50m')
    expect(w.state().nextPingAt).not.toBeNull()
    await clock.advance(51 * MIN)
    expect((w.state().lastPing as { ok: boolean }).ok).toBe(true)
  })

  test('quiet hours that outlast the warm cache: no ping is promised', async ($, on) => {
    const clock = mock.clock(on, { now: at(2026, 10, 14, 23, 30) })
    const w = world(on, { BUN_WARMER_WINDOW_HOURS: '12', BUN_WARMER_MAX_HOURS: '24' })
    await $.session.start(start)
    await $.turn.complete(answer()) // 23:30: warm until 00:30, quiet until 06:00, window until 11:30
    expect(w.status.at(-1)).toMatch(/^bun-warmer · warm · 12h00m left · quiet hours, no ping before the cache goes cold$/)
  })

  test('a short interval whose ping falls in quiet hours is pushed to the end of them and promised truthfully', async ($, on) => {
    const clock = mock.clock(on, { now: at(2026, 10, 15, 5, 30) })
    const w = world(on, { BUN_WARMER_INTERVAL_MIN: '10', BUN_WARMER_WINDOW_HOURS: '3' })
    await $.session.start(start)
    await $.turn.complete(answer()) // 05:30: 05:40 is quiet, pushed to 06:00 (< 06:30 coldAt, < 08:30 expiresAt)
    expect(w.status.at(-1)).toBe('bun-warmer · warm · 3h00m left · ping in 30m')
    expect(w.state().nextPingAt).not.toBeNull()
    await clock.advance(11 * MIN) // 05:41: the 05:40 tick skipped for quiet hours and wrote the 05:40 status
    expect(w.status.at(-1)).toBe('bun-warmer · warm · 2h50m left · ping in 20m')
    expect(w.state().lastPing).toBeNull()
    await clock.advance(20 * MIN) // 06:01: the 06:00 ping went out
    expect((w.state().lastPing as { ok: boolean }).ok).toBe(true)
  })

  test('a ping due exactly when the window ends is not promised', async ($, on) => {
    const clock = mock.clock(on, { now: at(2026, 10, 14, 10) })
    const w = world(on, { BUN_WARMER_WINDOW_MIN: '50' })
    await $.session.start(start)
    await $.turn.complete(answer()) // 10:00: ping due 10:50 === expiresAt 10:50
    expect(w.status.at(-1)).toMatch(/no ping before the window ends$/)
    expect(w.state().nextPingAt).toBeNull()
    await clock.advance(51 * MIN)
    expect(w.state().lastPing).toBeNull()
  })

  test('a quiet-hours push that lands exactly on the window end is not promised', async ($, on) => {
    const clock = mock.clock(on, { now: at(2026, 10, 15, 5, 30) })
    const w = world(on, { BUN_WARMER_INTERVAL_MIN: '10', BUN_WARMER_WINDOW_MIN: '30' })
    await $.session.start(start)
    await $.turn.complete(answer()) // 05:30: 05:40 is quiet, pushed to 06:00 === expiresAt 06:00
    expect(w.status.at(-1)).toMatch(/no ping before the window ends$/)
    expect(w.state().nextPingAt).toBeNull()
    await clock.advance(31 * MIN)
    expect(w.state().lastPing).toBeNull()
  })

  test('a turn arriving while a ping is in flight shows ping sent, waiting for its answer until the ping returns', async ($, on) => {
    const clock = mock.clock(on, { now: at(2026, 10, 14, 10) })
    const w = world(on)
    let release!: () => void
    w.onFork(() => new Promise<void>(res => { release = res }))
    await $.session.start(start)
    await $.turn.complete(answer()) // 10:00
    await clock.advance(51 * MIN) // 10:51: the 10:50 ping started and is hanging
    await clock.advance(1 * MIN) // 10:52: a turn arrives while the ping is in flight
    await $.prompt.submit({ text: 'hi', wait: false, origin: composer })
    expect(w.status.at(-1)).toMatch(/ · ping sent, waiting for its answer$/)
    expect(w.state().nextPingAt).toBeNull()
    release()
    await clock.advance(1000)
    expect(w.status.at(-1)).toMatch(/ · ping in \d+m$/)
    expect(w.state().nextPingAt).not.toBeNull()
    expect((w.state().lastPing as { ok: boolean }).ok).toBe(true)
  })

  test('a hung ping writes ping sent, waiting for its answer even with no other event', async ($, on) => {
    const clock = mock.clock(on, { now: at(2026, 10, 14, 10) })
    const w = world(on)
    let release!: () => void
    w.onFork(() => new Promise<void>(res => { release = res }))
    await $.session.start(start)
    await $.turn.complete(answer()) // 10:00
    await clock.advance(51 * MIN) // 10:51: 10:50 ping started and is hanging, with no other event
    expect(w.forks()).toBe(1)
    expect(w.status.at(-1)).toMatch(/ · ping sent, waiting for its answer$/)
    expect(w.state().nextPingAt).toBeNull()
    release()
    await clock.advance(1000)
  })

  test('a slow ping answered before cold uses answer time for the status and schedule and sends the next ping before cold', async ($, on) => {
    const clock = mock.clock(on, { now: at(2026, 10, 14, 10) })
    const w = world(on)
    let release!: () => void
    w.onFork(n => n === 1 ? new Promise<void>(res => { release = res }) : Promise.resolve())
    await $.session.start(start)
    await $.turn.complete(answer()) // 10:00, window ends 13:00
    await clock.advance(51 * MIN) // 10:51: 10:50 ping is in flight
    await clock.advance(54 * MIN) // 11:45: still warm (cold at 11:50), nextPingAt 11:40 is already past
    release()
    await clock.advance(500)
    expect(w.status.at(-1)).not.toMatch(/ · ping in 50m$/)
    expect(w.status.at(-1)).toMatch(/ · ping in 0m$/)
    expect((w.state().lastPing as { atEpoch: number }).atEpoch).toBe(Math.floor(at(2026, 10, 14, 10, 50) / 1000))
    await clock.advance(2000) // 11:45:02.5: 1s timer fired and sent the second ping before 11:50
    expect(w.forks()).toBe(2)
    const last = w.state().lastPing as { atEpoch: number; ok: boolean }
    expect(last.ok).toBe(true)
    expect(last.atEpoch).toBeGreaterThanOrEqual(Math.floor(at(2026, 10, 14, 11, 45) / 1000))
    expect(last.atEpoch).toBeLessThan(Math.floor(at(2026, 10, 14, 11, 50) / 1000))
  })

  test('a slow ping answered after cold shows cold, sends no more pings, and does not spin every second', async ($, on) => {
    const clock = mock.clock(on, { now: at(2026, 10, 14, 10) })
    const w = world(on)
    let release!: () => void
    w.onFork(n => n === 1 ? new Promise<void>(res => { release = res }) : Promise.resolve())
    await $.session.start(start)
    await $.turn.complete(answer()) // 10:00, window ends 13:00
    await clock.advance(51 * MIN) // 10:51: 10:50 ping is in flight
    await clock.advance(64 * MIN) // 11:55: cache went cold at 11:50
    release()
    await clock.advance(500)
    const statusAtRelease = w.status.at(-1)
    const writesAfterRelease = w.status.length
    await clock.advance(55 * MIN) // 12:50, still before 13:00 expiry
    expect(w.status.length - writesAfterRelease).toBeLessThan(10)
    expect(statusAtRelease).toMatch(/^bun-warmer · cold · .* · cache cold, waiting for activity$/)
    expect(w.status.at(-1)).toMatch(/^bun-warmer · cold · .* · cache cold, waiting for activity$/)
    expect(w.state().nextPingAt).toBeNull()
    expect(w.forks()).toBe(1)
    await clock.advance(11 * MIN) // 13:01, past expiry
    expect(w.forks()).toBe(1)
  })

  test('F1: an overdue ping answered inside quiet hours does not promise a ping and sends no second fork before quiet hours end', async ($, on) => {
    const clock = mock.clock(on, { now: at(2026, 10, 14, 22, 0) })
    const w = world(on, { BUN_WARMER_INTERVAL_MIN: '10', BUN_WARMER_WINDOW_HOURS: '12', BUN_WARMER_MAX_HOURS: '24' })
    let release!: () => void
    w.onFork(n => n === 1 ? new Promise<void>(res => { release = res }) : Promise.resolve())
    await $.session.start(start)
    await $.turn.complete(answer()) // 22:00, ping due 22:10, quiet starts 23:00
    await clock.advance(11 * MIN) // 22:11: 22:10 ping is in flight
    expect(w.forks()).toBe(1)
    await clock.advance(54 * MIN) // 23:05: in quiet hours, cache warm until 23:10, nextPingAt 22:20 is past
    release()
    await clock.advance(500)
    expect(w.status.at(-1)).not.toMatch(/ping in/)
    expect(w.state().nextPingAt).toBeNull()
    expect(w.status.at(-1)).toMatch(/quiet hours|cold/)
    expect(w.forks()).toBe(1)
    await clock.advance(6 * 60 * MIN + 53 * MIN) // 05:58, still before quiet hours end at 06:00
    expect(w.forks()).toBe(1)
    expect(w.status.at(-1)).toMatch(/quiet hours|cold/)
    expect(w.state().nextPingAt).toBeNull()
  })

  test('F3: an in-flight ping with a due timer does not spin every second, turns cold at coldAt, and resumes after release', async ($, on) => {
    let afterCalls = 0
    const spyOn = ((ev: string, fn: (...a: unknown[]) => unknown) => on(ev as never, (ev === 'clock.after' ? ((...a: unknown[]) => { afterCalls++; return fn(...a) }) : fn) as never)) as On
    const clock = mock.clock(spyOn, { now: at(2026, 10, 14, 10, 0) })
    const w = world(on, { BUN_WARMER_INTERVAL_MIN: '10' })
    let release!: () => void
    w.onFork(n => n === 1 ? new Promise<void>(res => { release = res }) : Promise.resolve())
    await $.session.start(start)
    await $.turn.complete(answer()) // 10:00
    await clock.advance(11 * MIN) // 10:11: 10:10 ping started and held
    expect(w.forks()).toBe(1)
    await $.prompt.submit({ text: 'hi', wait: false, origin: composer }) // 10:11: arm -> schedule
    await clock.advance(10 * MIN) // 10:21: previous ping interval elapsed while fork #1 is still out
    const writesAt1021 = w.status.length
    const timersAt1021 = afterCalls
    await clock.advance(9 * MIN) // 10:30: fork #1 still held
    expect(w.status.length - writesAt1021).toBeLessThan(10)
    expect(afterCalls - timersAt1021).toBeLessThan(10)
    expect(w.forks()).toBe(1)
    release()
    await clock.advance(500)
    expect(w.state().nextPingAt).not.toBeNull()
    await clock.advance(2000) // overdue 10:21 ping fires within ~1s after release
    expect(w.forks()).toBe(2)
    expect(w.status.at(-1)).toMatch(/ · ping in 10m$/)
  })

  test('F3 (coldAt): a ping still in flight past coldAt updates the status line to cold without spinning', async ($, on) => {
    const clock = mock.clock(on, { now: at(2026, 10, 14, 10, 0) })
    const w = world(on, { BUN_WARMER_INTERVAL_MIN: '10' })
    let release!: () => void
    w.onFork(n => n === 1 ? new Promise<void>(res => { release = res }) : Promise.resolve())
    await $.session.start(start)
    await $.turn.complete(answer()) // 10:00
    await clock.advance(11 * MIN) // 10:11: 10:10 ping held
    await $.prompt.submit({ text: 'hi', wait: false, origin: composer }) // 10:11: warm until 11:11
    await clock.advance(61 * MIN) // 11:12: past coldAt while fork #1 is still held
    expect(w.status.at(-1)).toMatch(/^bun-warmer · cold · .* · cache cold, waiting for activity$/)
    expect(w.forks()).toBe(1)
    release()
    await clock.advance(500)
  })

  test('F4a: tick re-reads the clock after its awaits and skips a ping when the cache went cold in the meantime', async ($, on) => {
    const clock = mock.clock(on, { now: at(2026, 10, 14, 10, 0) })
    const w = world(on)
    await $.session.start(start)
    await $.turn.complete(answer()) // 10:00, interval 50, cold 11:00
    let release!: () => void
    let held = false
    w.onUsage(() => {
      if (held) return Promise.resolve()
      held = true
      return new Promise<void>(res => { release = res })
    })
    await clock.advance(51 * MIN) // 10:51: 10:50 tick suspended in session.usage
    expect(held).toBe(true)
    expect(w.forks()).toBe(0)
    await clock.advance(10 * MIN) // 11:01: cache went cold at 11:00
    release()
    await clock.advance(500)
    expect(w.forks()).toBe(0)
    expect(w.status.at(-1)).toMatch(/^bun-warmer · cold · .* · cache cold, waiting for activity$/)
    expect(w.state().nextPingAt).toBeNull()
  })

  test('F4b: /bunwarm off while tick awaits session.usage stops the ping when the await resolves', async ($, on) => {
    const clock = mock.clock(on, { now: at(2026, 10, 14, 10, 0) })
    const w = world(on)
    await $.session.start(start)
    await $.turn.complete(answer()) // 10:00
    let release!: () => void
    let held = false
    w.onUsage(() => {
      if (held) return Promise.resolve()
      held = true
      return new Promise<void>(res => { release = res })
    })
    await clock.advance(51 * MIN) // 10:51: 10:50 tick suspended in session.usage
    expect(held).toBe(true)
    await $.command.run({ command: 'bunwarm', args: 'off', origin: composer } as never)
    release()
    await clock.advance(500)
    expect(w.forks()).toBe(0)
    expect(w.state().armed).toBe(false)
  })

  test('overlapping tick paused in refreshCtx respects quiet-hours notBefore set by a newer tick', async ($, on) => {
    // Active hours 23:00-22:00 (so 22:00-22:59 is quiet); 10m interval.
    const clock = mock.clock(on, { now: at(2026, 10, 14, 22, 40) })
    const w = world(on, { BUN_WARMER_INTERVAL_MIN: '10', BUN_WARMER_ACTIVE_START: '23', BUN_WARMER_ACTIVE_END: '22' })
    await $.session.start(start)
    await $.turn.complete(answer()) // 22:40: tick due 22:50
    let release!: () => void
    let held = false
    w.onUsage(() => {
      if (held) return Promise.resolve()
      held = true
      return new Promise<void>(res => { release = res })
    })
    await clock.advance(11 * MIN) // 22:51: 22:50 tick suspended in refreshCtx()
    expect(held).toBe(true)
    expect(w.forks()).toBe(0)
    await clock.advance(5 * MIN) // 22:56: /bunwarm on schedules a second tick
    await $.command.run({ command: 'bunwarm', args: 'on', origin: composer } as never)
    await clock.advance(2000) // 22:56:02: second tick runs, skips for quiet hours, sets notBefore to 23:06:01
    expect(w.forks()).toBe(0)
    const promised = w.state().nextPingAtEpochMs as number
    expect(promised).toBeGreaterThanOrEqual(at(2026, 10, 14, 23, 6))
    await clock.advance(5 * MIN) // 23:01:02: now active hours, 5m before promised 23:06:01
    release()
    await clock.advance(500)
    // First tick resuming at 23:01 must NOT send before the promised 23:06:01 deferral.
    expect(w.forks()).toBe(0)
    expect(w.state().nextPingAtEpochMs).toBe(promised)
    await clock.advance(6 * MIN) // 23:07:02: past 23:06:01, promised ping now goes out
    expect(w.forks()).toBe(1)
    expect((w.state().lastPing as { atEpoch: number }).atEpoch).toBeGreaterThanOrEqual(Math.floor(promised / 1000))
  })

  test('old session tick paused in refreshCtx does not write its context or plan note into the new session', async ($, on) => {
    const clock = mock.clock(on, { now: at(2026, 10, 14, 10, 0) })
    const w = world(on)
    await $.session.start(start)
    await $.turn.complete(answer()) // 10:00 in S1 (200k tokens, 10% usage)
    let release!: () => void
    let held = false
    w.onUsage(() => {
      if (held) return Promise.resolve({ tokens: 0, rateLimits: [{ kind: 'five_hour', percentUsed: 5 }] })
      held = true
      return new Promise(res => {
        release = () => res({ tokens: 200000, rateLimits: [{ kind: 'five_hour', percentUsed: 100 }] })
      })
    })
    await clock.advance(51 * MIN) // 10:51: S1 tick suspended inside session.usage()
    expect(held).toBe(true)
    await $.session.end({ reason: 'clear', sessionId: 'S1', resume: { id: 'S1' } } as never)
    w.setSid('S2')
    await $.prompt.submit({ text: 'fresh start', wait: false, origin: composer })
    expect(w.state('S2').contextTokens).toBeNull()
    expect(w.state('S2').planUsageNote).toBeNull()
    release() // S1's old usage (200k tokens, 100% usage credits) resolves now
    await clock.advance(500)
    // Trigger a state-file flush in S2 without calling refreshCtx so any stale mutation shows up.
    for await (const _ of $.turn.step({ turnId: 't2', index: 0, model: 'm', messageCount: 1 } as never)) { /* drain */ }
    expect(w.state('S2').contextTokens).toBeNull()
    expect(w.state('S2').planUsageNote).toBeNull()
    expect(w.state('S2').statusText).toMatch(/context size unknown, not pinging/)
    expect(w.forks()).toBe(0)
  })

  test('old session tick paused in updateCacheTtl does not overwrite the new session cacheTtl', async ($, on) => {
    const clock = mock.clock(on, { now: at(2026, 10, 14, 10, 0) })
    const w = world(on)
    await $.session.start(start)
    await $.turn.complete(answer()) // 10:00 in S1 (bearer -> 1h)
    let release!: () => void
    let held = false
    w.onAuth(() => {
      if (held) return Promise.resolve({ handle: 'h', kind: 'bearer' })
      held = true
      return new Promise(res => {
        release = () => res({ handle: 'h', kind: 'api-key' })
      })
    })
    await clock.advance(51 * MIN) // 10:51: S1 tick suspended inside updateCacheTtl()
    expect(held).toBe(true)
    await $.session.end({ reason: 'clear', sessionId: 'S1', resume: { id: 'S1' } } as never)
    w.setSid('S2')
    await $.prompt.submit({ text: 'fresh start', wait: false, origin: composer })
    await $.turn.complete(answer()) // S2 is warm on 1h bearer cache
    expect(w.state('S2').cacheTtl).toBe('1h')
    release() // S1's stale api-key (5m) auth resolves now
    await clock.advance(500)
    for await (const _ of $.turn.step({ turnId: 't2', index: 0, model: 'm', messageCount: 1 } as never)) { /* drain */ }
    expect(w.state('S2').cacheTtl).toBe('1h')
    await clock.advance(51 * MIN) // S2's own ping must still go out
    expect(w.forks()).toBe(1)
  })

  test('old session expiry tick paused in hasActiveAgents does not disarm the new session', async ($, on) => {
    const clock = mock.clock(on, { now: at(2026, 10, 14, 10, 0) })
    const w = world(on, { BUN_WARMER_WINDOW_HOURS: '3' })
    await $.session.start(start)
    await $.turn.complete(answer()) // 10:00 in S1, expires 13:00
    let release!: () => void
    let held = false
    const expiry = at(2026, 10, 14, 13, 0)
    w.onAgents(() => {
      if (held || clock.now() < expiry) return Promise.resolve([])
      held = true
      return new Promise(res => { release = () => res([]) })
    })
    await clock.advance(3 * 60 * MIN + 1 * MIN) // 13:01: S1 expiry tick suspended in hasActiveAgents()
    expect(held).toBe(true)
    await $.session.end({ reason: 'clear', sessionId: 'S1', resume: { id: 'S1' } } as never)
    w.setSid('S2')
    await $.prompt.submit({ text: 'fresh start', wait: false, origin: composer })
    expect(w.state('S2').armed).toBe(true)
    release() // S1's hasActiveAgents resolves false
    await clock.advance(500)
    expect(w.state('S2').armed).toBe(true)
  })

  test('tick paused in refreshCtx does not write pre-compaction context or ping after session.compact', async ($, on) => {
    const clock = mock.clock(on, { now: at(2026, 10, 14, 10, 0) })
    const w = world(on)
    await $.session.start(start)
    await $.turn.complete(answer()) // 10:00: 200k tokens
    let release!: () => void
    let held = false
    w.onUsage(() => {
      if (held) return Promise.resolve({ tokens: 80000, rateLimits: [{ kind: 'five_hour', percentUsed: 10 }] })
      held = true
      return new Promise(res => {
        release = () => res({ tokens: 200000, rateLimits: [{ kind: 'five_hour', percentUsed: 10 }] })
      })
    })
    await clock.advance(51 * MIN) // 10:51: tick suspended inside refreshCtx() at session.usage()
    expect(held).toBe(true)
    expect(w.forks()).toBe(0)
    await $.session.compact({ trigger: 'auto', messages: [{ role: 'user', text: 'long history', toolUses: [] }] })
    expect(w.state().contextTokens).toBeNull()
    release() // pre-compaction usage (200k tokens) resolves now
    await clock.advance(500)
    expect(w.state().contextTokens).toBeNull()
    expect(w.forks()).toBe(0)
    expect(w.state().statusText).toMatch(/context size unknown, not pinging/)
    // A subsequent turn sets the new post-compaction context size and pings resume normally.
    await $.turn.complete(answer())
    expect(w.state().contextTokens).toBe(80000)
    await clock.advance(51 * MIN)
    expect(w.forks()).toBe(1)
  })

  test('turn.complete paused in refreshCtx does not write pre-compaction context after session.compact', async ($, on) => {
    const clock = mock.clock(on, { now: at(2026, 10, 14, 10, 0) })
    const w = world(on)
    await $.session.start(start)
    let release!: () => void
    let held = false
    w.onUsage(() => {
      if (held) return Promise.resolve({ tokens: 0, rateLimits: [{ kind: 'five_hour', percentUsed: 10 }] })
      held = true
      return new Promise(res => {
        release = () => res({ tokens: 200000, rateLimits: [{ kind: 'five_hour', percentUsed: 10 }] })
      })
    })
    const pendingTurn = $.turn.complete(answer())
    await clock.advance(10) // allow turn.complete to reach session.usage()
    expect(held).toBe(true)
    await $.session.compact({ trigger: 'auto', messages: [{ role: 'user', text: 'long history', toolUses: [] }] })
    expect(w.state().contextTokens).toBeNull()
    release() // pre-compaction usage resolves after compact
    await pendingTurn
    expect(w.state().contextTokens).toBeNull()
    expect(w.state().statusText).toMatch(/context size unknown, not pinging/)
  })

  test('tick paused in updateCacheTtl does not read stale pre-compaction usage after session.compact', async ($, on) => {
    const clock = mock.clock(on, { now: at(2026, 10, 14, 10, 0) })
    const w = world(on)
    await $.session.start(start)
    await $.turn.complete(answer()) // 10:00: 200k tokens
    let release!: () => void
    let held = false
    w.onAuth(() => {
      if (held) return Promise.resolve({ handle: 'h', kind: 'bearer' })
      held = true
      return new Promise(res => {
        release = () => res({ handle: 'h', kind: 'bearer' })
      })
    })
    // session.usage() still returns the stale pre-compaction 200k tokens until the next response
    await clock.advance(51 * MIN) // 10:51: tick suspended inside updateCacheTtl()
    expect(held).toBe(true)
    await $.session.compact({ trigger: 'auto', messages: [{ role: 'user', text: 'long history', toolUses: [] }] })
    expect(w.state().contextTokens).toBeNull()
    release()
    await clock.advance(500)
    expect(w.state().contextTokens).toBeNull()
    expect(w.forks()).toBe(0)
    expect(w.state().statusText).toMatch(/context size unknown, not pinging/)
  })

  test('subagent turn.complete after session.compact does not restore pre-compaction context, ping, or trigger cold guard', { options: { guard: 'refuse' } }, async ($, on) => {
    const clock = mock.clock(on, { now: at(2026, 10, 14, 10, 0) })
    const w = world(on)
    let tokens = 200000
    w.onUsage(() => Promise.resolve({ tokens, rateLimits: [{ kind: 'five_hour', percentUsed: 10 }] }))
    await $.session.start(start)
    await $.turn.complete(answer()) // 10:00: main turn sets 200k tokens
    expect(w.state().contextTokens).toBe(200000)
    // /compact while idle; session.usage() still reports stale pre-compaction 200k until next main response
    await $.session.compact({ trigger: 'auto', messages: [{ role: 'user', text: 'long history', toolUses: [] }] })
    expect(w.state().contextTokens).toBeNull()
    // A subagent turn completes before any main-agent response
    await $.turn.complete({ ...answer(), agentId: 'sub-1' })
    expect(w.state().contextTokens).toBeNull()
    expect(w.state().statusText).toMatch(/context size unknown, not pinging/)
    // Next tick must not ping using the stale pre-compaction count
    await clock.advance(51 * MIN)
    expect(w.forks()).toBe(0)
    // After the cache goes cold, prompt.submit cold guard must not drop/report the stale 200k
    await clock.advance(70 * MIN)
    const submitted = await $.prompt.submit({ text: 'after compact', wait: false, origin: composer })
    expect(submitted.drop).toBeUndefined()
    // Once a main-agent turn completes with fresh usage, context is known again and pings resume
    tokens = 80000
    await $.turn.complete(answer())
    expect(w.state().contextTokens).toBe(80000)
    await clock.advance(51 * MIN)
    expect(w.forks()).toBe(1)
  })

  test('aborted or errored main turn.complete after session.compact does not restore pre-compaction context', async ($, on) => {
    const clock = mock.clock(on, { now: at(2026, 10, 14, 10, 0) })
    const w = world(on)
    let tokens = 200000
    w.onUsage(() => Promise.resolve({ tokens, rateLimits: [{ kind: 'five_hour', percentUsed: 10 }] }))
    await $.session.start(start)
    await $.turn.complete(answer()) // 10:00: 200k tokens
    expect(w.state().contextTokens).toBe(200000)
    await $.session.compact({ trigger: 'auto', messages: [{ role: 'user', text: 'long history', toolUses: [] }] })
    expect(w.state().contextTokens).toBeNull()
    // Aborted main turn before any real answer: usage still reports stale 200k
    await $.turn.complete({ ...answer(), isAborted: true })
    expect(w.state().contextTokens).toBeNull()
    // Errored main turn (reason !== 'answer'): usage still reports stale 200k
    await $.turn.complete({ ...answer(), reason: 'error' as never })
    expect(w.state().contextTokens).toBeNull()
    await clock.advance(51 * MIN)
    expect(w.forks()).toBe(0)
    // A normal main-agent answer restores context tracking
    tokens = 80000
    await $.turn.complete(answer())
    expect(w.state().contextTokens).toBe(80000)
    await clock.advance(51 * MIN)
    expect(w.forks()).toBe(1)
  })

  test('plugin reload (session.start) between session.compact and next main answer does not restore pre-compaction context', async ($, on) => {
    const clock = mock.clock(on, { now: at(2026, 10, 14, 10, 0) })
    const w = world(on)
    let tokens = 200000
    w.onUsage(() => Promise.resolve({ tokens, rateLimits: [{ kind: 'five_hour', percentUsed: 10 }] }))
    await $.session.start(start)
    await $.turn.complete(answer()) // 10:00: 200k tokens
    expect(w.state().contextTokens).toBe(200000)
    await $.session.compact({ trigger: 'auto', messages: [{ role: 'user', text: 'long history', toolUses: [] }] })
    expect(w.state().contextTokens).toBeNull()
    // Plugin reloads in the same session while session.usage() still returns stale 200k
    await $.session.start(start)
    expect(w.state().contextTokens).toBeNull()
    // Activity (e.g. a subagent turn) and a tick must still not ping with stale 200k
    await $.turn.complete({ ...answer(), agentId: 'sub-1' })
    expect(w.state().contextTokens).toBeNull()
    await clock.advance(51 * MIN)
    expect(w.forks()).toBe(0)
    // Next normal main-agent answer clears the persisted flag and resumes pings
    tokens = 80000
    await $.turn.complete(answer())
    expect(w.state().contextTokens).toBe(80000)
    await clock.advance(51 * MIN)
    expect(w.forks()).toBe(1)
  })
})

describe('routine activity never touches the UI', () => {
  test('turns, pings and countdown ticks call ui.status zero times; the text lives in the state file', async ($, on) => {
    const clock = mock.clock(on, { now: at(2026, 10, 14, 10) })
        const w = world(on)
    w.status.length = 0
    await $.session.start(start)
    for (let i = 0; i < 5; i++) await $.turn.complete(answer())
    await clock.advance(51 * MIN)
    expect(w.uiCalls.filter(c => c !== undefined)).toEqual([])
    expect(w.status.at(-1)).toMatch(/^bun-warmer · warm · /)
  })
})

describe('the UI never shows a bun-warmer line', () => {
  test('off, a failed ping and a stall put no text in the UI; only the first status() clears an old line', async ($, on) => {
    const clock = mock.clock(on, { now: at(2026, 10, 14, 10) })
    const w = world(on)
    await $.session.start(start)
    await $.turn.complete(answer())
    await $.command.run({ command: 'bunwarm', args: 'off', origin: { kind: 'composer' } } as never)
    await clock.advance(51 * MIN)
    expect(w.uiCalls.filter(c => c !== undefined)).toEqual([])
    expect(w.uiCalls.length).toBeLessThanOrEqual(1)
  })
})
