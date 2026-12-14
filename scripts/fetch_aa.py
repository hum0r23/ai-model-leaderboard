#!/usr/bin/env python3
"""
Fetch Artificial Analysis LLM leaderboard data from the public page payload.

Source : https://artificialanalysis.ai/leaderboards/models  (public web page, no API key required)
Output : data/llms.json   (normalized model list + meta)
         data/latest.json (pointer with fetched_at)

Data provided by Artificial Analysis — attribution required: https://artificialanalysis.ai/
"""

from __future__ import annotations

import json
import math
import re
import sys
import urllib.request
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Iterable

ROOT = Path(__file__).resolve().parent.parent
DATA_DIR = ROOT / "data"
PAGE_URL = "https://artificialanalysis.ai/leaderboards/models"
USER_AGENT = (
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/135.0.0.0 Safari/537.36"
)


def http_get(url: str, accept: str = "text/html,*/*;q=0.8") -> bytes:
    req = urllib.request.Request(
        url, headers={"Accept": accept, "User-Agent": USER_AGENT}
    )
    with urllib.request.urlopen(req, timeout=90) as resp:
        return resp.read()


def clean_value(value: Any) -> Any:
    """Turn RSC '$undefined' markers into None and strip unneeded wrappers."""
    if value == "$undefined":
        return None
    if isinstance(value, dict):
        return {k: clean_value(v) for k, v in value.items()}
    if isinstance(value, list):
        return [clean_value(v) for v in value]
    return value


def iter_nested(obj: Any) -> Iterable[Any]:
    yield obj
    if isinstance(obj, dict):
        for v in obj.values():
            yield from iter_nested(v)
    elif isinstance(obj, list):
        for v in obj:
            yield from iter_nested(v)


_PUSH_RE = re.compile(r'self\.__next_f\.push\(\[1,("(?:\\.|[^"\\])*")\]\)</script>')
_ROW_RE = re.compile(r"^([0-9a-z]+):(.*)$", re.S)


def _iter_flight_rows(html: str) -> Iterable[Any]:
    """Yield every JSON-decodable RSC flight row found in the page HTML.

    Next.js streams the flight payload as `self.__next_f.push([1,"<js string>"])`.
    One push may carry several rows separated by real newlines; each row looks like
    `<hex-id>:<json>`. Both the chunk-level string and the per-row JSON are decoded
    defensively, so a single malformed row no longer aborts the whole extraction.
    """
    for match in _PUSH_RE.finditer(html):
        try:
            decoded = json.loads(match.group(1))
        except json.JSONDecodeError:
            continue
        if not isinstance(decoded, str):
            continue
        for raw_row in decoded.split("\n"):
            row = raw_row.strip()
            if not row:
                continue
            body = None
            mm = _ROW_RE.match(row)
            if mm:
                body = mm.group(2)
            for candidate in (body, row):
                if not candidate:
                    continue
                try:
                    yield json.loads(candidate)
                    break
                except json.JSONDecodeError:
                    continue


def _looks_like_model_list(lst: Any) -> bool:
    if not isinstance(lst, list) or len(lst) < 10:
        return False
    head = lst[0]
    if not isinstance(head, dict):
        return False
    # 2026-10 版载荷: initialModels(slug + intelligenceIndex)
    # 更早期载荷:      models(slug + modelCreatorId)
    if "slug" in head and ("intelligenceIndex" in head or "modelCreatorId" in head):
        return True
    # 2026-12 版载荷: 条目不再带 slug(版本在 release.slug,变体档位在 suffix),
    # 逐项评分收进 scores map。
    rel = head.get("release")
    return (
        isinstance(rel, dict)
        and "slug" in rel
        and ("intelligenceIndex" in head or "scores" in head)
    )


def extract_models_from_page(html: str) -> list[dict[str, Any]]:
    """Return the richest model list embedded in the leaderboard page.

    AA 改版(2026-10)后,表格数据挂在 `initialModels` 上,而模型表里不再带
    `modelCreatorId`。这里同时兼容 old/new 两种载荷,并取最长的那份列表
    (页面里还有 modelsAndReleases 的变体索引等短列表,需要排除)。
    """
    best: list[dict[str, Any]] | None = None
    for obj in _iter_flight_rows(html):
        for node in iter_nested(obj):
            if not isinstance(node, dict):
                continue
            for key in ("initialModels", "models"):
                lst = node.get(key)
                if not _looks_like_model_list(lst):
                    continue
                if best is None or len(lst) > len(best):
                    best = lst
    if best is None:
        raise RuntimeError("Could not locate detailed llm models payload in page HTML")
    return clean_value(best)


def extract_release_index(html: str) -> dict[str, Any]:
    """Build slug -> release metadata (releaseDate / creator slug / logo) index.

    新版表格列表不再逐条带 releaseDate,发布日期只在 `modelsAndReleases` 里:
      releases: [{slug, name, deprecated, releaseDate, creator{slug,name,logo}}]
      models  : [{slug, name, releaseSlug}]   # 变体 slug -> 版本 slug
    """
    releases: dict[str, Any] = {}
    variant_map: dict[str, str] = {}
    for obj in _iter_flight_rows(html):
        for node in iter_nested(obj):
            if not isinstance(node, dict):
                continue
            mr = node.get("modelsAndReleases")
            if not isinstance(mr, dict):
                continue
            for rel in mr.get("releases") or []:
                if isinstance(rel, dict) and rel.get("slug"):
                    releases[rel["slug"]] = rel
            for var in mr.get("models") or []:
                if isinstance(var, dict) and var.get("slug") and var.get("releaseSlug"):
                    variant_map[var["slug"]] = var["releaseSlug"]
    return {"releases": releases, "variants": variant_map}


# AA 2026-12 改版后,逐项评测分从 evaluations 顶层字段挪进 `scores` map,
# 键名改成 benchmark slug(如 'humanitys-last-exam' / 'terminalbench-4-1')。
# 这里把 scores 的键映射回本仓库 evaluations 的字段名;旧版载荷仍是顶层同名字段。
SCORE_FIELD_MAP: list[tuple[str, str]] = [
    ("terminalbenchHard", "terminalbench-hard"),
    ("terminalbenchV21", "terminalbench-2-1"),
    ("terminalBench40", "terminalbench-4-0"),
    ("terminalBench41", "terminalbench-4-1"),
    ("tau2", "tau2-bench"),
    ("tauBanking", "tau3-banking"),
    ("scicode", "scicode"),
    ("lcr", "artificial-analysis-long-context-reasoning"),
    ("omniscienceAccuracy", "omniscience-accuracy"),
    ("omniscienceNonHallucination", "omniscience-non-hallucination"),
    ("ifbench", "ifbench"),
    ("hle", "humanitys-last-exam"),
    ("hleDiamond", "hle-diamond"),
    ("gpqa", "gpqa-diamond"),
    ("critpt", "critpt"),
    ("critptV2Hard", "critpt-v2-hard"),
    ("apexAgents", "apex-agents-aa"),
    ("itbenchSre", "itbench-aa"),
    ("mmmuPro", "mmmu-pro"),
    ("automationbench", "automationbench-aa"),
    ("aaBriefcase", "aa-briefcase"),
    ("gdpPdf", "gdp-pdf"),
    ("frontiercode20", "frontiercode-2-0"),
    ("frontiercode", "frontiercode"),
    ("frontierphysics", "frontierphysics"),
    ("terminalBenchScience", "terminal-bench-science"),
    ("livecodebench", "livecodebench"),
    ("aime2025", "aime-2025"),
    ("mlcr", "mlcr-aa"),
    ("aaAnalystAgent", "aa-analyst-agent"),
    ("harveyLab", "harvey-lab-aa"),
    ("aaCalendarbench", "aa-calendarbench"),
    ("enterpriseOpsGym", "enterprise-ops-gym-aa"),
    ("healthbench", "healthbench"),
    ("healthbenchProfessional", "healthbench-professional"),
    ("mka", "mka"),
    ("aa3d", "aa-3d"),
    ("vials", "vials-aa"),
    ("code2video", "code2video-aa"),
]
# 注意: 新版 gdpval-aa-normalized 与旧 gdpvalNormalized 口径不同(数百~千分量级),
# 不做映射,旧字段只从 legacy 顶层读。


def _pick_eval(model: dict[str, Any], legacy_key: str, score_key: str | None) -> Any:
    """Old payload: field lives on the model; new payload: inside `scores` map."""
    value = model.get(legacy_key)
    if value is None and legacy_key == "terminalbenchV21":
        value = model.get("terminalBench21")  # 更早期版本的大小写变体
    if value is not None:
        return value
    scores = model.get("scores")
    if score_key and isinstance(scores, dict):
        return scores.get(score_key)
    return None


def _suffix_slug(suffix: Any) -> str:
    """'Medium, Default Fallback' -> 'medium'; 'Non-reasoning' -> 'non-reasoning'."""
    if not suffix:
        return ""
    head = str(suffix).split(",")[0].strip().lower()
    return re.sub(r"[^a-z0-9]+", "-", head).strip("-")


def _slug_from_release(model: dict[str, Any]) -> str:
    """2026-12 载荷没有逐条 slug: release.slug + 档位 suffix 拼一个候选 slug。"""
    rel = model.get("release") or {}
    base = rel.get("slug") or ""
    s = _suffix_slug(model.get("suffix"))
    if not s or s == "max":  # 旧版习惯: Max 档不带后缀
        return base
    return f"{base}-{s}"


def _eval_total_tokens(eval_token_counts: Any) -> int | None:
    """Sum input+output tokens across all eval tasks (proxy for eval thoroughness)."""
    if not isinstance(eval_token_counts, dict):
        return None
    total = 0
    for task in eval_token_counts.values():
        if isinstance(task, dict):
            total += (task.get("inputTokens") or 0) + (task.get("outputTokens") or 0)
    return total


def normalize(model: dict[str, Any], release_index: dict[str, Any] | None = None) -> dict[str, Any]:
    """Normalize one AA row into this repo's schema (tolerant of all AA payload shapes)."""
    index = release_index or {}
    releases = index.get("releases") or {}
    variants = index.get("variants") or {}
    slug = model.get("slug") or _slug_from_release(model)
    release = releases.get(slug) or releases.get(variants.get(slug) or "") or {}
    rel_creator = release.get("creator") or {}

    eval_tokens = _eval_total_tokens(model.get("evalTokenCounts"))
    is_estimated = model.get("intelligenceIndexIsEstimated")

    evaluations: dict[str, Any] = {}
    for field, score_key in SCORE_FIELD_MAP:
        evaluations[field] = _pick_eval(model, field, score_key)
    evaluations["intelligenceIndex"] = model.get("intelligenceIndex")
    evaluations["intelligenceIndexIsEstimated"] = is_estimated
    # AA 2026-10 改版后表格载荷不再含 codingIndex / agenticIndex,
    # 保持字段存在(值为 None),前端据此自动隐藏对应列并重新归一综合分。
    evaluations["codingIndex"] = model.get("codingIndex")
    evaluations["agenticIndex"] = model.get("agenticIndex")
    evaluations["omniscience"] = model.get("omniscience")
    # 旧版字段,新版 scores 里的 gdpval-aa-normalized 口径不同,不混用
    evaluations["gdpvalNormalized"] = model.get("gdpvalNormalized")

    # 2026-12 新版性能字段(outputSpeed / timeToFirstToken / timeToFirstAnswerToken),
    # 旧版是 performance 对象(medianOutputTokensPerSecond / ...)。
    if isinstance(model.get("performance"), dict):
        performance = model["performance"]
    else:
        performance = {
            "medianOutputTokensPerSecond": model.get("outputSpeed"),
            "medianTimeToFirstTokenSeconds": model.get("timeToFirstToken"),
            "medianReasoningTimeSeconds": model.get("medianReasoningTimeSeconds"),
            "timeToFirstAnswerTokenSeconds": model.get("timeToFirstAnswerToken"),
        }

    total_params = model.get("totalParameters")
    if total_params is None and isinstance(model.get("parameters"), (int, float)):
        # 2026-12 起只有 `parameters` 一个字段,单位是十亿(B),换成绝对参数量
        total_params = model["parameters"] * 1e9

    return {
        "id": model.get("id") or slug,
        "name": model.get("name"),
        "shortName": model.get("shortName") or model.get("name"),
        "slug": slug,
        "releaseDate": model.get("releaseDate") or release.get("releaseDate"),
        "isReasoning": model.get("isReasoning"),
        "deprecated": model.get("deprecated", False) or release.get("deprecated", False),
        "creator": {
            "name": model.get("modelCreatorName") or rel_creator.get("name"),
            "slug": model.get("modelCreatorSlug") or rel_creator.get("slug"),
            "country": model.get("modelCreatorCountry"),
            "color": model.get("modelCreatorColor"),
            "logo": model.get("modelCreatorLogo") or rel_creator.get("logo"),
        },
        "evaluations": evaluations,
        # evalTokenCounts 在新载荷里也没有了,此时给 None 而不是 0,
        # 让前端区分「没有这项数据」与「评测规模为 0」。
        "evalStats": (
            {"totalTokens": eval_tokens, "isEstimated": is_estimated}
            if eval_tokens is not None
            else None
        ),
        "pricing": {
            "price1mInputTokens": model.get("price1mInputTokens"),
            "price1mOutputTokens": model.get("price1mOutputTokens"),
            "price1mBlended3To1": model.get("price1mBlended0To3To1"),
            "cacheHitPrice": model.get("cacheHitPrice"),
            "cacheWritePrice": model.get("cacheWritePrice"),
        },
        "performance": performance,
        "contextWindowTokens": model.get("contextWindowTokens"),
        "totalParameters": total_params,
        "activeParameters": model.get("activeParameters"),
        "paramClass": model.get("paramClass"),
        "priceClass": model.get("priceClass"),
        "isOpenWeights": model.get("isOpenWeights"),
        "commercialAllowed": model.get("commercialAllowed"),
        "licenseName": model.get("licenseName"),
        "huggingfaceUrl": model.get("huggingfaceUrl"),
        "openrouterApiId": model.get("openrouterApiId"),
        # 2026-12 新载荷的逐项原始分(键为 benchmark slug),原样留存备查
        "scores": model.get("scores"),
    }


def _terminal_score(ev: dict[str, Any]) -> float | None:
    """Terminal-Bench 取最新可用版本: 4.1 -> 4.0 -> 2.1 -> Hard,换回 0-100 口径。"""
    for key in ("terminalBench41", "terminalBench40", "terminalbenchV21", "terminalbenchHard"):
        v = ev.get(key)
        if isinstance(v, (int, float)) and math.isfinite(v):
            return v * 100
    return None


def _composite(model: dict[str, Any]) -> float | None:
    """Same composite formula as the front-end (int 35% / coding 25% / agentic 20% / terminal 20%)."""
    ev = model["evaluations"]
    if ev.get("intelligenceIndex") is None:
        # 没有智能指数的行不参与综合分(否则只有 Terminal 分的行会拿 TB 分冒充综合分)
        return None
    dims = [
        (ev.get("intelligenceIndex"), 0.35),
        (ev.get("codingIndex"), 0.25),
        (ev.get("agenticIndex"), 0.20),
        (_terminal_score(ev), 0.20),
    ]
    s = w = 0.0
    for v, wt in dims:
        if v is not None and isinstance(v, (int, float)) and math.isfinite(v):
            s += v * wt
            w += wt
    return s / w if w > 0 else None


RETENTION_DAYS = 180


def update_stability(models: list[dict[str, Any]], now: str) -> None:
    """Maintain data/stability.json: per-model composite-score volatility + first-seen date.
    Compared against the previous snapshot (data/llms.json) to measure rank stability."""
    stab_path = DATA_DIR / "stability.json"
    stab: dict[str, Any] = {"updated_at": now, "models": {}}
    if stab_path.exists():
        try:
            stab = json.loads(stab_path.read_text(encoding="utf-8"))
        except Exception:
            stab = {"updated_at": now, "models": {}}
    stab["updated_at"] = now  # 每次运行都刷新时间戳
    stab.setdefault("models", {})

    prev: dict[str, dict[str, Any]] = {}
    llms_path = DATA_DIR / "llms.json"
    if llms_path.exists():
        try:
            for m in json.loads(llms_path.read_text(encoding="utf-8"))["models"]:
                prev[m.get("slug")] = m
        except Exception:
            prev = {}

    for m in models:
        slug = m.get("slug")
        if not slug:
            continue
        cur = _composite(m)
        if cur is None:
            continue
        entry = stab["models"].setdefault(slug, {"deltas": [], "first_seen": now, "changes": 0})
        entry["last_seen"] = now
        if slug in prev:
            pc = _composite(prev[slug])
            if pc is not None:
                d = round(abs(cur - pc), 2)
                deltas = list(entry.get("deltas") or [])
                deltas.append(d)
                entry["deltas"] = deltas[-6:]  # keep last 6 snapshots
                if d > 0.5:
                    entry["changes"] = int(entry.get("changes", 0)) + 1
        else:
            # first time this model appears in our snapshots
            if not entry.get("deltas"):
                entry["deltas"] = []
            if not entry.get("first_seen"):
                entry["first_seen"] = now

    # 清理长期不再出现的模型,但保留宽限期:
    # AA 新版表格不再返回 deprecated 模型,若按「不在本轮榜单就删」会一次性抹掉
    # 数百条资历档案;改为 last_seen 超过 RETENTION_DAYS 才清。
    cur_slugs = {m.get("slug") for m in models if m.get("slug")}
    kept: dict[str, Any] = {}
    for slug, entry in stab["models"].items():
        if slug in cur_slugs:
            kept[slug] = entry
            continue
        entry.setdefault("last_seen", entry.get("first_seen") or now)
        try:
            age_days = (datetime.fromisoformat(now) - datetime.fromisoformat(entry["last_seen"])).days
        except Exception:
            age_days = 0
        if age_days <= RETENTION_DAYS:
            kept[slug] = entry
    stab["models"] = kept

    with open(stab_path, "w", encoding="utf-8") as f:
        json.dump(stab, f, ensure_ascii=False)


MIN_EXPECTED_MODELS = 50


def load_prev_snapshot() -> dict[str, dict[str, Any]]:
    """上一份快照按 name 建索引:用于沿用旧 slug(保住 stability 资历档案)和回填 releaseDate。"""
    path = DATA_DIR / "llms.json"
    if not path.exists():
        return {}
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except Exception:
        return {}
    out: dict[str, dict[str, Any]] = {}
    for m in data.get("models") or []:
        if isinstance(m, dict) and m.get("name"):
            out[m["name"]] = m
    return out


def restore_identity(models: list[dict[str, Any]], prev_by_name: dict[str, dict[str, Any]]) -> None:
    """AA 2026-12 载荷不再给逐条 slug / releaseDate,这里从上一份快照续上:

    - 同名模型直接沿用旧 slug,stability 里的 first_seen / deltas 才能接得上;
    - 新模型用 release.slug + suffix 生成的候选 slug(归一化时已算好),撞车再加序号;
    - releaseDate 从上一份快照回填;从未见过的新模型留空。
    """
    used: set[str] = set()
    inherited = 0
    for m in models:
        old = prev_by_name.get(m.get("name") or "")
        if old and old.get("slug"):
            m["slug"] = old["slug"]
            used.add(old["slug"])
            inherited += 1
            if not m.get("releaseDate") and old.get("releaseDate"):
                m["releaseDate"] = old["releaseDate"]

    fresh = deduped = 0
    for m in models:
        old = prev_by_name.get(m.get("name") or "")
        if old and old.get("slug"):
            continue
        base = m.get("slug") or ""
        slug, i = base, 2
        while slug in used:
            slug = f"{base}-{i}"
            i += 1
        m["slug"] = slug
        used.add(slug)
        fresh += 1
        if slug != base:
            deduped += 1
    print(f"[fetch] identity: {inherited} slugs inherited from previous snapshot, "
          f"{fresh} new ({deduped} deduped)")


def main() -> int:
    print(f"[fetch] GET {PAGE_URL}")
    html = http_get(PAGE_URL).decode("utf-8", "ignore")
    print(f"[fetch] page bytes: {len(html)}")
    raw_models = extract_models_from_page(html)
    print(f"[fetch] raw models: {len(raw_models)}")
    if len(raw_models) < MIN_EXPECTED_MODELS:
        # 防呆:载荷结构漂移时宁可整轮失败也不要写坏快照
        raise RuntimeError(
            f"Only {len(raw_models)} models extracted (< {MIN_EXPECTED_MODELS}); refusing to write snapshot"
        )

    release_index = extract_release_index(html)
    print(f"[fetch] release index: {len(release_index['releases'])} releases, "
          f"{len(release_index['variants'])} variants")

    prev_by_name = load_prev_snapshot()
    models = [normalize(m, release_index) for m in raw_models]
    restore_identity(models, prev_by_name)
    now = datetime.now(timezone.utc).isoformat()

    coverage = {
        "releaseDate": sum(1 for m in models if m.get("releaseDate")),
        "intelligenceIndex": sum(1 for m in models if m["evaluations"].get("intelligenceIndex") is not None),
        "codingIndex": sum(1 for m in models if m["evaluations"].get("codingIndex") is not None),
        "agenticIndex": sum(1 for m in models if m["evaluations"].get("agenticIndex") is not None),
        "terminal": sum(1 for m in models if _terminal_score(m["evaluations"]) is not None),
        "scores": sum(1 for m in models if m.get("scores")),
        "evalStats": sum(1 for m in models if (m.get("evalStats") or {}).get("totalTokens")),
    }
    print("[fetch] field coverage: " + ", ".join(f"{k}={v}/{len(models)}" for k, v in coverage.items()))


    DATA_DIR.mkdir(parents=True, exist_ok=True)
    llms_path = DATA_DIR / "llms.json"
    # 先算 stability:它要和上一份 llms.json 对比,必须在覆盖写之前跑
    # (之前在写完之后才调用,读到的永远是刚写入的新值,deltas 恒为 0)
    update_stability(models, now)
    with open(llms_path, "w", encoding="utf-8") as f:
        json.dump(
            {
                "meta": {
                    "source": PAGE_URL,
                    "fetched_at": now,
                    "model_count": len(models),
                    "attribution": "Data provided by Artificial Analysis — https://artificialanalysis.ai/",
                    "payload": "initialModels" if raw_models and "modelCreatorId" not in raw_models[0] else "models",
                    "field_coverage": coverage,
                    "note": (
                        "AA 2026-12 改版: 表格条目不再带 slug / releaseDate (版本在 release.slug + suffix,"
                        "日期从上一份快照回填), 逐项评分挪进 scores map(evaluations 按映射表回填);"
                        "智能指数升至 v5.0.2, 目前仅部分模型有分(无分模型 intelligenceIndex 为 null, 不参与综合排名);"
                        "codingIndex / agenticIndex / evalTokenCounts 自 2026-10 起已不再提供。"
                    ),
                },
                "models": models,
            },
            f,
            ensure_ascii=False,
        )
    with open(DATA_DIR / "latest.json", "w", encoding="utf-8") as f:
        json.dump({"fetched_at": now, "model_count": len(models)}, f, ensure_ascii=False)

    print(f"[fetch] wrote {llms_path} ({llms_path.stat().st_size/1024/1024:.1f} MB) + stability.json")
    return 0


if __name__ == "__main__":
    sys.exit(main())
