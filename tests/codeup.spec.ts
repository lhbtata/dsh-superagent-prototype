import { afterEach, expect, it, vi } from 'vitest'
import { Commands, CliError } from '../src/infra/commands.ts'
import { testDeployment } from './fixtures/deployment.ts'
import { CodeupConfigSchema, codeupKind, pollRound } from '../src/sources/codeup.ts'
import { codeupAccountName, codeupDescription, CodeupChangeRequestSchema, commentTrigger, isAgentAccount } from '../src/sources/codeup-trigger.ts'
import { codeupThreadContext, readCodeup, readComments } from '../src/sources/codeup-read.ts'
import { agentChangeRequest, codeupPage } from '../src/sources/codeup-pull.ts'
import { sendCodeup } from '../src/sources/codeup-channel.ts'
import { codeupStatus } from '../src/sources/codeup-channel.ts'

const deployment = testDeployment({ host: 'codeup', repository: '63156676050e9c4a07a96998/xuanjiAPP',
  account: { cli: '/bin/false', login: 'lhbtata-superagent', noreply: 'lhbtata-superagent@users.noreply.codeup.aliyun.com' },
  codeup: { organizationId: '63156676050e9c4a07a96998', repositoryId: '5139698' } })
const commands = new Commands(() => deployment, {}, new AbortController().signal)
afterEach(() => vi.restoreAllMocks())

/** A change request as the list of a repository answers it. */
const listed = { localId: 1, title: 'Fix the margin', state: 'OPENED', createdAt: '2026-08-03T09:06:12+08:00',
  detailUrl: 'https://codeup.aliyun.com/63156676050e9c4a07a96998/xuanjiAPP/change/1', projectId: 5139698,
  sourceBranch: 'feat/fix', targetBranch: 'release/three-app-base',
  author: { name: 'lhbtata@163.com', username: 'aliyun:lhbtata@163.com_lpXMs' } }

it('reads the state of a change request from the list and from the detail, in one shape', () => {
  expect(CodeupChangeRequestSchema.parse(listed)).toMatchObject({ state: 'opened', createdAt: '2026-08-03T09:06:12+08:00' })
  expect(CodeupChangeRequestSchema.parse({ localId: 1, status: 'CLOSED', createTime: '2026-08-03T09:06:12+08:00' }))
    .toMatchObject({ state: 'closed', createdAt: '2026-08-03T09:06:12+08:00' })
})

it('names an account by its display name, and knows the agent by any of its names', () => {
  expect(codeupAccountName(listed.author)).toBe('lhbtata@163.com')
  expect(codeupAccountName({ username: 'aliyun:someone_lpXMs' })).toBe('aliyun:someone_lpXMs')
  expect(codeupAccountName(null)).toBe('ghost')
  expect(isAgentAccount({ name: 'lhbtata-superagent', username: 'aliyun:lhbtata-superagent_x' }, 'lhbtata-superagent')).toBe(true)
  expect(isAgentAccount({ name: 'lhbtata-superagent' }, 'lhbtata-superagent')).toBe(true)
  expect(isAgentAccount({ name: 'lhbtata@163.com' }, 'lhbtata-superagent')).toBe(false)
})

it('knows a change request of the agent as its own work', () => {
  const own = { author: { name: 'lhbtata-superagent', username: 'aliyun:lhbtata-superagent_x' }, projectId: 5139698 }
  expect(agentChangeRequest(own, deployment)).toBe(true)
  expect(agentChangeRequest({ ...own, author: { name: 'lhbtata@163.com' } }, deployment)).toBe(false)
})

it('admits the accounts of the Policy by display name and by platform login', () => {
  const policy = codeupKind.policy?.schema
  expect(policy).toBeDefined()
  const parsed = policy!.safeParse({ allowed: [{ id: 'lhbtata@163.com' }, { id: 'aliyun:lhbtata@163.com_lpXMs' }] })
  expect(parsed.success).toBe(true)
  expect(policy!.safeParse({ allowed: [{ id: 'not an account' }] }).success).toBe(false)
})

it('reads the description of a change request as text', () => {
  expect(codeupDescription({ description: '{"htmlValue":"<p>Hello <b>world</b></p>","jsonMLValue":[]}' })).toBe('Hello world')
  expect(codeupDescription({ description: 'plain text' })).toBe('plain text')
  expect(codeupDescription({})).toBe('')
})

it('does not read comments unless the Source is told to', () => {
  expect(CodeupConfigSchema.parse({}).observeComments).toBe(false)
  expect(CodeupConfigSchema.parse({ observeComments: true }).observeComments).toBe(true)
})

it('reads a change request with the number of its comments and the comments themselves', async () => {
  vi.spyOn(commands, 'codeupApi').mockResolvedValue({ ...listed, status: 'OPENED', state: undefined, totalCommentCount: 3, unResolvedCommentCount: 1 })
  const read = await readCodeup(commands, 'codeup/changeRequests/1/comments') as { body: { comments: number; unResolvedComments: number } }
  expect(read.body).toMatchObject({ comments: 3, unResolvedComments: 1 })
  const context = await codeupThreadContext.read(commands, { meta: { localId: 1 } } as never, 'thread', undefined, {} as never)
  expect(context.body).toMatchObject({ status: 'change_request', comments: 3 })
  expect(context.messages[0]!.text).toContain('Fix the margin')
})

it('reads the comments of a change request and the replies under them', async () => {
  const api = vi.spyOn(commands, 'codeupApi').mockResolvedValue([
    { comment_biz_id: 'c1', comment_time: '2026-12-09T10:15:19+08:00', comment_type: 'GLOBAL_COMMENT', state: 'OPENED',
      resolved: false, content: JSON.stringify({ htmlValue: '<p><span data-type="mention" data-id="u1">@lhbtata-superagent</span> 请返工</p>' }),
      author: { name: 'lhbtata@163.com', username: 'aliyun:lhbtata@163.com_lpXMs' },
      child_comments_list: [{ comment_biz_id: 'c2', comment_time: '2026-12-09T10:20:00+08:00',
        content: JSON.stringify({ htmlValue: '<p>收到</p>' }), author: { name: 'lhbtata-superagent', username: 'aliyun:lhbtata-superagent_x' } }] },
  ])
  const comments = await readComments(commands, 17)
  expect(api).toHaveBeenCalledWith(expect.anything(),
    '/oapi/v1/codeup/organizations/63156676050e9c4a07a96998/repositories/5139698/changeRequests/17/comments/list',
    '--method', 'POST', '--json', JSON.stringify({ commentType: 'GLOBAL_COMMENT', state: 'OPENED' }))
  expect(comments.map(comment => comment.id)).toEqual(['c1', 'c2'])
  expect(comments[0]!.body).toBe('@lhbtata-superagent 请返工')
  expect(comments[0]!.author?.name).toBe('lhbtata@163.com')
  expect(comments[1]!.author?.name).toBe('lhbtata-superagent')
})

it('turns a comment that mentions the agent into an explicit request', () => {
  const trigger = commentTrigger({ id: 'c1', body: '@lhbtata-superagent 请返工', author: { name: 'lhbtata@163.com' } },
    { localId: '17' }, 'lhbtata-superagent')
  expect(trigger.addressed).toBe('mention')
  expect(trigger.human).toBe(true)
  expect(trigger.text).toBe('@lhbtata-superagent 请返工')
})

it('posts a reply as a comment with the fields the endpoint takes', async () => {
  const api = vi.spyOn(commands, 'codeupApi').mockResolvedValue(undefined)
  const sent = await sendCodeup({ commands }, { id: 'm1', channel: { source: 'codeup', thread: 'codeup:1', address: { localId: '1' } },
    text: 'Done.', kind: 'reply' } as never)
  expect(sent).toBe('sent')
  expect(api).toHaveBeenCalledWith(expect.anything(), '/oapi/v1/codeup/organizations/63156676050e9c4a07a96998/repositories/5139698/changeRequests/1/comments',
    '--method', 'POST', '--field', expect.stringContaining('Done.'), '--field', 'comment_type=GLOBAL_COMMENT')
})

it('reports a change request that is gone as gone', async () => {
  vi.spyOn(commands, 'codeupApi').mockRejectedValue(new CliError('not found', 404))
  const sent = await sendCodeup({ commands }, { id: 'm2', channel: { source: 'codeup', thread: 'codeup:9', address: { localId: '9' } },
    text: 'Done.', kind: 'reply' } as never)
  expect(sent).toBe('gone')
  expect(codeupStatus(new CliError('x', 404))).toBe(404)
})

it('links to the page of a change request', () => {
  expect(codeupPage('63156676050e9c4a07a96998/xuanjiAPP', 7)).toBe('https://codeup.aliyun.com/63156676050e9c4a07a96998/xuanjiAPP/change/7')
})

it('asks for the change requests with a date the API accepts, encoded once', async () => {
  const pages = vi.spyOn(commands, 'codeupPages').mockResolvedValue([])
  const context = {
    commands,
    deployment,
    config: <T>(kind: string) => (kind === 'codeup' ? CodeupConfigSchema.parse({}) : undefined) as T,
    state: { get: () => undefined, set: () => {} },
    threads: { patch: () => {}, describe: () => {} },
    tickets: { open: () => [] },
    receive: () => undefined,
    report: () => {},
  }
  await pollRound(context as never)
  const query = pages.mock.calls[0]?.[2] ?? []
  const createdAfter = query.find(pair => pair.startsWith('createdAfter='))
  expect(createdAfter).toMatch(/^createdAfter=\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/)
  expect(query).toContain('projectIds=5139698')
  expect(query).toContain('state=opened')
})

it('receives a reply written on the change request the agent itself opened', async () => {
  const own = { ...listed, author: { name: 'lhbtata-superagent', username: 'aliyun:lhbtata-superagent_x' } }
  vi.spyOn(commands, 'codeupPages').mockResolvedValue([own])
  vi.spyOn(commands, 'codeupApi').mockResolvedValue([
    { comment_biz_id: 'c1', comment_time: '2026-12-09T10:15:19+08:00', comment_type: 'GLOBAL_COMMENT', state: 'OPENED',
      content: JSON.stringify({ htmlValue: '<p><span data-type="mention" data-id="u1">@lhbtata-superagent</span> 素材大部分不对</p>' }),
      author: { name: 'lhbtata@163.com', username: 'aliyun:lhbtata@163.com_lpXMs' } },
  ])
  const received: unknown[] = []
  const context = {
    commands,
    deployment,
    config: <T>(kind: string) => (kind === 'codeup' ? CodeupConfigSchema.parse({ observeComments: true }) : undefined) as T,
    state: { get: () => undefined, set: () => {} },
    threads: { patch: () => {}, describe: () => {}, subscribed: () => [] },
    tickets: { open: () => [] },
    receive: (trigger: unknown) => { received.push(trigger) },
    report: () => {},
  }
  await pollRound(context as never)
  const comments = received.filter(trigger => (trigger as { meta: { kind: string } }).meta.kind === 'comment')
  expect(comments).toHaveLength(1)
  expect(comments[0]).toMatchObject({ addressed: 'mention', text: '@lhbtata-superagent 素材大部分不对' })
})
