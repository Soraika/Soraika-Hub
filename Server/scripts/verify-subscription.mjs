/**
 * RSS 自动订阅验收 —— 「新集才加、加过的绝不重复加」
 * ---------------------------------------------------------------------------
 * 用法：由 `npm run verify` 串联，也可单独 `node scripts/verify-subscription.mjs`。
 *
 * 隔离：独立库（data/tmp-verify-subscription.db）+ 独立端口 + **注入假的拉取与加种**
 * （runSubscriptions 的 fetchReleases / addDownloads / listDownloaded 三个缝），
 * 全程不联网、不碰 qB —— 所以它能在任何机器上跑，也不会因为 Mikan 限流而变红。
 *
 * 覆盖：
 *   · 表结构（列 + 唯一约束 + 索引）
 *   · 同一 (作品, 字幕组) 反复新建只有一行
 *   · mode='new' 只加最近 N 集；mode='all' 首次全加（仍受 batchLimit 约束）
 *   · 已下载的集不重复加（同一批资源跑两遍，第二次 added=0）
 *   · 合集 [01-12] 展开后按集判重（已下第 3 集 → 整条合集跳过）
 *   · auto_download=0 不调 addDownloads（spy 计数为 0）
 *   · enabled=0 的订阅不跑
 *   · 单轮 batchLimit 生效
 *   · 路由 CRUD + 404/400 + options + 手动 check
 *   · state 在跑时 running=true，跑完 false
 */
import { spawn } from 'node:child_process'
import { existsSync, rmSync } from 'node:fs'

/* DB_FILE / LOG_LEVEL 必须在**任何 src 模块被 import 之前**设好：
   db/index.js 在模块求值时就 resolve 了库路径，之后再设就读到默认库去了 */
const DB_FILE = 'data/tmp-verify-subscription.db'
const PORT = Number(process.env.VERIFY_SUBSCRIPTION_PORT || 3311)
const base = `http://127.0.0.1:${PORT}`
process.env.DB_FILE = DB_FILE
process.env.LOG_LEVEL = 'warn'

let failed = 0
const check = (ok, msg, detail = '') => {
  if (!ok) failed++
  console.log(`${ok ? '✓' : '✗'} ${msg}${detail ? ` → ${detail}` : ''}`)
}

const clean = () => {
  for (const suffix of ['', '-wal', '-shm']) {
    const file = `${DB_FILE}${suffix}`
    if (existsSync(file)) rmSync(file, { force: true })
  }
}
clean()

/* ── 假数据 ─────────────────────────────────────────────────────────────── */
/** 单集：`[组] 番名 - 03 [1080P]` —— 与 Mikan 真实标题同形（集数靠 `- 03` 认） */
const ep = (n) => `[测试组] 测试番 - ${String(n).padStart(2, '0')} [1080P][CHS]`
/** 合集：`[组] 番名 [01-12] [1080P]` */
const span = (a, b) => `[测试组] 测试番 [${String(a).padStart(2, '0')}-${String(b).padStart(2, '0')}] [1080P]`
/** 一条 RSS 条目（形状与 sources/mikan.js 的 fetchSubgroupReleases 一致） */
const release = (title, hash) => ({
  title,
  magnetHash: hash,
  magnet: `magnet:?xt=urn:btih:${hash}`,
  torrentUrl: `http://example.invalid/${hash}.torrent`,
  sizeText: '1.2 GB',
  publishedText: '10-07 12:30',
  revision: 1,
})
const items = (from, to) => Array.from({ length: to - from + 1 }, (_, i) => {
  const n = from + i
  return release(ep(n), `hash${String(n).padStart(3, '0')}`.padEnd(40, 'a').slice(0, 40))
})

/* ── 起库 + 建表（父进程先建，子进程打开同一个文件）─────────────────────── */
const { db } = await import('./../src/db/index.js')
const subDb = await import('./../src/db/subscription.js')
const { runSubscriptions, startSubscriptionCheck, getSubscriptionState } = await import('./../src/jobs/subscription.js')
const { config } = await import('./../src/config.js')

/* ── 1. 表结构 ──────────────────────────────────────────────────────────── */
const cols = db.prepare('PRAGMA table_info(subscription)').all().map((c) => c.name)
const wantCols = [
  'id', 'anime_id', 'mikan_id', 'subgroup_rss_id', 'subgroup_name', 'season', 'enabled',
  'auto_download', 'mode', 'last_hash', 'last_check_at', 'last_added_count', 'created_at', 'updated_at',
]
check(wantCols.every((c) => cols.includes(c)), 'subscription 表的列齐了', cols.join(','))
const idx = db.prepare("SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='subscription'").all().map((r) => r.name)
check(idx.includes('idx_subscription_anime') && idx.includes('idx_subscription_enabled'), 'anime_id / enabled 索引建出来了', idx.join(','))

/* ── 2. 重复新建只有一行 ────────────────────────────────────────────────── */
db.prepare(`INSERT INTO anime (id, mikan_id, title_mikan, year, season, weekday, updated_at)
            VALUES (9001, '9001', '测试番', 2026, '秋', 2, ?)`).run(Date.now())
db.prepare(`INSERT INTO anime (id, title_mikan, updated_at) VALUES (8001, '路由测试番', ?)`).run(Date.now())

const first = subDb.upsertSubscription({ animeId: 9001, mikanId: '9001', subgroupRssId: '', subgroupName: '测试组', mode: 'new' })
const again = subDb.upsertSubscription({ animeId: 9001, mikanId: '9001', subgroupRssId: '', subgroupName: '测试组', mode: 'all' })
const rows9001 = db.prepare('SELECT COUNT(*) AS n FROM subscription WHERE anime_id = 9001').get().n
check(first.created === true && again.created === false && rows9001 === 1, '同一 (作品, 字幕组) 重复新建只留一行', `rows=${rows9001}`)
check(again.row.mode === 'all', '重复新建覆盖了 mode（不是插第二行）', again.row.mode)

/* ── 3. 轮询：注入假 fetch / 假加种 ─────────────────────────────────────── */
let addCalls = []
let downloaded = new Map() // animeId → 已下载的集号列表
const spyAdd = async (params) => {
  addCalls.push(params)
  const list = downloaded.get(params.animeId) || []
  downloaded.set(params.animeId, [...list, ...params.items.map((it) => it.episode)])
  return { added: params.items.map((it) => ({ title: it.title })), failed: [] }
}
const listDownloaded = async (animeId) => downloaded.get(animeId) || []
const fetcher = (releases) => async () => releases
/** 把一条订阅打回「非首次」：last_check_at 有值、last_hash 清空（强制走完整的集数判重） */
const asSecondRun = (id) => db.prepare('UPDATE subscription SET last_check_at = ?, last_hash = NULL WHERE id = ?').run(Date.now() - 60_000, id)
const run = (releases, options = {}) =>
  runSubscriptions({ log: consoleLog, gapMs: 0, fetchReleases: fetcher(releases), addDownloads: spyAdd, listDownloaded, ...options })
const consoleLog = { info() {}, warn() {}, debug() {}, error() {} }

/* 3a. mode='new' 只加最近 N 集（默认 takeCount=3） */
config.subscription.batchLimit = 6
config.subscription.takeCount = 3
downloaded = new Map()
addCalls = []
asSecondRun(first.row.id)
const newRes = await run(items(1, 10), { id: first.row.id })
check(newRes.added === 3, "mode='new' 只加最近 3 集", `added=${newRes.added}`)
check(addCalls[0].items.map((i) => i.episode).join(',') === '08,09,10', '加进去的就是最后 3 集', addCalls[0]?.items.map((i) => i.episode).join(','))

/* 3b. 已下载的不重复加：同一批资源跑两遍（每遍都清掉 last_hash，逼它走集数判重） */
downloaded = new Map()
addCalls = []
asSecondRun(first.row.id)
const batchFirst = await run(items(1, 3), { id: first.row.id })
asSecondRun(first.row.id)
const batchSecond = await run(items(1, 3), { id: first.row.id })
check(batchFirst.added === 3, '第一遍把 3 集都加了', `added=${batchFirst.added}`)
check(batchSecond.added === 0 && addCalls.length === 1, '同一批资源跑第二遍 added=0 且不再调 addDownloads', `added=${batchSecond.added}, calls=${addCalls.length}`)
check(batchSecond.details[0].skipped >= 3, '已下载的都记进 skipped', `skipped=${batchSecond.details[0].skipped}`)

/* 3b2. qB 里已经整季都有 → 一条都不加 */
downloaded = new Map([[9001, ['01', '02', '03', '04', '05', '06', '07', '08', '09', '10']]])
addCalls = []
asSecondRun(first.row.id)
const fullRes = await run(items(1, 10), { id: first.row.id })
check(fullRes.added === 0 && addCalls.length === 0, 'qB 里已有一整季时一条都不加', `added=${fullRes.added}`)

/* 3c. mode='all' 首次全加（batchLimit 放宽到 50） */
config.subscription.batchLimit = 50
subDb.upsertSubscription({ animeId: 9001, mikanId: '9001', subgroupRssId: '', subgroupName: '测试组', mode: 'all' })
db.prepare('UPDATE subscription SET last_check_at = NULL, last_hash = NULL WHERE anime_id = 9001').run()
downloaded = new Map()
addCalls = []
const allRes = await run(items(1, 10), { id: first.row.id })
check(allRes.added === 10, "mode='all' 首次把全部未下载的排上", `added=${allRes.added}`)

/* 3d. batchLimit 生效（10 条候选、上限 2） */
config.subscription.batchLimit = 2
config.subscription.takeCount = 10
downloaded = new Map()
addCalls = []
subDb.upsertSubscription({ animeId: 9001, mikanId: '9001', subgroupRssId: '', subgroupName: '测试组', mode: 'new' })
asSecondRun(first.row.id)
const limitRes = await run(items(1, 10), { id: first.row.id })
check(limitRes.added === 2 && addCalls[0].items.length === 2, '单轮 batchLimit 生效', `added=${limitRes.added}`)

/* 3e. 合集 [01-12] 按集展开判重：已下第 3 集 → 整条合集跳过 */
config.subscription.batchLimit = 6
config.subscription.takeCount = 3
downloaded = new Map([[9001, ['03']]])
addCalls = []
asSecondRun(first.row.id)
const mix = [release(ep(1), 'b'.repeat(40)), release(span(1, 12), 'c'.repeat(40)), release(ep(13), 'd'.repeat(40))]
const mixRes = await run(mix, { id: first.row.id })
const mixEps = (addCalls[0]?.items || []).map((i) => i.episode)
check(mixRes.added === 2, '合集里有已下载的集 → 整条合集跳过，只加没下过的单集', `added=${mixRes.added}, eps=${mixEps.join(',')}`)
check(!mixEps.includes('01-12') && mixEps.includes('01') && mixEps.includes('13'), '加的是 01 与 13（合集被跳过）', mixEps.join(','))

/* 3f. auto_download=0 → 不调 addDownloads */
config.subscription.takeCount = 3
downloaded = new Map()
addCalls = []
db.prepare('UPDATE subscription SET auto_download = 0, last_check_at = NULL, last_hash = NULL WHERE id = ?').run(first.row.id)
const offRes = await run(items(1, 10), { id: first.row.id })
check(offRes.added === 0 && addCalls.length === 0, 'auto_download=0 时不调 addDownloads', `calls=${addCalls.length}`)
check(offRes.details[0]?.wouldAdd > 0, '但仍然算出了「有几集该下」（只是不落 qB）', `wouldAdd=${offRes.details[0]?.wouldAdd}`)
db.prepare('UPDATE subscription SET auto_download = 1 WHERE id = ?').run(first.row.id)

/* 3g. enabled=0 的订阅不跑 */
db.prepare('UPDATE subscription SET enabled = 0 WHERE anime_id = 9001').run()
addCalls = []
const disabledRes = await run(items(1, 10))
check(disabledRes.checked === 0 && addCalls.length === 0, 'enabled=0 的订阅一条都不跑', `checked=${disabledRes.checked}`)
db.prepare('UPDATE subscription SET enabled = 1 WHERE anime_id = 9001').run()

/* ── 4. state：跑的时候 running=true，跑完 false ───────────────────────── */
const gate = { release: null }
const slowFetch = () => new Promise((resolve) => { gate.release = () => resolve(items(1, 3)) })
const job = startSubscriptionCheck({ trigger: 'manual', log: consoleLog, gapMs: 0, fetchReleases: slowFetch, addDownloads: spyAdd, listDownloaded: async () => [] })
check(job.started === true && getSubscriptionState().running === true, 'state 在跑的时候 running=true', `running=${getSubscriptionState().running}`)
const busy = startSubscriptionCheck({ trigger: 'manual', log: consoleLog })
check(busy.started === false, '同一时刻只允许一轮（第二次 started=false）')
gate.release?.()
await job.done
check(getSubscriptionState().running === false, '跑完 running=false', `running=${getSubscriptionState().running}`)

/* ── 5. 路由（子进程里跑 API，独立端口）────────────────────────────────── */
/* 关掉内联 worker：它会去补档案 / 每日枚举（要联网），验收只需要路由 */
db.prepare('INSERT INTO settings (key, value_json, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json')
  .run('worker.inline', 'false', Date.now())

const logs = []
const child = spawn(process.execPath, ['src/index.js'], {
  env: { ...process.env, PORT: String(PORT), DB_FILE, LOG_LEVEL: 'warn' },
  stdio: ['ignore', 'pipe', 'pipe'],
})
child.stdout.on('data', (d) => logs.push(String(d)))
child.stderr.on('data', (d) => logs.push(String(d)))

const waitReady = async () => {
  for (let i = 0; i < 80; i++) {
    try {
      if ((await fetch(`${base}/api/health`)).ok) return
    } catch { /* 还没起来 */ }
    await new Promise((r) => setTimeout(r, 200))
  }
  throw new Error('服务没起来')
}
const api = async (method, path, body) => {
  const res = await fetch(base + path, {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  })
  const text = await res.text()
  let json = null
  try { json = JSON.parse(text) } catch { /* 非 JSON */ }
  return { status: res.status, body: json, text }
}

try {
  await waitReady()

  const created = await api('POST', '/api/subscriptions', { animeId: 8001, subgroupRssId: '', subgroupName: '全部', mode: 'new' })
  check(created.status === 201 && created.body?.ok === true && created.body.data.created === true, 'POST 新建订阅 201', `HTTP ${created.status}`)
  const subId = created.body?.data?.item?.id

  const dup = await api('POST', '/api/subscriptions', { animeId: 8001, subgroupRssId: '', subgroupName: '全部', mode: 'all' })
  const list = await api('GET', '/api/subscriptions')
  const mine = list.body?.data?.items?.filter((i) => i.animeId === 8001) || []
  check(dup.status === 200 && dup.body?.data?.created === false && mine.length === 1, 'POST 重复新建不产生第二行', `items=${mine.length}`)
  check(mine[0]?.title === '路由测试番' && typeof mine[0]?.poster === 'string', 'GET 列表 join 到了番名与海报', `${mine[0]?.title} / poster=${JSON.stringify(mine[0]?.poster)}`)
  check(
    Array.isArray(mine[0]?.posterFallbacks) && 'ratingText' in (mine[0] || {}),
    '列表条目带降级链与评分文案（与首页卡片同一口径）',
    `fallbacks=${mine[0]?.posterFallbacks?.length ?? 'x'}`,
  )
  check(created.body?.data?.id === subId, 'POST 响应同时给了 data.id 与 data.item', `id=${created.body?.data?.id}`)
  check(Boolean(list.body?.data?.state) && typeof list.body.data.state.running === 'boolean', 'GET 列表带全局 state')

  const patched = await api('PATCH', `/api/subscriptions/${subId}`, { enabled: false })
  check(patched.status === 200 && patched.body?.data?.item?.enabled === false, 'PATCH 关掉订阅', `HTTP ${patched.status}`)
  const badMode = await api('PATCH', `/api/subscriptions/${subId}`, { mode: 'bogus' })
  check(badMode.status === 400 && badMode.body?.error?.code === 'BAD_REQUEST', 'PATCH 非法 mode → 400', `HTTP ${badMode.status}`)
  const noField = await api('PATCH', `/api/subscriptions/${subId}`, {})
  check(noField.status === 400, 'PATCH 空 body → 400', `HTTP ${noField.status}`)
  const missingPatch = await api('PATCH', '/api/subscriptions/999999', { enabled: true })
  check(missingPatch.status === 404 && missingPatch.body?.error?.code === 'NOT_FOUND', 'PATCH 不存在的订阅 → 404', `HTTP ${missingPatch.status}`)

  const badAnime = await api('POST', '/api/subscriptions', { animeId: 'abc' })
  check(badAnime.status === 400, 'POST animeId 非法 → 400', `HTTP ${badAnime.status}`)
  const noAnime = await api('POST', '/api/subscriptions', { animeId: 999999, subgroupRssId: '' })
  check(noAnime.status === 404, 'POST 作品不存在 → 404', `HTTP ${noAnime.status}`)
  const badRss = await api('POST', '/api/subscriptions', { animeId: 8001, subgroupRssId: 'abc' })
  check(badRss.status === 400, 'POST 非数字 rssId → 400', `HTTP ${badRss.status}`)

  /* options：8001 没有 mikan_id → 不联网，直接回空列表 + 「全部」这一档的状态 */
  const options = await api('GET', '/api/subscriptions/options/8001')
  check(options.status === 200 && Array.isArray(options.body?.data?.items), 'GET options 返回字幕组列表', `source=${options.body?.data?.source}`)
  check(options.body?.data?.all?.subscribed === true, 'options 里「全部字幕组」标出已订阅')
  const options404 = await api('GET', '/api/subscriptions/options/999999')
  check(options404.status === 404, 'GET options 不存在的作品 → 404', `HTTP ${options404.status}`)

  const removed = await api('DELETE', `/api/subscriptions/${subId}`)
  check(removed.status === 200 && removed.body?.data?.removed === true, 'DELETE 取消订阅', `HTTP ${removed.status}`)
  const removedAgain = await api('DELETE', `/api/subscriptions/${subId}`)
  check(removedAgain.status === 404, 'DELETE 已删的订阅 → 404', `HTTP ${removedAgain.status}`)

  /* 手动 check：全部订阅先停掉 → 一轮空跑，不联网 */
  db.prepare('UPDATE subscription SET enabled = 0').run()
  const checkRes = await api('POST', '/api/subscriptions/check', {})
  check(checkRes.status === 200 && typeof checkRes.body?.data?.started === 'boolean', 'POST check 触发一轮', `started=${checkRes.body?.data?.started}`)
  let stateNow = (await api('GET', '/api/subscriptions')).body?.data?.state
  for (let i = 0; i < 20 && stateNow?.running; i++) {
    await new Promise((r) => setTimeout(r, 100))
    stateNow = (await api('GET', '/api/subscriptions')).body?.data?.state
  }
  check(stateNow?.running === false, '手动 check 跑完 state.running=false', `running=${stateNow?.running}`)
  const checkMissing = await api('POST', '/api/subscriptions/check', { id: 999999 })
  check(checkMissing.status === 404, 'check 指定不存在的订阅 → 404', `HTTP ${checkMissing.status}`)
} catch (err) {
  failed++
  console.log(`✗ 验收中断：${err?.message || err}`)
  console.log(logs.join('').slice(-3000))
} finally {
  child.kill()
  await new Promise((r) => child.once('exit', r))
  try { db.close() } catch { /* 已关 */ }
  clean()
}

console.log(failed ? `\n✗ 失败 ${failed} 项` : '\n✓ 全部通过')
process.exit(failed ? 1 : 0)
