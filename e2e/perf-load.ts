import { once } from 'node:events'
import { caller, type Load, timed, type Times } from './perf-client.js'

/** perf.ts から起動し、10人分の操作を20秒続ける */
const [{ base, spec, all, first, sessions }] = await once(process, 'message') as [Load]
const times: Times = { save: [], states: [], open: [] }
const until = performance.now() + 20_000
await Promise.all(sessions.map(async (session, i) => {
  const call = caller(base, session)
  const u = first + i
  const mine = all.slice(u * 100, (u + 1) * 100)
  const pause = (ms: number) => new Promise((r) => setTimeout(r, ms * (0.5 + Math.random())))
  await pause(1000)
  for (let n = 0; performance.now() < until; n++) {
    if (u % 3 === 0) {
      const { items } = await call<{ items: { id: string; version: number }[] }>('POST', `${spec}/cases/batchGet`, { ids: mine })
      times.save.push(await timed(() => call('POST', `${spec}/cases/batchUpdate`, { updates: items.map((c) => ({ id: c.id, version: c.version, note: `${u}-${n}`, values: {} })) })))
    }
    times.states.push(await timed(() => call('POST', `${spec}/cases/query`, {})))
    if (n % 5 === u % 5) {
      times.open.push(await timed(async () => {
        await call('POST', `${spec}/cases/query`, {})
        for (let k = 0; k < 10; k += 3) await Promise.all([0, 1, 2].filter((d) => k + d < 10).map((d) => call('POST', `${spec}/cases/batchGet`, { ids: all.slice((k + d) * 1000, (k + d + 1) * 1000) })))
      }))
    }
    await pause(2000)
  }
}))
process.send!(times)
