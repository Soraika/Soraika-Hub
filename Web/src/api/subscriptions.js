/**
 * 订阅接口
 * ---------------------------------------------------------------------------
 * 后端契约（Server 里另一条线在实现，字段名已锁定）：
 *   GET    /api/subscriptions                  列表 + 检查任务状态
 *   POST   /api/subscriptions                  新建一条订阅
 *   PATCH  /api/subscriptions/:id              改 enabled / autoDownload / mode / season
 *   DELETE /api/subscriptions/:id              取消订阅
 *   POST   /api/subscriptions/check            手动检查（`{ id }` 不传 = 全部）；发射后不管
 *   GET    /api/subscriptions/options/:animeId 某部番可选的字幕组（详情面板订阅用）
 *
 * 信封与 http.js 完全一致：成功 `{ ok:true, data }`，失败 `{ ok:false, error }`。
 * PATCH / DELETE 不在 http.js 的导出里（那边只导出了 GET / POST / PUT），这里按同一套
 * 归一规则补一个小请求器 —— 调用方拿到的仍然只有 `data` 或 `ApiError`，行为没有分叉。
 */
import { apiGet, apiPost, ApiError } from './http'

const DEFAULT_TIMEOUT = 15000

/**
 * PATCH / DELETE 用的最小请求器（错误归一规则抄自 http.js 的 apiFetch）
 * @param {'PATCH'|'DELETE'} method
 * @param {string} path
 * @param {{ json?: object, timeout?: number }} [options]
 */
async function apiSend(method, path, { json, timeout = DEFAULT_TIMEOUT } = {}) {
  const url = new URL(path, window.location.origin)
  const init = { method, signal: AbortSignal.timeout(timeout) }
  if (json !== undefined) {
    init.headers = { 'Content-Type': 'application/json' }
    init.body = JSON.stringify(json)
  }

  let res
  try {
    res = await fetch(url, init)
  } catch (err) {
    throw new ApiError(
      'NETWORK',
      err?.name === 'TimeoutError' ? '请求超时，请稍后重试' : '网络连接失败，请检查后端是否已启动',
      { url: url.href },
    )
  }

  // 204 / 空响应体：DELETE 成功时后端可能什么都不回，这里当作成功（data = null）
  const text = await res.text()
  if (!text) {
    if (res.ok) return null
    throw new ApiError('UPSTREAM', `请求失败（HTTP ${res.status}）`, { url: url.href }, res.status)
  }

  let body = null
  try {
    body = JSON.parse(text)
  } catch {
    throw new ApiError('PARSE', `返回内容不是 JSON（HTTP ${res.status}）`, { url: url.href }, res.status)
  }

  if (!res.ok || !body?.ok) {
    const err = body?.error
    throw new ApiError(
      err?.code || 'UPSTREAM',
      err?.message || `请求失败（HTTP ${res.status}）`,
      err?.detail,
      res.status,
    )
  }
  return body.data
}

/**
 * 订阅列表
 * @returns {Promise<{
 *   items: Array<{ id:number, animeId:number, title:string, poster:string, posterFallbacks:string[],
 *     score:number|null, ratingText:string, mikanId:number|null, subgroupRssId:string,
 *     subgroupName:string, season:number, enabled:boolean, autoDownload:boolean,
 *     mode:'new'|'all', lastCheckAt:number|null, lastAddedCount:number }>,
 *   state: { running:boolean, startedAt:number|null, lastRunAt:number|null,
 *            lastResult:{ checked:number, added:number, skipped:number, failed:number }|null }
 * }>}
 */
export function fetchSubscriptions() {
  // 列表本身只读库；但后端可能顺带 probe 一次 RSS，给足超时
  return apiGet('/api/subscriptions', { timeout: 20000 })
}

/**
 * 新建订阅
 * @param {{ animeId:number, subgroupRssId:string, subgroupName?:string, season?:number,
 *           mode?:'new'|'all', autoDownload?:boolean }} payload
 * @returns {Promise<{ id:number }>}
 */
export function createSubscription(payload) {
  return apiPost('/api/subscriptions', payload, { timeout: 20000 })
}

/**
 * 改一条订阅（只传改动的字段）
 * @param {number|string} id
 * @param {{ enabled?:boolean, autoDownload?:boolean, mode?:'new'|'all', season?:number }} patch
 * @returns {Promise<object|null>}
 */
export function updateSubscription(id, patch) {
  return apiSend('PATCH', `/api/subscriptions/${encodeURIComponent(id)}`, { json: patch })
}

/**
 * 取消订阅
 * @param {number|string} id
 * @returns {Promise<object|null>}
 */
export function deleteSubscription(id) {
  return apiSend('DELETE', `/api/subscriptions/${encodeURIComponent(id)}`)
}

/**
 * 手动检查（发射后不管：接口只回 `{ started }`，进度靠轮询 GET 的 state）
 * @param {number|string} [id] 不传 = 全部订阅
 * @returns {Promise<{ started:boolean }>}
 */
export function checkSubscriptions(id) {
  const body = id === undefined || id === null ? {} : { id }
  // 之后要挨个抓 RSS，但**接口不等结果**，所以超时不必给太长
  return apiPost('/api/subscriptions/check', body, { timeout: 15000 })
}

/**
 * 某部番可选的字幕组（详情面板里的订阅入口用；本页不用，但接口归这里）
 * @param {number|string} animeId
 * @returns {Promise<{ items: Array<{ id:string, name:string, rssId:string,
 *   subscribed:boolean, subscriptionId:number|null }> }>}
 */
export function fetchSubscriptionOptions(animeId) {
  return apiGet(`/api/subscriptions/options/${encodeURIComponent(animeId)}`, { timeout: 20000 })
}
