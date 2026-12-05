/**
 * 运行时配置 —— **默认值在这里，实际值以设置页（settings 表）为准**
 * ---------------------------------------------------------------------------
 * 配置只有两层（CONVENTIONS.md §6）：
 *   ① 代码默认值（本文件）—— 新装、没改过的项就用它
 *   ② 设置页（存 DB 的 settings 表）—— 用户在界面上改过的项，启动时覆盖第 ① 层
 *
 * **不读 .env**：AI key / 数据源地址 / worker 参数 / 缓存时长这些全在设置页里改
 * （改完重启对应进程生效）。唯一还看环境变量的是三个**启动参数**（进程起来之前就得知道）：
 *   PORT / DB_FILE / LOG_LEVEL
 * 为什么这样：配置集中在一处，不再出现"到底以 env 为准还是界面为准"的困惑；
 * 而且"导出/导入设置"能把整份配置带走（env 是带不走的）。
 */
import { logger } from './lib/logger.js'

/** 去掉结尾斜杠，避免拼出 `//path` */
const trimSlash = (url) => String(url || '').replace(/\/+$/, '')

export const config = {
  /* ── 启动参数（只有这三个来自环境变量；界面上改不了）── */
  port: Number(process.env.PORT) || 3100,
  dbFile: process.env.DB_FILE || 'data/hub.db',

  /** 首页排期缓存有效期：脏数据容忍度（库里的数据比它新就直接用，不再打上游） */
  cacheTtlMs: 10 * 60 * 1000,
  /** 一季最多入库多少条（按 Mikan 返回顺序截断，防异常数据把首页拉爆） */
  seasonLimit: 300,

  mikan: {
    /**
     * 排期主源（**可配多个**，按顺序故障切换）
     * ---------------------------------------------------------------------------
     * 默认只放**一个**：实测 `mikanani.me` 域名还在但完全不响应（8 秒超时），
     * 把它当"备用"的代价是——主站每抖一次，就要多等 20 秒才报错，
     * 表现就是"首页切季一直转圈 / 打不开"。
     * 想加备用请在设置页自己填（并确认它真的能开）。
     * 外链固定用**第一个**地址 —— 链接要稳定，不能随健康检查漂移。
     */
    bases: ['https://mikanime.tv'],
    timeoutMs: 20000,
  },

  /**
   * 多源地址的选取策略（Mikan / Bangumi / dump 镜像共用）
   * ---------------------------------------------------------------------------
   * `pickFastest`：候选 ≥ 2 时先探测一次首字节延迟，按快的先试（结果缓存 probeTtlMs）。
   * 关掉就严格按设置页里的列表顺序 —— 给"我就想用某个特定地址"的人留一条路。
   * 无论开关如何，**外链与海报地址永远用列表第一条**（链接不能跟着测速漂移）。
   */
  sources: {
    pickFastest: true,
    probeTtlMs: 10 * 60 * 1000,
  },

  bgm: {
    /** 评分 / 评分人数 / 标签（走镜像，不需要梯子）；同样支持多个地址故障切换 */
    bases: ['https://bgmapi.anibt.net', 'https://api.bgm.tv'],
    token: '',
    userAgent: 'SoraikaHub/0.1 (https://github.com/soraika)',
    timeoutMs: 20000,

    /**
     * 离线 dump（bangumi/Archive）—— 半在线模式的档案来源
     * -----------------------------------------------------------------------
     * · `useDump`：设置页显式开关。打开 = 半在线；**仍然保留全在线的兜底**
     *   （档案缺失 / 超过 dumpMaxAgeDays 时现场打一次 API）
     * · `dumpIndex`：版本索引（一行 JSON）；多源，前一个失败试下一个
     * · `dumpMirrors`：下载镜像**模板**，`{url}` 会替换成真实地址；`{url}` 就是直连
     * · `dumpAuto` / `dumpCheckAt`：每天到这个时刻检查一次（digest 没变只花 539B）
     */
    useDump: false,
    dumpMaxAgeDays: 14,
    dumpAuto: true,
    dumpCheckAt: '06:00',
    dumpDir: 'data/dump',
    dumpKeepZip: false,
    dumpIndex: [
      'https://raw.githubusercontent.com/bangumi/Archive/master/aux/latest.json',
      'https://cdn.jsdelivr.net/gh/bangumi/Archive@master/aux/latest.json',
      'https://ghproxy.net/https://raw.githubusercontent.com/bangumi/Archive/master/aux/latest.json',
    ],
    dumpMirrors: [
      '{url}',
      'https://hk.gh-proxy.com/{url}',
      'https://gh-proxy.com/{url}',
      'https://ghfast.top/{url}',
      'https://ghproxy.net/{url}',
    ],
  },

  image: {
    /** 出图接口的落盘目录 + 返回给浏览器的缓存时长（**毫秒**，统一口径） */
    dir: 'data/img',
    maxAgeMs: 30 * 24 * 60 * 60 * 1000,
    /**
     * 海报**镜像域名**（同一张图换 host 再试一次）
     * ---------------------------------------------------------------------------
     * Mikan 的封面地址是 `/images/bangumi/年/月/哈希.jpg`，同一份图床在老域名与新域名
     * 上都能取到。某个域名 404/被墙时，换一个 host 往往就通了 —— 这是最便宜的兜底
     * （只是换个字符串，不用多打一次接口）。
     * 空数组也能工作：`cache/poster-sources.js` 里还有一份内置兜底表 + 排期源地址。
     */
    mirrors: ['https://mikanime.tv', 'https://mikanani.me'],
    /**
     * Bangumi 图床域名（同样多域名：API 会给 `lain.bgm.tv` 或 `bgmimg.anibt.net`，
     * 前者有些网络连不上、后者有些网络直接 403）
     * 排第一的就是**归一化目标** —— 库里的旧地址读出来会换成它。
     */
    bgmHosts: ['https://lain.bgm.tv', 'https://bgmimg.anibt.net'],
  },

  /**
   * 后台三件事（逐条、节流、可重入）：
   *   ① 补齐：没 bgmId 的 + 有 bgmId 但缺档案的
   *   ② 每日更新：每天固定时刻把当年的番刷一遍
   *   ③ 系列补齐：新作品入库时走一次关系链
   */
  worker: {
    /** 是否跟随 API 服务进程一起跑（默认开，省得再开一个终端）；独立守护用 `npm run worker` 并关掉它 */
    inline: true,
    /** 每条之间的间隔（毫秒）—— 别把 Mikan / Bangumi 打爆 */
    gapMs: 350,
    /** 三个队列都没有任务时的休眠时长（毫秒） */
    idleMs: 30000,
    /** 每日更新的固定时刻（HH:MM，服务器本地时间） */
    dailyAt: '04:00',
    /** 连续几次拿不到 bgmId 就退出补齐队列（Mikan 详情页确实没挂链接的那些） */
    missLimit: 3,
    /** 超限之后隔多久再试一次：万一 Mikan 后来补上了链接，还能自动接上（毫秒，默认 7 天） */
    missRetryMs: 7 * 24 * 60 * 60 * 1000,
    /** 每日更新覆盖的年份（内部固定为当年；保留字段是为了回填任务能复用同一套查询） */
    staleYear: null,
    /**
     * 补档案时**顺手抓一次字幕组**（Mikan 详情页）
     * ---------------------------------------------------------------------------
     * 为什么需要：档案补齐走的是「已有 bgm_id → 只打 Bangumi」的快路径（省一次请求），
     * 而**字幕组只存在于 Mikan 详情页**。不补的话，扫描进来的老番点开面板「资源」区永远空着。
     * 代价：每条多一次 Mikan 请求（当前 ~860 条待补 ≈ 多十几分钟）。
     * 可在设置页关掉（关掉后老番就只能靠打开面板时现取字幕组）。
     */
    fetchSubgroups: true,
  },

  /**
   * RSS 自动订阅（表结构见 db/schema.sql 的 subscription，轮询见 jobs/subscription.js）
   * ---------------------------------------------------------------------------
   * 三个旋钮都是「跑起来之后才需要调」的：
   *  · intervalMs  多久跑一轮（默认 30 分钟：新番周更，查得再快也没东西）
   *  · takeCount   mode='new' 时每次最多加几集（默认 3：一次灌几十个种子会挤爆 qB）
   *  · batchLimit  单条订阅一轮的硬上限（防呆：模式填错成 all 时也不会一次加 200 个）
   * 每条订阅之间的间隔固定 800~1200ms（Mikan 会限流），不做成配置项 —— 调小只会被 429。
   */
  subscription: {
    intervalMs: 30 * 60 * 1000,
    takeCount: 3,
    batchLimit: 6,
  },

  qb: {
    base: '',
    apiKey: '',
    /**
     * 归档根目录与分类
     * ---------------------------------------------------------------------------
     * 新下载一律落到 `{saveRoot}/{番名}/Season 01`（命名规范见 ARCHITECTURE 决策 38）。
     * 这两个是可调项（不是必要项）：不同人 NAS 上的挂载路径不一样，分类名也可能沿用旧的。
     * 老种子在 `/downloads/anime/{番名}/SE01` —— `splitSavePath` 对季目录新旧两种写法都认。
     */
    saveRoot: '/downloads/anime',
    /**
     * 分类**根**（不是完整分类名）：加种时落到 `{category}/连载中`（剧场版 → `{category}/剧场版`），
     * worker 下完自动挪到 `{category}/已完成`。qB 的分类名带 `/` 会显示成二级目录，
     * 所以在 qB 界面里看到的是一棵小树，而不是一排 id 标签。
     * 沿用旧分类名 `soraika-hub` 的人手工改这一项即可（改成什么都不会丢已有的种子）。
     */
    category: '动画',
    /**
     * 自动重命名队列
     * -----------------------------------------------------------------------
     * 后台每分钟扫一遍「已完成」的种子，把名字统一成
     *   任务名 `[mikanId][番名][季][集][组rssId][组名]` + 文件名 `番名 S01E01.ext`
     * 只动 qB 里的名字（rename / renameFile），不改数据、不影响做种；
     * 合集（多文件）与认不出集数的跳过。设置页可以关掉。
     */
    autoRename: true,
  },

  /**
   * 迅雷（fnOS 版）—— 下载走它，改名不走它
   * ---------------------------------------------------------------------------
   * 逆向结果见 `docs/XUNLEI-API.md`，三条要点：
   *  · 它不是一个独立服务：接口挂在 fnOS 网关下 `/cgi/ThirdParty/xunlei/index.cgi`
   *    （所以在 5666 上直接打 /tasks 拿到的是 fnOS 的 SPA，永远对不上）
   *  · 鉴权 = 查询参数 `panAuth`（JWT，3 天过期）**加** fnOS 登录 cookie（`fnos-token`）；
   *    只给其中一个会被回 `invalid token` 或 502
   *  · **没有改名接口**（任务名、文件名都改不了），所以「改名」只能落在 qB
   *    或者直接改 NAS 上的文件
   */
  xunlei: {
    /** fnOS 基址 + 迅雷应用前缀，例如 http://192.168.5.2:5666/cgi/ThirdParty/xunlei/index.cgi */
    base: '',
    /** fnOS 登录 cookie 原文（`fnos-token=...; xtoken=...` 整串粘进来） */
    cookie: '',
    /** pan_auth（JWT，形如 eyJhbGciOi...，3 天过期） */
    panAuth: '',
    /** 设备空间 id，形如 device_id#7b399...
     *  —— 从 `/drive/v1/tasks?type=user%23runner` 的应答里取 */
    space: '',
    /**
     * 迅雷的落盘目录（**NAS 上的真实路径**，不是对外显示的 /应用文件/…）
     * 默认值是 fnOS 迅雷应用的挂载点
     */
    downloadDir: '/var/apps/xunlei/shares/downloads',
  },

  /**
   * 百度网盘（BaiduPCS-Go）—— 离线下载 / 转存
   * ---------------------------------------------------------------------------
   * 为什么用它：Linux/NAS 上**没有**官方"能离线下载"的客户端
   * （百度官方 Linux 版只是同步盘；迅雷 Linux 版只有统信/麒麟的极简版；
   * 迅雷 NAS 版连云盘空间都没有）。BaiduPCS-Go 的 `offlinedl` 直接吃磁力/电驴/http。
   *
   * 三项都要自己填，没有可猜的默认值：
   *  · bin        二进制路径（Windows 是 BaiduPCS-Go.exe；NAS 上是 linux-amd64 那个）
   *  · cookies    浏览器里整串 Cookie（含 BDUSS + STOKEN），登录用
   *  · offlineDir 离线下载落到网盘的哪个目录
   */
  baidu: {
    bin: '',
    cookies: '',
    /** 离线下载的保存目录（网盘内的路径，不是本地） */
    offlineDir: '/我的资源/离线下载',
    /** BaiduPCS-Go 自己的配置目录（放项目数据目录里，登录态跟着项目走） */
    configDir: 'data/baidu',
  },

  /**
   * AI 能力（可选功能）—— OpenAI 兼容的 /chat/completions
   * ---------------------------------------------------------------------------
   * 默认按 DeepSeek 配：改 baseUrl + model 就能换成任何兼容网关
   * （OpenAI、Moonshot、本地 Ollama/vLLM 都遵循这套接口）。
   * `enabled` 只看有没有 key：没配 key 不算配置错误（AI 是可选功能），
   * 但相关接口会明确回 AI_DISABLED（501），前端据此显示「未配置」而不是「失败重试」。
   */
  ai: {
    baseUrl: trimSlash('https://api.deepseek.com/v1'),
    apiKey: '',
    /** 只用于界面显示"用的是哪家"（真正生效的是 baseUrl）；目录里的名字或「自定义」 */
    provider: '',
    model: 'deepseek-chat',
    /** 单次调用超时：模型思考慢，比抓网页给得宽 */
    timeoutMs: 60000,
    /** 单次返回上限：标签解析要列一堆标签，集数解析要列每条资源的集数 */
    maxTokens: 4096,
    /**
     * 单批条数（内部常数：一次 prompt 别太大，超了自动切批）
     * -------------------------------------------------------------------------
     * **这个值直接决定「等多久」**：模型是逐 token 吐的，一批 120 条要输出
     * 120 条集数 + 几十个标签，实测 **18.7 秒**；切成 3 批 × 40 条后按
     * `ai.concurrency` 并发跑，同样的量约 **6~7 秒**（实测 36 条 ≈ 5.4s）。
     * 所以默认取 40 而不是 120 —— 批小一点、并发才用得上，等待时间才是「最长那一批」。
     */
    maxTitles: 40,
    /**
     * **并发上限**：同时最多几个模型请求
     * ---------------------------------------------------------------------------
     * 串行在几百条资源时要等几十个来回（太慢），无脑并发又会被上游限流 ——
     * 这是唯一该由使用者调的"速度/限流"旋钮。
     */
    concurrency: 3,
    /** 标签解析结果缓存时长（毫秒）——同一批文件名不重复花钱 */
    tagCacheTtlMs: 30 * 60 * 1000,
    /** 集数解析结果缓存时长（毫秒）：结果基本不变，缓存久一点 */
    episodeCacheTtlMs: 24 * 60 * 60 * 1000,
  },

  /**
   * MCP 服务（Model Context Protocol）—— 让 agent 直接读库、控下载
   * ---------------------------------------------------------------------------
   * 为什么做成「同一个进程里的一条路由」而不是独立服务：
   *   · 数据在同一份 SQLite 里（全站动画 3 万部 + 系列链 + 下载任务），
   *     独立进程要么再连一次库（WAL 下可以，但要重新实现一遍查询与缓存），
   *     要么走 HTTP 绕一圈 —— 都不如就在原地。
   *   · 部署仍是**一个容器一个端口**，agent 只需要一个 URL 加一个令牌。
   *
   * 协议：JSON-RPC 2.0 over HTTP（MCP 的 Streamable HTTP 传输，单次 POST 回 JSON）。
   * 鉴权：`Authorization: Bearer <token>` 或 `?token=`（后者是给不会设 header 的客户端兜底）。
   *
   * 两个开关而不是一个，是刻意的：
   *   · `enabled`     —— 对外开不开这个口子（默认关：装了不配就绝不暴露）
   *   · `allowWrite`  —— **写权限**（加种 / 暂停 / 删除 / 改名）。默认关。
   *     只读（搜索 / 推荐 / 看进度）对 agent 是安全的，让模型删你下载到一半的东西
   *     不是「功能」，是风险。要它动手必须显式打开，界面上也写清「会真的改动任务」。
   */
  mcp: {
    enabled: false,
    allowWrite: false,
    /** 访问令牌（空 = 启用时自动生成一个）；长度与字符集见 lib/mcp-token.js */
    token: '',
    /** 一次返回多少条（结果太长会把 agent 的上下文塞满，所以有上限） */
    maxResults: 20,
    /** 单次请求超时（毫秒）—— 有些工具要打上游（取字幕组资源），比读库慢 */
    timeoutMs: 30000,
  },
}

/** AI 是否可用（配了 key 才算可用） */
config.ai.enabled = Boolean(config.ai.apiKey)

/**
 * 代码默认值的快照 —— 设置页「重置为默认」要回落到它，表单里也拿它当 placeholder。
 * 必须在任何设置覆盖（applyValues）之前拍下来，所以在模块求值时就固化一次。
 */
export const defaultConfig = structuredClone(config)

/* ── 启动参数校验（fail-fast）──────────────────────────────────────────────
 * 只有 PORT / DB_FILE 还来自环境变量，所以只校验这两个 —— 其余配置项由设置页负责
 * （保存时按 `lib/settings.js` 的 SETTINGS_FIELDS 校验，非法值整批拒绝）。
 */
if (process.env.PORT !== undefined) {
  const p = Number(process.env.PORT)
  if (!Number.isInteger(p) || p <= 0 || p > 65535) {
    logger.error({ PORT: process.env.PORT, expect: '1–65535 的整数' }, 'config.invalid')
    process.exit(1)
  }
}
if (!config.dbFile) {
  logger.error({ expect: '非空的路径，例如 data/hub.db' }, 'config.invalid DB_FILE')
  process.exit(1)
}

