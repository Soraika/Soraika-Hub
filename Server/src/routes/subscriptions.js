/**
 * 订阅路由 —— 自动追新的增删改查 + 手动触发一轮
 * ---------------------------------------------------------------------------
 *   GET    /api/subscriptions                  列表（作品名 / 海报 / 评分 + 上次加了几集）+ 全局 state
 *   POST   /api/subscriptions                  新建或覆盖 `{animeId, subgroupRssId, subgroupName?, season?, mode?, autoDownload?}`
 *   PATCH  /api/subscriptions/:id              改开关 / 模式 / 季号
 *   DELETE /api/subscriptions/:id              取消订阅
 *   POST   /api/subscriptions/check            手动跑一轮 `{id?}`（不传 = 全部）
 *   GET    /api/subscriptions/options/:animeId 详情面板用：该作品的字幕组列表 + 每组订没订
 *
 * 业务在 db/subscription.js（存取）与 jobs/subscription.js（轮询）；
 * 这里只做入参校验、拼 DTO 与信封 —— 与 routes/downloads.js 同一套写法。
 *
 * 为什么列表要 join anime：订阅页是一墙卡片（封面 / 番名 / 评分 / 上次加了几集），
 * 每张卡再去问一次详情接口会变成 N+1 次请求，而这几列一次 SQL 就能带出来。
 * 展示文案（海报地址）仍由 lib/format.js 的 posterUrlOf 定，路由不自己拼字符串的规则。
 */
import { Router } from 'express'
import { findById } from './../db/anime.js'
import {
  listSubscriptions,
  listSubscriptionsByAnime,
  getSubscription,
  getSubscriptionView,
  upsertSubscription,
  patchSubscription,
  removeSubscription,
} from './../db/subscription.js'
import { getAnimeSubgroups } from './../api/pages/anime.js'
import { getSubscriptionState, startSubscriptionCheck } from './../jobs/subscription.js'
import { posterFallbacksOf, posterUrlOf, ratingText } from './../lib/format.js'
import { fail } from './../lib/errors.js'

export const subscriptionsRouter = Router()

/* ── 入参校验 ─────────────────────────────────────────────────────────────── */

function animeIdOf(raw) {
  const id = Number(raw)
  if (!Number.isInteger(id) || id <= 0) throw fail('BAD_REQUEST', 'animeId 需要是正整数')
  return id
}

/** 字幕组 rss id：空串是合法值（= 全部字幕组）；只挡长度，不猜格式（它是 Mikan 的数字 id） */
function rssIdOf(raw) {
  const value = raw == null ? '' : String(raw).trim()
  if (value.length > 64) throw fail('BAD_REQUEST', 'subgroupRssId 太长了（上限 64 字符）')
  if (value && !/^\d+$/.test(value)) throw fail('BAD_REQUEST', 'subgroupRssId 需要是数字（Mikan 的 rss id）')
  return value
}

function seasonOf(raw, fallback = 1) {
  if (raw == null || raw === '') return fallback
  const value = Number(raw)
  if (!Number.isInteger(value) || value < 0 || value > 99) throw fail('BAD_REQUEST', 'season 需要是 0~99 的整数')
  return value
}

function modeOf(raw, fallback = 'new') {
  if (raw == null || raw === '') return fallback
  const value = String(raw)
  if (value !== 'new' && value !== 'all') throw fail('BAD_REQUEST', "mode 只能是 'new' 或 'all'")
  return value
}

/** 布尔入参：JSON 里可能是 true / 'true' / 1 —— 只有明确表示「关」的才算假 */
function boolOf(raw, fallback) {
  if (raw == null || raw === '') return fallback
  if (raw === true || raw === 1 || raw === '1' || raw === 'true') return true
  if (raw === false || raw === 0 || raw === '0' || raw === 'false') return false
  throw fail('BAD_REQUEST', '布尔字段只接受 true / false')
}

/** 订阅行 → 前端条目（左边是库里的列，右边是页面要的字段，一一对上） */
function toSubscriptionItem(row) {
  const title = row.title_bgm || row.title_mikan || row.title_bgm_origin || ''
  return {
    id: row.id,
    animeId: row.anime_id,
    title,
    poster: posterUrlOf({ id: row.anime_id, poster_path: row.poster_path, poster_src: row.poster_src, bgm_id: row.bgm_id }),
    /** 降级链与卡片同一套规则（主图 404 时前端换下一张，见 lib/format.js） */
    posterFallbacks: posterFallbacksOf({ id: row.anime_id, poster_path: row.poster_path, poster_src: row.poster_src, bgm_id: row.bgm_id }),
    score: row.score ?? null,
    /** 评分人数文案：前端不做格式化（与首页卡片同一口径） */
    ratingText: ratingText(row.rating_total),
    totalEpisodes: row.total_episodes ?? null,
    /** Mikan 番剧 id（前端拼外链 / 排错用） */
    mikanId: row.mikan_id || null,
    subgroupRssId: row.subgroup_rss_id || '',
    subgroupName: row.subgroup_name || '',
    season: Number(row.season) || 1,
    enabled: Boolean(row.enabled),
    autoDownload: Boolean(row.auto_download),
    mode: row.mode === 'all' ? 'all' : 'new',
    lastCheckAt: row.last_check_at || 0,
    lastAddedCount: Number(row.last_added_count) || 0,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

/* ── 列表 ────────────────────────────────────────────────────────────────── */
subscriptionsRouter.get('/subscriptions', (req, res) => {
  const items = listSubscriptions().map(toSubscriptionItem)
  res.json({
    ok: true,
    data: {
      items,
      count: items.length,
      enabledCount: items.filter((item) => item.enabled).length,
      state: getSubscriptionState(),
    },
  })
})

/* ── 新建 / 覆盖 ─────────────────────────────────────────────────────────── */
subscriptionsRouter.post('/subscriptions', (req, res, next) => {
  try {
    const body = req.body || {}
    const animeId = animeIdOf(body.animeId)
    const anime = findById(animeId)
    if (!anime) throw fail('NOT_FOUND', `没有 id=${animeId} 的作品记录`)

    const subgroupRssId = rssIdOf(body.subgroupRssId)
    const { row, created } = upsertSubscription({
      animeId,
      /* mikan_id 从作品行抄一份：排期重建后 id 可能变，靠它还能把订阅认回去 */
      mikanId: anime.mikan_id || null,
      subgroupRssId,
      subgroupName: body.subgroupName == null ? null : String(body.subgroupName).trim().slice(0, 100) || null,
      season: seasonOf(body.season, Number(anime.series_index) || 1),
      autoDownload: boolOf(body.autoDownload, true),
      mode: modeOf(body.mode, 'new'),
    })
    const item = toSubscriptionItem(getSubscriptionView(row.id) || row)
    /* `id` 与 `item` 都给：前端 `createSubscription` 的契约是 `{ id }`，
       而列表用的是整条 item —— 少给一个就会让某一侧多写一次拆包 */
    res.status(created ? 201 : 200).json({ ok: true, data: { id: item.id, item, created } })
  } catch (err) {
    next(err)
  }
})

/* ── 改开关 / 模式 / 季号 ────────────────────────────────────────────────── */
subscriptionsRouter.patch('/subscriptions/:id', (req, res, next) => {
  try {
    const id = animeIdOf(req.params.id)
    const row = getSubscription(id)
    if (!row) throw fail('NOT_FOUND', `没有 id=${id} 的订阅`)
    const body = req.body || {}
    const patch = {}
    if (body.enabled !== undefined) patch.enabled = boolOf(body.enabled, true)
    if (body.autoDownload !== undefined) patch.autoDownload = boolOf(body.autoDownload, true)
    if (body.mode !== undefined) patch.mode = modeOf(body.mode)
    if (body.season !== undefined) patch.season = seasonOf(body.season, row.season)
    if (!Object.keys(patch).length) throw fail('BAD_REQUEST', '没有要改的字段（enabled / autoDownload / mode / season）')
    patchSubscription(id, patch)
    res.json({ ok: true, data: { item: toSubscriptionItem(getSubscriptionView(id)) } })
  } catch (err) {
    next(err)
  }
})

/* ── 取消订阅 ────────────────────────────────────────────────────────────── */
subscriptionsRouter.delete('/subscriptions/:id', (req, res, next) => {
  try {
    const id = animeIdOf(req.params.id)
    if (!removeSubscription(id)) throw fail('NOT_FOUND', `没有 id=${id} 的订阅`)
    req.log?.info?.({ id }, 'subscription.delete ok')
    res.json({ ok: true, data: { id, removed: true } })
  } catch (err) {
    next(err)
  }
})

/* ── 手动跑一轮（不 await：立刻回 state，界面轮询列表拿进度）────────────── */
subscriptionsRouter.post('/subscriptions/check', (req, res, next) => {
  try {
    const raw = (req.body || {}).id
    let id = null
    if (raw !== undefined && raw !== null && raw !== '') {
      id = animeIdOf(raw)
      if (!getSubscription(id)) throw fail('NOT_FOUND', `没有 id=${id} 的订阅`)
    }
    const job = startSubscriptionCheck({ trigger: 'manual', id, log: req.log })
    /* 已经在跑就回 started:false —— 界面据此提示「正在检查中」，而不是再排一轮 */
    res.json({ ok: true, data: { started: job.started, state: job.state } })
  } catch (err) {
    next(err)
  }
})

/* ── 详情面板：字幕组列表 + 每组订没订 ─────────────────────────────────── */
subscriptionsRouter.get('/subscriptions/options/:animeId', async (req, res, next) => {
  try {
    const animeId = animeIdOf(req.params.animeId)
    const anime = findById(animeId)
    if (!anime) throw fail('NOT_FOUND', `没有 id=${animeId} 的作品记录`)

    const { items = [], source } = await getAnimeSubgroups(animeId, { log: req.log })
    const mine = listSubscriptionsByAnime(animeId)
    const byRss = new Map(mine.map((row) => [row.subgroup_rss_id || '', row]))
    res.json({
      ok: true,
      data: {
        animeId,
        title: anime.title_bgm || anime.title_mikan || anime.title_bgm_origin || '',
        source,
        /** 「全部字幕组」这一项也可以订阅（subgroup_rss_id = ''）；已订就带出它的 id 给界面做取消 */
        all: byRss.has('') ? { subscribed: true, id: byRss.get('').id, enabled: Boolean(byRss.get('').enabled) } : { subscribed: false, id: null, enabled: false },
        items: items.map((sg) => {
          const hit = byRss.get(String(sg.rssId ?? '')) || null
          return { ...sg, subscribed: Boolean(hit), subscriptionId: hit?.id ?? null, enabled: hit ? Boolean(hit.enabled) : false }
        }),
      },
    })
  } catch (err) {
    next(err)
  }
})
