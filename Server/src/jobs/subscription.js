/**
 * RSS 自动订阅轮询 —— 把「订阅表」变成「往 qB 加新种」
 * ---------------------------------------------------------------------------
 * 一轮做什么（每条 enabled=1 的订阅各做一次）：
 *   ① 拉 RSS：fetchSubgroupReleases(mikan_id, subgroup_rss_id || null)（不自己解析 XML）
 *   ② 算「已有哪些集」：问 qB（getAnimeDownloads），把种子上的集号展开成数字集合
 *   ③ 从 RSS 里挑出没下过的：按**集数**判重，合集 `[01-12]` 先展开成区间再比
 *   ④ 按模式取多少条：mode='all' 首次全排上；其余只取最新 N 集（设置项 takeCount）
 *   ⑤ auto_download=1 才调 addDownloads；每条订阅一次最多 batchLimit 条
 *   ⑥ 写回 last_check_at / last_added_count / last_hash
 *
 * 为什么用「已下载集数」而不是「上次见到的 hash」判重：
 *   Mikan 的 RSS 不保证顺序（修订版、合集、特典会乱插），拿头部 hash 当水位，
 *   中间插进来一条老资源就会让水位倒退 → 重复加种。集数才是**语义上**的水位：
 *   qB 里已经有第 4 集，就永远不再加第 4 集。last_hash 只用来「头部没变就跳过 qB 查询」。
 *
 * 单例 + 状态：手动按钮（routes）与定时任务（worker）共用 `startSubscriptionCheck()`，
 * 同一时刻只跑一轮 —— 两轮并发会重复加种，还会把 Mikan 打限流。
 * 与 jobs/dump-job.js 是同一套形状（running / trigger / 计数 / lastError）。
 *
 * 为什么每条之间 sleep 800~1200ms：Mikan 对同一 IP 的 RSS 请求会限流，
 * 订阅多的时候一口气打十几个请求，后面的会拿到空壳页（表现为「没新集」）。
 * 验收脚本通过 `gapMs: 0` 关掉它。
 */
import { config } from './../config.js'
import { addDownloads, getAnimeDownloads } from './../api/pages/downloads.js'
import { fetchSubgroupReleases } from './../api/sources/mikan.js'
import {
  markSubscriptionChecked,
  listEnabledSubscriptions,
  getSubscription,
} from './../db/subscription.js'
import { episodeOf, episodeOrder, episodesOf } from './../domain/downloads.js'
import { logger } from './../lib/logger.js'

/* ── 运行状态（模块内私有，外部只能拿快照）────────────────────────────────── */
const state = {
  /** manual（订阅页按钮 / 路由）| auto（worker 定时） */
  trigger: '',
  running: false,
  /** 收到了停止请求：跑完当前这条就收工（不加种，避免半截状态） */
  stopping: false,
  startedAt: 0,
  finishedAt: 0,
  checked: 0,
  added: 0,
  skipped: 0,
  failed: 0,
  /** 正在处理哪一条（界面显示「正在检查 xxx」） */
  current: null,
  lastError: null,
  /** 上一轮的结果摘要（本轮开始时保留，跑完才覆盖 —— 界面不会看到全 0 的空窗） */
  lastResult: null,
}

/**
 * 只读快照。`lastRunAt` 是 lastResult.at 的别名 —— 前端契约里就是这么叫的，
 * 且「上一轮什么时候跑完」比「finishedAt 是不是 0」更好用（从没跑过 = 0）。
 */
export const getSubscriptionState = () => {
  const snap = structuredClone(state)
  snap.lastRunAt = snap.lastResult?.at ?? 0
  return snap
}

/* ── 默认实现（可被注入替换：验收脚本全程不联网）──────────────────────────── */

/** 拉一个作品的资源列表（Mikan RSS） */
const defaultFetchReleases = (mikanId, subgroupRssId) => fetchSubgroupReleases(mikanId, subgroupRssId ?? null)

/** 已下载的集号（`'04'` / `'01-12'`）—— 只取集号，认不出的条目不参与判重 */
async function defaultListDownloaded(animeId) {
  const data = await getAnimeDownloads(animeId)
  return (data?.items || []).map((item) => item.episode).filter(Boolean)
}

/** 加种（复用下载页那条路径：归档目录、标签、改名都在里面） */
const defaultAddDownloads = (params, { log } = {}) => addDownloads(params, { log })

/* ── 纯函数：从资源列表里挑出该加哪些 ───────────────────────────────────────── */

/**
 * 把一条 RSS 条目翻译成「集数轴上的候选」
 * 认不出集号的**丢弃**：没有集数就没有判重依据，加进去下次还会再加一遍。
 * @returns {{release:object, episode:string, episodes:number[], order:number, index:number}|null}
 */
function toCandidate(release, index) {
  const episode = episodeOf(release?.title)
  if (!episode) return null
  const episodes = episodesOf(episode)
  if (!episodes.length) return null
  return { release, episode, episodes, order: episodeOrder(episode), index }
}

/**
 * 头部 hash = 集号最大那条资源的 btih（feed 顺序不可信，不能取 releases[0]）。
 * 全都认不出集号时退回第一条 —— 至少「这条 feed 有没有变化」这件事还能判。
 * @param {Array} entries toCandidate 的结果
 * @param {Array} releases 原始列表（兜底用）
 */
function headHashOf(entries = [], releases = []) {
  let head = null
  for (const entry of entries) {
    if (!head || entry.order > head.order || (entry.order === head.order && entry.index < head.index)) head = entry
  }
  return head?.release?.magnetHash || releases?.[0]?.magnetHash || ''
}

/**
 * 决定这一轮加哪些（纯函数：不查库、不发请求，验收脚本直接覆盖各种边界）
 * ---------------------------------------------------------------------------
 * 排序口径：**集号大的在前**（并发 RSS 乱序时「最新」只能按集号认），同集号按 feed 顺序。
 * 合集 `01-12` 的 order 取区间右端（= 已经到 12 集），所以它会排在 05 前面 ——
 * 这正是我们要的：整季合集比零散单集「更新」。
 *
 * 去重：候选之间也会互相覆盖（同时存在 `01-12` 和 `05`），按 order 从大到小取，
 * 已经覆盖过的集号不再重复挑，避免同一轮里既加合集又加单集。
 *
 * @param {{releases:object[], downloadedEpisodes:string[], mode?:string, firstRun?:boolean,
 *          takeCount?:number, batchLimit?:number}} params
 * @returns {{todo:object[], pending:number, headHash:string, skipped:Array}}
 */
export function planReleases({
  releases = [],
  downloadedEpisodes = [],
  mode = 'new',
  firstRun = false,
  takeCount = 3,
  batchLimit = 6,
} = {}) {
  const skipped = []
  const have = new Set()
  for (const episode of downloadedEpisodes || []) {
    for (const n of episodesOf(episode)) have.add(n)
  }

  const entries = []
  for (const [index, release] of (releases || []).entries()) {
    const candidate = toCandidate(release, index)
    if (candidate) entries.push(candidate)
    else skipped.push({ title: release?.title || '', reason: 'no-episode' })
  }

  const headHash = headHashOf(entries, releases)

  /* 已下载的整条跳过（合集里只要有一集已下就算下过 —— 重复下整季比漏一集更贵） */
  const fresh = []
  for (const entry of entries) {
    if (entry.episodes.some((n) => have.has(n))) {
      skipped.push({ title: entry.release.title, episode: entry.episode, reason: 'downloaded' })
      continue
    }
    fresh.push(entry)
  }

  fresh.sort((a, b) => b.order - a.order || a.index - b.index)

  const covered = new Set()
  const picked = []
  for (const entry of fresh) {
    if (entry.episodes.some((n) => covered.has(n))) {
      skipped.push({ title: entry.release.title, episode: entry.episode, reason: 'overlapped' })
      continue
    }
    for (const n of entry.episodes) covered.add(n)
    picked.push(entry)
  }

  /* 取多少条：首次 + mode='all' 全排上（仍受 batchLimit 约束）；
     其余只取最新 takeCount 集 —— 「新出的」就是这个意思，一次灌几十个种子会挤爆 qB。 */
  const budget = Math.max(1, Math.min(mode === 'all' && firstRun ? Number(batchLimit) || 6 : Number(takeCount) || 3, Number(batchLimit) || 6))
  const chosen = picked.slice(0, budget)

  /* 加种按集号升序（qB 里看着顺，也符合「按顺序下载」的直觉） */
  chosen.sort((a, b) => a.order - b.order || a.index - b.index)

  return {
    todo: chosen.map((entry) => ({ ...entry.release, episode: entry.episode })),
    pending: picked.length,
    headHash: headHash || '',
    skipped: skipped.slice(0, 40),
  }
}

/* ── 单条订阅 ────────────────────────────────────────────────────────────── */

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/**
 * 处理一条订阅
 * @returns {{added:number, skipped:number, failed:number, detail:object}}
 */
async function checkOne(sub, { now, log, dryRun, fetchReleases, addDownloads: add, listDownloaded }) {
  const firstRun = !sub.last_check_at
  const detail = {
    id: sub.id,
    animeId: sub.anime_id,
    mikanId: sub.mikan_id,
    subgroup: sub.subgroup_name || '',
    subgroupRssId: sub.subgroup_rss_id || '',
    mode: sub.mode || 'new',
    firstRun,
    fetched: 0,
    added: 0,
    skipped: 0,
    failed: 0,
    wouldAdd: 0,
    episodes: [],
    error: null,
  }
  if (!sub.mikan_id) {
    detail.error = '订阅没有关联 mikan_id（作品还没从 Mikan 入库）'
    return { added: 0, skipped: 1, failed: 1, detail }
  }

  const releases = await fetchReleases(sub.mikan_id, sub.subgroup_rss_id || null)
  detail.fetched = Array.isArray(releases) ? releases.length : 0
  if (!Array.isArray(releases) || !releases.length) {
    /* 新番刚开播 / 上游空壳页 → 不是错误，只记「这一轮没有资源」 */
    markSubscriptionChecked({ id: sub.id, at: now, addedCount: 0, headHash: null })
    return { added: 0, skipped: 1, failed: 0, detail }
  }

  /* 头部 hash 与上次一样 = 最靠后的集没变 → 不必问 qB，直接跳过。
     只有在「不是首次」时才这么做：首次没有 last_hash，本来就要全量比一遍。 */
  const quickHead = headHashOf(
    releases.map((release, index) => toCandidate(release, index)).filter(Boolean),
    releases,
  )
  if (!firstRun && sub.last_hash && quickHead && String(sub.last_hash) === String(quickHead)) {
    markSubscriptionChecked({ id: sub.id, at: now, addedCount: 0, headHash: sub.last_hash })
    detail.skipped = 1
    detail.note = 'head-unchanged'
    return { added: 0, skipped: 1, failed: 0, detail }
  }

  const downloaded = (await listDownloaded(sub.anime_id)) || []
  const limit = Number(config.subscription?.batchLimit) || 6
  const plan = planReleases({
    releases,
    downloadedEpisodes: downloaded,
    mode: sub.mode === 'all' ? 'all' : 'new',
    firstRun,
    takeCount: Number(config.subscription?.takeCount) || 3,
    batchLimit: limit,
  })

  detail.wouldAdd = plan.todo.length
  detail.episodes = plan.todo.map((item) => item.episode)
  detail.skipped = plan.skipped.length

  let added = 0
  let failed = 0
  if (!plan.todo.length) {
    /* 没有新集（正常情况，周更番一天也就一集） */
  } else if (!sub.auto_download) {
    /* 只记录，不改 qB：用户可能只是想看看更新到哪了 */
    detail.note = 'auto-download-off'
  } else if (dryRun) {
    detail.note = 'dry-run'
  } else {
    const res = await add({
      animeId: sub.anime_id,
      subgroup: sub.subgroup_name || '',
      season: Number(sub.season) || 1,
      items: plan.todo.map((item) => ({
        title: item.title,
        magnet: item.magnet || '',
        torrentUrl: item.torrentUrl || '',
        episode: item.episode,
      })),
    }, { log })
    added = res?.added?.length ?? 0
    failed = res?.failed?.length ?? 0
    if (failed) {
      detail.failedItems = res.failed.slice(0, 5)
      log?.warn?.({ id: sub.id, failed }, 'subscription.add partial-fail')
    }
  }

  detail.added = added
  detail.failed = failed
  markSubscriptionChecked({
    id: sub.id,
    at: now,
    addedCount: added,
    headHash: plan.headHash || null,
  })
  return { added, skipped: plan.skipped.length, failed, detail }
}

/* ── 一轮 ────────────────────────────────────────────────────────────────── */

/**
 * 跑一轮订阅检查
 * @param {{now?:number, log?:object, dryRun?:boolean, id?:number, gapMs?:number,
 *          fetchReleases?:Function, addDownloads?:Function, listDownloaded?:Function,
 *          shouldStop?:() => boolean}} [options]
 *   `id` 只查这一条（手动按钮点某一行）；不传 = 所有 enabled=1 的。
 *   `fetchReleases` / `addDownloads` / `listDownloaded` 是可注入的缝：
 *   验收脚本用假的 fetch 与假的加种，全程不联网、不碰 qB。
 * @returns {Promise<{checked:number, added:number, skipped:number, failed:number, details:object[]}>}
 */
export async function runSubscriptions({
  now = Date.now(),
  log = logger,
  dryRun = false,
  id = null,
  gapMs = null,
  fetchReleases = defaultFetchReleases,
  addDownloads: addImpl = defaultAddDownloads,
  listDownloaded = defaultListDownloaded,
  shouldStop = () => false,
} = {}) {
  /* 空库 / 没有启用的订阅 → 立刻返回。这条是硬要求：
     worker 每轮都会调它，验收脚本跑在干净库上时**不能**变成一次联网测试。 */
  const wanted = id == null
    ? listEnabledSubscriptions()
    : [getSubscription(id)].filter((row) => row && row.enabled)

  const out = { checked: 0, added: 0, skipped: 0, failed: 0, details: [] }
  if (!wanted.length) return out

  for (const [index, sub] of wanted.entries()) {
    if (shouldStop()) break
    if (index > 0) {
      /* Mikan 限流：条与条之间留一口气。gapMs 显式给了就按给的来（验收用 0） */
      const wait = gapMs == null ? 800 + Math.floor(Math.random() * 400) : Number(gapMs) || 0
      if (wait > 0) await sleep(wait)
    }
    state.current = { id: sub.id, animeId: sub.anime_id, subgroup: sub.subgroup_name || '' }
    out.checked++
    try {
      const res = await checkOne(sub, { now, log, dryRun, fetchReleases, addDownloads: addImpl, listDownloaded })
      out.added += res.added
      out.skipped += res.skipped
      out.failed += res.failed
      out.details.push(res.detail)
      if (res.added) log?.info?.({ id: sub.id, animeId: sub.anime_id, added: res.added, mode: sub.mode }, 'subscription.add ok')
    } catch (err) {
      /* 单条失败不打断整轮：一条上游 404 不该让后面九条都不跑 */
      out.failed++
      out.details.push({ id: sub.id, animeId: sub.anime_id, error: err?.message || String(err) })
      log?.warn?.({ id: sub.id, animeId: sub.anime_id, err: err?.message }, 'subscription.check fail')
    }
    /* 状态同步（界面在跑的时候能看到进度） */
    state.checked = out.checked
    state.added = out.added
    state.skipped = out.skipped
    state.failed = out.failed
  }
  state.current = null
  return out
}

/* ── 单例 + 状态（手动与定时共用）────────────────────────────────────────── */

let lastRun = null

/**
 * 启动一轮（不 await：调用方立刻拿到 state，界面轮询 getSubscriptionState）
 * @param {{trigger?:'manual'|'auto', log?:object, dryRun?:boolean, id?:number,
 *          gapMs?:number, fetchReleases?:Function, addDownloads?:Function, listDownloaded?:Function}} [options]
 * @returns {{started:boolean, state:object, done:Promise<object>|null}}
 */
export function startSubscriptionCheck({
  trigger = 'manual',
  log = logger,
  dryRun = false,
  id = null,
  gapMs = null,
  fetchReleases,
  addDownloads: addImpl,
  listDownloaded,
} = {}) {
  if (state.running) return { started: false, state: getSubscriptionState(), done: null }

  state.trigger = trigger
  state.running = true
  state.stopping = false
  state.startedAt = Date.now()
  state.finishedAt = 0
  state.checked = 0
  state.added = 0
  state.skipped = 0
  state.failed = 0
  state.current = null
  state.lastError = null

  const done = (async () => {
    try {
      const res = await runSubscriptions({
        log,
        dryRun,
        id,
        gapMs,
        fetchReleases,
        addDownloads: addImpl,
        listDownloaded,
        shouldStop: () => state.stopping,
      })
      state.lastResult = { ...res, trigger, at: Date.now(), ms: Date.now() - state.startedAt }
      return res
    } catch (err) {
      state.lastError = err?.message || String(err)
      log?.warn?.({ err: state.lastError, trigger }, 'subscription.run fail')
      throw err
    } finally {
      state.running = false
      state.stopping = false
      state.finishedAt = Date.now()
      state.current = null
    }
  })()
  /* 没人 await 时别让 rejection 变成 unhandledRejection（worker 会 await，路由不 await） */
  done.catch(() => {})
  lastRun = done
  return { started: true, state: getSubscriptionState(), done }
}

/**
 * 请求停止：跑完当前这条就收工（不会在加种中途掐断）
 * @returns {Promise<object>} 本次运行的 promise（没在跑就是已解决的空结果）
 */
export function stopSubscriptionCheck() {
  if (state.running) {
    state.stopping = true
    return lastRun ?? Promise.resolve({ checked: 0, added: 0, skipped: 0, failed: 0, details: [] })
  }
  return Promise.resolve({ checked: 0, added: 0, skipped: 0, failed: 0, details: [] })
}

/** 清掉「停止」标记（下一轮开始前自己会清；留给运维脚本手动解卡） */
export function clearSubscriptionCooldown() {
  state.stopping = false
  return getSubscriptionState()
}
