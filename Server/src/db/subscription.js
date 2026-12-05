/**
 * RSS 自动订阅的存储层（subscription 表）—— 一条订阅 = 一部作品 + 一个字幕组
 * ---------------------------------------------------------------------------
 * 为什么单独一张表而不是塞进 `anime`：
 *   · 一部作品可以同时订多个字幕组，是 1:N；塞进 anime 只能存一个
 *   · 订阅是**用户的意图**，anime 是**上游的排期**——重建排期不该清掉用户的订阅，
 *     所以订阅行不跟着 anime 重建走（anime.id 变了才需要重订，另有 mikan_id 兜底回填）
 *
 * 为什么 subgroup_rss_id 用「空串 = 全部字幕组」而不是 NULL：
 *   SQLite 里 NULL 不参与唯一约束（两行 (anime, NULL) 不算冲突），用 NULL 会让
 *   「同一部作品的全部字幕组订阅」被反复插入成多行。空串能正常参与 UNIQUE。
 *
 * 为什么 last_hash 不够（它只是个快速跳过用的便条）：
 *   Mikan 的 RSS **不保证顺序**（同一次 feed 里修订版、合集、特典会乱插），
 *   所以「上次见过的最靠前的 hash」不能当成「已经处理到哪一集」的水位 —— 一旦中间
 *   插进来一条老资源，水位就会倒退。真正的去重靠**已下载集数对比**（见
 *   jobs/subscription.js 的 candidatesOf），last_hash 只在「头部没变」时省一次 qB 查询。
 *
 * 用法：routes/subscriptions.js（CRUD）与 jobs/subscription.js（轮询）读写同一份。
 */
import { db, val } from './index.js'

/** subgroup_rss_id 的空值语义是「全部字幕组」——注意不能用 val()，它会把空串变成 null */
const rss = (v) => (v == null ? '' : String(v).trim())

const stmt = {
  byId: db.prepare('SELECT * FROM subscription WHERE id = ?'),
  byKey: db.prepare('SELECT * FROM subscription WHERE anime_id = ? AND subgroup_rss_id = ?'),
  /**
   * 列表：join anime 拿番名 / 海报 / 评分（前端订阅页直接摆卡片，不再一次次问详情接口）。
   * 海报地址的拼法在映射层（posterUrlOf），这里只给原料字段。
   */
  list: db.prepare(`
    SELECT s.*,
           a.title_mikan, a.poster_path, a.poster_src, a.bgm_id,
           b.title_bgm, b.title_bgm_origin, b.score, b.rating_total, b.total_episodes
      FROM subscription s
      LEFT JOIN anime a ON a.id = s.anime_id
      LEFT JOIN bgm_subject b ON b.bgm_id = a.bgm_id
     ORDER BY s.enabled DESC, s.id DESC
  `),
  /**
   * 待检查的订阅：enabled=1，**最久没查过的先查**（NULL 最优先）。
   * 顺序即调度顺序 —— 只跑一轮的定时任务不会让某些订阅永远排不上队。
   */
  listEnabled: db.prepare(`
    SELECT * FROM subscription
     WHERE enabled = 1
     ORDER BY last_check_at IS NOT NULL, last_check_at ASC, id ASC
  `),
  byAnime: db.prepare('SELECT * FROM subscription WHERE anime_id = ?'),
  /** 单条 + 作品字段（POST / PATCH 的响应要带上番名与海报，别让前端再查一次） */
  viewById: db.prepare(`
    SELECT s.*,
           a.title_mikan, a.poster_path, a.poster_src, a.bgm_id,
           b.title_bgm, b.title_bgm_origin, b.score, b.rating_total, b.total_episodes
      FROM subscription s
      LEFT JOIN anime a ON a.id = s.anime_id
      LEFT JOIN bgm_subject b ON b.bgm_id = a.bgm_id
     WHERE s.id = ?
  `),
  countEnabled: db.prepare('SELECT COUNT(*) AS n FROM subscription WHERE enabled = 1'),
  countAll: db.prepare('SELECT COUNT(*) AS n FROM subscription'),
  /**
   * 新建或覆盖：同一 (anime_id, subgroup_rss_id) 只留一行。
   * 覆盖时**不动 last_hash / last_check_at / last_added_count** —— 那是「已经处理到哪」，
   * 用户改个模式不该让它从头再下一遍；也不再新建 created_at。
   * enabled 覆盖回 1：用户重新提交一条订阅，意图就是「开始订它」。
   */
  upsert: db.prepare(`
    INSERT INTO subscription
      (anime_id, mikan_id, subgroup_rss_id, subgroup_name, season,
       enabled, auto_download, mode, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(anime_id, subgroup_rss_id) DO UPDATE SET
      mikan_id      = COALESCE(excluded.mikan_id, subscription.mikan_id),
      subgroup_name = COALESCE(excluded.subgroup_name, subscription.subgroup_name),
      season        = excluded.season,
      enabled       = 1,
      auto_download = excluded.auto_download,
      mode          = excluded.mode,
      updated_at    = excluded.updated_at
  `),
  /** 部分更新：传 null 的字段保持原值（COALESCE），路由层只传用户真的改了的项 */
  patch: db.prepare(`
    UPDATE subscription SET
      enabled       = COALESCE(?, enabled),
      auto_download = COALESCE(?, auto_download),
      mode          = COALESCE(?, mode),
      season        = COALESCE(?, season),
      updated_at    = ?
    WHERE id = ?
  `),
  remove: db.prepare('DELETE FROM subscription WHERE id = ?'),
  /** 一轮检查结束写回：时间 + 这次加了几集 + 头部 hash（只用来快速跳过） */
  markChecked: db.prepare(`
    UPDATE subscription
       SET last_check_at    = ?,
           last_added_count = ?,
           last_hash        = COALESCE(?, last_hash),
           updated_at       = ?
     WHERE id = ?
  `),
}

export const getSubscription = (id) => stmt.byId.get(val(id)) ?? null

/** 同一 (作品, 字幕组) 已经订过就返回那一行（路由层据此判断是新建还是覆盖） */
export const findSubscription = (animeId, subgroupRssId) => stmt.byKey.get(val(animeId), rss(subgroupRssId)) ?? null

/** 订阅列表（含作品名 / 海报原料 / 评分），路由层拼 DTO */
export const listSubscriptions = () => stmt.list.all()

/** 单条订阅的「列表形状」（含作品名 / 海报原料 / 评分）—— 写接口的响应用 */
export const getSubscriptionView = (id) => stmt.viewById.get(val(id)) ?? null

/** 某部作品下的全部订阅（详情面板判断「这个字幕组订没订」） */
export const listSubscriptionsByAnime = (animeId) => stmt.byAnime.all(val(animeId))

/** 轮询用：enabled=1，最久没查过的在前 */
export const listEnabledSubscriptions = () => stmt.listEnabled.all()

export const countEnabledSubscriptions = () => stmt.countEnabled.get()?.n ?? 0
export const countSubscriptions = () => stmt.countAll.get()?.n ?? 0

/**
 * 新建或覆盖一条订阅
 * @param {{animeId:number, mikanId?:string|null, subgroupRssId?:string, subgroupName?:string|null,
 *          season?:number, autoDownload?:boolean, mode?:'new'|'all'}} params
 * @returns {{row: object, created: boolean}}
 */
export function upsertSubscription({
  animeId,
  mikanId = null,
  subgroupRssId = '',
  subgroupName = null,
  season = 1,
  autoDownload = true,
  mode = 'new',
} = {}) {
  const key = rss(subgroupRssId)
  const existed = Boolean(findSubscription(animeId, key))
  const now = Date.now()
  stmt.upsert.run(
    val(animeId),
    val(mikanId),
    key,
    val(subgroupName),
    Number(season) || 1,
    1, // enabled：重新提交一条订阅 = 开始订它（恢复订阅用 PATCH 也行）
    autoDownload ? 1 : 0,
    mode === 'all' ? 'all' : 'new',
    now,
    now,
  )
  return { row: findSubscription(animeId, key), created: !existed }
}

/**
 * 改开关 / 模式 / 季号（null = 这一项不动）
 * @returns {object|null} 改完之后的行；订阅不存在 → null
 */
export function patchSubscription(id, { enabled, autoDownload, mode, season } = {}) {
  if (!getSubscription(id)) return null
  stmt.patch.run(
    enabled == null ? null : enabled ? 1 : 0,
    autoDownload == null ? null : autoDownload ? 1 : 0,
    mode == null ? null : mode === 'all' ? 'all' : 'new',
    season == null ? null : Number(season) || 1,
    Date.now(),
    val(id),
  )
  return getSubscription(id)
}

/** 删一条订阅；返回有没有真的删掉 */
export const removeSubscription = (id) => stmt.remove.run(val(id)).changes === 1

/**
 * 一轮检查的结果写回
 * @param {{id:number, at?:number, addedCount?:number, headHash?:string|null}} params
 */
export function markSubscriptionChecked({ id, at = Date.now(), addedCount = 0, headHash = null }) {
  stmt.markChecked.run(at, Number(addedCount) || 0, headHash ? String(headHash) : null, at, val(id))
}
