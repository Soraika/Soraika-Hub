/**
 * 海报多源验收 —— 「一个源 404 就换下一个，不是没图」
 * ---------------------------------------------------------------------------
 * 用法：由 `npm run verify` 串联执行，也可单独 `node scripts/verify-poster.mjs`
 * 隔离：独立库 + 独立端口 + **两个本地假图床**（一个故意 404、一个正常发图），
 *       全程不碰外网 —— 否则验收会随图床的状态飘。
 *
 * 覆盖：
 *   · 静态候选链：库里那条 → 各镜像域名上的同一条路径 → 后端代理
 *   · 镜像只换 host、**路径与协议原样保留**（路径里有日期目录与文件名哈希，换不得）
 *   · 非 Mikan 图床的地址不瞎换域名（Bangumi 的图不在 mikan 镜像上）
 *   · 接口层：首页卡片带 `posterFallbacks`，第一条是镜像、最后一条是代理
 *   · 出图接口：主图 404 → 自动换镜像 → 落盘 → **把可用地址写回库里**（自愈）
 *   · 全部源都挂 → 302 交给浏览器，不 500
 *   · 刚 404 过的地址进黑名单，不会每次都重试（否则首页每张图都慢）
 */
import { spawn } from 'node:child_process'
import { createServer } from 'node:http'
import { existsSync, rmSync, readdirSync } from 'node:fs'

const PORT = Number(process.env.VERIFY_POSTER_PORT || 3308)
const base = `http://127.0.0.1:${PORT}`
/* 库文件名带 pid：并发跑两份（或上一份还没退干净）时不会互相锁住 */
const DB_FILE = `data/tmp-verify-poster-${process.pid}.db`
/* 落盘目录是 import 时从配置算出来的常量（image.dir 标了 restart），测试改不了它 ——
   所以改成「跑前快照 → 跑后只删这次新建的文件」，不污染真实缓存，也不删别人的 */
const IMG_DIR = 'data/img'

let failed = 0
const check = (ok, msg, detail = '') => {
  if (!ok) failed++
  console.log(`${ok ? '✓' : '✗'} ${msg}${detail ? ` → ${detail}` : ''}`)
}

const imgSnapshot = () => (existsSync(IMG_DIR) ? new Set(readdirSync(IMG_DIR)) : new Set())
const imgBefore = imgSnapshot()

const clean = () => {
  for (const suffix of ['', '-wal', '-shm']) {
    const file = `${DB_FILE}${suffix}`
    if (!existsSync(file)) continue
    for (let i = 0; i < 5; i++) {
      try {
        rmSync(file, { force: true })
        break
      } catch {
        /* Windows 上刚关掉的句柄可能还占着几百毫秒 */
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 120)
      }
    }
  }
  /* 只删这一轮新写进来的图（按文件名比对，绝不整目录删） */
  if (existsSync(IMG_DIR)) {
    for (const name of readdirSync(IMG_DIR)) {
      if (imgBefore.has(name)) continue
      try { rmSync(`${IMG_DIR}/${name}`, { force: true }) } catch { /* 占用中就留着 */ }
    }
  }
}
clean()

/* ── 造假图的素材 ──────────────────────────────────────────────────────── */

/** 造一张带真实尺寸头的 JPEG（只看 SOF0，不用真像素） */
const makeJpeg = (width, height) => {
  const sof = Buffer.alloc(19)
  sof.writeUInt16BE(0xffc0, 0)
  sof.writeUInt16BE(17, 2) // 段长
  sof[4] = 8 // 精度
  sof.writeUInt16BE(height, 5)
  sof.writeUInt16BE(width, 7)
  sof[9] = 3 // 分量数
  return Buffer.concat([Buffer.from([0xff, 0xd8]), sof, Buffer.alloc(1200, 0x20), Buffer.from([0xff, 0xd9])])
}

/** 一张「真海报」：300×400，嗅探与尺寸判定都能过 */
const FAKE_JPG = makeJpeg(300, 400)

/** 标准 1×1 透明 GIF（图床「这张图没了」时最常回的就是它） */
const ONE_BY_ONE_GIF = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64')

/** 假图床：`gone`/`missing` → 404；`placeholder` → 200 + 1×1 GIF；其它 → 200 + 真 JPEG */
const imageHits = []
/** dead 永远 404（相当于 mikanani.me：域名活着但图没了）；alive 正常发图（相当于镜像） */
const mkImageHost = (name, { alwaysFail = false, blockOriginal = false } = {}) =>
  createServer((req, res) => {
    imageHits.push({ host: name, path: req.url })
    if (alwaysFail || /gone|missing/i.test(req.url)) {
      res.statusCode = 404
      return res.end('not found')
    }
    /* 复刻 anibt 的真实行为：**只封原图路径** `/pic/cover/l/`，
       同一张图的 `/r/<n>/` 缩略路径正常（实测 2026-12）。 */
    if (blockOriginal && req.url.includes('/pic/cover/') && !/^\/r\/\d+\//.test(req.url.split('?')[0])) {
      res.statusCode = 403
      return res.end('Your request was blocked.')
    }
    /* 200 + 占位图：链接有效、请求成功、magic bytes 合法 —— 就是"没有图像"那种 */
    if (/placeholder/i.test(req.url)) {
      res.setHeader('Content-Type', 'image/gif')
      return res.end(ONE_BY_ONE_GIF)
    }
    res.setHeader('Content-Type', 'image/jpeg')
    res.end(/portrait/i.test(req.url) ? makeJpeg(300, 400) : FAKE_JPG)
  })

const dead = mkImageHost('dead', { alwaysFail: true })
const alive = mkImageHost('alive')
/** 相当于 bgmimg.anibt.net：原图 403、缩略图 200 */
const cdn = mkImageHost('cdn', { blockOriginal: true })
await new Promise((r) => dead.listen(0, '127.0.0.1', r))
await new Promise((r) => alive.listen(0, '127.0.0.1', r))
await new Promise((r) => cdn.listen(0, '127.0.0.1', r))
const deadPort = dead.address().port
const alivePort = alive.address().port
const cdnPort = cdn.address().port

/* ── 起服务 ─────────────────────────────────────────────────────────────── */
const logs = []
const child = spawn(process.execPath, ['--env-file-if-exists=.env', 'src/index.js'], {
  env: {
    ...process.env,
    PORT: String(PORT),
    DB_FILE,
    LOG_LEVEL: 'warn',
    /* 落盘目录也隔离，别污染真的 data/img */
    IMAGE_CACHE_DIR: IMG_DIR,
  },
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
  /* 端口上跑的必须是我们刚起的这个实例：上一轮没收干净的旧进程会占着同一个端口，
     于是后面的断言全落在**旧的库**上（表现就是 "no such table" / 数据对不上）。 */
  {
    const health = (await api('GET', '/api/health')).body?.data
    const norm = (x) => String(x || '').replace(/\\/g, '/')
    const using = norm(health?.db)
    if (!using.endsWith(norm(DB_FILE))) {
      throw new Error(`端口 ${PORT} 上跑的不是本轮的实例（它用的是 ${using}）；先关掉它，或改 VERIFY_POSTER_PORT`)
    }
  }

  /* ── 1. 纯函数：镜像改写只换 host，路径原样 ─────────────────────────── */
  const { staticCandidates, isMikanImage, rewriteToMirror, mikanMirrors, candidateSources } =
    await import('./../src/cache/poster-sources.js')
  const { config } = await import('./../src/config.js')

  const deadBase = `http://127.0.0.1:${deadPort}`
  const aliveBase = `http://127.0.0.1:${alivePort}`
  /* 本地两个假图床充当「老域名 + 镜像」，只在本进程内改配置（服务进程走设置接口） */
  config.image.mirrors = [deadBase, aliveBase]

  const src = `${deadBase}/images/bangumi/202112/18ca807f.jpg`
  const cands = staticCandidates({ poster_src: src })
  check(cands[0] === src, '候选链第一条就是库里存的那条', cands[0]?.slice(0, 48))
  check(cands.length >= 2, `还有镜像候选 → 共 ${cands.length} 条`)
  check(
    cands.slice(1).every((u) => new URL(u).pathname === '/images/bangumi/202112/18ca807f.jpg'),
    '镜像只换 host、路径原样（日期目录 + 文件名哈希不能动）',
  )
  check(new Set(cands).size === cands.length, '候选去重（不重复试同一个地址）')

  check(isMikanImage('https://mikanani.me/images/bangumi/202112/18ca807f.jpg'), '认得出 Mikan 图床地址')
  check(!isMikanImage('https://lain.bgm.tv/pic/cover/l/c9/f0/8_wK0z3.jpg'), 'Bangumi 图床不当作可换镜像的地址（它没有 mikan 镜像）')
  check(!isMikanImage('https://mikanime.tv/Home/Bangumi/123'), '页面地址不是图片地址')
  check(rewriteToMirror(src, 'https://mikanime.tv').endsWith('/images/bangumi/202112/18ca807f.jpg'), 'rewriteToMirror 只改 origin')
  check(mikanMirrors().length >= 2 && mikanMirrors().every((u) => /^https?:/.test(u)), `镜像表 ${mikanMirrors().length} 条（设置 + 排期源 + 内置兜底）`)

  const withBgm = await candidateSources(
    { poster_src: src, bgm_id: '8' },
    { resolveBgm: async () => 'https://lain.bgm.tv/pic/cover/l/c9/f0/8_wK0z3.jpg' },
  )
  check(withBgm.at(-1) === 'https://lain.bgm.tv/pic/cover/l/c9/f0/8_wK0z3.jpg', 'Bangumi 封面排在候选链最后（要打一次 API，只在前面全挂时才花）')
  check(withBgm[0] === src && withBgm.includes(`${aliveBase}/images/bangumi/202112/18ca807f.jpg`), '候选链 = 库里那条 → 镜像 → Bangumi')
  const noBgm = await candidateSources({ poster_src: src, bgm_id: null }, { resolveBgm: async () => 'https://lain.bgm.tv/x.jpg' })
  check(!noBgm.some((u) => u.includes('lain.bgm.tv')), '没有 bgm_id 就不去问 Bangumi（不瞎花请求）')

  /* ── 1b. 尺寸解析与占位图（「链接有效但没图像」的真凶）───────────────── */
  const { imageSizeOf, isPlaceholderImage } = await import('./../src/lib/image-size.js')
  check(
    imageSizeOf(makeJpeg(300, 400))?.width === 300 && imageSizeOf(makeJpeg(300, 400))?.height === 400,
    'JPEG 能读出真实宽高（SOF0）',
  )
  const png1x1 = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
    'base64',
  )
  check(imageSizeOf(png1x1)?.width === 1 && imageSizeOf(png1x1)?.height === 1, 'PNG 能读出宽高（IHDR）')
  check(imageSizeOf(ONE_BY_ONE_GIF)?.width === 1, 'GIF 能读出宽高')
  check(imageSizeOf(Buffer.from('<html>403</html>')) === null, '不是图片 → 返回 null（不当成坏图）')
  check(isPlaceholderImage(png1x1) && isPlaceholderImage(ONE_BY_ONE_GIF), '1×1 的占位图被认出来')
  check(!isPlaceholderImage(makeJpeg(300, 400)), '300×400 的正常海报不当占位图')
  check(!isPlaceholderImage(Buffer.from('not-an-image-at-all')), '认不出尺寸时**不**误杀')

  /* ── 1c. Bangumi 图床也是多域名（anibt 那条实测 403）──────────────────── */
  const { isBgmImage, preferredBgmImage, bgmImageHosts, rewriteBgmHost } = await import('./../src/cache/poster-sources.js')
  const anibt = 'https://bgmimg.anibt.net/pic/cover/l/fb/59/376008_JUtHw.jpg'
  const lain = 'https://lain.bgm.tv/pic/cover/l/fb/59/376008_JUtHw.jpg'
  check(isBgmImage(anibt) && isBgmImage(lain), '认得 Bangumi 图床（anibt 与 lain 都算）')
  check(!isBgmImage('https://example.com/pic/cover/l/x.jpg'), '非 bgm 图床不误认')
  check(bgmImageHosts().length >= 2, `BGM 图床表 ${bgmImageHosts().length} 条`)
  check(preferredBgmImage(anibt) === lain, `能算出"另一个图床"上的同一张图 → ${preferredBgmImage(anibt)}`)

  /* 关键：anibt 只封**原图路径**，同图的 /r/800/ 与 /r/400/ 是好的（实测）。
     所以候选链必须含"同域名降尺寸"，而且排在"换域名"之前（省一次 DNS/TLS）。 */
  const { bgmCandidates, stripResize, withResize, RESIZE_STEPS, ORIGINAL_BLOCKED_HOSTS } =
    await import('./../src/cache/poster-sources.js')
  const chain = bgmCandidates(anibt)
  check(ORIGINAL_BLOCKED_HOSTS.has('bgmimg.anibt.net'), 'anibt 记在「封原图」名单里')
  check(chain[0].includes('/r/800/'), `封原图的域名 → 缩略图排第一（少发一次注定失败的请求）→ ${chain[0]}`)
  check(chain.includes(anibt), '原图仍在链里（万一它放开了）')
  check(bgmCandidates(lain)[0] === lain, '不封原图的域名 → 库里那条仍排第一')
  check(chain.includes(`${anibt.replace('/pic/cover/', '/r/800/pic/cover/')}`), '含同域名 /r/800/ 变体')
  check(
    chain.findIndex((u) => u.includes('/r/800/')) < chain.findIndex((u) => u.includes('lain.bgm.tv')),
    '"同域名降尺寸"排在"换域名"之前',
    chain.join(' | '),
  )
  check(RESIZE_STEPS.join(',') === '800,400', `尺寸档位 → ${RESIZE_STEPS.join(',')}`)
  check(stripResize(lain.replace('/pic/cover/', '/r/400/pic/cover/')) === lain, 'stripResize 剥掉尺寸前缀')
  check(withResize(anibt, 400) === anibt.replace('/pic/cover/', '/r/400/pic/cover/'), 'withResize 套上尺寸前缀')
  check(withResize(withResize(anibt, 800), 400) === withResize(anibt, 400), '重复套尺寸不会叠成 /r/400//r/800/')
  check(bgmCandidates(lain).length === chain.length, 'lain 与 anibt 的候选条数一致（两个域名互为备份）')
  check(
    rewriteBgmHost(lain, 'https://lain.bgm.tv') === lain &&
      preferredBgmImage('https://lain.bgm.tv/r/400/pic/cover/l/c9/f0/8_x.jpg').includes('/r/400/'),
    '换域名保留缩放前缀（/r/400/ 不能丢）',
  )
  {
    const { posterUrlOf, posterFallbacksOf } = await import('./../src/lib/format.js')
    const row = { id: '9001', bgm_id: '376008', poster_src: anibt }
    check(
      posterUrlOf(row).includes('/r/800/'),
      `封原图的域名：卡片主图直接给缩略图（不吃一次 403）→ ${posterUrlOf(row)}`,
    )
    check(
      posterFallbacksOf(row).at(-1) === '/api/img/anime/9001' &&
        posterFallbacksOf(row).some((u) => u.includes('lain.bgm.tv')),
      `降级链兜住其它域名与后端代理 → ${posterFallbacksOf(row).join(' , ')}`,
    )
  }

  /* ── 2. 播种：一条首页排期 + 两个图源（一个死、一个活）────────────────── */
  const { DatabaseSync } = await import('node:sqlite')
  {
    const db = new DatabaseSync(DB_FILE)
    db.prepare(
      `INSERT INTO anime (id, mikan_id, bgm_id, title_mikan, poster_src, year, season, weekday, updated_at)
       VALUES (7001, '6001', NULL, '坏图测试番', ?, 2026, '秋', 2, ?)`,
    ).run(src, Date.now())
    db.prepare(
      `INSERT INTO anime (id, mikan_id, bgm_id, title_mikan, poster_src, year, season, weekday, updated_at)
       VALUES (7002, '6002', NULL, '全挂测试番', ?, 2026, '秋', 2, ?)`,
    ).run(`${deadBase}/images/gone.jpg`, Date.now())
    db.prepare(
      `INSERT INTO bgm_subject (bgm_id, title_bgm, score, rating_total, tags, type, source)
       VALUES ('30001', '坏图测试番', 8.1, 100, '["测试"]', 2, 'dump')`,
    ).run()
    db.prepare(
      `INSERT INTO bgm_subject (bgm_id, title_bgm, score, rating_total, tags, type, source)
       VALUES ('30002', '全挂测试番', 7.9, 100, '["测试"]', 2, 'dump')`,
    ).run()
    db.close()
  }

  /* 镜像指向本地两个假图床（服务进程走设置接口；这条要在出图之前设好） */
  await api('PUT', '/api/settings', { values: { 'image.mirrors': `${deadBase}\n${aliveBase}` } })

  /* ── 3. 出图接口：主图 404 → 换镜像 → 落盘 → 回写库 ──────────────────── */
  imageHits.length = 0
  const img = await fetch(`${base}/api/img/anime/7001`)
  const bytes = Buffer.from(await img.arrayBuffer())
  check(img.status === 200, `出图接口 200（主图 404 后换源成功）→ HTTP ${img.status}`)
  check(img.headers.get('content-type')?.includes('image/jpeg'), `返回的是图片 → ${img.headers.get('content-type')}`)
  check(bytes[0] === 0xff && bytes[1] === 0xd8, '发出去的是 JPEG 字节（不是错误页）')
  check(imageHits.filter((h) => h.host === 'dead').length >= 1, '先试了坏的那个源')
  check(imageHits.some((h) => h.host === 'alive'), '换到镜像源并成功取到图')
  const newFiles = [...imgSnapshot()].filter((n) => !imgBefore.has(n))
  check(newFiles.length >= 1, `图已落盘（下次直接命中本地）→ ${newFiles.join(',') || '无'}`)

  const after = (await api('GET', '/api/home/schedule?year=2026&season=秋')).body?.data
  const healed = after?.days?.flatMap((d) => d.items)?.find((i) => i.id === 7001)
  check(
    String(healed?.poster).startsWith(aliveBase) || String(healed?.poster).startsWith('/api/img/'),
    '胜出的图源写回库：下次首页拿到的就是能用的那条',
    String(healed?.poster).slice(0, 56),
  )

  /* ── 4. 接口层：首页卡片带 posterFallbacks ──────────────────────────── */
  const home = (await api('GET', '/api/home/schedule?year=2026&season=秋')).body?.data
  const card = home?.days?.flatMap((d) => d.items)?.find((i) => i.id === 7001)
  check(Boolean(card), '首页返回到这条排期')
  check(Array.isArray(card?.posterFallbacks) && card.posterFallbacks.length >= 2, `卡片带降级链 ${card?.posterFallbacks?.length} 条`)
  check(card?.posterFallbacks?.at(-1) === '/api/img/anime/7001', '降级链最后一条是后端代理（后端还会再试镜像 + Bangumi）')
  check(
    card?.posterFallbacks?.slice(0, -1).every((u) => new URL(u).pathname === '/images/bangumi/202112/18ca807f.jpg'),
    '降级链前面几条是同一张图的镜像地址',
  )

  /* ── 5. 全部源都挂 → 302 交浏览器，不 500 ──────────────────────────── */
  const dead2 = await fetch(`${base}/api/img/anime/7002`, { redirect: 'manual' })
  check(dead2.status === 302, `所有源都取不到 → 302 交给浏览器（不 500）→ HTTP ${dead2.status}`)
  check(String(dead2.headers.get('location') || '').includes('/images/gone.jpg'), '重定向到原始图源地址')

  /* ── 5a. 原图 403、缩略图 200（anibt 的真实行为）→ 换尺寸成功 ────────── */
  {
    const cdnBase = `http://127.0.0.1:${cdnPort}`
    const cdnSrc = `${cdnBase}/pic/cover/l/ab/cd/376008_JUtHw.jpg`
    /* 把「BGM 图床」指到本地这个假 CDN（服务进程走设置接口） */
    await api('PUT', '/api/settings', { values: { 'image.bgmHosts': cdnBase } })

    const { DatabaseSync } = await import('node:sqlite')
    const db = new DatabaseSync(DB_FILE)
    db.prepare(
      `INSERT INTO anime (id, mikan_id, bgm_id, title_mikan, poster_src, year, season, weekday, updated_at)
       VALUES (7004, '6004', NULL, '原图被封测试番', ?, 2026, '秋', 4, ?)`,
    ).run(cdnSrc, Date.now())
    db.close()

    imageHits.length = 0
    const res = await fetch(`${base}/api/img/anime/7004`)
    const buf = Buffer.from(await res.arrayBuffer())
    check(res.status === 200 && buf[0] === 0xff, `原图 403 → 自动降尺寸成功 → HTTP ${res.status} ${(buf.length / 1024).toFixed(0)}KB`)
    check(
      imageHits.some((h) => /^\/r\/\d+\//.test(h.path)),
      '确实打到了 /r/<n>/ 缩略路径',
      imageHits.map((h) => h.path).join(' , '),
    )

    const { DatabaseSync: DB2 } = await import('node:sqlite')
    const db2 = new DB2(DB_FILE)
    const healed = db2.prepare('SELECT poster_src FROM anime WHERE id = 7004').get()
    db2.close()
    check(
      /\/r\/(800|400)\//.test(String(healed?.poster_src)),
      `库里自愈成缩略地址（下次直接用）→ ${healed?.poster_src}`,
    )

    /* 还原，别影响后面的用例 */
    await api('PUT', '/api/settings', { values: { 'image.bgmHosts': '' } })
  }

  /* ── 5b. 200 + 1×1 占位图 = 坏源（不能存进缓存，也不能发给浏览器）──── */
  {
    const { DatabaseSync } = await import('node:sqlite')
    const db = new DatabaseSync(DB_FILE)
    db.prepare(
      `INSERT INTO anime (id, mikan_id, bgm_id, title_mikan, poster_src, year, season, weekday, updated_at)
       VALUES (7003, '6003', NULL, '占位图测试番', ?, 2026, '秋', 3, ?)`,
    ).run(`${deadBase}/images/placeholder.jpg`, Date.now())
    db.close()

    const before = [...imgSnapshot()]
    const res = await fetch(`${base}/api/img/anime/7003`, { redirect: 'manual' })
    check(res.status === 302, `200 但是 1×1 占位图 → 判为坏源，退回 302 → HTTP ${res.status}`)
    const added = [...imgSnapshot()].filter((n) => !before.includes(n))
    check(added.length === 0, '占位图没有被写进缓存（否则它会永远命中，用户永远看不到图）')
  }

  /* ── 6. 刚失败的地址不该每次都被重试 ──────────────────────────────── */
  imageHits.length = 0
  await fetch(`${base}/api/img/anime/7002`, { redirect: 'manual' })
  check(
    imageHits.filter((h) => h.host === 'dead').length <= 1,
    `10 分钟内的坏地址进黑名单，不反复重试 → 这次打了 ${imageHits.filter((h) => h.host === 'dead').length} 次`,
  )

  /* ── 7. 没有 bgm_id、也没有图源 → 明确 404（不是空图）──────────────── */
  const noSrc = await fetch(`${base}/api/img/anime/999999`)
  check(noSrc.status === 404, `不存在的作品 → 404 → HTTP ${noSrc.status}`)
} catch (err) {
  failed++
  console.log(`✗ 验收中断：${err?.message || err}`)
  console.log(logs.join('').slice(-3000))
} finally {
  child.kill()
  await new Promise((r) => child.once('exit', r))
  await new Promise((r) => dead.close(r))
  await new Promise((r) => alive.close(r))
  await new Promise((r) => cdn.close(r))
  clean()
}

console.log(failed ? `\n✗ 失败 ${failed} 项` : '\n✓ 全部通过')
process.exit(failed ? 1 : 0)
