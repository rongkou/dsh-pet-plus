# -*- coding: utf-8 -*-
"""
兴趣提取 —— 阶段 2

数据源（记忆为主，配置为辅）：
  1) 对话记忆   ~/.dsh/dsh-chatting-pet/voice/memory/dialogue.json —— 提取聊过的具体实体/话题
  2) 历史刷过的 本目录 state.json 的 history        —— 同主题延伸
  3) 配置兜底   config.json 的 fallbackInterests   —— LLM 不可用时用

流程（两段式，为 CPU 推理耗时做的取舍，详见 README「为什么两段式」）：
  ① 确定性地从记忆里挖出候选实体（书名号标题 / UP 名 / 对话高频词）—— 0 毫秒
  ② 把这 10 来个候选丢给 qwen2.5:7b，让它挑 3-5 个「适合拿去搜 B 站」的
     （prompt 只有一百多 token，实测 2-5 秒；直接把整段对话喂进去要 400+ token，
      实测 10 秒必超时，而且输出会混进「主人」「被窝」这类非实体词）
  ③ LLM 不可用 → 直接取候选前 N 个（规则兜底）

用法:
    python interest.py                # 打印提取到的兴趣词
    python interest.py --json         # 输出 JSON（供 autobrowse.py 调用）
    python interest.py --no-llm       # 强制走规则（验证降级链路）
    python interest.py --debug        # 打印候选与聚焦文本
    python interest.py --warm         # 只做模型预热

安全性：只读 memory.json / state.json，不写任何插件原有文件。
"""

import os
import re
import sys
import json
import time
import subprocess
import urllib.request
import urllib.error

try:
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    sys.stderr.reconfigure(encoding="utf-8", errors="replace")
except Exception:
    pass

HERE = os.path.dirname(os.path.abspath(__file__))

DEFAULT_CONFIG = {
    "ollamaBase": "http://127.0.0.1:11434",
    "ollamaModel": "qwen2.5:7b",
    "llmTimeoutSeconds": 20,
    "fallbackInterests": ["纪录片", "科普", "萌宠"],
    # ⭐ 2026-12-12：L1 记忆分层改造后，记忆迁到 dsh-chatting-pet/voice/memory/dialogue.json。
    #    旧路径 ~/.dsh/dsh-pet/memory.json 早已停写（读它只会挖到 3 天前的残留）。
    "memoryPath": os.path.expanduser("~/.dsh/dsh-chatting-pet/voice/memory/dialogue.json"),
    "memoryRecentMessages": 30,
    "interestCount": 5,
    "interestCandidateCount": 12,
}


# ============================================================
# 配置 / 日志
# ============================================================
def load_config():
    cfg = dict(DEFAULT_CONFIG)
    p = os.path.join(HERE, "config.json")
    try:
        if os.path.exists(p):
            with open(p, encoding="utf-8") as f:
                d = json.load(f)
            if isinstance(d, dict):
                cfg.update(d)
    except Exception as e:
        log("!! 读 config.json 失败（用默认值）: %s" % e)
    return cfg


def log(msg):
    sys.stderr.write("[interest] %s\n" % msg)
    sys.stderr.flush()


# ============================================================
# 记忆读取
# ============================================================
# 宿主会把「记忆注入 + 指令」当成 user 消息写进 memory.json，
# 这些不是用户真的说过的话，原样喂 LLM 会污染提取结果。
TEMPLATE_MARKERS = (
    "【你脑子里的记忆】",
    "【今天在B站刷到的好玩东西】",
    "请从记忆或桌面上",
    "如果桌面上是文档",
)
INSTR_TAIL = ("请从记忆或桌面上", "如果桌面上是文档")


def _strip_tags(s):
    # 完整标签先删；再删掉没闭合的残片（宿主偶尔会截断）
    s = re.sub(r"【[^】]{0,40}】", "\n", s)
    s = s.replace("【", "\n").replace("】", "\n")
    return s


def _cut_instruction(s):
    for m in INSTR_TAIL:
        i = s.find(m)
        if i > 0:
            s = s[:i]
    return s


def _clean_template_block(s):
    """把一条模板消息瘦身成「有价值的那几行」。

    模板结构：
        【你脑子里的记忆】/【刚才和主人聊过】/ 主人：… 你：…
        【今天在B站刷到的好玩东西】/ - 《标题》（UP：…）
        请从记忆或桌面上…（一长串指令，必须丢掉）
    """
    s = _cut_instruction(s)
    s = _strip_tags(s)
    out = []
    for ln in s.split("\n"):
        ln = ln.strip()
        if not ln:
            continue
        # 「主人：… 你：…」压成一行的，把 你： 之后的部分切出来
        if "你：" in ln:
            tail = ln.split("你：", 1)[1].strip()
            if tail:
                out.append(tail)
            continue
        if ln.startswith("主人"):
            continue
        out.append(ln)
    return out


def _find_messages(d):
    """从记忆 JSON 里找出 messages 数组。

    ⭐ 2026-12-12：兼容两种结构
      新（L1 迁移后）：{version, pets:{petId:{messages:[...]}}, index}
      旧（迁移前）：   {main:{main:{messages:[...]}}}

    优先走新结构的 pets 路径，旧结构留作兜底。
    """
    if not isinstance(d, dict):
        return None

    # ① 新结构：pets → 取 main（没有就取第一个 pet）
    pets = d.get("pets")
    if isinstance(pets, dict) and pets:
        pet = pets.get("main")
        if not isinstance(pet, dict):
            # 取第一个 value 是 dict 且含 messages 的
            for v in pets.values():
                if isinstance(v, dict) and isinstance(v.get("messages"), list):
                    pet = v
                    break
        if isinstance(pet, dict) and isinstance(pet.get("messages"), list):
            return pet["messages"]

    # ② 旧结构兜底：逐层单键下钻
    node = d
    for _ in range(4):
        if isinstance(node, dict) and isinstance(node.get("messages"), list):
            return node["messages"]
        if isinstance(node, dict) and len(node) == 1:
            node = list(node.values())[0]
        else:
            break
    return None


def read_memory_lines(cfg):
    """返回 (real_lines, topic_lines, last_user_ts_ms)。

    real_lines  = 用户真的说过的话
    topic_lines = 模板里保留下来的有价值片段（桌宠抛出的话题 + B站清单）
    """
    p = cfg.get("memoryPath") or DEFAULT_CONFIG["memoryPath"]
    n = int(cfg.get("memoryRecentMessages") or 30)
    real, tpl, last_ts = [], [], 0
    try:
        with open(p, encoding="utf-8") as f:
            d = json.load(f)
    except Exception as e:
        log("!! 读 memory.json 失败: %s" % e)
        return real, tpl, 0

    msgs = _find_messages(d)
    if not msgs:
        log("!! memory.json 里没找到 messages 数组")
        return real, tpl, 0

    # ⭐ 2026-12-12：新结构（L1 迁移后）适配。
    #   - role: user/assistant；kind=="whisper" = 桌宠碎碎念，不是用户真说的话，也不是话题素材。
    #   - ts 与新结构一致，都是毫秒时间戳（实测 13 位，如 1797075835542）。
    #   - 新结构没有「模板注入」污染，TEMPLATE_MARKERS 过滤保留做兜底，实际不会命中。
    real, tpl, last_ts = [], [], 0
    users = [m for m in msgs
             if isinstance(m, dict) and m.get("role") == "user" and m.get("ts")]
    for m in users:
        try:
            last_ts = max(last_ts, int(m["ts"]))
        except Exception:
            pass
    # 只取最近 N 条，绝不把 400KB 整份喂 LLM
    for m in users[-n:]:
        c = m.get("content")
        if not isinstance(c, str) or not c.strip():
            continue
        if any(mark in c for mark in TEMPLATE_MARKERS):
            tpl.extend(_clean_template_block(c))
        else:
            real.append(c.strip())
    # 桌宠自己的话常带话题锚点，取最近 20 条。
    # ⚠️ 必须排除 kind=="whisper"：那是「B站视频转录投喂的碎碎念」，
    #    把它当用户说的话喂下游，兴趣词就会变成视频标题 —— 自我污染换个形式回来。
    asst = [m for m in msgs
            if isinstance(m, dict) and m.get("role") == "assistant" and m.get("ts")
            and m.get("kind") != "whisper"]
    for m in asst[-20:]:
        c = m.get("content")
        if isinstance(c, str) and c.strip() and not any(mk in c for mk in TEMPLATE_MARKERS):
            real.append(c.strip())
    return real, tpl, last_ts


def _tag_entities(cfg):
    """从新记忆结构里取「用户消息自带的 tags」，作为高置信候选源。

    ⭐ 2026-12-12：新结构（dialogue.json）由记忆插件在写入时给每条消息打了
    tags（LLM 抽取的实体/话题，如「杭州天气」「量子纠缠」「墨脱水电站」）。
    旧的候选通道只认模板片段里的《标题》，新结构根本不会有 → 候选恒空。

    防幻觉：只收「tag 是这条消息 content 的子串」的（tag 确实出现在原话里），
    且只收 role=="user"、kind!="whisper"（碎碎念不是用户说的话）。
    返回 [(词, 出现次数)]，按次数降序。
    """
    p = cfg.get("memoryPath") or DEFAULT_CONFIG["memoryPath"]
    try:
        with open(p, encoding="utf-8") as f:
            d = json.load(f)
    except Exception:
        return []
    msgs = _find_messages(d) or []
    cnt = {}
    for m in msgs:
        if not isinstance(m, dict):
            continue
        if m.get("role") != "user" or m.get("kind") == "whisper":
            continue
        cont = m.get("content")
        if not isinstance(cont, str):
            continue
        for t in (m.get("tags") or []):
            if not isinstance(t, str) or len(t.strip()) < 2:
                continue
            t = t.strip()
            if t in cont:                     # ← 必须是原话子串，挡住 LLM 凭空贴的标签
                cnt[t] = cnt.get(t, 0) + 1
    return sorted(cnt.items(), key=lambda kv: (-kv[1], -len(kv[0])))


# ============================================================
# 候选实体挖掘（纯规则，0 延迟）
# ============================================================
NORM_RE = re.compile(r"[^\u4e00-\u9fffA-Za-z0-9]")
BAD_CHARS = re.compile(r"[《》（）()\[\]【】\"'`*\d\s「」]")

# 功能字：候选词里含这些字，几乎一定不是实体
FUNC_CHARS = set("从到在的了和与及把被就都是我你他她它们这那有没不很还又再着过很之其")

# 没信息量的高频词（降权/剔除）
STOP_WORDS = set("""
主人 对话 聊天 记忆 桌面 东西 事情 话题 内容 视频 想法 感觉 心情 问题 生活 时候
今天 现在 什么 这个 那个 好看 好玩 偷偷 半天 已经 真的 睡着 躺平 动静 趴着 守着
一起 时候 说好 提前 位置 分我 瞅瞅 呼噜 睡相 一脸 主动 开口 如果 别嫌 偷懒
""".split())

GENERIC = STOP_WORDS | set("""
可爱 开心 难过 生气 害怕 惊讶 厌恶 关心 中性 历史视频 等等 之类 这些 那个 这个
""".split())


def _norm(ln):
    ln = re.sub(r"^(主人|你)[：:]", "", ln.strip())
    return NORM_RE.sub("", ln)


def _sources_from_lines(lines):
    """从《标题》（UP：xxx）里抽出可用的原始字符串，返回去重后的 [(kind, text)]。

    模板消息在 memory.json 里会被重复 hundreds 次，必须先按原文去重，
    否则频次统计完全失真。
    """
    seen = set()
    out = []
    for ln in lines:
        for m in re.findall(r"《([^》]{2,60})》", ln):
            k = ("title", m.strip())
            if k not in seen:
                seen.add(k)
                out.append(k)
        for m in re.findall(r"UP[：:]([^；;）)]{2,12})", ln):
            k = ("up", m.strip())
            if k not in seen:
                seen.add(k)
                out.append(k)
        if ln.startswith("历史视频："):
            k = ("title", ln[len("历史视频："):].strip())
            if k not in seen:
                seen.add(k)
                out.append(k)
    return out


def _is_title_line(ln):
    s = ln.strip()
    return s.startswith("- 《") or s.startswith("历史视频：") or s.startswith("《")


TITLE_SPLIT_RE = re.compile(r"[，,。！!？?丨|｜：:；;、\s（）()\[\]【】]")


def _tidy_title(s):
    """标题太长就按自然断点截断，绝不在词中间切（「从广东到江」这种）。

    优先取第一个长度合适的语义段；都不合适就退到整串前 12 字。
    """
    s = BAD_CHARS.sub("", s or "")
    if not s:
        return ""
    if len(s) <= 12:
        return s
    segs = [x for x in TITLE_SPLIT_RE.split(s) if x]
    for seg in segs:
        if 4 <= len(seg) <= 12:
            return seg
    for seg in segs:
        if 2 <= len(seg) <= 14:
            return seg
    return s[:12]


# ⭐ 语气词/口头禅：单独成词时一律不是实体
_UTTER = set("""
行吧 好吧 算了 得了 可以 不错 挺好 对啊 是啊 是的 没有 就是 真的 哈哈 呵呵 嘿嘿
卷 离谱 绝了 牛 菜 服了 头大 破防 绷住 离谱 直接 无语 唉 哎 嗯 哦 啊 呀 呃 唔 诶
""".split())

# ⭐ 句子化特征：出现这些几乎一定是完整句子/标题碎片，不是兴趣实体
_SENT_HINTS = ("的", "了", "这", "那", "我", "你", "他", "她", "是", "在", "把", "被", "就", "都")


def is_entity_like(w):
    """判断一个候选词是否像「可拿去搜索的兴趣实体」。

    ⭐ 2026-12-12 新增：实测候选里混进大量「行吧」「卷！接着卷！」
    「终于在梦里找到了厕所...」「酒鬼女神的酒诡主题曲DE」这类垃圾，
    它们让粗筛 LLM 的 prompt 变成无意义任务，导致 25 秒超时。

    判据：
      ① 长度 2-10（超过 10 字基本是句子/标题碎片）
      ② 不含省略号/感叹号/疑问号（那是句子）
      ③ 不含「的/了/这/那/我/你/他/她/是/在」等功能字（实体词很少含这些）
      ④ 不在语气词表里
      ⑤ 不是纯符号
    """
    if not w or not isinstance(w, str):
        return False
    s = w.strip()
    if len(s) < 2 or len(s) > 10:
        return False
    if any(ch in s for ch in "…！？!?。，、；："):
        return False
    if s in _UTTER or s in GENERIC:
        return False
    # 含 ≥2 个句子化功能字 → 大概率是句子
    hit = sum(1 for ch in s if ch in _SENT_HINTS)
    if hit >= 2:
        return False
    # 纯符号/纯数字
    if not re.search(r"[\u4e00-\u9fa5A-Za-z]", s):
        return False
    return True


def collect_candidates(cfg, debug=False):
    """挖候选实体。返回 [(词, 分数)]，越靠前越具体。

    三层，从「最确定」到「最推断」：
      A. 《标题》本身 —— 桌宠刷到过/聊到的视频，标题就是话题
      B. UP 主名字   —— 同样是可搜实体
      C. 标题里的 2-4 字关键词，且必须在对话正文里真出现过
         （对话正文 = 去掉标题清单行之后的内容，避免标题自己给自己刷频次）

    坑记录：
      * 不给标题做无脑 n-gram —— 否则「全南罐车调查过程」会碎成
        「南罐车调查」「节见」「见U」这种垃圾词
      * 被更长词包含的短词一律剔除
      * 模板消息在 memory.json 里重复几百遍 → 先按原文去重再统计
      * 截断标题必须按标点断，否则会出现「从广东到江」这种半截词
    """
    real, tpl, _ = read_memory_lines(cfg)
    # ⚠️ 2026-12-12：history 仍读取，但不再作为候选来源（见下方说明）。
    #    保留变量是给「同主题延伸」等非候选用途，绝不参与 _sources_from_lines。
    hist = []
    try:
        with open(os.path.join(HERE, "state.json"), encoding="utf-8") as f:
            st = json.load(f)
        for h in (st.get("history") or [])[-6:]:
            t = (h.get("title") or "").strip()
            if t:
                hist.append("历史视频：" + t[:70])
    except Exception:
        pass

    # ⚠️ 2026-12-12：不再把 state.json 的 history 当作候选来源。
    #    原因：history 存的是「本轮刷到的视频标题」，用它挖兴趣 = 自己喂自己，
    #    会让候选越来越像「上一轮的视频标题碎片」（实测出现「酒鬼女神的酒诡主题曲DE」这类垃圾）。
    #    history 仍保留给「同主题延伸」用（如果需要），但不参与 _sources_from_lines。
    srcs = _sources_from_lines(tpl)          # ← 只从模板片段挖，不含 hist
    talk_lines = [ln for ln in real + tpl if not _is_title_line(ln)]
    talk = NORM_RE.sub("", "\n".join(talk_lines))

    scored = {}
    order = 0

    # ---- A/B. 标题 + UP 名 ----
    for kind, s in srcs:
        order += 1
        if kind == "up":
            s_clean = BAD_CHARS.sub("", s)
            if 2 <= len(s_clean) <= 12 and not any(c in FUNC_CHARS for c in s_clean):
                scored.setdefault(s_clean, 40.0 - order * 0.01)
            continue
        t = _tidy_title(s)
        if 2 <= len(t) <= 14 and t not in GENERIC:
            scored.setdefault(t, 40.0 - order * 0.01)

    # ---- C. 标题里的对话关键词 ----
    for kind, s in srcs:
        if kind != "title":
            continue
        s_clean = BAD_CHARS.sub("", s)
        for n in (4, 3, 2):
            for i in range(len(s_clean) - n + 1):
                g = s_clean[i:i + n]
                if g in GENERIC or g in scored or any(c in FUNC_CHARS for c in g):
                    continue
                c = talk.count(g)
                if c >= 2:
                    scored[g] = 20.0 + c * (1.0 + 2.0 * (n - 2))

    # ---- C2. 新记忆结构的 tags（高置信实体源）----
    # ⭐ 2026-12-12：新结构没有《标题》模板片段，A/B/C 全空 → 必须走 tags。
    #    分数压到 18~ 区间（低于标题 40），让「真标题」优先；tag 已过 is_entity_like。
    order = 0
    for t, freq in _tag_entities(cfg):
        order += 1
        if not is_entity_like(t):
            continue
        scored.setdefault(t, 18.0 + freq * 2.0 - order * 0.01)

    # ⭐ 过滤掉不像实体的候选（语气词/完整句子/长标题碎片）
    #    scored 是 dict，用 dict 推导保留原键序；排序在后面 D/E 步照旧进行。
    before_n = len(scored)
    scored = {k: v for k, v in scored.items() if is_entity_like(k)}
    if debug:
        log("   实体过滤：%d → %d" % (before_n, len(scored)))

    if not scored:
        return []

    # ---- D. 剔除被更长词包含的短词 ----
    items = list(scored.items())
    keep = []
    for g, sc in items:
        if len(g) < 2 or len(g) > 14:
            continue
        if any(g != o and g in o for o, _ in items):
            continue
        keep.append((g, sc))

    # ---- E. 排序：分数降序；同分长的优先 ----
    keep.sort(key=lambda kv: (-kv[1], -len(kv[0])))
    keep = keep[:int(cfg.get("interestCandidateCount") or 12)]

    if debug:
        log("---- 候选 %d 个 ----" % len(keep))
        for g, sc in keep:
            log("   %-16s %.1f" % (g, sc))
    return keep


# ============================================================
# Ollama
# ============================================================
def ollama_loaded(cfg):
    """查 /api/ps 看模型是否已驻留。

    实测（本机纯 CPU）：qwen2.5:7b 冷启动 42s，远超 10s 预算；
    而且 10s 超时掐断连接会让 Ollama 直接放弃这次加载
    （日志：client connection closed before llama_server finished loading）。
    所以先探测：没驻留 → 本轮规则兜底 + 后台预热，下轮就能用。
    """
    base = (cfg.get("ollamaBase") or DEFAULT_CONFIG["ollamaBase"]).rstrip("/")
    try:
        raw = urllib.request.urlopen(base + "/api/ps", timeout=3).read().decode("utf-8", "replace")
        d = json.loads(raw)
        want = (cfg.get("ollamaModel") or DEFAULT_CONFIG["ollamaModel"]).split(":")[0]
        for m in (d.get("models") or []):
            if str(m.get("name", "")).split(":")[0] == want:
                return True
        return False
    except Exception:
        return None      # 探测失败 → 交给真实调用去判定


def warm_background(cfg):
    """后台（脱离父进程）发起一次极小的 generate，把模型加载进内存。不等待、不读输出。"""
    base = (cfg.get("ollamaBase") or DEFAULT_CONFIG["ollamaBase"]).rstrip("/")
    script = (
        "import json,urllib.request\n"
        "b=json.dumps({'model':%r,'prompt':'hi','stream':False,'keep_alive':'30m',"
        "'options':{'temperature':0.1,'num_predict':2,'num_ctx':4096}}).encode()\n"
        "r=urllib.request.Request(%r,data=b,headers={'Content-Type':'application/json'})\n"
        "urllib.request.urlopen(r,timeout=180).read()\n"
    ) % (cfg.get("ollamaModel") or DEFAULT_CONFIG["ollamaModel"], base + "/api/generate")
    flags = 0
    if os.name == "nt":
        flags = 0x00000008 | 0x08000000      # DETACHED_PROCESS | CREATE_NO_WINDOW
    try:
        subprocess.Popen([sys.executable, "-c", script],
                         stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                         creationflags=flags, close_fds=True)
        return True
    except Exception as e:
        log("!! 后台预热失败: %s" % e)
        return False


def ollama_generate(prompt, cfg, num_predict=24):
    """⚠️ 2026-12-12 改造：名字保留（兼容调用方），实际改走插件 /chat?plain=1。
    返回 (text|None, 耗时秒, 错误原因|None) —— 与原签名一致。

    弃用 Ollama 的原因：本机 Ollama 常未启动（WinError 10061），
    而插件有现成 LLM（走 DSH 当前模型），且 plain=1 能跳过人格。
    """
    t0 = time.time()
    try:
        port = _discover_plugin_port(cfg)
        if not port:
            return None, time.time() - t0, "插件端口探测失败"
        url = ("http://127.0.0.1:%d/dsh-pet-7340/chat?pet=main&surface=web&nostore=1&plain=1"
               % port)
        body = json.dumps({"text": prompt}, ensure_ascii=False).encode("utf-8")
        req = urllib.request.Request(url, data=body,
                                     headers={"Content-Type": "application/json"})
        timeout = float(cfg.get("llmTimeoutSeconds") or 15)
        raw = urllib.request.urlopen(req, timeout=timeout).read().decode("utf-8", "replace")
        d = json.loads(raw)
        if not isinstance(d, dict) or not d.get("ok"):
            return None, time.time() - t0, "插件 /chat 未成功: %s" % str(d)[:80]
        return (str(d.get("text") or "")).strip(), time.time() - t0, None
    except Exception as e:
        return None, time.time() - t0, "%s: %s" % (type(e).__name__, str(e)[:60])


def _discover_plugin_port(cfg=None):
    """探测插件端口：环境变量 → 父进程链监听端口 → 扫全部 LISTENING 端口验指纹。
    返回 int 端口或 None。"""
    import subprocess as _sp
    cands = []
    # ① 环境变量
    for k in ("DSH_PLUGIN_PORT", "DSH_WEB_URL"):
        v = os.environ.get(k) or ""
        if v:
            m = re.search(r":(\d{2,5})", v) if ":" in v else re.match(r"^(\d{2,5})$", v)
            if m:
                cands.append(int(m.group(1)))
    # ② 配置显式
    try:
        ex = int((cfg or {}).get("pluginPort") or 0)
        if ex > 0:
            cands.append(ex)
    except Exception:
        pass
    # ③ 扫全部 LISTENING 端口（兜底）
    try:
        r = _sp.run(["netstat", "-ano", "-p", "TCP"], capture_output=True, timeout=8)
        txt = (r.stdout or b"").decode("utf-8", "replace")
        skip = {80, 135, 139, 443, 445, 902, 912, 5938, 11434}
        for line in txt.splitlines():
            if "LISTENING" not in line:
                continue
            parts = line.split()
            if len(parts) < 2 or ":" not in parts[1]:
                continue
            try:
                p = int(parts[1].rsplit(":", 1)[1])
            except Exception:
                continue
            if p >= 1000 and p not in skip and p not in cands:
                cands.append(p)
    except Exception:
        pass
    # 逐个验指纹（GET /dsh-pet-7340/state 返回 2xx 且含 pets）
    for p in cands:
        try:
            u = "http://127.0.0.1:%d/dsh-pet-7340/state" % p
            raw = urllib.request.urlopen(u, timeout=3).read()
            d = json.loads(raw.decode("utf-8", "replace"))
            if isinstance(d, dict) and ("pets" in d or "ok" in d):
                return p
        except Exception:
            continue
    return None


# ============================================================
# 解析
# ============================================================
PICK_PROMPT_TMPL = (
    "下面是从记忆里挖出来的候选词，请挑出 3-5 个\"适合拿去 B 站搜索\"的具体话题或实体。\n"
    "要求：不要泛词，不要整句。只输出词，用中文逗号分隔，不要编号、不要解释。\n\n"
    "候选：%s\n\n"
    "答案："
)

SPLIT_RE = re.compile(r"[,，、;；/\n|]+")


def parse_interests(raw, limit=5, allow=None):
    """解析 LLM 输出；剔除句子式长串、泛词、以及不在候选里的幻觉词。

    allow 模式下做模糊匹配：LLM 偶尔会把「全南罐车调查过程」抄成
    「全南罐车调查过」，只要候选里有一条以它为前缀/包含它，就算命中。
    """
    if not raw:
        return []
    out = []
    for p in SPLIT_RE.split(raw.replace("\r", "\n")):
        w = BAD_CHARS.sub("", p).strip()
        w = re.sub(r"^[0-9一二三四五六七八九十]+[.、)）]?", "", w).strip()
        w = re.sub(r"^(等|比如|例如|建议|搜索|推荐)", "", w).strip()
        w = re.sub(r"(等|等等|之类|这些|吧|呢|呀)$", "", w).strip()
        if not w or len(w) < 2 or len(w) > 14:
            continue
        if w in GENERIC:
            continue
        if len(w) > 5 and re.search(r"[的了吗吧呀呢哦啊～~]", w):
            continue
        if allow is not None:
            hit = None
            for cand in allow:
                if w == cand:
                    hit = cand
                    break
            if hit is None:
                for cand in allow:
                    if w in cand or cand in w:
                        hit = cand
                        break
            if hit is None:
                continue
            w = hit
        if w in out:
            continue
        out.append(w)
        if len(out) >= limit:
            break
    return out


# ============================================================
# 对外入口
# ============================================================
def extract_interests(use_llm=True, debug=False):
    """返回 {interests, source, elapsedSec, candidates, llmRaw, error}"""
    cfg = load_config()
    limit = int(cfg.get("interestCount") or 5)
    t_all = time.time()

    cands = collect_candidates(cfg, debug=debug)
    words = [w for w, _ in cands]
    base = {"candidates": words, "llmRaw": None}

    if not words:
        return dict(base, interests=list(cfg.get("fallbackInterests") or [])[:limit],
                    source="config", elapsedSec=round(time.time() - t_all, 2),
                    error="记忆里挖不到实体")

    if not use_llm:
        return dict(base, interests=words[:limit], source="rule",
                    elapsedSec=round(time.time() - t_all, 2),
                    error="已指定 --no-llm")

    # ⭐ 2026-12-12：弃用 Ollama 探测，直接调插件 /chat?plain=1（见 ollama_generate）

    prompt = PICK_PROMPT_TMPL % "、".join(words)
    raw, el, err = ollama_generate(prompt, cfg, num_predict=24)
    if raw:
        picked = parse_interests(raw, limit, allow=set(words))
        if len(picked) >= 3:
            return dict(base, interests=picked, source="llm",
                        elapsedSec=round(time.time() - t_all, 2),
                        llmRaw=raw, error=None)
        err = "LLM 可用词不足(%d个): %r" % (len(picked), raw[:60])

    return dict(base, interests=words[:limit], source="rule",
                elapsedSec=round(time.time() - t_all, 2),
                llmRaw=raw if 'raw' in dir() else None, error=err)


def main():
    if "--warm" in sys.argv:
        cfg = load_config()
        log("预热：后台拉起 %s ..." % cfg.get("ollamaModel"))
        warm_background(cfg)
        print("已发起后台预热（不等待）。约 40s 后模型常驻，之后调用可进 10s 预算。")
        return 0

    use_llm = "--no-llm" not in sys.argv
    debug = "--debug" in sys.argv
    r = extract_interests(use_llm=use_llm, debug=debug)
    if "--json" in sys.argv:
        print(json.dumps(r, ensure_ascii=False))
        return 0
    print("兴趣 %d 个（来源 %s，总耗时 %.2fs）" % (
        len(r["interests"]), r["source"], r["elapsedSec"]))
    for i, w in enumerate(r["interests"], 1):
        print("  %d. %s" % (i, w))
    print("候选池: %s" % "、".join(r["candidates"]))
    if r["llmRaw"]:
        print("LLM 原始回答: %r" % r["llmRaw"])
    if r["error"]:
        print("降级原因: %s" % r["error"])
    return 0


if __name__ == "__main__":
    sys.exit(main())
