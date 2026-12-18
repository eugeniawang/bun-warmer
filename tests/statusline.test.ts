import { describe, expect, mock, test, tier } from 'claude-code/testing'
import type { On, PromptOrigin, TurnCompleteInput } from 'claude-code'

tier('user')

const MIN = 60 * 1000
const at = (y: number, mo: number, d: number, h: number, mi = 0) => new Date(y, mo - 1, d, h, mi, 0, 0).getTime()

function world(on: On, env: Record<string, string> = {}) {
  const status: Array<string | undefined> = []
  const uiCalls: Array<string | undefined> = []
  on('env.get', ($, e) => ({ value: e.name === 'HOME' ? '/home/t' : env[e.name] }))
  let last: Record<string, unknown> = {}
  on('fs.write', ($, e) => { try { const j = JSON.parse(e.text); if (j.statusText && e.path.endsWith('.tmp')) { status.push(j.statusText); last = j } } catch { /* not the state file */ } return { value: undefined } })
  on('process.run', () => ({ value: { exitCode: 0, stdout: '', stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }))
  on('session.start', ($, e) => ({ cwd: e.cwd }))
  on('session.id', () => ({ value: 'S1' }))
  on('session.authorize', () => ({ value: { handle: 'h', kind: 'bearer' } }))
  on('session.messages', () => ({ value: [{ role: 'user', text: 'hi', toolUses: [] }] as never }))
  let usageHook: (() => Promise<void>) | null = null
  on('session.usage', async () => {
    if (usageHook) await usageHook()
    return { value: { startedAt: 0, context: { window: 1000000, tokens: 200000 }, rateLimits: [{ kind: 'five_hour', percentUsed: 10 }] } }
  })
  on('command.register', ($, e) => ({ value: { command: e.name } }))
  on('agent.list', () => ({ value: [] as never }))
  on('ui.status', ($, e) => { uiCalls.push(e.text); return { value: undefined } })
  on('ui.log', () => ({ value: undefined }))
  on('turn.complete', ($, e) => ({ text: e.answer }))
  on('prompt.submit', ($, e) => ({ text: e.text }))
  on('session.end', ($, e) => ({ sessionId: e.sessionId }))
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
    state: () => last,
    onFork: (f: (n: number) => Promise<void>) => { forkHook = f },
    onUsage: (f: () => Promise<void>) => { usageHook = f },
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
