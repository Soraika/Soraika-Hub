/**
 * qB 分类整理 —— 下完的种子从「连载中」挪到「已完成」
 * ---------------------------------------------------------------------------
 * 为什么需要这一步：分类是**唯一**能让 qB 界面一眼看懂「哪些在追、哪些下完了」的东西。
 * 加种时只能落一个分类（`动画/连载中`），种子下完之后分类不会自己变 ——
 * 不挪的话「连载中」里会堆几百条已经下完的，分类就失去意义了。
 *
 * 三条约束：
 *   ① **只动我们自己建的分类**（`{根}/连载中`）。别人自己的分类一律不碰 ——
 *      这个程序不该擅自重排用户的 qB。
 *   ② 每轮最多改 20 条：`setCategory` 是一次 API 调用，几百条会打爆 qB。
 *   ③ 分类不存在时先建（qB 对不存在的分类是静默失败），已存在回 409 也算成功。
 */
import { config } from '../config.js'
import { listTasks, setCategory, ensureCategory } from '../api/sources/qb-control.js'
import { kindOf, categoryFor, categoryKindOf, isOurCategory } from '../domain/downloads.js'
import { logger } from '../lib/logger.js'

/** qB 的完成态（这几类才算「下完了」，暂停中的下载不算） */
const DONE_STATES = new Set(['uploading', 'stalledUP', 'queuedUP', 'checkingUP', 'stoppedUP', 'forcedUP'])

/**
 * 跑一轮分类整理
 * @param {{ log?: object, limit?: number, dryRun?: boolean }} [options]
 * @returns {Promise<{ scanned: number, moved: number, skipped: number, failed: number }>}
 */
export async function normalizeCategories({ log = logger, limit = 20, dryRun = false } = {}) {
  const root = config.qb?.category
  const out = { scanned: 0, moved: 0, skipped: 0, failed: 0 }
  if (!config.qb?.base || !config.qb?.apiKey) return out

  let tasks
  try {
    tasks = await listTasks({ filter: 'all' })
  } catch (err) {
    log.warn({ err: err?.message }, 'category.scan fail')
    return out
  }
  out.scanned = tasks.length

  /* 先把三个分类建好：qB 对不存在的分类 setCategory 会静默失败（版本差异），
     建一次只花一次请求，之后都是 409。 */
  if (!dryRun) {
    for (const kind of ['连载中', '已完成', '剧场版']) {
      try {
        await ensureCategory(categoryFor({ root, kind: kind === '已完成' ? 'done' : 'active', weekday: kind === '剧场版' ? 7 : 0 }))
      } catch (err) {
        log.debug({ err: err?.message, kind }, 'category.ensure fail')
      }
    }
  }

  for (const task of tasks) {
    if (out.moved >= limit) break
    const state = String(task.state || '')
    if (!DONE_STATES.has(state) || kindOf(state) !== 'done') {
      out.skipped++
      continue
    }
    const category = String(task.category || '')
    /* 不是我们的分类 → 不碰；已经是「已完成」→ 不用动 */
    if (!isOurCategory(category, root)) {
      out.skipped++
      continue
    }
    if (categoryKindOf(category, root) === '已完成') {
      out.skipped++
      continue
    }
    if (dryRun) {
      out.moved++
      log.info({ hash: task.hash, from: category }, 'category.move (dry-run)')
      continue
    }
    try {
      await setCategory([task.hash], categoryFor({ root, kind: 'done' }))
      out.moved++
      log.info({ hash: task.hash, name: task.name, from: category, to: categoryFor({ root, kind: 'done' }) }, 'category.move')
    } catch (err) {
      out.failed++
      log.warn({ hash: task.hash, err: err?.message }, 'category.move fail')
    }
  }
  return out
}
