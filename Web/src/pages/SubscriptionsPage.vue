<template>
  <div class="subs">
    <div class="subs-main scroll-area">
      <!-- ── 顶栏：标题 + 自动检查说明 + 全部检查 ─────────────────────────── -->
      <header class="topbar topbar-surface">
        <div class="topbar-inner">
          <h1 class="page-title">订阅</h1>

          <p class="hint">
            <span>每 {{ intervalText }}自动检查一次</span>
            <span v-if="lastRunText" class="hint-sep">·</span>
            <span v-if="lastRunText">{{ lastRunText }}</span>
            <span v-if="lastResultText" class="hint-sep">·</span>
            <span v-if="lastResultText">{{ lastResultText }}</span>
          </p>

          <button
            class="check-btn"
            type="button"
            :disabled="checking || !items.length"
            :title="items.length ? '立刻检查全部订阅' : '还没有订阅可检查'"
            @click="$emit('check')"
          >
            <IconRefresh :size="14" :class="{ spin: checking }" />
            {{ checking ? '检查中…' : '全部检查' }}
          </button>
        </div>

        <!-- 运行中：顶部一条细进度条（不确定进度，来回扫） -->
        <div v-if="checking" class="progress" aria-hidden="true"><span class="progress-bar" /></div>
      </header>

      <!-- 动作失败（开关没存上 / 删除失败）：局部提示，不把整页打成错误态 -->
      <p v-if="actionError" class="action-error" role="alert">{{ actionError }}</p>
      <!-- 已经有列表、只是这次刷新失败：留住旧数据，但必须说一声，不能静默 -->
      <p v-else-if="errorText && uiState === 'ready'" class="action-error" role="alert">
        刷新失败：{{ errorText }}
      </p>

      <StateBlock v-if="uiState === 'loading'" state="loading" text="正在读订阅…" />

      <StateBlock
        v-else-if="uiState === 'error'"
        state="error"
        :text="errorText || '订阅列表取不到'"
        retry-text="重试"
        @retry="$emit('refresh')"
      />

      <StateBlock
        v-else-if="!items.length"
        state="empty"
        text="还没有订阅。点开任意一部番，在详情面板里订阅某个字幕组。"
      />

      <ul v-else class="rows">
        <li v-for="item in items" :key="item.id" class="row card-surface" :class="{ off: !item.enabled }">
          <!-- 上段：海报 + 番名 / 字幕组 / 上次检查 -->
          <div class="row-main">
            <PosterImage
              class="row-poster"
              :src="item.poster || ''"
              :fallbacks="item.posterFallbacks || []"
              :alt="item.title"
              ratio="3 / 4"
            />

            <div class="row-info">
              <p class="row-title ellipsis" :title="item.title">{{ item.title }}</p>
              <p class="row-sub">
                <span class="row-subgroup ellipsis">{{ item.subgroupName || '未知字幕组' }}</span>
                <span v-if="seasonText(item)" class="row-dot">·</span>
                <span v-if="seasonText(item)">{{ seasonText(item) }}</span>
                <span v-if="running && item.enabled" class="pill pill-accent row-pill">
                  <span class="dot-live" /> 检查中…
                </span>
              </p>
              <p class="row-stat">
                <span>{{ checkText(item) }}</span>
                <span v-if="item.lastAddedCount" class="row-added">上次 +{{ item.lastAddedCount }} 集</span>
              </p>
            </div>
          </div>

          <!-- 下段（窄屏时折到下面）：启用 / 自动下载 / 检查范围 / 删除 -->
          <div class="row-controls">
            <span class="ctl">
              <button
                class="switch"
                :class="{ on: item.enabled }"
                type="button"
                role="switch"
                :aria-checked="Boolean(item.enabled)"
                :aria-label="`启用《${item.title}》`"
                @click="patch(item, { enabled: !item.enabled })"
              >
                <span class="switch-thumb" />
              </button>
              <span class="ctl-label">启用</span>
            </span>

            <span class="ctl">
              <button
                class="switch"
                :class="{ on: item.autoDownload }"
                type="button"
                role="switch"
                :aria-checked="Boolean(item.autoDownload)"
                :aria-label="`《${item.title}》自动下载`"
                :disabled="!item.enabled"
                @click="patch(item, { autoDownload: !item.autoDownload })"
              >
                <span class="switch-thumb" />
              </button>
              <span class="ctl-label">自动下载</span>
            </span>

            <div class="seg" role="group" :aria-label="`《${item.title}》检查范围`">
              <button
                class="seg-btn"
                :class="{ on: item.mode !== 'all' }"
                type="button"
                :disabled="!item.enabled"
                @click="setMode(item, 'new')"
              >
                只下新集
              </button>
              <button
                class="seg-btn"
                :class="{ on: item.mode === 'all' }"
                type="button"
                :disabled="!item.enabled"
                @click="setMode(item, 'all')"
              >
                全量补齐
              </button>
            </div>

            <button class="row-check" type="button" :disabled="checking || !item.enabled" @click="$emit('check', item.id)">
              检查
            </button>
            <button class="row-del" type="button" :aria-label="`取消订阅《${item.title}》`" @click="confirmRemove(item)">
              <IconTrash :size="15" />
              <span class="del-text">删除</span>
            </button>
          </div>
        </li>
      </ul>
    </div>
  </div>
</template>

<script setup>
import { computed } from 'vue'
import { IconRefresh, IconTrash } from '@tabler/icons-vue'
import StateBlock from '@/components/ui/StateBlock.vue'
import PosterImage from '@/components/common/PosterImage.vue'

/**
 * 订阅页 —— 「B 站订阅页」那种：一行一条，左边小海报，右边一排开关
 * ---------------------------------------------------------------------------
 * 与下载页同构：数据全部来自 props（容器调 useSubscriptions 取），页面只负责摆。
 * 三个控件各自对应后端一个字段：
 *   启用 `enabled` / 自动下载 `autoDownload` / 检查范围 `mode: 'new' | 'all'`
 * 每次改动只上抛 `toggle`（带 id + 增量 patch），乐观更新与回滚都在 composable 里。
 */
const props = defineProps({
  /** `/api/subscriptions` 的整份返回（字段见 api/subscriptions.js） */
  data: { type: Object, default: null },
  /** loading | error | ready */
  uiState: { type: String, default: 'loading' },
  /** 错误态文案（容器给，页面只管摆） */
  errorText: { type: String, default: '' },
  /** 动作失败提示（开关没存上 / 删除失败） */
  actionError: { type: String, default: '' },
  /** 正在检查（后端在跑，或请求刚发出） */
  checking: { type: Boolean, default: false },
  /** 后端说检查任务在跑（决定每行要不要显示「检查中…」） */
  running: { type: Boolean, default: false },
  /** 自动检查间隔（分钟）—— 配置入口在设置页，这里只负责说明 */
  intervalMinutes: { type: Number, default: 30 },
})
const emit = defineEmits(['check', 'toggle', 'delete', 'refresh'])

const items = computed(() => props.data?.items ?? [])
const state = computed(() => props.data?.state ?? {})
const intervalText = computed(() => `${props.intervalMinutes || 30} 分钟`)

/** 相对时间：`3 分钟前`（后台任务的时间戳得换算成人话才有用） */
function relTime(ts) {
  const n = Number(ts)
  if (!n) return ''
  // 后端可能给秒也可能给毫秒：小于 1e12 的按秒算
  const ms = n < 1e12 ? n * 1000 : n
  const diff = Date.now() - ms
  if (diff < 60 * 1000) return '刚刚'
  const min = Math.floor(diff / 60000)
  if (min < 60) return `${min} 分钟前`
  const hour = Math.floor(min / 60)
  if (hour < 24) return `${hour} 小时前`
  const day = Math.floor(hour / 24)
  if (day < 30) return `${day} 天前`
  const d = new Date(ms)
  return `${d.getMonth() + 1} 月 ${d.getDate()} 日`
}

const lastRunText = computed(() => {
  // 契约里是 lastRunAt；后端也给了 finishedAt（同义），读完一个读另一个
  const at = relTime(state.value?.lastRunAt || state.value?.finishedAt)
  return at ? `上次检查 ${at}` : ''
})

/** 上一次的结果汇总：只报有意义的数（都是 0 就干脆不说） */
const lastResultText = computed(() => {
  const s = state.value || {}
  // 优先用 lastResult；没给就把平铺的计数器凑成同一形状
  const r =
    s.lastResult ||
    (s.checked || s.added || s.skipped || s.failed
      ? { checked: s.checked, added: s.added, skipped: s.skipped, failed: s.failed }
      : null)
  if (!r) return ''
  const parts = []
  if (r.added) parts.push(`新增 ${r.added} 集`)
  if (r.checked) parts.push(`检查 ${r.checked} 条`)
  if (r.failed) parts.push(`失败 ${r.failed} 条`)
  if (!parts.length && r.skipped) parts.push('没有新内容')
  return parts.join(' · ')
})

function seasonText(item) {
  const s = item?.season
  if (s === null || s === undefined || s === '') return ''
  return `第 ${s} 季`
}

/** 每行的检查信息：没检查过要说清楚，别空着让人以为坏了 */
function checkText(item) {
  if (!item.enabled) return '已停用，不会自动检查'
  const at = relTime(item.lastCheckAt)
  return at ? `检查于 ${at}` : '还没检查过'
}

function patch(item, delta) {
  if (!item.enabled && 'autoDownload' in delta) return
  emit('toggle', { id: item.id, patch: delta })
}

function setMode(item, mode) {
  if ((item.mode || 'new') === mode) return
  emit('toggle', { id: item.id, patch: { mode } })
}

/** 二次确认用原生 confirm：订阅数量不多，不值得为它做一个弹层 */
function confirmRemove(item) {
  const name = item?.title ? `《${item.title}》` : '这条订阅'
  if (!window.confirm(`取消订阅 ${name}？已下载的剧集不会被删除。`)) return
  emit('delete', item.id)
}
</script>

<style scoped>
.subs {
  display: flex;
  height: 100vh;
  overflow: hidden;
}
.subs-main {
  position: relative;
  flex: 1;
}

/* ── 顶栏 ───────────────────────────────────────────────────────────── */
.topbar {
  position: sticky;
  top: 0;
  z-index: 30;
  padding: 14px var(--page-pad-x) 12px;
}
.topbar-inner {
  display: flex;
  align-items: center;
  gap: 12px;
}
.page-title {
  margin: 0;
  font-size: 1.1rem;
  font-weight: 700;
  color: var(--text-primary);
  white-space: nowrap;
}
.hint {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 5px;
  flex: 1;
  min-width: 0;
  margin: 0;
  color: var(--text-tertiary);
  font-size: 0.76rem;
}
.hint-sep {
  color: var(--border-strong);
}
.check-btn {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  flex-shrink: 0;
  padding: 6px 14px;
  border: 1px solid var(--border-strong);
  border-radius: var(--radius-pill);
  background: var(--bg-card);
  color: var(--text-secondary);
  font-size: 0.78rem;
  cursor: pointer;
  transition: color var(--dur-fast), border-color var(--dur-fast);
}
.check-btn:hover:not(:disabled) {
  border-color: var(--accent);
  color: var(--accent);
}
.check-btn:disabled {
  opacity: 0.55;
  cursor: default;
}
.spin {
  animation: spin 1s linear infinite;
}
@keyframes spin {
  to {
    transform: rotate(360deg);
  }
}

/* 运行中：吸在顶栏底边的一条细进度条（不确定进度，来回扫） */
.progress {
  position: absolute;
  left: 0;
  right: 0;
  bottom: -1px;
  height: 2px;
  overflow: hidden;
  background: var(--accent-mist);
}
.progress-bar {
  display: block;
  width: 35%;
  height: 100%;
  border-radius: var(--radius-pill);
  background: linear-gradient(90deg, var(--accent), var(--accent-gold));
  animation: progress-slide 1.2s var(--ease-out) infinite;
}
@keyframes progress-slide {
  0% {
    transform: translateX(-100%);
  }
  100% {
    transform: translateX(340%);
  }
}

/* ── 动作失败提示 ─────────────────────────────────────────────────────── */
.action-error {
  margin: 10px var(--page-pad-x) 0;
  padding: 8px 12px;
  border-radius: var(--radius-sm);
  background: color-mix(in srgb, var(--status-danger) 12%, transparent);
  color: var(--status-danger);
  font-size: 0.78rem;
}

/* ── 列表 ─────────────────────────────────────────────────────────────── */
.rows {
  display: flex;
  flex-direction: column;
  gap: 10px;
  margin: 0;
  padding: 14px var(--page-pad-x) 72px;
  list-style: none;
}
.row {
  display: flex;
  align-items: center;
  gap: 16px;
  padding: 12px 14px;
  transition: opacity var(--dur), border-color var(--dur-fast);
}
.row.off {
  opacity: 0.72;
}
.row.off .row-poster {
  filter: grayscale(0.5);
}

.row-main {
  display: flex;
  align-items: center;
  gap: 12px;
  flex: 1;
  min-width: 0;
}
.row-poster {
  width: 54px;
  flex-shrink: 0;
  border-radius: var(--radius-sm);
  overflow: hidden;
}
.row-info {
  display: flex;
  flex-direction: column;
  gap: 3px;
  min-width: 0;
}
.row-title {
  margin: 0;
  color: var(--text-on-card);
  font-size: 0.92rem;
  font-weight: 600;
  line-height: 1.35;
}
.row-sub {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  margin: 0;
  color: var(--text-on-card-muted);
  font-size: 0.76rem;
}
.row-subgroup {
  min-width: 0;
  max-width: 220px;
}
.row-dot {
  color: var(--border-strong);
  flex-shrink: 0;
}
.row-pill {
  flex-shrink: 0;
}
.dot-live {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--accent);
  animation: live-pulse 1.4s ease-in-out infinite;
}
@keyframes live-pulse {
  0%,
  100% {
    opacity: 1;
    transform: scale(1);
  }
  50% {
    opacity: 0.35;
    transform: scale(0.8);
  }
}
.row-stat {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
  margin: 0;
  color: var(--text-on-card-muted);
  font-size: 0.72rem;
}
.row-added {
  color: var(--accent-strong);
  font-weight: 600;
}

/* ── 控件区 ───────────────────────────────────────────────────────────── */
.row-controls {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 10px 14px;
  flex-shrink: 0;
}
.ctl {
  display: inline-flex;
  align-items: center;
  gap: 6px;
}
.ctl-label {
  color: var(--text-on-card-muted);
  font-size: 0.74rem;
  white-space: nowrap;
}

/* 滑动开关（与设置页 FieldControl 同一套手感） */
.switch {
  display: flex;
  align-items: center;
  width: 40px;
  height: 22px;
  padding: 2px;
  flex-shrink: 0;
  border-radius: 11px;
  background: var(--border-strong);
  cursor: pointer;
  transition: background var(--dur);
}
.switch.on {
  background: var(--accent);
}
.switch:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}
.switch-thumb {
  width: 18px;
  height: 18px;
  border-radius: 50%;
  background: var(--text-invert);
  box-shadow: var(--shadow-sm);
  transition: transform var(--dur) var(--ease-out);
}
.switch.on .switch-thumb {
  transform: translateX(18px);
}

/* 二选一：只下新集 / 全量补齐 */
.seg {
  display: inline-flex;
  padding: 2px;
  border: 1px solid var(--border-strong);
  border-radius: var(--radius-pill);
  background: var(--bg-input);
}
.seg-btn {
  padding: 3px 10px;
  border-radius: var(--radius-pill);
  color: var(--text-secondary);
  font-size: 0.73rem;
  white-space: nowrap;
  transition: background var(--dur-fast), color var(--dur-fast);
}
.seg-btn:hover:not(:disabled):not(.on) {
  color: var(--accent);
}
.seg-btn.on {
  background: var(--bg-card);
  color: var(--accent-strong);
  font-weight: 600;
  box-shadow: var(--shadow-sm);
}
.seg-btn:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}

.row-check {
  padding: 4px 10px;
  border: 1px solid var(--border-strong);
  border-radius: var(--radius-pill);
  color: var(--text-secondary);
  font-size: 0.73rem;
  white-space: nowrap;
  transition: color var(--dur-fast), border-color var(--dur-fast);
}
.row-check:hover:not(:disabled) {
  border-color: var(--accent);
  color: var(--accent);
}
.row-check:disabled {
  opacity: 0.45;
  cursor: default;
}

.row-del {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 4px 8px;
  border-radius: var(--radius-pill);
  color: var(--text-tertiary);
  font-size: 0.73rem;
  transition: background var(--dur-fast), color var(--dur-fast);
}
.row-del:hover {
  background: color-mix(in srgb, var(--status-danger) 12%, transparent);
  color: var(--status-danger);
}

/* ── 窄屏：一行折成上下两段，控件换行，绝不横向溢出 ───────────────────── */
@media (max-width: 820px) {
  .topbar-inner {
    flex-wrap: wrap;
    row-gap: 8px;
  }
  .hint {
    order: 3;
    flex-basis: 100%;
  }
  .rows {
    gap: 8px;
    padding: 12px 12px 72px;
  }
  .row {
    flex-direction: column;
    align-items: stretch;
    gap: 10px;
    padding: 10px 12px;
  }
  .row-controls {
    flex-wrap: wrap;
    gap: 8px 12px;
    padding-top: 8px;
    border-top: 1px solid var(--border-on-card);
  }
  .row-subgroup {
    max-width: none;
  }
  .row-del .del-text {
    display: none;
  }
}
</style>
