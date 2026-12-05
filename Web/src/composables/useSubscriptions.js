/**
 * 订阅页数据 —— 列表 + 开关 + 手动检查（含轮询）
 * ---------------------------------------------------------------------------
 * 与 useDownloads 同一套边界：容器（App.vue）调它，页面只拿 props、只上抛事件。
 * 三个刻意的决定：
 *   · 检查是「发射后不管」：POST 只负责把任务踢起来，进度一律看 GET 回来的
 *     `state.running`；所以轮询的开关只由 `state.running` 决定，不看本地 flag
 *     （否则「点了检查但后端说没在跑」时会一直转圈）。
 *   · 轮询间隔 2 秒，且 `state.running` 变 false 立刻停表 —— 检查一次可能就几十毫秒，
 *     停不下来就是白白每 2 秒打一次接口。
 *   · 开关是**乐观更新**：先改本地再发 PATCH，失败才回滚 —— 否则点一下要等一个
 *     来回才有反应，像是没点上。
 */
import { computed, ref } from 'vue'
import {
  fetchSubscriptions,
  updateSubscription,
  deleteSubscription,
  checkSubscriptions,
} from '@/api/subscriptions'

const POLL_MS = 2000

export function useSubscriptions() {
  /** @type {import('vue').Ref<object | null>} 见 api/subscriptions.js 的形状 */
  const data = ref(null)
  const loading = ref(false)
  /** 刷新中（已有数据，只是后台再取一次 —— 不整页转圈） */
  const refreshing = ref(false)
  /** @type {import('vue').Ref<import('@/api/http').ApiError | null>} */
  const error = ref(null)
  /** 开关 / 删除这类动作的失败原因（列表本身没挂，不该整页变成错误态） */
  const actionError = ref('')
  /** 刚发出 POST check、还没拿到第一次状态 */
  const pendingCheck = ref(false)

  let seq = 0
  let timer = null

  const state = computed(() => data.value?.state ?? {})
  const items = computed(() => data.value?.items ?? [])
  const running = computed(() => Boolean(state.value?.running))
  /** 界面上的「检查中…」：后端在跑，或刚发出请求还没回来 */
  const checking = computed(() => running.value || pendingCheck.value)

  async function load({ silent = false } = {}) {
    const current = ++seq
    if (silent) refreshing.value = true
    else if (data.value) refreshing.value = true
    else loading.value = true
    if (!data.value) error.value = null

    try {
      const res = await fetchSubscriptions()
      if (current !== seq) return
      data.value = res
      error.value = null
    } catch (err) {
      if (current !== seq) return
      error.value = err
      // 轮询失败就停表：网络已经断了，继续每 2 秒打一次只会刷 error
      stopPolling()
    } finally {
      if (current === seq) {
        loading.value = false
        refreshing.value = false
        syncPolling()
      }
    }
  }

  /** 轮询只在「后端说在跑」时开；停了就立刻关 */
  function syncPolling() {
    if (running.value && !timer) {
      timer = setInterval(async () => {
        await load({ silent: true })
        if (!running.value) stopPolling()
      }, POLL_MS)
    } else if (!running.value && timer) {
      stopPolling()
    }
  }

  function stopPolling() {
    if (timer) {
      clearInterval(timer)
      timer = null
    }
  }

  /** loading | error | ready（空列表由页面用 StateBlock 的 empty 表示） */
  const uiState = computed(() => {
    if (!data.value) return loading.value || !error.value ? 'loading' : 'error'
    if (error.value && !data.value) return 'error'
    return 'ready'
  })

  /** 进页面 / 点重试：已有数据走 silent，别让整页闪一下 */
  function refresh() {
    load({ silent: Boolean(data.value) })
  }

  /**
   * 手动检查（不传 id = 全部）
   * 返回 false 表示没踢起来（例如后端还没这个路由），页面据此不再进「检查中」
   */
  async function check(id) {
    actionError.value = ''
    pendingCheck.value = true
    try {
      await checkSubscriptions(id)
      await load({ silent: true })
      syncPolling()
      return true
    } catch (err) {
      actionError.value = err?.message || '检查请求失败'
      // 请求没成功就别让顶部一直显示「检查中…」
      if (!running.value) pendingCheck.value = false
      return false
    } finally {
      // 后端已经接管（running=true）时，由 `checking` 的 running 那半边继续亮着
      if (!running.value) pendingCheck.value = false
    }
  }

  /**
   * 改一条订阅（乐观更新）
   * @param {number|string} id
   * @param {{ enabled?:boolean, autoDownload?:boolean, mode?:'new'|'all', season?:number }} patch
   */
  async function toggle(id, patch) {
    actionError.value = ''
    const list = data.value?.items
    const item = Array.isArray(list) ? list.find((it) => it.id === id) : null
    const before = item ? { ...item } : null

    if (item) Object.assign(item, patch)
    try {
      await updateSubscription(id, patch)
    } catch (err) {
      // 回滚：界面上那个开关必须回到真实状态，否则「看着开了其实没存上」
      if (item && before) Object.assign(item, before)
      actionError.value = err?.message || '保存失败'
    }
  }

  /** 取消订阅（确认框由页面弹，这里只负责请求 + 重取） */
  async function remove(id) {
    actionError.value = ''
    try {
      await deleteSubscription(id)
      await load({ silent: true })
      return true
    } catch (err) {
      actionError.value = err?.message || '删除失败'
      return false
    }
  }

  return {
    data,
    items,
    state,
    loading,
    refreshing,
    error,
    actionError,
    checking,
    running,
    uiState,
    load,
    refresh,
    check,
    toggle,
    remove,
    stopPolling,
  }
}
