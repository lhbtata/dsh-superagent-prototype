/** Outbox delivery when processing is paused or a Source kind registers late. */
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { MAX_REPLY_ATTEMPTS } from '../src/app/outbox.ts'
import type { OutboundMessage } from '../src/core/index.ts'
import { CliError, Commands } from '../src/infra/commands.ts'
import type { SourceKind } from '../src/sources/kind.ts'
import { feishu, startRuntime, type Host } from './fixtures/host.ts'

let h: Host
beforeEach(async () => { h = await startRuntime() })
afterEach(async () => { await h.stop() })
async function at(ms: number) {
  vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + ms })
  try { await h.runtime.pump(); await h.runtime.sendReplies() } finally { vi.useRealTimers() }
}

it('holds every message while processing is paused, and sends it once processing resumes', async () => {
  const lark = vi.mocked(Commands.prototype.lark)
  await h.runtime.settings.pause(true, 'panel')
  lark.mockClear()
  h.runtime.outbox.send({ id: 'held', channel: feishu('1', 'x').channel!, text: '已合并。', kind: 'notice' })
  await h.runtime.sendReplies()
  expect([h.runtime.outbox.status('held'), lark.mock.calls.length]).toEqual(['pending', 0])
  await h.runtime.settings.pause(false, 'panel')
  await h.runtime.pump(); await h.runtime.sendReplies()
  expect(h.runtime.outbox.status('held')).toBe('sent')
  expect(JSON.stringify(lark.mock.calls)).toContain('已合并。')
})

it('keeps a message for a Source that is not installed waiting, and sends it once the Source\'s kind registers', async () => {
  const sent: OutboundMessage[] = []
  const probe: SourceKind<Record<string, never>> = { kind: 'probe', title: { zh: '探针', en: 'Probe' }, description: { zh: '', en: '' }, health: [],
    schema: z.object({}).strict(), fields: [],
    channel: { send: async (_host, message) => { sent.push(message); return 'sent' }, link: () => ({ url: '', label: { zh: '探针', en: 'Probe' } }) } }
  h.runtime.outbox.send({ id: 'waiting', channel: { source: 'probe', thread: 'probe:1', address: {} }, text: 'Done', kind: 'reply' })
  await h.runtime.sendReplies()
  expect([h.runtime.outbox.status('waiting'), h.runtime.health.reply?.state]).toEqual(['pending', 'ready'])
  h.runtime.sources.register(probe)
  // A message whose Source was not installed is tried again after 5 seconds.
  await at(5000)
  expect([h.runtime.outbox.status('waiting'), sent.map(message => message.id)]).toEqual(['sent', ['waiting']])
})

it('answers with a plain reply when Feishu refuses a threaded reply', async () => {
  const lark = vi.mocked(Commands.prototype.lark)
  lark.mockClear()
  lark.mockRejectedValueOnce(new CliError('this message not support reply_in_thread. (230001)', 230001))
  h.runtime.outbox.send({ id: 'fallback', channel: feishu('1', 'x').channel!, text: '收到。', kind: 'reply' })
  await h.runtime.sendReplies()
  expect(h.runtime.outbox.status('fallback')).toBe('sent')
  const replies = lark.mock.calls.map(call => call[0]).filter(args => args.includes('+messages-reply'))
  expect([replies.length, replies[0]?.includes('--reply-in-thread'), replies[1]?.includes('--reply-in-thread')]).toEqual([2, true, false])
})

it('stops retrying a message the conversation keeps refusing, and drops it', async () => {
  const lark = vi.mocked(Commands.prototype.lark)
  lark.mockClear()
  lark.mockImplementation(async args => {
    if (args.includes('+messages-reply')) throw new CliError('too many requests (99991663)', 99991663)
    return { users: [{ member_id: 'ou_alice', name: 'Alice' }], has_more: false } as never
  })
  h.runtime.outbox.send({ id: 'refused', channel: feishu('1', 'x').channel!, text: '收到。', kind: 'reply' })
  await h.runtime.sendReplies()
  expect(h.runtime.outbox.status('refused')).toBe('pending')
  // Pretend the message already used up its attempts.
  h.runtime.store.db.prepare("UPDATE effect SET attempts = ? WHERE kind = 'reply' AND key = ?").run(MAX_REPLY_ATTEMPTS, 'refused')
  await at(5000)
  expect([h.runtime.outbox.status('refused'), h.runtime.store.receipts.get('refused')?.dropped?.reason]).toEqual(['dropped', 'deliveryFailed'])
  const calls = lark.mock.calls.length
  await at(600000)
  expect(lark.mock.calls.length).toBe(calls)
})
