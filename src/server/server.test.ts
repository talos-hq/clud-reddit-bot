import assert from 'node:assert/strict'
import {createServer} from 'node:http'
import type {AddressInfo, Server} from 'node:net'
import {after, before, beforeEach, test} from 'node:test'
import {type Context, reddit, redis, runWithContext} from '@devvit/web/server'
import type {UiResponse} from '@devvit/web/shared'
import {
  Endpoint,
  type ErrorRsp,
  type HealthRsp,
  type IngestRsp,
} from '../shared/api.ts'
import {onReq} from './server.ts'

let server: Server
let serverURL: string

const claimedKeys = new Set<string>()
const redisSet = redis.set.bind(redis)
const submitPost = reddit.submitPost.bind(reddit)
const submitted: {title: string; text?: string; url?: string}[] = []

before(async () => {
  redis.set = async (key, _value, options) => {
    if (options?.nx && claimedKeys.has(key)) return ''
    claimedKeys.add(key)
    return 'OK'
  }
  reddit.submitPost = (async (opts: {
    title: string
    text?: string
    url?: string
  }) => {
    submitted.push({title: opts.title, text: opts.text, url: opts.url})
    return {
      id: 't3_abc123',
      permalink: '/r/clud/comments/abc123/run/',
      url: 'https://www.reddit.com/r/clud/comments/abc123/run/',
    }
  }) as unknown as typeof reddit.submitPost

  server = createServer(async (req, rsp) => {
    await runWithContext(
      {
        appName: 'clud-bot',
        appSlug: 'clud-bot',
        appVersion: '0.0.1',
        commentId: undefined,
        postData: undefined,
        postId: undefined,
        subredditId: 't5_clud',
        subredditName: 'clud',
        userId: 't2_123',
        username: 'ZachVorhies',
      } as unknown as Context,
      () => onReq(req, rsp),
    )
  })
  await new Promise<void>(resolve => {
    server.listen(0, '127.0.0.1', () => resolve())
  })
  const info = server.address() as AddressInfo
  serverURL = `http://127.0.0.1:${info.port}`
})

after(async () => {
  redis.set = redisSet
  reddit.submitPost = submitPost
  if (!server.listening) return
  await new Promise<void>((resolve, reject) => {
    server.close(err => (err ? reject(err) : resolve()))
  })
})

beforeEach(() => {
  claimedKeys.clear()
  submitted.length = 0
})

async function postJson(path: string, body: unknown): Promise<Response> {
  return await fetch(`${serverURL}/${path}`, {
    body: JSON.stringify(body),
    headers: {'Content-Type': 'application/json'},
    method: 'POST',
  })
}

async function postRaw(path: string, body: string): Promise<Response> {
  return await fetch(`${serverURL}/${path}`, {
    body,
    headers: {'Content-Type': 'application/json'},
    method: 'POST',
  })
}

test('health', async () => {
  const rsp = await fetch(`${serverURL}/${Endpoint.Health}`)
  assert.equal(rsp.status, 200)
  assert.deepEqual<HealthRsp>(await rsp.json(), {
    ok: true,
    app: 'clud-bot',
    subreddit: 'clud',
  })
})

test('menu opens the run form', async () => {
  const rsp = await postJson(Endpoint.OnMenuPostRun, {})
  assert.equal(rsp.status, 200)
  const ui = (await rsp.json()) as UiResponse
  assert.equal(ui.showForm?.name, 'cludRun')
  assert.equal(ui.showForm?.form.fields.length, 3)
})

test('form submit creates a text post', async () => {
  const rsp = await postJson(Endpoint.OnFormCludRun, {
    title: 'Fixed the flaky CI',
    body: 'clud ran 3 agents.',
    url: '',
  })
  assert.equal(rsp.status, 200)
  const ui = (await rsp.json()) as UiResponse
  assert.equal(
    ui.navigateTo,
    'https://www.reddit.com/r/clud/comments/abc123/run/',
  )
  assert.deepEqual(submitted, [
    {title: 'Fixed the flaky CI', text: 'clud ran 3 agents.', url: undefined},
  ])
})

test('form submit rejects an empty run', async () => {
  const rsp = await postJson(Endpoint.OnFormCludRun, {title: 'Only a title'})
  assert.equal(rsp.status, 200)
  const ui = (await rsp.json()) as UiResponse
  assert.equal(ui.navigateTo, undefined)
  assert.equal(submitted.length, 0)
})

test('external ingest creates a post', async () => {
  const rsp = await postJson(Endpoint.ExternalIngest, {
    idempotencyKey: 'run-1',
    text: '# Run 42\nAll agents green.',
    title: 'Run 42',
  })
  assert.equal(rsp.status, 200)
  const body = (await rsp.json()) as IngestRsp
  assert.equal(body.ok, true)
  assert.equal(body.postId, 't3_abc123')
  assert.equal(submitted.length, 1)
})

test('external ingest dedupes on idempotencyKey without leaking stack', async () => {
  const payload = {idempotencyKey: 'run-1', text: 'body', title: 'Run 1'}
  assert.equal((await postJson(Endpoint.ExternalIngest, payload)).status, 200)
  const dup = await postJson(Endpoint.ExternalIngest, payload)
  assert.equal(dup.status, 500)
  const body = (await dup.json()) as ErrorRsp
  assert.match(body.error, /already ingested/)
  assert.doesNotMatch(body.error, /\n\s+at\s+/)
  assert.doesNotMatch(body.error, /server\.ts/)
  assert.equal(submitted.length, 1)
})

test('external ingest rejects malformed JSON with 400', async () => {
  const empty = await postRaw(Endpoint.ExternalIngest, '')
  assert.equal(empty.status, 400)
  assert.equal(((await empty.json()) as ErrorRsp).status, 400)

  const broken = await postRaw(Endpoint.ExternalIngest, '{not-json')
  assert.equal(broken.status, 400)
  assert.match(((await broken.json()) as ErrorRsp).error, /invalid JSON/)

  const arr = await postJson(Endpoint.ExternalIngest, ['nope'])
  assert.equal(arr.status, 400)
  assert.match(((await arr.json()) as ErrorRsp).error, /JSON object/)

  const nul = await postJson(Endpoint.ExternalIngest, null)
  assert.equal(nul.status, 400)
  assert.equal(submitted.length, 0)
})

test('external ingest rejects invalid field types and missing content with 400', async () => {
  const badTitle = await postJson(Endpoint.ExternalIngest, {
    title: 123,
    text: 'ok',
  })
  assert.equal(badTitle.status, 400)
  assert.match(((await badTitle.json()) as ErrorRsp).error, /title/)

  const badKey = await postJson(Endpoint.ExternalIngest, {
    title: 'Run 2',
    text: 'ok',
    idempotencyKey: true,
  })
  assert.equal(badKey.status, 400)
  assert.match(((await badKey.json()) as ErrorRsp).error, /idempotencyKey/)

  const missingBody = await postJson(Endpoint.ExternalIngest, {title: 'Only'})
  assert.equal(missingBody.status, 400)
  assert.match(((await missingBody.json()) as ErrorRsp).error, /text or url/)

  const missingTitle = await postJson(Endpoint.ExternalIngest, {
    url: 'https://example.com',
  })
  assert.equal(missingTitle.status, 400)
  assert.match(((await missingTitle.json()) as ErrorRsp).error, /title/)
  assert.equal(submitted.length, 0)
})

test('form submit rejects malformed JSON and invalid fields with 400', async () => {
  const broken = await postRaw(Endpoint.OnFormCludRun, '{bad')
  assert.equal(broken.status, 400)

  const badField = await postJson(Endpoint.OnFormCludRun, {
    title: 42,
    body: 'summary',
  })
  assert.equal(badField.status, 400)
  assert.match(((await badField.json()) as ErrorRsp).error, /title/)
  assert.equal(submitted.length, 0)
})

test('wrong method', async () => {
  const rsp = await fetch(`${serverURL}/${Endpoint.OnMenuPostRun}`)
  assert.equal(rsp.status, 404)
})
