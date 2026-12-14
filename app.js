/* =========================================================
 * 全球 AI 大模型综合能力排行榜 — 实时数据引擎
 * ---------------------------------------------------------
 * 1) 优先实时抓取 Artificial Analysis 公开排行榜页面(CORS 允许),
 *    浏览器内解析 Next.js RSC payload,数据时间 = 刚刚;
 * 2) 失败则回退到仓库内每日快照 data/llms.json(GitHub Actions 更新);
 * 3) 合并 overrides.json(新发布但 AA 尚未收录的模型,如 Qwen3.8-Max)。
 * ========================================================= */
"use strict";

const AA_PAGE = "https://artificialanalysis.ai/leaderboards/models";
const SNAPSHOT = "data/llms.json";
const OVERRIDES = "overrides.json";
const RAW_PREFIX = "https://raw.githubusercontent.com";
const REPO = ""; // 部署时自动从 <link repo> 读取

const AUTO_REFRESH_MS = 30 * 60 * 1000; // 30 分钟自动刷新
const CACHE_TTL = 30 * 60 * 1000;

const DIMS = [
  { key: "composite", label: "综合", w: 0 },
  { key: "intelligenceIndex", label: "智能", w: 0.35 },
  { key: "codingIndex", label: "编码", w: 0.25 },
  { key: "agenticIndex", label: "Agentic", w: 0.2 },
  { key: "terminal", label: "Terminal", w: 0.2 },
];

const state = {
  models: [],        // 合并后的模型(含 overlay)
  sortKey: "composite",
  desc: true,
  limit: 20,
  aggregate: true,   // 默认同一基础模型只保留最强变体
  source: null,      // "live" | "snapshot"
  fetchedAt: null,
  count: 0,
  refreshing: false,
  stability: null,   // data/stability.json(分数波动 + 首次上榜时间)
  dimsAvailable: null, // 数据集级维度可用性(源站改版后某些维度可能整体消失)
};

/* ---------------- helpers ---------------- */
const $ = (s) => document.querySelector(s);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

function fmt(v, d = 1) {
  if (v == null || !isFinite(v)) return null;
  return v.toFixed(d);
}
function pct(v) {
  if (v == null || !isFinite(v)) return null;
  return (v * 100).toFixed(1);
}
function nowStr() {
  return new Date().toLocaleString("zh-CN", { hour12: false });
}
function toast(msg, isErr = false) {
  const t = $("#toast");
  t.textContent = msg;
  t.className = "toast show" + (isErr ? " err" : "");
  clearTimeout(t._h);
  t._h = setTimeout(() => (t.className = "toast"), 2600);
}

/* ---------------- AA 页面解析(浏览器端 RSC) ---------------- */
function cleanValue(v) {
  if (v === "$undefined") return null;
  if (Array.isArray(v)) return v.map(cleanValue);
  if (v && typeof v === "object") {
    const o = {};
    for (const k of Object.keys(v)) o[k] = cleanValue(v[k]);
    return o;
  }
  return v;
}
function* iterNested(obj) {
  yield obj;
  if (Array.isArray(obj)) for (const v of obj) yield* iterNested(v);
  else if (obj && typeof obj === "object") for (const k of Object.keys(obj)) yield* iterNested(obj[k]);
}
function* iterFlightRows(html) {
  const re = /self\.__next_f\.push\(\[1,("(?:\\.|[^"\\])*")\]\)<\/script>/g;
  let m;
  while ((m = re.exec(html)) !== null) {
    let decoded;
    try { decoded = JSON.parse(m[1]); } catch (e) { continue; }
    if (typeof decoded !== "string") continue;
    for (const rawRow of decoded.split("\n")) {
      const row = rawRow.trim();
      if (!row) continue;
      const mm = /^([0-9a-z]+):([\s\S]*)$/.exec(row);
      const candidates = mm ? [mm[2], row] : [row];
      for (const c of candidates) {
        if (!c) continue;
        try { yield JSON.parse(c); break; } catch (e) { /* try next */ }
      }
    }
  }
}
function looksLikeModelList(list) {
  if (!(Array.isArray(list) && list.length >= 10 && list[0] && typeof list[0] === "object")) return false;
  // 2026-10 版: slug + intelligenceIndex;更早: slug + modelCreatorId
  if ("slug" in list[0] && ("intelligenceIndex" in list[0] || "modelCreatorId" in list[0])) return true;
  // 2026-12 版: 条目不再带 slug(在 release.slug,档位在 suffix),逐项评分在 scores map
  const rel = list[0].release;
  return !!(rel && typeof rel === "object" && "slug" in rel && ("intelligenceIndex" in list[0] || "scores" in list[0]));
}
// 页面里有多份列表(表格 initialModels / 变体索引 models / releases),
// 只认「含 slug 且含评分字段」且最长的那份。
function findModelsRoot(rows) {
  let best = null;
  for (const obj of rows) {
    for (const node of iterNested(obj)) {
      if (!node || typeof node !== "object" || Array.isArray(node)) continue;
      for (const key of ["initialModels", "models"]) {
        const lst = node[key];
        if (!looksLikeModelList(lst)) continue;
        if (!best || lst.length > best.length) best = lst;
      }
    }
  }
  return best ? cleanValue(best) : null;
}
// AA 2026-10 改版后,发布日期与厂商 slug 只在 modelsAndReleases 里,
// 表格行只带 modelCreatorName/Color,需要按 slug 回填。
function findReleaseIndex(rows) {
  const releases = {}, variants = {};
  for (const obj of rows) {
    for (const node of iterNested(obj)) {
      if (!node || typeof node !== "object" || Array.isArray(node)) continue;
      const mr = node.modelsAndReleases;
      if (!mr || typeof mr !== "object") continue;
      for (const rel of mr.releases || []) {
        if (rel && rel.slug) releases[rel.slug] = rel;
      }
      for (const v of mr.models || []) {
        if (v && v.slug && v.releaseSlug) variants[v.slug] = v.releaseSlug;
      }
    }
  }
  return { releases, variants };
}
function mergeReleaseInfo(models, index) {
  const releases = (index && index.releases) || {};
  const variants = (index && index.variants) || {};
  return models.map((m) => {
    const rel = releases[m.slug] || releases[variants[m.slug] || ""] || null;
    if (!rel) return m;
    const creator = rel.creator || {};
    return {
      ...m,
      releaseDate: m.releaseDate || rel.releaseDate || null,
      deprecated: m.deprecated === true || rel.deprecated === true,
      modelCreatorName: m.modelCreatorName || creator.name,
      modelCreatorSlug: m.modelCreatorSlug || creator.slug,
    };
  });
}
function parseAAPage(html) {
  const rows = [...iterFlightRows(html)];
  const models = findModelsRoot(rows);
  if (!models) return null;
  return mergeReleaseInfo(models, findReleaseIndex(rows));
}

/* ---------------- 归一化 ---------------- */
// 直抓(AA 原始)数据的评测规模汇总: evalTokenCounts → 总 tokens
function sumEvalTokens(ec) {
  if (!ec || typeof ec !== "object") return 0;
  let s = 0;
  for (const task of Object.values(ec)) {
    if (task && typeof task === "object") s += (task.inputTokens || 0) + (task.outputTokens || 0);
  }
  return s;
}
// 2026-12 版载荷: 条目无 slug,只有 release.slug + suffix(档位),拼一个候选 slug。
function suffixSlug(sfx) {
  if (!sfx) return "";
  return String(sfx).split(",")[0].trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
}
function variantSlug(raw) {
  if (raw.slug) return raw.slug;
  const base = (raw.release && raw.release.slug) || "";
  const s = suffixSlug(raw.suffix);
  return s && s !== "max" ? `${base}-${s}` : base;
}
// 评测分读取: 快照/旧载荷在 evaluations(或顶层),2026-12 原始载荷在 scores map
function rawEval(raw, key, scoreKey) {
  if (raw.evaluations) return raw.evaluations[key] ?? null;
  if (raw[key] != null) return raw[key];
  return raw.scores && raw.scores[scoreKey] != null ? raw.scores[scoreKey] : null;
}
function normalize(raw, snapIndex) {
  const evs = raw.evaluations || null;
  const snapRec = snapIndex ? snapIndex.get(raw.name) : null;
  return {
    id: raw.id,
    name: raw.name,
    shortName: raw.shortName || raw.name,
    // 实时载荷(2026-12 起)没有 slug / releaseDate:用快照同名条目的补上,
    // 保证实时与快照两种来源的稳定性档案匹配、日期展示一致
    slug: raw.slug || (snapRec && snapRec.slug) || variantSlug(raw),
    releaseDate: raw.releaseDate || (snapRec && snapRec.releaseDate) || null,
    isReasoning: raw.isReasoning,
    deprecated: raw.deprecated === true,
    estimated: raw.estimated === true,
    official: raw.official || null,
    calibrationNote: raw.calibrationNote || null,
    sources: raw.sources || [],
    creator: {
      name: raw.modelCreatorName || (raw.creator && raw.creator.name),
      slug: raw.modelCreatorSlug || (raw.creator && raw.creator.slug),
      country: raw.modelCreatorCountry || (raw.creator && raw.creator.country),
      color: raw.modelCreatorColor || (raw.creator && raw.creator.color) || "#64748b",
    },
    evaluations: {
      intelligenceIndex: evs ? evs.intelligenceIndex : raw.intelligenceIndex ?? null,
      intelligenceIndexIsEstimated: evs ? evs.intelligenceIndexIsEstimated : raw.intelligenceIndexIsEstimated ?? null,
      codingIndex: evs ? evs.codingIndex : raw.codingIndex ?? null,
      agenticIndex: evs ? evs.agenticIndex : raw.agenticIndex ?? null,
      terminalbenchHard: rawEval(raw, "terminalbenchHard", "terminalbench-hard"),
      // 新版 AA 字段名是 terminalBench21(大小写不同),两版都兼容
      terminalbenchV21: rawEval(raw, "terminalbenchV21", "terminalbench-2-1") ?? (raw.terminalBench21 ?? null),
      terminalBench40: rawEval(raw, "terminalBench40", "terminalbench-4-0"),
      terminalBench41: rawEval(raw, "terminalBench41", "terminalbench-4-1"),
    },
    evalStats:
      (raw.evaluations && raw.evaluations.evalStats) ||
      raw.evalStats ||
      (raw.evalTokenCounts ? { totalTokens: sumEvalTokens(raw.evalTokenCounts), isEstimated: !!raw.intelligenceIndexIsEstimated } : null),
    pricing:
      raw.pricing ||
      (raw.price1mInputTokens != null || raw.price1mOutputTokens != null
        ? {
            price1mInputTokens: raw.price1mInputTokens ?? null,
            price1mOutputTokens: raw.price1mOutputTokens ?? null,
            price1mBlended3To1: raw.price1mBlended0To3To1 ?? null,
            cacheHitPrice: raw.cacheHitPrice ?? null,
            cacheWritePrice: raw.cacheWritePrice ?? null,
          }
        : null),
    performance:
      raw.performance ||
      (raw.outputSpeed != null || raw.timeToFirstToken != null
        ? {
            medianOutputTokensPerSecond: raw.outputSpeed ?? null,
            medianTimeToFirstTokenSeconds: raw.timeToFirstToken ?? null,
            medianReasoningTimeSeconds: raw.medianReasoningTimeSeconds ?? null,
            timeToFirstAnswerTokenSeconds: raw.timeToFirstAnswerToken ?? null,
          }
        : null),
    contextWindowTokens: raw.contextWindowTokens ?? null,
    // 2026-12 版只有 parameters(单位: 十亿 B),换算成绝对参数量
    totalParameters: raw.totalParameters ?? (raw.parameters != null ? raw.parameters * 1e9 : null),
    activeParameters: raw.activeParameters ?? null,
    isOpenWeights: raw.isOpenWeights ?? null,
  };
}

/* ---------------- 评分 ---------------- */
function terminalScore(m) {
  const ev = m.evaluations;
  // Terminal-Bench 取最新可用版本: 4.1 -> 4.0 -> 2.1 -> Hard
  const versions = [
    ["terminalBench41", "4.1"],
    ["terminalBench40", "4.0"],
    ["terminalbenchV21", "2.1"],
    ["terminalbenchHard", "Hard"],
  ];
  for (const [key, ver] of versions) {
    const v = ev[key];
    if (v != null && isFinite(v)) return { v: v * 100, ver };
  }
  return { v: null, ver: null };
}
function compositeScore(m) {
  const ev = m.evaluations;
  // 没有智能指数就没有综合分(否则只有 Terminal 分的行会拿 TB 分冒充综合分)
  if (ev.intelligenceIndex == null || !isFinite(ev.intelligenceIndex)) return null;
  const t = terminalScore(m);
  const dims = [
    { v: ev.intelligenceIndex, w: 0.35 },
    { v: ev.codingIndex, w: 0.25 },
    { v: ev.agenticIndex, w: 0.2 },
    { v: t.v, w: 0.2 },
  ];
  let sum = 0, wsum = 0;
  for (const d of dims) {
    if (d.v != null && isFinite(d.v)) { sum += d.v * d.w; wsum += d.w; }
  }
  return wsum > 0 ? sum / wsum : null;
}
function dimValue(m, key) {
  if (key === "composite") return compositeScore(m);
  if (key === "terminal") return terminalScore(m).v;
  if (key === "maturity") return maturityScore(m);
  const v = m.evaluations[key];
  return v != null && isFinite(v) ? v : null;
}

/* ---------------- 数据成熟度(进度语义) ----------------
 * 官方无现成字段,基于 AA 官方数据 + 本站快照历史派生,满分 100 递减:
 *   估算 -35(离散:官方 intelligenceIndexIsEstimated)
 *   维度缺失 -10/维(离散,分母 = 当前数据集实际提供的维度数)
 *   评测规模(连续):对数映射, 1M tokens→-18, 100M→-6, 1B→0(源站不再提供该字段时跳过)
 *   分数波动(连续):最近快照 delta 0.2→0, 2+→-10 线性;变动次数累计 -3/次(封顶-10)
 *   资历(连续):0 天→-18, 30 天→0 线性衰减(取发布日/首次上榜较早者)
 * 100 = 排名已稳定可靠(进度条走满)。返回 1 位小数。
 */
// 维度缺失惩罚的分母跟着数据源走:AA 2026-10 改版后不再输出
// codingIndex / agenticIndex,若仍按 4 维算,全部模型会平白各扣 20 分。
function maturityDimsOf(m) {
  const ev = m.evaluations;
  const avail = state.dimsAvailable || { codingIndex: true, agenticIndex: true };
  const dims = [ev.intelligenceIndex];
  if (avail.codingIndex) dims.push(ev.codingIndex);
  if (avail.agenticIndex) dims.push(ev.agenticIndex);
  dims.push(ev.terminalBench41 ?? ev.terminalBench40 ?? ev.terminalbenchV21 ?? ev.terminalbenchHard);
  return dims;
}
function maturityScore(m) {
  const ev = m.evaluations;
  const dims = maturityDimsOf(m);
  const complete = dims.filter((v) => v != null && isFinite(v)).length;
  let s = 100;
  if (ev.intelligenceIndexIsEstimated) s -= 35;
  s -= (dims.length - complete) * 10;
  const hasEvalStats = !state.dimsAvailable || state.dimsAvailable.evalTokens;
  const t = (m.evalStats && m.evalStats.totalTokens) || 0;
  if (hasEvalStats) {
    if (t <= 0) s -= 18;
    else s -= Math.max(0, Math.min(18, 18 - 6 * Math.log10(t / 1e6)));
  } else {
    // 源站整体不再提供评测样本量:统一按「未知」扣一半,保住靠谱度的保守语义
    // (若直接跳过,大部分模型会顶到 100,指标就失去区分度)
    s -= 10;
  }
  // ---- 稳定性:波动 + 资历(连续)----
  const st = state.stability && state.stability.models && state.stability.models[m.slug];
  if (st) {
    const deltas = st.deltas || [];
    const last = deltas.length ? deltas[deltas.length - 1] : 0;
    s -= Math.max(0, Math.min(10, (last - 0.2) * 5));
    s -= Math.min(10, (st.changes || 0) * 3);
    const seenDays = st.first_seen ? (Date.now() - Date.parse(st.first_seen)) / 86400000 : NaN;
    const relDays = m.releaseDate ? (Date.now() - Date.parse(m.releaseDate)) / 86400000 : NaN;
    const ageDays = Math.max(isFinite(seenDays) ? seenDays : 0, isFinite(relDays) ? relDays : 0);
    s -= Math.max(0, 18 - ageDays * (18 / 30));
  } else {
    s -= 8; // 无稳定性档案(通常为旧快照)按约半月资历处理
  }
  return Math.round(Math.max(0, Math.min(100, s)) * 10) / 10;
}

/* 数据集级维度可用性:决定列/页签显隐与成熟度分母 */
function computeAvailability(models) {
  const has = (fn) => models.some(fn);
  const num = (v) => v != null && isFinite(v);
  return {
    codingIndex: has((m) => num(m.evaluations.codingIndex)),
    agenticIndex: has((m) => num(m.evaluations.agenticIndex)),
    evalTokens: has((m) => !!(m.evalStats && m.evalStats.totalTokens > 0)),
  };
}

/* ---------------- 聚合 ---------------- */
function baseNameOf(m) {
  const n = (m.name || "").trim();
  const i = n.indexOf("(");
  return (i > 0 ? n.slice(0, i) : n).trim();
}
// 同一基础模型的多个推理档位/变体,仅保留综合分最高的(可切换显示全部)
function aggregateByBase(models) {
  const map = new Map();
  for (const m of models) {
    const base = baseNameOf(m);
    const prev = map.get(base);
    if (!prev || m._composite > prev._composite) {
      map.set(base, { ...m, baseName: base, variants: prev ? prev.variants + 1 : 1 });
    } else {
      prev.variants += 1;
    }
  }
  return [...map.values()];
}

/* ---------------- 数据获取 ---------------- */
function getRepoBase() {
  // 1) 显式 <link rel="repo" href="https://github.com/user/repo">
  const link = document.querySelector('link[rel="repo"]');
  if (link && link.href) {
    const u = new URL(link.href);
    const parts = u.pathname.split("/").filter(Boolean);
    if (parts.length >= 2) return `${u.origin}/${parts[0]}/${parts[1]}/main`;
  }
  // 2) GitHub Pages 部署时从域名自动推断: https://user.github.io/repo/ → raw.githubusercontent.com/user/repo/main
  if (location.hostname.endsWith(".github.io")) {
    const user = location.hostname.split(".")[0];
    const parts = location.pathname.split("/").filter(Boolean);
    if (user && parts.length) return `https://raw.githubusercontent.com/${user}/${parts[0]}/main`;
  }
  return RAW_PREFIX + REPO;
}
function fetchLocal(url) {
  // GitHub Pages 同源相对路径;file:// 场景回退 raw URL
  return fetch(url, { signal: AbortSignal.timeout(20000) })
    .then((r) => (r.ok ? r.json() : Promise.reject(new Error("local " + r.status))))
    .catch(() => fetch(getRepoBase() + "/" + url, { signal: AbortSignal.timeout(20000) }).then((r) => { if (!r.ok) throw new Error("raw " + r.status); return r.json(); }));
}

async function fetchLiveAA() {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 60000);
  try {
    const resp = await fetch(AA_PAGE, { signal: ctrl.signal });
    if (!resp.ok) throw new Error("HTTP " + resp.status);
    const html = await resp.text();
    const raw = parseAAPage(html);
    if (!raw || !raw.length) throw new Error("no models payload");
    return raw;
  } finally {
    clearTimeout(timer);
  }
}

function mergeOverlays(models, overlays) {
  const list = models.slice();
  const norm = (s) => (s || "").toLowerCase().replace(/[^a-z0-9]/g, "");
  for (const ov of overlays || []) {
    const ovSlug = norm(ov.slug);
    const ovName = norm(ov.name || ov.shortName); // 完整名(含版本),如 qwen38max
    const exists = list.some((m) => {
      const s = norm(m.slug), n = norm(m.name);
      if (s === ovSlug || n === ovName) return true;          // 1) 精确:slug / 全名相同
      if (ovName.length >= 6 && (n.startsWith(ovName) || s.startsWith(ovName))) return true; // 2) 前缀:AA 收录为 "Qwen3.8-Max-xxx" 等变体
      return false;
    });
    if (!exists) list.push(ov); // 实时源尚未收录 → 以官方估算桥接
  }
  return list;
}

async function loadData(forceLive = false) {
  if (state.refreshing) return;
  state.refreshing = true;
  const btn = $(".refresh-btn");
  btn.disabled = true;
  btn.classList.add("spin");
  $("#status-source").textContent = "正在获取最新数据…";

  const cached = !forceLive ? sessionStorage.getItem("aa_live") : null;
  let parsed = null;
  let source = null;
  let fetchedAt = null;

  // 降级记忆:若近期直抓已被 CORS 拦截,30 分钟内不再重复尝试,直接走快照(减少等待与报错提示)
  let skipLive = false;
  if (!forceLive) {
    const blocked = sessionStorage.getItem("aa_cors_blocked");
    if (blocked) {
      try { if (Date.now() - JSON.parse(blocked).t < 30 * 60 * 1000) skipLive = true; } catch (e) {}
    }
  }

  if (cached) {
    try {
      const c = JSON.parse(cached);
      const first = Array.isArray(c.models) && c.models[0];
      // 验证缓存结构完整(旧版缓存可能缺字段),不完整则丢弃重新加载
      if (Date.now() - c.t < CACHE_TTL && first && (first.modelCreatorId || first.slug || first.name)) {
        parsed = c.models;
        source = "live";
        fetchedAt = c.t;
      }
    } catch (e) { /* ignore */ }
  }

  if (!parsed) {
    if (!skipLive) {
      try {
        parsed = await fetchLiveAA();
        source = "live";
        fetchedAt = Date.now();
        try { sessionStorage.setItem("aa_live", JSON.stringify({ t: fetchedAt, models: parsed })); } catch (e) {}
        try { sessionStorage.removeItem("aa_cors_blocked"); } catch (e) {}
        toast("已实时拉取 Artificial Analysis 最新数据 ✓");
      } catch (e) {
        console.warn("live fetch failed, falling back to snapshot:", e);
        try { sessionStorage.setItem("aa_cors_blocked", JSON.stringify({ t: Date.now() })); } catch (e2) {}
      }
    }
    if (!parsed) {
      try {
        const snap = await fetchLocal(SNAPSHOT);
        parsed = snap.models;
        source = "snapshot";
        fetchedAt = snap.meta && snap.meta.fetched_at ? Date.parse(snap.meta.fetched_at) : null;
        // 静默回退:状态栏已显示"自动同步",不再弹报错提示
      } catch (e2) {
        toast("数据加载失败,请稍后重试", true);
        state.refreshing = false;
        btn.disabled = false;
        btn.classList.remove("spin");
        return;
      }
    }
  }

  // 合并 overrides
  let overlays = { models: [] };
  try { overlays = await fetchLocal(OVERRIDES); } catch (e) { console.warn("overrides unavailable", e); }
  // 实时直抓的 AA 载荷(2026-12 起)已不含 slug / releaseDate,
  // 拉一份快照按 name 建索引,给实时数据补齐 slug 与发布日期
  let snapIndex = null;
  if (source === "live") {
    try {
      const snap = await fetchLocal(SNAPSHOT);
      snapIndex = new Map((snap.models || []).map((m) => [m.name, m]));
    } catch (e) { /* 快照不可用时实时数据照常展示 */ }
  }
  const merged = mergeOverlays(
    parsed.map((r) => normalize(r, snapIndex)),
    (overlays.models || []).map((o) => normalize(o))
  );

  // 先判定数据集支持哪些维度,再算成熟度(分母与列显隐都依赖它)
  state.dimsAvailable = computeAvailability(merged);

  // 加载稳定性档案(分数波动 + 首次上榜时间,由快照历史维护)
  let stability = null;
  try { stability = await fetchLocal("data/stability.json"); } catch (e) { console.warn("stability unavailable", e); }
  state.stability = stability;

  state.allModels = merged
    .filter((m) => !m.deprecated)
    .map((m) => ({ ...m, _composite: compositeScore(m), _terminal: terminalScore(m) }))
    .filter((m) => m._composite != null);
  state.models = state.aggregate ? aggregateByBase(state.allModels) : state.allModels;
  state.count = state.allModels.length;
  state.source = source;
  state.fetchedAt = fetchedAt;
  state.count = merged.length;
  state.refreshing = false;
  btn.disabled = false;
  btn.classList.remove("spin");

  render();
  renderChart();
  renderStatus();
}

/* ---------------- 渲染 ---------------- */
function rankBadge(i) {
  const cls = i === 0 ? "r1" : i === 1 ? "r2" : i === 2 ? "r3" : "other";
  return `<span class="badge-rank ${cls}">${i + 1}</span>`;
}

function scoreCell(val, opts = {}) {
  if (val == null) return `<span class="na">—</span>`;
  const w = Math.max(4, Math.min(100, val));
  return `<div class="val">${val.toFixed(1)}</div><div class="bar"><i style="width:${w}%"></i></div>`;
}

function modelCell(m, i) {
  const tags = [];
  if (m.releaseDate) {
    const ageDays = (Date.now() - new Date(m.releaseDate).getTime()) / 86400000;
    if (ageDays >= 0 && ageDays <= 7) tags.push('<span class="tag tag-new">新发布</span>');
  }
  if (m.estimated) tags.push('<span class="tag tag-est">估算</span>');
  if (m.isOpenWeights) tags.push('<span class="tag tag-open">开源</span>');
  const metaBits = [];
  if (m.creator && m.creator.name) metaBits.push(`<span class="creator-dot" style="background:${esc(m.creator.color || "#64748b")}"></span>${esc(m.creator.name)}`);
  if (m.variants > 1) metaBits.push(`${m.variants} 档`);
  if (m.releaseDate) metaBits.push(m.releaseDate);
  if (m.totalParameters) metaBits.push(Number(m.totalParameters) >= 1e12 ? `${(m.totalParameters / 1e12).toFixed(1)}T` : `${Math.round(m.totalParameters / 1e9)}B`);
  const title = m.name;
  return `<div class="mname"><span title="${esc(title)}">${esc(m.shortName || m.name)}</span>${tags.join("")}</div>
          <div class="mmeta">${metaBits.join(" · ")}</div>`;
}

function rowHtml(m, i) {
  const t = m._terminal;
  const terminalLabel = t.v != null ? `TB ${t.ver}` : "";
  const maturity = maturityScore(m);
  return `<tr>
    <td class="cell-rank">${rankBadge(i)}</td>
    <td>${modelCell(m, i)}</td>
    <td class="td-composite">${m._composite != null ? m._composite.toFixed(1) : "—"}</td>
    <td class="cell-score">${scoreCell(dimValue(m, "intelligenceIndex"))}</td>
    <td class="cell-score col-codingIndex">${scoreCell(dimValue(m, "codingIndex"))}</td>
    <td class="cell-score col-agenticIndex">${scoreCell(dimValue(m, "agenticIndex"))}</td>
    <td class="cell-score dim-terminal" title="${terminalLabel}">${scoreCell(t.v)}</td>
    <td class="cell-score dim-maturity" title="${maturityHint(m)}">${maturityCell(maturity)}</td>
  </tr>`;
}

function maturityHint(m) {
  const ev = m.evaluations;
  const dims = maturityDimsOf(m);
  const c = dims.filter((v) => v != null && isFinite(v)).length;
  const hasEvalStats = !state.dimsAvailable || state.dimsAvailable.evalTokens;
  const t = (m.evalStats && m.evalStats.totalTokens) || 0;
  const st = state.stability && state.stability.models && state.stability.models[m.slug];
  let stabNote = "暂无历史档案";
  if (st) {
    const deltas = st.deltas || [];
    stabNote = `近 ${deltas.length} 次快照最大波动 ${Math.max(0, ...deltas).toFixed(1)} 分 · 变动 ${st.changes || 0} 次`;
    if (st.first_seen) stabNote += ` · 上榜于 ${new Date(st.first_seen).toLocaleDateString("zh-CN")}`;
  }
  const sampleNote = hasEvalStats ? `评测样本约 ${(t / 1e6).toFixed(0)}M tokens` : "源站未提供评测样本量(-10)";
  return `成熟度=100 减去:维度缺失 ${dims.length - c}/${dims.length}(-${(dims.length - c) * 10}) · ${ev.intelligenceIndexIsEstimated ? "官方估算(-35)" : "非估算"} · ${sampleNote} · ${stabNote}`;
}

function maturityCell(v) {
  const cls = v >= 85 ? "hi" : v >= 65 ? "mid" : "lo";
  return `<div class="val">${v.toFixed(1)}</div><div class="bar"><i class="m-${cls}" style="width:${Math.max(4, v)}%"></i></div>`;
}

function sortModels() {
  const key = state.sortKey;
  const get = (m) => dimValue(m, key);
  state.models.sort((a, b) => {
    const va = get(a), vb = get(b);
    if (va == null && vb == null) return 0;
    if (va == null) return 1;
    if (vb == null) return -1;
    return state.desc ? vb - va : va - vb;
  });
}

/* 源站若不再提供某维度,对应列/页签整体隐藏(而不是留一列全 "—") */
function applyDimensions() {
  const a = state.dimsAvailable || { codingIndex: true, agenticIndex: true };
  document.body.classList.toggle("no-codingIndex", !a.codingIndex);
  document.body.classList.toggle("no-agenticIndex", !a.agenticIndex);
  if (state.sortKey === "codingIndex" && !a.codingIndex) state.sortKey = "composite";
  if (state.sortKey === "agenticIndex" && !a.agenticIndex) state.sortKey = "composite";
  const sub = $("#chart-sub");
  const heroSub = $("#hero-sub");
  const noteFormula = $("#note-formula");
  if (noteFormula) {
    const parts = [`智能 35%`];
    if (a.codingIndex) parts.push("编码 25%");
    if (a.agenticIndex) parts.push("Agentic 20%");
    parts.push("Terminal-Bench 20%");
    noteFormula.innerHTML = `<b>综合分</b> = ${parts.join(" + ")},缺失维度自动重新归一` +
      (a.codingIndex && a.agenticIndex ? "。" : "(源站当前未提供编码 / Agentic 指数,已按可用维度加权)。");
  }
  if (heroSub) {
    const dims = ["智能"];
    if (a.codingIndex) dims.push("编码");
    if (a.agenticIndex) dims.push("Agentic");
    dims.push("Terminal-Bench", "数据成熟度");
    heroSub.textContent = `多维度实时对比 · ${dims.join(" / ")} · Top 20`;
  }
  if (sub) {
    const parts = ["智能 35%"];
    if (a.codingIndex) parts.push("编码 25%");
    if (a.agenticIndex) parts.push("Agentic 20%");
    parts.push("Terminal 20%");
    sub.textContent =
      `综合分 = ${parts.join(" + ")}(按实际可用维度重新归一)` +
      (a.codingIndex && a.agenticIndex ? "" : " · 源站当前未提供编码/Agentic 指数,已自动降级为可用维度加权");
  }
}

function render() {
  applyDimensions();
  sortModels();
  const tbody = $("#tbody");
  const rows = state.models.slice(0, state.limit).map(rowHtml).join("");
  tbody.innerHTML = rows;
  $("#more-wrap").style.display = state.models.length > state.limit ? "" : "none";
  const aggNote = state.aggregate ? "同一基础模型仅保留最强档位" : "含全部推理档位条目";
  $("#table-note").textContent = `已收录 ${state.count} 条记录 · 当前${state.aggregate ? `展示 ${state.models.length} 个基础模型` : `展示 ${state.models.length} 个条目`}(${aggNote})· 显示前 ${Math.min(state.limit, state.models.length)} 名`;
}

function renderChart() {
  const box = $("#chart-bars");
  const rows = state.models.slice(0, 12).map((m, i) => {
    const label = (m.shortName || m.name).replace(/\s*\(.*\)$/, "");
    return `<div class="bar-row">
      <div class="rank">${i + 1}</div>
      <div class="bar-track"><div class="bar-fill" style="width:${Math.max(6, m._composite)}%">${esc(label)}</div></div>
      <div class="score">${m._composite.toFixed(1)}</div>
    </div>`;
  });
  box.innerHTML = rows.join("");
}

function renderStatus() {
  const srcEl = $("#status-source");
  if (state.source === "live") {
    srcEl.innerHTML = `<b>实时</b> · Artificial Analysis 页面直抓`;
  } else if (state.source === "snapshot") {
    srcEl.innerHTML = `<b>自动同步</b> · 服务器端抓取快照`;
  } else {
    srcEl.innerHTML = "—";
  }
  $("#status-time").textContent = state.fetchedAt ? new Date(state.fetchedAt).toLocaleString("zh-CN", { hour12: false }) : "—";
  $("#status-count").textContent = state.count + " 条记录";
  if (state.source === "live") {
    $("#status-live").textContent = "本次为实时抓取,数据即当前最新";
  } else if (state.source === "snapshot") {
    $("#status-live").textContent = "AA 页面暂不允许浏览器直连,已切换为服务器端自动同步快照(约每 6 小时更新,实时源恢复后自动切回)";
  }
}

/* ---------------- 交互 ---------------- */
function setupTabs() {
  document.querySelectorAll(".tab").forEach((tab) => {
    tab.addEventListener("click", () => {
      const key = tab.dataset.key;
      if (state.sortKey === key) {
        state.desc = !state.desc;
      } else {
        state.sortKey = key;
        state.desc = true;
      }
      document.querySelectorAll(".tab").forEach((t) => t.classList.toggle("active", t.dataset.key === key));
      $("#tab-arrow").textContent = state.desc ? " ↓" : " ↑";
      render();
    });
  });
}

function setupAggregate() {
  const btn = $("#agg-btn");
  if (!btn) return;
  btn.addEventListener("click", () => {
    state.aggregate = !state.aggregate;
    state.models = state.aggregate ? aggregateByBase(state.allModels) : state.allModels;
    btn.textContent = state.aggregate ? "聚合模式:最强变体 ✓" : "聚合模式:全部档位";
    btn.classList.toggle("active", state.aggregate);
    render();
    renderChart();
  });
}

function startAutoRefresh() {
  const el = $("#status-timer");
  setInterval(() => {
    const remain = state.fetchedAt ? CACHE_TTL - (Date.now() - state.fetchedAt) : 0;
    if (remain > 0) {
      const m = Math.floor(remain / 60000), s = Math.floor((remain % 60000) / 1000);
      el.textContent = `${m}分${String(s).padStart(2, "0")}秒`;
    } else {
      el.textContent = "即将自动刷新…";
      loadData(true);
    }
  }, 1000);
}

/* ---------------- init ---------------- */
document.addEventListener("DOMContentLoaded", () => {
  setupTabs();
  setupAggregate();
  document.querySelector(".refresh-btn").addEventListener("click", () => loadData(true));
  document.querySelector(".more-btn").addEventListener("click", () => {
    state.limit += 30;
    render();
  });
  startAutoRefresh();
  loadData(false);
});
