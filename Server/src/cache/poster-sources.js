/**
 * 海报的**多源候选链** —— 一张图不行就换下一个源，而不是死盯一个
 * ---------------------------------------------------------------------------
 * 踩过的问题：Mikan 的封面地址形如
 *
 *   https://mikanani.me/images/bangumi/202112/18ca807f.jpg     ← 404
 *
 * 站点换了域名（mikanime.tv）、老图被清、图床抽风，都会让某一条地址直接 404。
 * 以前只认库里存的那一条，404 之后前端就只剩占位底纹 —— 明明 Bangumi 上有封面。
 *
 * 所以「图源」不是一个地址，是**一条有序的候选链**，按代价从低到高：
 *
 *   ① 库里存的那条（`poster_src`）—— 零成本，命中率最高
 *   ② 同一条路径换到其它 Mikan 镜像域名 —— 只是换个 host，不花额外请求（失败也算便宜）
 *   ③ Bangumi 封面 —— 要打一次 API 才拿到真实地址（`lain.bgm.tv` 的路径带 hash，
 *      没法从 id 拼出来），所以放在最后，只在前面全挂时才花这一次
 *
 * 两条设计约束：
 *   · **静态候选（①②）不发任何请求**：首页每次请求都要算一遍，必须是纯字符串运算。
 *   · **候选项去重 + 保留顺序**：顺序就是「先试哪个」，不能因为去重把它打乱。
 */
import { config } from '../config.js'

/**
 * 内置 Mikan 镜像（**只在设置里没配的时候兜底**）
 * 同一个图床的老域名与新域名互为主备，实测两边都活着的时候内容一致。
 */
export const DEFAULT_MIKAN_MIRRORS = ['https://mikanime.tv', 'https://mikanani.me', 'https://mikanani.kas.pub']

/**
 * Bangumi 图床（**也是多域名**）
 * ---------------------------------------------------------------------------
 * 实测踩到的：`api.bgm.tv` 返回的 `images.large` 有时是 `lain.bgm.tv`、
 * 有时是 `bgmimg.anibt.net`（官方换过 CDN）。前者从某些网络**连不上**，
 * 后者从另一些网络**直接 403** —— 用户在群里贴的那条就是 403 的那个域名。
 * 所以「Bangumi 的图」同样要当多域名处理：路径一样，只换 host。
 */
export const DEFAULT_BGM_IMAGE_HOSTS = ['https://lain.bgm.tv', 'https://bgmimg.anibt.net']

/** 当前生效的 BGM 图床列表（设置 → 缓存与图片 → BGM 图床；空则用内置两条） */
export function bgmImageHosts() {
  const raw = [
    ...(Array.isArray(config.image?.bgmHosts) ? config.image.bgmHosts : []),
    ...DEFAULT_BGM_IMAGE_HOSTS,
  ]
  const seen = new Set()
  const out = []
  for (const item of raw) {
    const host = normalizeHost(item)
    if (!host || seen.has(host)) continue
    seen.add(host)
    out.push(String(item).replace(/\/+$/, ''))
  }
  return out
}

/** 归一化域名：去协议差异（http/https 都算同一个镜像）、去结尾斜杠、小写 */
const normalizeHost = (base) => {
  try {
    return new URL(String(base)).host.toLowerCase()
  } catch {
    return ''
  }
}

/**
 * 当前生效的镜像列表：设置里的 `image.mirrors` → 排期源地址（它们也是 Mikan 站，图床一样）
 * → 内置兜底。去重按 host（`http://x` 与 `https://x` 算同一个）。
 */
export function mikanMirrors() {
  const raw = [
    ...(Array.isArray(config.image?.mirrors) ? config.image.mirrors : []),
    ...(Array.isArray(config.mikan?.bases) ? config.mikan.bases : []),
    ...DEFAULT_MIKAN_MIRRORS,
  ]
  const seen = new Set()
  const out = []
  for (const item of raw) {
    const host = normalizeHost(item)
    if (!host || seen.has(host)) continue
    seen.add(host)
    out.push(String(item).replace(/\/+$/, ''))
  }
  return out
}

/**
 * 这条地址是不是「Mikan 图床上的图」（只有它才谈得上换镜像）
 * ---------------------------------------------------------------------------
 * 两个条件都要满足：
 *   · 路径在 `/images/` 下（页面地址、API 地址都不是图）
 *   · 域名是 Mikan 系的**或**已在镜像表里 —— 后者很重要：
 *     用户自己配了反代/镜像（比如 `img.example.com`），也算"同一份图床"，
 *     不然给它换个域名重试的逻辑就永远走不到。
 * Bangumi 的 `lain.bgm.tv` 不满足任何一条 —— 它没有 mikan 镜像，换过去只会 404。
 */
export function isMikanImage(url) {
  try {
    /* 比较时用 `host`（带端口）而不是 `hostname`：自建/反代镜像常跑在非 443 端口上，
       只比 hostname 会把 `127.0.0.1:8080` 与 `127.0.0.1:9090` 当成同一个站点 */
    const { host, hostname, pathname } = new URL(String(url))
    if (!/\/images\//i.test(pathname)) return false
    if (/(^|\.)mikan(ani|ime)[a-z0-9.-]*$/i.test(hostname)) return true
    return mikanMirrors().some((base) => normalizeHost(base) === host.toLowerCase())
  } catch {
    return false
  }
}

/**
 * 把一条 Mikan 图床地址换到某个镜像域
 * 只换 origin 的 host（**保留协议与路径原样**）：路径里带日期目录与文件名哈希，
 * 换不得。镜像站如果只支持 https，直接用它自己的协议。
 */
export function rewriteToMirror(url, mirrorBase) {
  try {
    const src = new URL(String(url))
    const mirror = new URL(String(mirrorBase))
    src.protocol = mirror.protocol
    src.host = mirror.host
    return src.href
  } catch {
    return null
  }
}

/**
 * 静态候选（**不发请求**）：库里那条 + 各镜像上的同一条路径
 * @param {{poster_src?: string|null}} row
 * @returns {string[]}
 */
export function staticCandidates(row) {
  const primary = row?.poster_src ? String(row.poster_src) : ''
  const list = primary ? [primary] : []
  if (!primary) return list

  /* 换 host 重试分两套：Mikan 图床换 mikan 镜像，Bangumi 图床换 bgm 图床。
     两边**互不相干** —— 把 mikan 的路径拼到 lain.bgm.tv 上不会有人认，
     反过来也一样（这是"多源"最容易写错的地方）。 */
  if (isMikanImage(primary)) {
    const selfHost = normalizeHost(primary)
    for (const mirror of mikanMirrors()) {
      if (normalizeHost(mirror) === selfHost) continue
      const url = rewriteToMirror(primary, mirror)
      if (url && !list.includes(url)) list.push(url)
    }
  } else if (isBgmImage(primary)) {
    /* Bangumi 图床要多一档「同域名降尺寸」：anibt 只封原图路径，缩略图正常
       （实测见 bgmCandidates 的注释）。 */
    for (const url of bgmCandidates(primary)) {
      if (url && !list.includes(url)) list.push(url)
    }
  }
  return list
}

/**
 * 完整候选链（静态在前，Bangumi 在最后）
 * @param {{poster_src?: string|null, bgm_id?: string|number|null}} row
 * @param {{ resolveBgm?: (row) => Promise<string|null> }} [options]
 *   `resolveBgm` 由调用方注入（要打上游、要写库，属于 cache/poster.js 的职责）；
 *   传不传决定「要不要花那一次 API」——列表页的静态候选就不需要它。
 */
export async function candidateSources(row, { resolveBgm } = {}) {
  const list = staticCandidates(row)
  if (typeof resolveBgm === 'function' && row?.bgm_id) {
    try {
      const bgmSrc = await resolveBgm(row)
      if (bgmSrc && !list.includes(bgmSrc)) list.push(bgmSrc)
    } catch {
      /* 拿不到就少一个源，不影响前面那些 */
    }
  }
  return list
}

/* ── Bangumi 图床：换 host 重试 ──────────────────────────────────────────── */

/**
 * 这条地址是不是 Bangumi 图床上的图
 * 判据：host 是 `*.bgm.tv`（lain.bgm.tv / bgmimg.anibt.net 不是 bgm.tv 子域，
 * 所以再认一次"是不是在配置的 BGM 图床表里"）+ 路径在 `/pic/cover/` 下。
 */
export function isBgmImage(url) {
  try {
    const { host, hostname, pathname } = new URL(String(url))
    if (!/\/pic\/cover\//i.test(pathname)) return false
    if (/(^|\.)bgm\.tv$/i.test(hostname)) return true
    return bgmImageHosts().some((base) => normalizeHost(base) === host.toLowerCase())
  } catch {
    return false
  }
}

/** 把 Bangumi 图床地址换到另一个图床域（**路径原样**，包括 `/r/400/` 那种缩放前缀） */
export const rewriteBgmHost = rewriteToMirror

/* ── Bangumi 图床的「降尺寸」这一档 ────────────────────────────────────────
 *
 * 实测（2026-12，用户群里贴的那张封面）：
 *
 *   bgmimg.anibt.net/pic/cover/l/fb/59/376008_JUtHw.jpg      → 403 "Your request was blocked."
 *   bgmimg.anibt.net/r/800/pic/cover/l/fb/59/376008_JUtHw.jpg → 200 / 115KB
 *   bgmimg.anibt.net/r/400/pic/cover/l/fb/59/376008_JUtHw.jpg → 200 / 38KB
 *   lain.bgm.tv/pic/cover/l/fb/59/376008_JUtHw.jpg           → 200 / 297KB（原图不封）
 *
 * 也就是说：**这个 CDN 只封原尺寸路径**，同一张图的缩略路径完全正常。
 * 换 User-Agent / Referer / Accept 全都无效（0.2 秒就回 403，是路径级规则）。
 *
 * 所以候选链要多一档：**同一个域名上换个尺寸**。这一档比"换域名"更值 ——
 * 域名换了可能整站不通（lain 在某些网络直接超时），而缩略图在同域名上几乎必成，
 * 且海报卡片最宽也就 300px，`/r/800/` 完全够用（详情面板的海报只有 96px）。
 */
export const RESIZE_STEPS = Object.freeze([800, 400])

/**
 * 已知「封原图路径」的图床（实测）
 * ---------------------------------------------------------------------------
 * 名单里的域名，原尺寸地址**必定 403**，所以候选链里把缩略图排到前面 ——
 * 少发一次注定失败的请求（每次 0.2s + 一行 warn 日志）。
 * 原图仍然留在链尾：万一哪天它放开了，或者个别路径是允许的，还能用上。
 * 这张表靠实测维护，宁可少列也别乱加（列错了会让所有图先拿一张缩略图）。
 */
export const ORIGINAL_BLOCKED_HOSTS = Object.freeze(new Set(['bgmimg.anibt.net']))

/** `/r/800/...` 里的尺寸段 */
const RESIZE_PATH = /^\/r\/\d+\//i

/** 剥掉尺寸前缀，得到「原图路径」的地址（已经是原图就原样返回） */
export function stripResize(url) {
  try {
    const u = new URL(String(url))
    if (!RESIZE_PATH.test(u.pathname)) return u.href
    u.pathname = u.pathname.replace(RESIZE_PATH, '/')
    return u.href
  } catch {
    return String(url || '')
  }
}

/** 给一个 BGM 封面地址套上尺寸前缀（`/r/800/pic/cover/...`） */
export function withResize(url, size) {
  try {
    const u = new URL(stripResize(url))
    u.pathname = `/r/${Number(size)}${u.pathname}`
    return u.href
  } catch {
    return null
  }
}

/**
 * Bangumi 封面的完整候选链（**按命中概率排**）
 * ---------------------------------------------------------------------------
 *   ① 库里那条（原样，可能 403）
 *   ② **同一域名降尺寸**（实测这个 CDN 就是只封原图）
 *   ③ 换 BGM 图床（原图 + 各尺寸）
 * 顺序的依据是实测延迟：403 只要 0.2 秒，所以多试两条不痛；
 * 而"同域名"能省一次 DNS/TLS，所以排在换域名之前。
 */
export function bgmCandidates(url) {
  const list = url ? [String(url)] : []
  if (!url || !isBgmImage(url)) return list
  const base = stripResize(url)
  const host = normalizeHost(url)
  const blocksOriginal = ORIGINAL_BLOCKED_HOSTS.has(String(host).split(':')[0])
  const push = (u) => {
    if (u && !list.includes(u)) list.push(u)
  }

  /* 已知封原图的域名：先把缩略图排到最前，原图挪到链尾（留着但不指望它） */
  if (blocksOriginal) {
    list.length = 0
    for (const size of RESIZE_STEPS) push(withResize(base, size))
    push(String(url))
  } else {
    /* ② 同域名降尺寸 */
    for (const size of RESIZE_STEPS) push(withResize(base, size))
  }

  /* ③ 换图床：先原图再降尺寸（lain 对原图不封，可能一步到位） */
  const selfHost = normalizeHost(url)
  for (const host of bgmImageHosts()) {
    if (normalizeHost(host) === selfHost) continue
    push(rewriteBgmHost(base, host))
    for (const size of RESIZE_STEPS) {
      const resized = withResize(base, size)
      push(resized ? rewriteBgmHost(resized, host) : null)
    }
  }
  return list
}

/**
 * 把 Bangumi 图床地址换到**首选域名**（诊断/排错用，**不**用在读路径上）
 * ---------------------------------------------------------------------------
 * 一开始想用它「读的时候顺手换掉库里的 403 域名」，后来否了：
 * 首选域名在**某些网络**上反而连不通（`lain.bgm.tv` 就会超时），
 * 一律换过去等于让所有图都先等一次 6 秒超时。
 *
 * 正确的做法是**保留原地址、把其它域名放进候选链**（见 `staticCandidates`）：
 * 原域名 200-空/403 时浏览器 `onerror` 立刻换下一条，比"全局改域名"稳。
 * @param {string} url
 * @returns {string} 不是 BGM 图床地址就原样返回
 */
export function preferredBgmImage(url) {
  if (!url || !isBgmImage(url)) return url
  const preferred = bgmImageHosts()[0]
  const rewritten = preferred ? rewriteBgmHost(url, preferred) : null
  return rewritten || url
}
