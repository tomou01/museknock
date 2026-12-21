import type { Handler } from 'hono'
import { timingSafeEqual } from 'hono/utils/buffer'
import { inbox, type WorkerEnv } from './webhook.ts'

// Homework quest receiver: the twins' static space POSTs here when the
// homework-clear button is pressed. One clear per child per JST date; the
// first clear enqueues a notification to the active side chat through the
// existing inbox delivery path (same as LINE/custom webhooks). No LINE push.
//
// Request:  POST /v1/homework/clear
//           { "child": "ryoma" | "suzuha", "token": "<HOMEWORK_TOKEN>" }
// Response: { ok: true, already: boolean, child, date, streak, clearedAt }
//           already=true means today was already cleared (no new notice).

const CHILDREN = { ryoma: '涼真', suzuha: '涼葉' } as const
type Child = keyof typeof CHILDREN

const corsHeaders = {
  // The space is served from a different origin and the shared token is the
  // auth, so any origin may call; the token check below is what gates it.
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
  'Access-Control-Max-Age': '86400',
}

export const homeworkCors: Handler<WorkerEnv> = (c) => c.body(null, 204, corsHeaders)

const jst = (ms: number) => new Date(ms + 9 * 60 * 60 * 1000)
const jstDate = (ms: number) => jst(ms).toISOString().slice(0, 10)
const jstDateTime = (ms: number) => `${jst(ms).toISOString().slice(0, 16).replace('T', ' ')} JST`

export const homeworkClear: Handler<WorkerEnv> = async (c) => {
  for (const [name, value] of Object.entries(corsHeaders)) c.header(name, value)
  const secret = c.env.HOMEWORK_TOKEN
  if (!secret) return c.json({ ok: false, error: 'not_configured' }, 503)

  const body = (await c.req.json().catch(() => null)) as
    | { child?: unknown; token?: unknown }
    | null
  if (!body || typeof body.token !== 'string' || !(await timingSafeEqual(body.token, secret)))
    return c.json({ ok: false, error: 'invalid_token' }, 401)
  if (body.child !== 'ryoma' && body.child !== 'suzuha')
    return c.json({ ok: false, error: 'invalid_child' }, 400)
  const child = body.child as Child

  const now = Date.now()
  const date = jstDate(now)
  const yesterday = jstDate(now - 24 * 60 * 60 * 1000)
  const stub = inbox(c.env)
  const claim = await stub.claimHomeworkClear(child, date, yesterday)
  if (claim.already) {
    return c.json({
      ok: true,
      already: true,
      child,
      date,
      streak: claim.streak,
      clearedAt: jstDateTime(claim.clearedAt),
    })
  }

  const text = [
    `宿題クエスト: ${CHILDREN[child]}が宿題クリア（${jstDateTime(claim.clearedAt)}、${claim.streak}日連続）。`,
    `${CHILDREN[child]}のFamily Link当日上限+30分を自動実行し、結果をファミリーリンクの部屋へ報告してください。`,
    'LINE pushは使わないでください。',
  ].join('')
  const receipt = await stub.enqueue({
    source: 'homework',
    key: `homework:${child}:${date}`,
    type: 'homework_clear',
    text,
  })
  if (!('state' in receipt)) {
    // Notification could not be queued: roll the claim back so a retry works.
    await stub.releaseHomeworkClear(child, date).catch(() => {})
    return c.json({ ok: false, error: 'notify_failed' }, 503)
  }

  return c.json({
    ok: true,
    already: false,
    child,
    date,
    streak: claim.streak,
    clearedAt: jstDateTime(claim.clearedAt),
  })
}
