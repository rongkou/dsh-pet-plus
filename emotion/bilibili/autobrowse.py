# -*- coding: utf-8 -*-
"""
B站自主浏览 —— 阶段 1+2+4（无 LLM、无规则判断）

阶段 1：搜索 → 打开 → 录音 → 转录
阶段 2：从记忆提取兴趣（interest.py，纯代码挖掘）
阶段 3（已删除）：不再判断「有趣/无聊」。转录文字直接写进
        ~/.dsh/dsh-chatting-pet/voice/bili-picks.json 的 desc 字段，
        由插件侧（voice-module.js 的碎碎念 prompt）自己去判断要不要用。
阶段 4：空闲触发（trigger.py）+ 看完视频后调 /emotion/observe 更新情绪

放置位置：dsh-chatting-pet/emotion/bilibili/autobrowse.py
安全性：不修改插件任何原有文件；删除 bilibili/ 目录即完全回滚。

用法:
    python autobrowse.py              # 正常运行
    python autobrowse.py --dry-run    # 只搜索+打印候选，不开浏览器不录音
    python autobrowse.py --reset      # 重置当天状态
    python autobrowse.py --no-emotion # 不做情绪回写
    python autobrowse.py --no-picks   # 不写 bili-picks.json（调试用）
    python autobrowse.py --force      # 跳过锁与额度检查（调试用）
"""

import os
import sys
import json
import time
import wave
import re
import subprocess
import traceback
import datetime
import urllib.request
import urllib.error
import urllib.parse
import threading
import hashlib

# ---- 强制 UTF-8 输出，避免 Windows 控制台乱码 ----
try:
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    sys.stderr.reconfigure(encoding="utf-8", errors="replace")
except Exception:
    pass

HERE = os.path.dirname(os.path.abspath(__file__))
if HERE not in sys.path:
    sys.path.insert(0, HERE)

# ============================================================
# CONFIG
# ============================================================
CONFIG = {
    # ---- 额度 ----
    "dailyMinutesBudget": 60,        # 每天总时长上限（分钟）
    "perVideoJudgeSeconds": 20,      # 每个视频判断用多少秒
    "maxVideosPerRun": 20,           # 单次最多尝试几个
    "maxRunsPerDay": 3,              # 每天最多运行几次

    # ---- 音量 / 录音 ----
    "processVolume": 0.08,           # 调试时的音量（0.05-0.10 甜区，绝对不能 0）
    "minAudioPeak": 0.005,           # 低于此值跳过这个视频
    "loadWaitSeconds": 12,           # 打开页面后等多久

    # ---- 判定 ----
    "minTranscriptChars": 8,         # 转录字数下限（只用于「太短就跳过」这种硬门槛）
    "maxConsecutiveNoContent": 3,    # 连续 N 个视频没拿到可用转录就停

    # ---- 阶段 4 ----
    "emotionApiBase": "http://127.0.0.1:7788",
    "idleMinutesBeforeRun": 30,
    "randomDelayMaxMinutes": 20,     # 空闲达标后再随机等 0~N 分钟才真跑
    "checkIntervalMinutes": 5,
    "fallbackInterests": ["纪录片", "科普", "萌宠"],

    # ---- 写 bili-picks.json（阶段 3 的替代：把转录交给插件）----
    "writePicksFile": True,          # 是否写；调试时可关
    "transcriptMaxChars": 200,       # 写进 desc 的转录最大字数
    "descMaxChars": 400,             # desc 整体最大字数（原简介 + 转录）

    # ---- 转录分批投喂（临时接管 bili-picks.json，喂完立刻还原）----
    "feedEnabled": True,             # 总开关：true 时走「分批投喂」，不写原简介
    "feedBatchMaxChars": 1200,       # 每批 desc 最大字数（不截断转录，是切分）
    "feedBatchMaxItems": 3,          # 每批 picks 条数上限（插件只读前 3 条）
    "whisperTimeoutSeconds": 30,     # POST /whisper 超时
    "pluginPort": 0,                 # 0=自动探测；非 0 时优先试这个端口

    # ---- 路径 ----
    "credPath": r"D:\DP\插件\情绪模块\_audio_test\bili_cred.json",
    # ⭐ 插件侧（voice-module.js）读写的 B站登录态文件；浏览器 CDP 注入 cookie 也从这里读
    "credentialPath": os.path.expanduser("~/.dsh/dsh-chatting-pet/voice/bili-credential.json"),
    "emotionStatePath": os.path.join(os.path.dirname(HERE), "data", "emotion.json"),
    "statePath": os.path.join(HERE, "state.json"),
    "logPath": os.path.join(HERE, "autobrowse.log"),
    "audioDebugPath": os.path.join(HERE, "last_audio.wav"),
    "lockPath": os.path.join(HERE, "run.lock"),
    "configPath": os.path.join(HERE, "config.json"),
    "memoryPath": os.path.expanduser("~/.dsh/dsh-pet/memory.json"),
    # 插件侧读的那个文件（碎碎念 prompt 的来源）
    "biliPicksPath": os.path.expanduser("~/.dsh/dsh-chatting-pet/voice/bili-picks.json"),
    # 独立 Chrome profile：不会污染用户自己的浏览器，也不会误关用户的窗口
    "chromeProfileDir": os.path.join(HERE, "_chromeprofile"),

    # ---- 浏览器 ----
    "chromeCandidates": [
        r"C:\Program Files\Google\Chrome\Application\chrome.exe",
        r"C:\Program Files (x86)\Google\Chrome\Application\chrome.exe",
        os.path.expandvars(r"%LOCALAPPDATA%\Google\Chrome\Application\chrome.exe"),
        r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe",
        r"C:\Program Files\Microsoft\Edge\Application\msedge.exe",
    ],
    "sampleRate": 16000,

    # ---- 搜索退避（实测不加预热直接请求会 412 request was banned）----
    "searchWarmup": True,
    "searchRetry": 3,
}


def load_config_file():
    """把 config.json 合并进 CONFIG（config.json 优先，但路径类不允许被覆盖）"""
    p = CONFIG["configPath"]
    PROTECTED = ("statePath", "logPath", "audioDebugPath", "lockPath",
                 "configPath", "chromeProfileDir", "emotionStatePath", "memoryPath",
                 "credPath", "credentialPath", "biliPicksPath")
    try:
        if not os.path.exists(p):
            return
        with open(p, encoding="utf-8") as f:
            d = json.load(f)
        if not isinstance(d, dict):
            return
        for k, v in d.items():
            if k in PROTECTED:
                continue
            CONFIG[k] = v
    except Exception as e:
        # 配置坏了不能影响运行，用内置默认值继续
        try:
            sys.stderr.write("[config] 读 config.json 失败，用默认值: %s\n" % e)
        except Exception:
            pass


load_config_file()

# 情绪 → 搜索词（阶段 1 的规则；阶段 2 起兴趣词优先，它做补充）
EMOTION_KEYWORDS = {
    "开心": ["搞笑", "萌宠", "轻松"],
    "难过": ["治愈", "温暖", "励志"],
    "好奇": ["科普", "纪录片", "知识"],
    "惊讶": ["科普", "纪录片", "知识"],
    "生气": ["解压", "搞笑"],
    "厌恶": ["解压", "轻松"],
    "害怕": ["治愈", "轻松"],
    "关心": ["科普", "记录"],
    "中性": ["热门", "推荐"],
}


# ============================================================
# 日志
# ============================================================
def log(msg):
    line = "[%s] %s" % (datetime.datetime.now().strftime("%H:%M:%S"), msg)
    print(line, flush=True)
    try:
        with open(CONFIG["logPath"], "a", encoding="utf-8") as f:
            f.write("[%s] %s\n" % (datetime.datetime.now().isoformat(timespec="seconds"), msg))
    except Exception:
        pass


# ============================================================
# 状态
# ============================================================
def today_str():
    return datetime.date.today().isoformat()


def default_state():
    return {"date": today_str(), "usedMinutes": 0, "runs": 0,
            "seenBvids": [], "history": []}


def load_state():
    st = default_state()
    try:
        if os.path.exists(CONFIG["statePath"]):
            with open(CONFIG["statePath"], encoding="utf-8") as f:
                loaded = json.load(f)
            if isinstance(loaded, dict):
                st.update({k: loaded.get(k, st[k]) for k in st})
    except Exception as e:
        log("!! 读取 state.json 失败，使用默认状态: %s" % e)
    if st.get("date") != today_str():
        log(">> 跨天，重置当日额度（旧日期 %s）" % st.get("date"))
        st = default_state()
    for k in ("seenBvids", "history"):
        if not isinstance(st.get(k), list):
            st[k] = []
    return st


def save_state(st):
    tmp = CONFIG["statePath"] + ".tmp"
    try:
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(st, f, ensure_ascii=False, indent=1)
        os.replace(tmp, CONFIG["statePath"])
        return True
    except Exception as e:
        log("!! 写 state.json 失败: %s" % e)
        return False


# ============================================================
# 情绪：读 + 回写（阶段 4）
# ============================================================
def read_emotion():
    """返回 (情绪名, 原始dict)。缺失或异常 → 中性"""
    try:
        p = CONFIG["emotionStatePath"]
        if not os.path.exists(p):
            log("   情绪文件不存在，使用「中性」")
            return "中性", None
        with open(p, encoding="utf-8") as f:
            d = json.load(f)
        cur = (d.get("current") or "").strip() or "中性"
        if cur not in EMOTION_KEYWORDS:
            cur = "中性"
        return cur, d
    except Exception as e:
        log("   读情绪失败(%s)，使用「中性」" % e)
        return "中性", None


def _http_json(url, payload=None, timeout=8):
    """极简 HTTP JSON 客户端。失败返回 None（永不抛）"""
    try:
        if payload is None:
            raw = urllib.request.urlopen(url, timeout=timeout).read()
        else:
            req = urllib.request.Request(
                url, data=json.dumps(payload, ensure_ascii=False).encode("utf-8"),
                headers={"Content-Type": "application/json"}, method="POST")
            raw = urllib.request.urlopen(req, timeout=timeout).read()
        return json.loads(raw.decode("utf-8", "replace"))
    except Exception as e:
        log("   (HTTP 失败 %s: %s)" % (url.rsplit("/", 1)[-1], str(e)[:60]))
        return None


def emotion_state():
    """读情绪模块的实时状态；模块不可用 → None"""
    return _http_json((CONFIG["emotionApiBase"] or "").rstrip("/") + "/emotion/state",
                      timeout=4)


def update_emotion_from_text(text):
    """看完视频后：把转录文字交给情绪模块，让它自己识别 + 改状态 + 播动画。

    ⭐ 注意这是 /emotion/observe（按内容更新自身状态），
    不是 /emotion/classify（只识别不改变），也不是直接设成某个情绪。

    返回 dict: {"ok":bool, "before":str, "after":str, "videoEmotion":str, ...}
    """
    result = {"ok": False, "before": None, "after": None,
              "videoEmotion": None, "score": None, "anim": None, "reason": None}
    if not text or not text.strip():
        result["reason"] = "转录为空，跳过情绪回写"
        return result
    base = (CONFIG["emotionApiBase"] or "").rstrip("/")
    if not base:
        result["reason"] = "未配置 emotionApiBase"
        return result

    before = emotion_state()
    if before is None:
        result["reason"] = "情绪模块不可用（跳过情绪回写）"
        return result
    result["before"] = before.get("current")

    r = _http_json(base + "/emotion/observe", {"text": text[:2000]}, timeout=12)
    if not r:
        result["reason"] = "/emotion/observe 调用失败"
        return result

    result["ok"] = bool(r.get("ok"))
    result["videoEmotion"] = r.get("emotion")
    result["score"] = r.get("score")
    anim = r.get("anim") or {}
    result["anim"] = anim.get("anim") if isinstance(anim, dict) else None

    after = (r.get("state") or {}) if isinstance(r.get("state"), dict) else emotion_state()
    if isinstance(after, dict):
        result["after"] = after.get("current")
    if not result["ok"]:
        result["reason"] = r.get("error") or "observe 返回 ok=false"
    return result


# ============================================================
# 中断检测（用户回来了就停）
# ============================================================
# 宿主会周期性把「记忆注入 + 指令」当成 user 消息写进 memory.json，
# 这种消息不是用户真的在说话。只认「非模板的 user 消息」才叫用户回来了，
# 否则桌宠自己每 1-2 分钟写一条模板，就会把自己打断。
TEMPLATE_MARKERS = ("【你脑子里的记忆】", "【今天在B站刷到的好玩东西】",
                    "请从记忆或桌面上", "如果桌面上是文档")


def latest_real_user_ts_ms():
    """memory.json 里最后一条「用户真的说的话」的时间戳（毫秒）。读不到 → 0"""
    p = CONFIG["memoryPath"]
    try:
        with open(p, encoding="utf-8") as f:
            d = json.load(f)
    except Exception:
        return 0
    node = d
    for _ in range(4):
        if isinstance(node, dict) and isinstance(node.get("messages"), list):
            break
        if isinstance(node, dict) and len(node) == 1:
            node = list(node.values())[0]
        else:
            return 0
    msgs = node.get("messages") if isinstance(node, dict) else None
    if not isinstance(msgs, list):
        return 0
    best = 0
    for m in msgs[-60:]:
        if not isinstance(m, dict) or m.get("role") != "user":
            continue
        c = m.get("content")
        if not isinstance(c, str):
            continue
        if any(mark in c for mark in TEMPLATE_MARKERS):
            continue
        try:
            best = max(best, int(m.get("ts") or 0))
        except Exception:
            pass
    return best


class Interrupt:
    """用户回来了 / 外部要求停 → 立刻中止本次浏览。

    判定「用户回来了」：memory.json 里出现了比开工时更新的、非模板的 user 消息。
    桌宠自己的模板注入消息不算（否则每个循环都会误判成用户回来了）。
    """

    def __init__(self):
        self.baseline = latest_real_user_ts_ms()
        self.stop_file = os.path.join(HERE, "STOP")
        self.reason = None

    def should_stop(self):
        if self.reason:
            return True
        if os.path.exists(self.stop_file):
            self.reason = "检测到 STOP 文件"
            return True
        now_ts = latest_real_user_ts_ms()
        if now_ts and now_ts > self.baseline:
            self.reason = "用户发来新消息（memory.json 更新）"
            return True
        return False

    def note(self, msg):
        self.reason = msg


# ============================================================
# 运行锁（防止自己没跑完又被触发一遍）
# ============================================================
class RunLock:
    """文件锁，保证同一时刻只有一个 autobrowse 在跑。

    锁文件里写 pid；判断「有人占着」= 那个 pid 还活着。
    注意：不能因为 pid == 自己就当成自由 —— 那样每次重复调用都会覆盖锁，
    互斥就失效了（这条踩过）。自己已持有用 self.held 判断。
    """

    def __init__(self, path=None):
        self.path = path or CONFIG["lockPath"]
        self.held = False

    def _holder_pid(self):
        try:
            with open(self.path, encoding="utf-8") as f:
                return int(json.load(f).get("pid") or 0)
        except Exception:
            return 0

    def _pid_alive(self, pid):
        if not pid:
            return False
        try:
            import psutil
            return bool(psutil.pid_exists(pid))
        except Exception:
            pass
        try:
            os.kill(pid, 0)
            return True
        except Exception:
            return False

    def acquire(self):
        if self.held:
            return True
        if os.path.exists(self.path):
            pid = self._holder_pid()
            if self._pid_alive(pid):
                log("   锁被 pid=%s 占用" % pid)
                return False
            # 陈旧锁（进程已死），清掉
            log("   清理陈旧锁（pid=%s 已不存在）" % pid)
            try:
                os.remove(self.path)
            except Exception:
                pass
        try:
            with open(self.path, "w", encoding="utf-8") as f:
                json.dump({"pid": os.getpid(), "at": int(time.time())}, f)
            self.held = True
            return True
        except Exception as e:
            log("!! 建锁失败: %s" % e)
            return False

    def release(self):
        if not self.held:
            return
        try:
            os.remove(self.path)
        except Exception:
            pass
        self.held = False


# ============================================================
# B站 API
# ============================================================
UA = ("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
      "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36")

FULL_HEADERS = {
    "User-Agent": UA,
    "Referer": "https://www.bilibili.com/",
    "Origin": "https://www.bilibili.com",
    "Accept": "application/json, text/plain, */*",
    "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8",
    "Sec-Fetch-Dest": "empty",
    "Sec-Fetch-Mode": "cors",
    "Sec-Fetch-Site": "same-site",
}


def parse_duration(d):
    """'12:34' / '1:02:03' / '46:7' / 数字秒 → 秒"""
    if isinstance(d, (int, float)):
        return int(d)
    s = str(d or "").strip()
    if not s:
        return 0
    if ":" not in s:
        try:
            return int(float(s))
        except Exception:
            return 0
    total = 0
    try:
        for part in s.split(":"):
            part = part.strip()
            if part == "":
                part = "0"
            total = total * 60 + int(part)
    except Exception:
        return 0
    return total


def strip_tags(t):
    return re.sub(r"<[^>]+>", "", t or "").strip()


def _item_to_cand(v, kw="首页", kind="home"):
    """把推荐流/搜索的原始 item 统一转成候选 dict。"""
    if not isinstance(v, dict):
        return None
    bvid = v.get("bvid")
    if not bvid:
        return None
    # duration：推荐流是数字秒；搜索接口是 "04:32" 字符串
    dur = v.get("duration")
    if isinstance(dur, (int, float)):
        duration = int(dur)
    else:
        duration = parse_duration(dur)
    owner = v.get("owner") or {}
    stat = v.get("stat") or {}
    return {
        "bvid": bvid,
        "title": strip_tags(v.get("title") or ""),
        "author": (owner.get("name") if isinstance(owner, dict) else "") or v.get("author") or "",
        "desc": strip_tags(v.get("desc") or v.get("description") or ""),
        "durationSec": duration,
        "play": (stat.get("view") if isinstance(stat, dict) else 0) or v.get("play") or 0,
        "keyword": kw,
        "kwKind": kind,
    }


def rough_filter(cands, interests, port=None, max_keep=8):
    """用「记忆里挖出的兴趣词 + LLM」粗筛候选。

    用户要求（2026-12-12）：粗筛必须让记忆和 LLM 参与，不能只按播放量机械筛。
    流程：
      ① LLM 分批判标题（每批 roughFilterBatchSize 条，输出编号）——带上主人兴趣词做上下文
         2026-12-12 实测：一次 27 条 30 秒仍超时，分批后稳定
      ② LLM 失败/超时 → 规则兜底（播放<1万 / 时长>30分钟 / 攻略教学合集 排除）
    返回：筛后的候选列表（保持原顺序）
    """
    if not cands:
        return []
    try:
        max_keep = max(1, int(max_keep))
    except Exception:
        max_keep = 8

    # ---- ① 规则预筛（先砍掉明显不合适的，减少 LLM 输入量）----
    BAD_TITLE = ("攻略", "教学", "合集", "教程", "速通", "解说", "直播回放", "搬运")
    pre = []
    for c in cands:
        d = int(c.get("durationSec") or 0)
        if d > 30 * 60:                       # 超 30 分钟，吃额度太大
            continue
        t = c.get("title") or ""
        if any(b in t for b in BAD_TITLE):     # 明显长视频词
            continue
        pre.append(c)
    if not pre:
        pre = cands[:]                          # 全被砍掉就退回原列表
    log("   [粗筛] 规则预筛后 %d/%d 条" % (len(pre), len(cands)))

    # ---- ② LLM 判标题（分批：每批 batchSize 条，避免一次 27 条超时）----
    # ⭐ 2026-12-12 实测：一次传 27 条标题，30 秒仍超时。
    #    分批（默认 3 批 × 10 条）后每批 prompt 短、任务轻，能稳定返回。
    try:
        p = port or discover_plugin_port()
        if p:
            pet, surface = _pet_surface(p)
            url = ("http://127.0.0.1:%d%s/chat?pet=%s&surface=%s&nostore=1&plain=1"
                   % (p, PET_PATH_PREFIX,
                      urllib.parse.quote(str(pet or "main")),
                      urllib.parse.quote(str(surface or "web"))))
            interest_line = "、".join([w for w in (interests or []) if w][:8]) or "（暂无）"
            batch_size = int(CONFIG.get("roughFilterBatchSize", 10) or 10)
            batch_size = max(1, batch_size)
            per_batch_keep = max(1, int(round(float(max_keep) / max(1.0, len(pre) / float(batch_size)))))
            picked = []          # 已选中的 pre 下标
            batch_ok = 0
            for bstart in range(0, len(pre), batch_size):
                if len(picked) >= max_keep:
                    break
                chunk = pre[bstart:bstart + batch_size]
                lines = []
                for j, c in enumerate(chunk):
                    lines.append("%d. %s" % (j + 1, (c.get("title") or "")[:40]))
                want = min(per_batch_keep, max_keep - len(picked))
                prompt = ("你主人的兴趣是：%s\n\n"
                          "下面是B站首页推荐的视频列表。请挑出最可能让主人感兴趣的，"
                          "最多 %d 个。**只输出编号**，用逗号分隔，例如：2,5。不要解释。\n\n%s"
                          % (interest_line, want, "\n".join(lines)))
                r = _http_json(url, {"text": prompt}, timeout=15)
                if not (isinstance(r, dict) and r.get("ok")):
                    log("   [粗筛] 第 %d 批 LLM 未成功，继续下一批" % (bstart // batch_size + 1))
                    continue
                ans = str(r.get("text") or "")
                got = []
                for tok in re.split(r"[^\d]+", ans):
                    if tok.isdigit():
                        k = int(tok) - 1
                        if 0 <= k < len(chunk):
                            gi = bstart + k
                            if gi not in got:
                                got.append(gi)
                if got:
                    batch_ok += 1
                    for gi in got:
                        if len(picked) >= max_keep:
                            break
                        if gi not in picked:
                            picked.append(gi)
                    log("   [粗筛] 第 %d 批选出 %d 条（累计 %d/%d）"
                        % (bstart // batch_size + 1, len(got), len(picked), max_keep))
                else:
                    log("   [粗筛] 第 %d 批输出解析不出编号（%r）"
                        % (bstart // batch_size + 1, ans[:40]))
                time.sleep(0.3)      # 批次间稍等，避免打爆插件
            if picked:
                log("   [粗筛] 分批 LLM 共选出 %d 条: %s（成功批次 %d）"
                    % (len(picked), picked, batch_ok))
                return [pre[i] for i in picked]
            log("   [粗筛] 所有批次都没选出，走规则兜底")
    except Exception as e:
        log("   [粗筛] 分批 LLM 粗筛异常: %s，走规则兜底" % e)

    # ---- ③ 规则兜底：按 play 排序取前 max_keep ----
    pre.sort(key=lambda x: -(int(x.get("play") or 0)))
    log("   [粗筛] 规则兜底按播放量取前 %d 条" % max_keep)
    return pre[:max_keep]


class BiliClient:
    def __init__(self):
        import requests
        self.requests = requests
        self.s = None

    def _new_session(self, with_cookie=True):
        s = self.requests.Session()
        s.headers.update(FULL_HEADERS)
        if with_cookie:
            try:
                with open(CONFIG["credPath"], encoding="utf-8") as f:
                    cred = json.load(f)
                s.cookies.update({k: v for k, v in cred.items()
                                  if isinstance(v, str) and k in (
                                      "SESSDATA", "bili_jct", "DedeUserID",
                                      "DedeUserID__ckMd5", "sid")})
            except Exception as e:
                log("   !! 读 B站凭证失败（将用游客身份）: %s" % e)
        return s

    def warmup(self):
        """实测：冷 session 直接查搜索会返回 code=-412 request was banned。
        先访问首页拿 buvid3 等 cookie 后即正常。"""
        s = self._new_session()
        try:
            s.get("https://www.bilibili.com/", timeout=15)
            time.sleep(1.0)
        except Exception as e:
            log("   !! 预热失败: %s" % e)
        self.s = s
        return s

    def search(self, keyword, page=1):
        """返回 list[dict]，失败返回 []"""
        if self.s is None:
            self.warmup()
        last_err = None
        for attempt in range(1, CONFIG["searchRetry"] + 1):
            try:
                r = self.s.get(
                    "https://api.bilibili.com/x/web-interface/search/type",
                    params={"search_type": "video", "keyword": keyword, "page": page},
                    timeout=20)
                if not r.text.strip().startswith("{"):
                    last_err = "非JSON HTTP %s" % r.status_code
                else:
                    d = r.json()
                    code = d.get("code")
                    if code == 0:
                        res = (d.get("data") or {}).get("result") or []
                        # 搜索接口偶尔返回单条广告对象
                        return [v for v in res if isinstance(v, dict) and v.get("bvid")]
                    last_err = "code=%s %s" % (code, d.get("message"))
                    if code == -412:
                        # 风控：换新 session 重新预热
                        log("   风控 -412，重建 session 并重新预热...")
                        time.sleep(2)
                        self.warmup()
            except Exception as e:
                last_err = "%s: %s" % (type(e).__name__, str(e)[:100])
            if attempt < CONFIG["searchRetry"]:
                time.sleep(2 * attempt)
        log("   !! 搜索「%s」失败: %s" % (keyword, last_err))
        return []

    def popular(self, n=20):
        """热门兜底"""
        if self.s is None:
            self.warmup()
        try:
            r = self.s.get("https://api.bilibili.com/x/web-interface/popular",
                           params={"ps": min(n, 20), "pn": 1}, timeout=20)
            d = r.json()
            if d.get("code") == 0:
                return (d.get("data") or {}).get("list") or []
        except Exception as e:
            log("   !! popular 失败: %s" % e)
        return []

    def home_feed(self, ps=30, fresh_type=4):
        """拉首页推荐流（/x/web-interface/index/top/rcmd）。

        ⭐ 实测（2026-12-12 复测，登录态下最有约束）：
          · 必须带 Referer，否则 412 / -400
          · 服务端 ps 上限 14（ps>=15 返回 -400）；且登录态**每次只返回约 10 条**
          · 每次换 fresh_idx 才拿到不同内容（同一 fresh_idx 两次完全相同）
        做法：按 fresh_idx 连续翻「片」累积到 ps 条（每片约 10 条）。
        返回原始 item 列表（每项含 bvid/title/duration/owner/stat），最多 ps 条。
        """
        try:
            want = max(1, int(ps))
            if self.s is None:
                self.warmup()
            out = []
            seen = set()
            fi0 = 1 + int(time.time() // 7) % 30      # 每 7 秒换一档游标，跑起来不重复
            max_slices = (want + 9) // 10 + 1         # 每片约 10 条，多翻一片兜底
            for k in range(max_slices):
                if len(out) >= want:
                    break
                fi = fi0 + k
                try:
                    r = self.s.get(
                        "https://api.bilibili.com/x/web-interface/index/top/rcmd",
                        params={"ps": 14, "fresh_type": fresh_type,
                                "fresh_idx": fi, "fresh_idx_1h": 1,
                                "feed_version": "V8", "homepage_ver": 1,
                                "brush": 0, "scrl_mid": 0, "rec_flag": 0},
                        headers={"Referer": "https://www.bilibili.com/",
                                 "User-Agent": ("Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
                                                "AppleWebKit/537.36 (KHTML, like Gecko) "
                                                "Chrome/131.0.0.0 Safari/537.36")},
                        timeout=20)
                    j = r.json()
                    if j.get("code") != 0:
                        log("   !! 推荐流 code=%s msg=%s（fresh_idx=%d）"
                            % (j.get("code"), j.get("message"), fi))
                        if not out:
                            return []
                        break
                    items = (j.get("data") or {}).get("item") or []
                    added = 0
                    for v in items:
                        if not isinstance(v, dict):
                            continue
                        bv = v.get("bvid")
                        if not bv or bv in seen:
                            continue
                        seen.add(bv)
                        out.append(v)
                        added += 1
                    log("   推荐流切片 fresh_idx=%d 拿到 %d 条（新增 %d，累计 %d）"
                        % (fi, len(items), added, len(out)))
                except Exception as e:
                    log("   !! 推荐流切片失败: %s" % e)
                    if not out:
                        return []
                    break
                if len(out) < want:
                    time.sleep(0.6)               # 轻微间隔，避免风控
            log("   推荐流共拿到 %d 条（目标 %d）" % (len(out), want))
            return out[:want]
        except Exception as e:
            log("   !! 推荐流失败: %s" % e)
            return []


def collect_candidates(client, emotion, seen, interests=None, interrupt=None):
    """候选构建（2026-12-12 改造）：
       主路径：刷首页推荐流 30 条 → LLM+记忆粗筛
       兜底：推荐流空 → 老路径（搜索兴趣词 → 热门）
    """
    # ---- 主路径：首页推荐流 ----
    items = []
    if interrupt is None or not interrupt.should_stop():
        items = client.home_feed(int(CONFIG.get("homeFeedSize", 30) or 30))
    cands = []
    seen_now = set()
    for v in items:
        c = _item_to_cand(v, kw="首页", kind="home")
        if not c or c["bvid"] in seen_now or c["bvid"] in seen:
            continue
        seen_now.add(c["bvid"])
        cands.append(c)
    if cands:
        log("   [候选] 推荐流原始 %d 条 → 粗筛" % len(cands))
        return rough_filter(cands, interests, max_keep=int(CONFIG.get("roughFilterMaxKeep", 8) or 8))

    # ---- 兜底：老路径 ----
    log("   !! 推荐流为空，回退到「搜索兴趣词 → 热门」老路径")
    interest_kws = [w for w in (interests or []) if w]
    emotion_kws = EMOTION_KEYWORDS.get(emotion, EMOTION_KEYWORDS["中性"])
    kws = interest_kws + emotion_kws[:max(1, 3 - min(3, len(interest_kws)))]
    seq, seen_kw = [], set()
    for k in kws:
        if k and k not in seen_kw:
            seen_kw.add(k)
            seq.append(k)
    cands = []
    for kw in seq:
        if interrupt is not None and interrupt.should_stop():
            break
        log("   -> 搜索「%s」..." % kw)
        for v in client.search(kw):
            c = _item_to_cand(v, kw=kw, kind="interest")
            if not c or c["bvid"] in seen_now or c["bvid"] in seen:
                continue
            seen_now.add(c["bvid"])
            cands.append(c)
        time.sleep(1.5)
    if not cands:
        log("   !! 搜索全空，尝试热门接口兜底")
        for v in client.popular(20):
            c = _item_to_cand(v, kw="热门", kind="popular")
            if not c or c["bvid"] in seen_now or c["bvid"] in seen:
                continue
            seen_now.add(c["bvid"])
            cands.append(c)
    cands.sort(key=lambda x: x["durationSec"])
    return cands


# ============================================================
# 音频：音量控制 + 录音
# ============================================================
def _import_audio():
    """pycaw 必须先初始化 COM，再 import soundcard（否则 COM 冲突）"""
    from pycaw.pycaw import AudioUtilities
    _dev = AudioUtilities.GetSpeakers()
    _ = _dev.EndpointVolume.GetMute()          # 触发 COM 初始化
    import numpy as np
    import soundcard as sc                     # 必须在这之后
    return AudioUtilities, np, sc


def browser_process_tree(root_pid):
    import psutil
    out = {root_pid}
    try:
        for c in psutil.Process(root_pid).children(recursive=True):
            out.add(c.pid)
    except Exception:
        pass
    return out


def all_pids_of(proc, tree):
    """当前浏览器相关的全部 pid（进程树可能随时间新增 renderer）"""
    pids = set(tree or set())
    if proc is not None:
        pids |= browser_process_tree(proc.pid)
    return pids


def find_browser_exe():
    for p in CONFIG["chromeCandidates"]:
        try:
            if os.path.exists(p):
                return p
        except Exception:
            pass
    return None


def snapshot_browser_pids():
    """打开浏览器前记录当前浏览器进程集合"""
    import psutil
    names = ("chrome.exe", "msedge.exe", "firefox.exe", "quark.exe", "360se.exe")
    s = set()
    for p in psutil.process_iter(["name"]):
        try:
            if (p.info["name"] or "").lower() in names:
                s.add(p.pid)
        except Exception:
            pass
    return s


def _pick_debug_port(start=9400, end=9500):
    """挑一个空闲的调试端口。返回端口号或 0。"""
    import socket
    for p in range(start, end):
        try:
            s = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
            s.settimeout(0.2)
            if s.connect_ex(("127.0.0.1", p)) != 0:
                s.close()
                return p
            s.close()
        except Exception:
            pass
    return 0


def _wait_cdp(port, timeout=15.0):
    """等 CDP 就绪。返回 page 目标的 webSocketDebuggerUrl 或 None。

    ⭐ 必须用 page 目标（/json 里的 type==page），不能用 /json/version 的 browser 端点：
       Network.setCookies / Page.navigate 只在 page 会话上可用，
       在 browser 端点上会报 "'Network.setCookies' wasn't found"。
    """
    t0 = time.time()
    while time.time() - t0 < timeout:
        try:
            raw = urllib.request.urlopen(
                "http://127.0.0.1:%d/json" % port, timeout=2).read()
            tabs = json.loads(raw.decode("utf-8", "replace"))
            for t in (tabs or []):
                if t.get("type") == "page" and t.get("webSocketDebuggerUrl"):
                    return t["webSocketDebuggerUrl"]
        except Exception:
            pass
        time.sleep(0.3)
    return None


def _cdp_inject_cookies(ws_url, cookies, timeout=15.0):
    """通过 CDP 把 cookie 注入浏览器。cookies: {name: value}。返回是否成功。

    ⭐ 用 websocket-client（已装）。必须 suppress_origin=True，
       否则 Chrome 会因为 Origin 头拒绝握手（403 Forbidden）。
    """
    try:
        import websocket
    except ImportError:
        log("   !! 缺 websocket-client，无法注入 cookie（pip install websocket-client）")
        return False
    try:
        ws = websocket.create_connection(ws_url, timeout=timeout, suppress_origin=True)
    except Exception as e:
        log("   !! 连 CDP 失败: %s" % e)
        return False
    _id = [0]

    def send(method, params=None):
        _id[0] += 1
        ws.send(json.dumps({"id": _id[0], "method": method, "params": params or {}}))
        t0 = time.time()
        while time.time() - t0 < timeout:
            try:
                msg = json.loads(ws.recv())
            except Exception:
                return {}
            if msg.get("id") == _id[0]:
                return msg
        return {}

    ok = False
    try:
        # 组装 CDP cookie 结构
        now = time.time()
        params = []
        for name, value in (cookies or {}).items():
            if not name or not value:
                continue
            params.append({
                "name": str(name),
                "value": str(value),
                "domain": ".bilibili.com",
                "path": "/",
                "secure": True,
                "httpOnly": name in ("SESSDATA",),
                "sameSite": "Lax",
                "expires": now + 7 * 86400,
            })
        if not params:
            log("   [cookie] 没有可用 cookie，跳过注入")
            ws.close()
            return False
        r = send("Network.setCookies", {"cookies": params})
        err = (r.get("error") or {}).get("message")
        if err:
            log("   !! 注入 cookie 报错: %s" % err)
        else:
            ok = True
            log("   [cookie] 已注入 %d 条 cookie" % len(params))
    finally:
        try:
            ws.close()
        except Exception:
            pass
    return ok


def _read_credential():
    """读 bili-credential.json，返回 {name: value} 或 {}（只留非空值，去掉 savedAt）。"""
    try:
        with open(CONFIG["credentialPath"], "r", encoding="utf-8") as f:
            j = json.load(f) or {}
    except Exception:
        return {}
    if not isinstance(j, dict):
        return {}
    skip = {"savedAt"}
    return {k: v for k, v in j.items() if k not in skip and isinstance(v, str) and v.strip()}


def launch_video(bvid):
    """用独立 profile 打开视频。

    关键：--autoplay-policy=no-user-gesture-required 让 B站自动播放，
    否则新窗口的无声开局会让录音录到 0。
    独立 profile 保证：a) 不碰用户浏览器；b) 关闭时只关我们这一棵树。
    返回 (proc, tree_pids) 或 (None, set())
    """
    import psutil
    url = "https://www.bilibili.com/video/" + bvid
    exe = find_browser_exe()
    if not exe:
        log("   !! 找不到 Chrome/Edge，退化用 os.startfile（无法精确定位进程）")
        before = snapshot_browser_pids()
        try:
            os.startfile(url)
        except Exception as e:
            log("   !! os.startfile 失败: %s" % e)
            return None, set()
        # 等新进程出现
        newpids = set()
        for _ in range(20):
            time.sleep(0.5)
            newpids = snapshot_browser_pids() - before
            if newpids:
                break
        log("   os.startfile 新增浏览器进程: %s" % sorted(newpids))
        return None, newpids

    before = snapshot_browser_pids()
    try:
        os.makedirs(CONFIG["chromeProfileDir"], exist_ok=True)
    except Exception:
        pass
    # 后台窗口：真实窗口（所以有音频，能 WASAPI loopback 录音）+ 定位到屏幕外（用户看不到）
    # ⚠️ 不能用无头模式：无头 Chrome 不产生系统音频输出，loopback 会录到全零。
    # ⚠️ 必须加防节流参数：窗口在屏外/最小化后，Chrome 默认会暂停渲染与音频输出。
    # ⭐ 挑调试端口（用于 CDP 注入登录 cookie）
    dbg_port = _pick_debug_port()

    args = [
        exe,
        "--new-window",
        "--user-data-dir=" + CONFIG["chromeProfileDir"],
        "--autoplay-policy=no-user-gesture-required",
        "--no-first-run",
        "--no-default-browser-check",
        "--disable-features=CalculateNativeWinOcclusion",
        # —— 防节流：窗口不可见时仍正常播放音频 ——
        "--disable-background-timer-throttling",
        "--disable-backgrounding-occluded-windows",
        "--disable-renderer-backgrounding",
        "--disable-features=IntensiveWakeUpThrottling",
        # —— 定位到屏幕外（Windows 的「最小化」约定坐标）——
        "--window-position=-32000,-32000",
        "--window-size=1280,800",
    ]
    # ⭐ 加调试端口（用于 CDP 注入登录 cookie）
    if dbg_port:
        args.append("--remote-debugging-port=%d" % dbg_port)
        args.append("--remote-allow-origins=*")
    args.append("about:blank")          # ⭐ 先开空白，注入 cookie 后再导航到视频

    proc = subprocess.Popen(args, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    log("   已启动浏览器 pid=%d（独立 profile，屏外，调试端口=%s）" % (proc.pid, dbg_port or "-"))

    # ⭐ CDP 注入登录 cookie。
    # ⚠️ 顺序很重要（2026-12-12 实测）：
    #    必须在页面已处于 bilibili.com 域之后再注入，否则 cookie 不会被页面上下文继承
    #    （在 about:blank 上注入 → Network.getCookies 能读到，但页面 fetch 仍是未登录）。
    if dbg_port:
        ws_url = _wait_cdp(dbg_port, timeout=15.0)
        if ws_url:
            cred = _read_credential()
            try:
                import websocket as _wsc
                _ws = _wsc.create_connection(ws_url, timeout=15, suppress_origin=True)
                _id = [0]
                def _send(method, params=None, _to=15):
                    _id[0] += 1
                    _ws.send(json.dumps({"id": _id[0], "method": method, "params": params or {}}))
                    t0 = time.time()
                    while time.time() - t0 < _to:
                        try:
                            msg = json.loads(_ws.recv())
                        except Exception:
                            return {}
                        if msg.get("id") == _id[0]:
                            return msg
                    return {}
                # ① 先导航到 B站首页，让页面处于目标域
                _send("Page.navigate", {"url": "https://www.bilibili.com/"})
                time.sleep(3.0)
                # ② 再注入 cookie（此时页面同域，注入才会被继承）
                if cred:
                    _cdp_inject_cookies(ws_url, cred)
                else:
                    log("   !! 没有可用 cookie（bili-credential.json 为空）→ 会跳登录页")
                # ③ 再导航到视频页
                _send("Page.navigate", {"url": url})
                log("   [cookie] 已导航到视频页")
                _ws.close()
            except Exception as e:
                log("   !! CDP 注入/导航失败: %s" % e)
                # 兜底：直接打开 URL
                try:
                    subprocess.Popen([exe, url], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
                except Exception:
                    pass
        else:
            log("   !! CDP 未就绪，退化为直接打开 URL（可能跳登录页）")
            try:
                subprocess.Popen([exe, url], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            except Exception:
                pass

    tree = browser_process_tree(proc.pid)
    newpids = (snapshot_browser_pids() - before)
    log("   进程树 %d 个 / 新增进程 %d 个" % (len(tree), len(newpids)))

    # 兜底：若 Chrome 把窗口拉回屏内，用 Win32 强制藏到屏幕外
    try:
        import ctypes
        from ctypes import wintypes
        user32 = ctypes.WinDLL("user32", use_last_error=True)
        SW_HIDE_OFFSCREEN_X = -32000
        SW_HIDE_OFFSCREEN_Y = -32000
        time.sleep(1.5)          # 给 Chrome 建窗口的时间
        # 找属于该进程树的顶层窗口
        hwnds = []
        EnumProc = ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HWND, wintypes.LPARAM)
        def _cb(hwnd, _):
            try:
                pid = wintypes.DWORD()
                user32.GetWindowThreadProcessId(hwnd, ctypes.byref(pid))
                if pid.value in (tree | newpids):
                    if user32.IsWindowVisible(hwnd):
                        hwnds.append(hwnd)
            except Exception:
                pass
            return True
        user32.EnumWindows(EnumProc(_cb), 0)
        moved = 0
        for h in hwnds:
            try:
                # SWP_NOZORDER=0x0004 | SWP_NOACTIVATE=0x0010 | SWP_NOSIZE=0x0001
                user32.SetWindowPos(h, 0, SW_HIDE_OFFSCREEN_X, SW_HIDE_OFFSCREEN_Y, 0, 0, 0x0004 | 0x0010 | 0x0001)
                moved += 1
            except Exception:
                pass
        log("   窗口兜底：移动 %d 个窗口到屏幕外" % moved)
    except Exception as e:
        log("   窗口兜底失败（不影响录音）: %s" % (e and e.message if hasattr(e, "message") else e))

    return proc, tree | newpids


def close_browser(proc, tree):
    """只关我们打开的那一棵树，绝不动用户自己的浏览器"""
    import psutil
    pids = set(tree or set())
    if proc is not None:
        pids |= browser_process_tree(proc.pid)
    killed = 0
    for pid in pids:
        try:
            p = psutil.Process(pid)
            if p.name().lower() in ("chrome.exe", "msedge.exe", "firefox.exe"):
                p.terminate()
                killed += 1
        except Exception:
            pass
    if killed:
        log("   已关闭浏览器进程 %d 个（仅本次打开的进程树）" % killed)
    time.sleep(1.5)
    return killed


def _pause_all_videos(proc, tree):
    """暂停浏览器里正在播放的视频（用空格键发送到窗口，或直接最小化音频）。

    策略：
      ① 优先用 Win32 SendMessage 给窗口发空格键（B站播放器空格=暂停）
      ② 失败则把进程音量设为 0（静音，虽然 loopback 录不到，但此时已不需要录音）
    返回是否成功。
    """
    try:
        import ctypes
        from ctypes import wintypes
        user32 = ctypes.WinDLL("user32", use_last_error=True)
        WM_KEYDOWN = 0x0100
        WM_KEYUP = 0x0101
        VK_SPACE = 0x20
        pids = set(tree or set())
        if proc is not None:
            pids.add(proc.pid)
        hwnds = []
        EnumProc = ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HWND, wintypes.LPARAM)
        def _cb(hwnd, _):
            try:
                pid = wintypes.DWORD()
                user32.GetWindowThreadProcessId(hwnd, ctypes.byref(pid))
                if pid.value in pids:
                    hwnds.append(hwnd)
            except Exception:
                pass
            return True
        user32.EnumWindows(EnumProc(_cb), 0)
        sent = 0
        for h in hwnds:
            try:
                user32.PostMessageW(h, WM_KEYDOWN, VK_SPACE, 0)
                time.sleep(0.05)
                user32.PostMessageW(h, WM_KEYUP, VK_SPACE, 0)
                sent += 1
            except Exception:
                pass
        if sent:
            log("     已向 %d 个窗口发送暂停键（空格）" % sent)
            return True
    except Exception as e:
        log("     发送暂停键失败: %s" % e)
    # 兜底：把所有会话静音（此时已不需要录音）
    try:
        log("     兜底：直接静音所有浏览器会话")
        # ... 调用方会 close_browser，这里只记日志
    except Exception:
        pass
    return False


def browser_audio_sessions(AudioUtilities, pids):
    out = []
    try:
        for s in AudioUtilities.GetAllSessions():
            try:
                if s.ProcessId and s.ProcessId in pids:
                    out.append(s)
            except Exception:
                pass
    except Exception as e:
        log("   !! 枚举音频会话失败: %s" % e)
    return out


class VolumeClamper(object):
    """后台音量压低器：浏览器一出声就压到 processVolume，直到 stop()。

    解决"等加载 12 秒期间音量还是 100%"的时序缺陷：
    视频开始播放的瞬间（音频会话出现）就立刻压低，而不是等 loadWaitSeconds 之后。
    """
    def __init__(self, AudioUtilities, pids_getter, target_vol):
        self._AU = AudioUtilities
        self._pids_getter = pids_getter      # 可调用，返回当前活动 pid 集合
        self._vol = target_vol
        self._stop = threading.Event()
        self._thread = None
        self._touched = {}                   # pid -> SimpleAudioVolume（恢复用）
        self._lock = threading.Lock()

    def start(self):
        self._thread = threading.Thread(target=self._run, daemon=True)
        self._thread.start()
        return self

    def _run(self):
        while not self._stop.is_set():
            try:
                pids = self._pids_getter() or set()
                if pids:
                    for s in self._AU.GetAllSessions():
                        try:
                            if not s.ProcessId or s.ProcessId not in pids:
                                continue
                            tv = s.SimpleAudioVolume
                            cur = tv.GetMasterVolume()
                            if cur > self._vol + 1e-6:
                                tv.SetMasterVolume(self._vol, None)
                                with self._lock:
                                    self._touched[s.ProcessId] = tv
                        except Exception:
                            pass
            except Exception:
                pass
            self._stop.wait(0.2)

    def stop(self, restore=True, restore_to=1.0):
        """停止监视；restore=True 时把所有被压过的会话恢复到 restore_to"""
        self._stop.set()
        if self._thread is not None:
            try:
                self._thread.join(timeout=1.5)
            except Exception:
                pass
        if restore:
            with self._lock:
                for pid, tv in self._touched.items():
                    try:
                        tv.SetMasterVolume(restore_to, None)
                    except Exception:
                        pass
                self._touched.clear()


def _write_wav(data, sr, path=None):
    """把 numpy 音频数据写成 16-bit PCM wav；返回路径，失败返回 None。

    ⚠ 这是从 record_audio 原来的内联写 wav 代码**原样提取**出来的，
    通道数/位宽/采样率/量化方式与原实现逐字节一致，record_audio 与
    watch_full_and_record 共用它（不新造格式，避免不兼容）。
    """
    if data is None or len(data) == 0:
        return None
    path = path or CONFIG["audioDebugPath"]
    try:
        import numpy as np        # 局部导入：np 在调用方都是局部变量，模块级没有
        pcm = (np.clip(data, -1, 1) * 32767).astype(np.int16)
        with wave.open(path, "wb") as f:
            f.setnchannels(1)
            f.setsampwidth(2)
            f.setframerate(sr)
            f.writeframes(pcm.tobytes())
        return path
    except Exception as e:
        log("   !! 存 wav 失败: %s" % e)
        return None


def record_audio(sc, np, seconds, pids, AudioUtilities):
    """录 seconds 秒，返回 (peak, wav_path)。失败返回 (0.0, None)"""
    sr = CONFIG["sampleRate"]
    try:
        mic = sc.get_microphone(id=str(sc.default_speaker().name), include_loopback=True)
    except Exception as e:
        log("   !! 获取 loopback 设备失败: %s" % e)
        return 0.0, None

    # 轮询等待有声音（最多等 40% 的时长，最少 5 秒）
    wait_budget = max(5, int(seconds * 0.4))
    got = False
    peak = 0.0
    started = time.time()
    while time.time() - started < wait_budget:
        try:
            with mic.recorder(samplerate=sr, channels=1) as r:
                probe = r.record(numframes=int(1.0 * sr))
            peak = float(np.max(np.abs(probe)))
        except Exception as e:
            log("   !! 探测录音失败: %s" % e)
            return 0.0, None
        if peak >= CONFIG["minAudioPeak"]:
            got = True
            break
        time.sleep(1.5)
    if not got:
        log("   探测阶段始终无声音（峰值 %.5f < %.5f）" % (peak, CONFIG["minAudioPeak"]))

    try:
        with mic.recorder(samplerate=sr, channels=1) as r:
            data = r.record(numframes=int(seconds * sr))
    except Exception as e:
        log("   !! 录音失败: %s" % e)
        return 0.0, None

    peak = float(np.max(np.abs(data))) if data is not None and len(data) else 0.0
    # 复用统一的写 wav 实现（见 _write_wav），保持格式与原内联写法完全一致
    path = _write_wav(data, sr)
    return peak, path


def watch_full_and_record(proc, tree, bvid, secs, sc, np, AudioUtilities, interrupt=None):
    """继续播放到视频结束，全程录音（用户决策 1A：看完后一次性转录）。

    按 1 秒一块边播边录，攒满 secs 秒（secs = 目标播放秒数，调用方已按额度截断）。
    音量：调用方的 VolumeClamper 仍在后台把浏览器压到 processVolume；这里每块
    再轮询一次兜底压低，保证用户全程几乎听不到（不保持压低 = 用户会听到完整视频）。

    参数 interrupt：可选，main() 里的 Interrupt 实例。传入即生效——中途一旦
    should_stop() 就提前收尾（不传则不做中断检测，但仍按 secs 上限停）。

    返回 (peak, wav, played_seconds, ok)
      played_seconds：实际播放/录到的秒数（用户决策 3B：只算播放时长，转录不算）
      ok=False 表示中途被中断或没录到声音
    """
    sr = CONFIG["sampleRate"]
    peak = 0.0
    wav = None
    played = 0.0
    try:
        mic = sc.get_microphone(id=str(sc.default_speaker().name), include_loopback=True)
    except Exception as e:
        log("     [看完] 获取 loopback 设备失败: %s" % e)
        return 0.0, None, 0.0, False

    # 边录边攒：每 1 秒一块，攒满 secs 秒（secs = 视频时长，最多到额度上限）
    total_frames = []
    chunk_sec = 1.0
    started = time.time()
    log("     [看完] 开始完整播放，目标 %d 秒（音量保持 %.3f）"
        % (int(secs), CONFIG["processVolume"]))
    while True:
        elapsed = time.time() - started
        if elapsed >= secs:
            break
        # 中断检测（仅当调用方传入 interrupt）
        if interrupt is not None:
            try:
                if interrupt.should_stop():
                    log("     [看完] ✋ %s" % interrupt.reason)
                    break
            except Exception:
                pass
        # 兜底压低音量：VolumeClamper 若已停或漏压，这里每块再压一次
        try:
            for s in browser_audio_sessions(AudioUtilities, all_pids_of(proc, tree)):
                try:
                    if s.SimpleAudioVolume.GetMasterVolume() > CONFIG["processVolume"] + 1e-6:
                        s.SimpleAudioVolume.SetMasterVolume(CONFIG["processVolume"], None)
                except Exception:
                    pass
        except Exception:
            pass
        # 录一块（1 秒）
        try:
            with mic.recorder(samplerate=sr, channels=1) as r:
                block = r.record(numframes=int(chunk_sec * sr))
            if block is not None and len(block):
                total_frames.append(block)
                peak = max(peak, float(np.max(np.abs(block))))
        except Exception as e:
            log("     [看完] 录音块失败: %s" % e)
            break
        played = time.time() - started

    # 写 wav（复用 _write_wav，格式与 record_audio 完全一致）
    if total_frames:
        try:
            import numpy as _np2
            data = _np2.concatenate(total_frames, axis=0)
            wav = _write_wav(data, sr)
            if wav:
                log("     [看完] 录音完成：%d 块 / %.1f 秒 / 峰值 %.5f"
                    % (len(total_frames), played, peak))
            else:
                log("     [看完] 写 wav 失败")
        except Exception as e:
            log("     [看完] 写 wav 失败: %s" % e)
    return peak, wav, played, (peak >= CONFIG["minAudioPeak"])


def record_continuous(proc, tree, secs, sc, np, AudioUtilities, interrupt=None, silence_limit=15):
    """连续录 secs 秒，返回 (peak, wav, played_seconds, ok, stop_reason)。

    ⭐ 与 watch_full_and_record 的区别：
      · 仅开头 watchSilenceHeadSec 秒内检查峰值，连续 silence_limit 秒低于 minAudioPeak → 判定视频没在播，立即退出（不白等）；开头之后不再检测
      · interrupt 中断检测
      · 播放上限由调用方的 secs 控制

    stop_reason: "done"(录满) | "silence"(没声音) | "interrupt"(中断) | "error"
    """
    sr = CONFIG["sampleRate"]
    peak = 0.0
    played = 0.0
    total_frames = []
    stop_reason = "done"
    silent_run = 0.0          # 连续静音秒数
    min_peak = float(CONFIG["minAudioPeak"])
    try:
        mic = sc.get_microphone(id=str(sc.default_speaker().name), include_loopback=True)
    except Exception as e:
        log("     [录制] 获取 loopback 设备失败: %s" % e)
        return 0.0, None, 0.0, False, "error"

    secs = max(1.0, float(secs))
    started = time.time()
    log("     [录制] 开始连续录音，目标 %.0f 秒（静音 %ds 即退出）" % (secs, silence_limit))
    while True:
        elapsed = time.time() - started
        if elapsed >= secs:
            stop_reason = "done"
            break
        if interrupt is not None:
            try:
                if interrupt.should_stop():
                    log("     [录制] ✋ %s" % interrupt.reason)
                    stop_reason = "interrupt"
                    break
            except Exception:
                pass
        # 兜底压低音量
        try:
            for s in browser_audio_sessions(AudioUtilities, all_pids_of(proc, tree)):
                try:
                    if s.SimpleAudioVolume.GetMasterVolume() > CONFIG["processVolume"] + 1e-6:
                        s.SimpleAudioVolume.SetMasterVolume(CONFIG["processVolume"], None)
                except Exception:
                    pass
        except Exception:
            pass
        # 录 1 秒
        try:
            with mic.recorder(samplerate=sr, channels=1) as r:
                block = r.record(numframes=int(1.0 * sr))
        except Exception as e:
            log("     [录制] 录音块失败: %s" % e)
            stop_reason = "error"
            break
        blk_peak = float(np.max(np.abs(block))) if block is not None and len(block) else 0.0
        if block is not None and len(block):
            total_frames.append(block)
        peak = max(peak, blk_peak)
        # ⭐ 静音检测（仅开头 N 秒）：只用来确认「视频真的播起来了」。
        #    30 秒后不再检测——B站视频中段常有 15 秒以上的纯画面/转场间隙，
        #    全程检测会误判成「没在播」而提前断掉（2026-12-12 实测：peak=0.4/0.67 却被判静音）。
        head_window = float(CONFIG.get("watchSilenceHeadSec", 30) or 30)
        if elapsed <= head_window:
            if blk_peak < min_peak:
                silent_run += 1.0
                if silent_run >= float(silence_limit):
                    log("     [录制] 开头 %.0f 秒内连续 %.0f 秒无声音（峰值<%.4f）→ 判定视频没在播，退出"
                        % (head_window, silent_run, min_peak))
                    stop_reason = "silence"
                    break
            else:
                silent_run = 0.0
        played = time.time() - started

    # 写 wav
    wav = None
    if total_frames:
        try:
            data = np.concatenate(total_frames, axis=0)
            wav = _write_wav(data, sr)
        except Exception as e:
            log("     [录制] 写 wav 失败: %s" % e)
    ok = (peak >= min_peak) and (stop_reason in ("done", "interrupt"))
    log("     [录制] 结束：%.1f 秒 / 峰值 %.5f / 原因=%s" % (played, peak, stop_reason))
    return peak, wav, played, ok, stop_reason


# ============================================================
# 转录
# ============================================================
_MODEL = None
_CC = None


def get_model():
    global _MODEL, _CC
    if _MODEL is None:
        os.environ.setdefault("HF_ENDPOINT", "https://hf-mirror.com")
        from faster_whisper import WhisperModel
        import opencc
        log("   加载 whisper small 模型...")
        t0 = time.time()
        _MODEL = WhisperModel("small", device="cpu", compute_type="int8")
        _CC = opencc.OpenCC("t2s")
        log("   模型就绪，耗时 %.1fs" % (time.time() - t0))
    return _MODEL, _CC


def transcribe(wav_path):
    """beam_size=5 且不加 initial_prompt（加了会把提示词本身念出来）"""
    if not wav_path or not os.path.exists(wav_path):
        return ""
    try:
        model, cc = get_model()
        t0 = time.time()
        segments, _info = model.transcribe(wav_path, language="zh", beam_size=5)
        text = "".join(s.text for s in segments).strip()
        text = cc.convert(text)
        log("   转录耗时 %.1fs，%d 字" % (time.time() - t0, len(text)))
        return text
    except Exception as e:
        log("   !! 转录失败: %s" % e)
        return ""


# ============================================================
# 阶段 3（已删除）：不再判断有趣/无聊
# ============================================================
# 原 judge() / judge_llm() / judge_auto() 全部删掉了。
# 现在的做法：转录文字直接合并进 bili-picks.json 的 desc 字段，
# 由插件侧（voice-module.js 的 biliPickLines → 碎碎念 prompt）自己判断。
# 脚本这边只保留一个「有没有拿到可用文字」的硬门槛，防止把空串写进去。


def is_usable_transcript(text):
    """只要「拿到了一段非空的文字」就算可用，不做内容判断。

    这里唯一的作用是别把纯空白/一两个字的碎屑写进 desc。
    返回 (ok: bool, note: str)
    """
    t = (text or "").strip()
    if not t:
        return False, "转录为空"
    core = re.sub(r"[\s\W_]+", "", t, flags=re.UNICODE)
    if len(core) < CONFIG["minTranscriptChars"]:
        return False, "有效字数 %d < %d" % (len(core), CONFIG["minTranscriptChars"])
    return True, "转录可用（%d 字）" % len(core)


def judge_auto(text, port=None):
    """判断这段转录内容值不值得看完整视频。

    用户决策（2026-12-12）：
      · LLM 优先：走插件 /chat 接口（复用插件当前模型，插件用啥我们用啥）
      · 规则兜底：LLM 失败/超时/无法解析时，用 字数/重复度/语气词 判断
      · 超时 20 秒（⑨ 的 LLM 判断已并入这里，不再单独存在）

    返回 (worth: bool, note: str)
      worth=True  → 值得看完整视频
      worth=False → 跳过
    """
    t = (text or "").strip()
    if not t:
        return False, "转录为空"

    # ① LLM 判断（路 A：调插件 /chat，nostore=1 不污染记忆）
    verdict = _judge_by_plugin_chat(t, port)
    if verdict is not None:
        return verdict

    # ② 规则兜底
    return _judge_by_rules(t)


def _judge_by_plugin_chat(text, port=None):
    """调插件 /chat 判断。成功返回 (bool, note)；失败返回 None（交给规则兜底）。"""
    try:
        p = port or discover_plugin_port()
        if not p:
            log("     [判断] 拿不到插件端口，走规则兜底")
            return None
        pet, surface = _pet_surface(p)
        # ⚠ nostore=1 必带：不能把判断 prompt 写进插件对话记忆
        url = ("http://127.0.0.1:%d%s/chat?pet=%s&surface=%s&nostore=1&plain=1"
               % (p, PET_PATH_PREFIX,
                  urllib.parse.quote(str(pet or "main")),
                  urllib.parse.quote(str(surface or "web"))))
        prompt = ("判断下面这段B站视频的转录内容，值不值得继续看完整个视频。"
                  "只回答一个词：有趣 或 无聊。不要解释、不要加标点。\n\n"
                  "内容：" + text[:500])
        r = _http_json(url, {"text": prompt}, timeout=20)
        if not isinstance(r, dict) or not r.get("ok"):
            log("     [判断] 插件 /chat 未成功: %s"
                % (r.get("reason") if isinstance(r, dict) else "无响应"))
            return None
        ans = str(r.get("text") or "").strip()
        if not ans:
            log("     [判断] 插件返回空文本，走规则兜底")
            return None
        # 解析：包含「有趣」且不含「不有趣/没趣」→ 值得看
        if "有趣" in ans and "不有趣" not in ans and "没趣" not in ans:
            return True, "LLM判定有趣（%s）" % ans[:20]
        if "无聊" in ans or "不有趣" in ans or "没趣" in ans:
            return False, "LLM判定无聊（%s）" % ans[:20]
        # 输出既不是有趣也不是无聊 → 无法解析，走规则
        log("     [判断] LLM 输出无法解析（%s），走规则兜底" % ans[:30])
        return None
    except Exception as e:
        log("     [判断] LLM 判断异常: %s，走规则兜底" % e)
        return None


def _judge_by_rules(text):
    """规则兜底判断：字数 / 重复度 / 语气词占比 / 噪声模式。
    与原「阶段1的 judge()」等价。返回 (worth: bool, note: str)。
    """
    t = (text or "").strip()
    if not t:
        return False, "转录为空"
    core = re.sub(r"[\s\W_]+", "", t, flags=re.UNICODE)
    n = len(core)
    if n < CONFIG.get("minTranscriptChars", 8):
        return False, "规则：有效字数 %d < %d" % (n, CONFIG.get("minTranscriptChars", 8))

    # ① 噪声模式（字幕水印/纯标点/纯数字）
    if re.match(r"^(字幕|翻译|CC|BY|By)\b", t, re.I):
        return False, "规则：疑似字幕水印"
    if re.match(r"^[\d\s\W_]+$", t):
        return False, "规则：无文字内容"

    # ② 重复度：同一字符占比过高 → 疑似鬼畜/纯音乐
    if n >= 8:
        counts = {}
        for ch in core:
            counts[ch] = counts.get(ch, 0) + 1
        top = max(counts.values())
        if top / float(n) > 0.45:
            return False, "规则：重复度 %.0f%% 过高" % (top * 100.0 / n)

    # ③ 语气词占比：嗯/啊/哦/呃 等占过多 → 无实质内容
    FILLER = set("嗯啊哦呃呀哈嘿唉哎唔诶")
    filler_n = sum(1 for ch in core if ch in FILLER)
    if n >= 8 and filler_n / float(n) > 0.4:
        return False, "规则：语气词占比 %.0f%% 过高" % (filler_n * 100.0 / n)

    # ④ 通过
    return True, "规则：通过（%d 字，重复度与语气词正常）" % n


def judge_deep(text, interests=None, port=None):
    """判断②：看完完整内容后，判断「对这类内容」的感兴趣程度。

    用户决策（2026-12-12）：
      · 三档：一般 / 感兴趣 / 超感兴趣
      · 超感兴趣是对【同类型内容】感兴趣，不是标题
      · 三档决定后续：一般→结束本轮；感兴趣→继续下一条；超感兴趣→搜索同类

    ⭐ interests：主人的兴趣词（从记忆挖出的），必须作为上下文喂给 LLM，
       否则它只能按大众平均值判断，无法回答「主人对这类内容感不感兴趣」。

    返回 (level: str, topic: str)
      level: "一般" | "感兴趣" | "超感兴趣"
      topic: 同类型主题词（仅超感兴趣时有值，否则 ""）
    """
    t = (text or "").strip()
    if not t:
        return "一般", ""

    # ① LLM 判断（走插件 /chat，nostore）
    try:
        p = port or discover_plugin_port()
        if p:
            pet, surface = _pet_surface(p)
            interest_line = "、".join([w for w in (interests or []) if w][:8]) or "（暂无明确偏好）"
            prompt = ("你主人的兴趣是：%s\n\n"
                      "下面是一段视频的完整内容转录。请判断你主人对【这类内容】的感兴趣程度，"
                      "只回答三档之一：一般 / 感兴趣 / 超感兴趣。\n"
                      "如果内容与主人兴趣高度相关、且主人很可能想继续看同类 → 回答「超感兴趣」。\n"
                      "如果内容与主人兴趣有点关系但不强烈 → 回答「感兴趣」。\n"
                      "如果内容与主人兴趣无关、或主人不会想看更多同类 → 回答「一般」。\n"
                      "如果是「超感兴趣」，请在第二行再写一个「这类内容属于什么主题」（5-10 字）。\n"
                      "格式示例：\n超感兴趣\n手工艺术\n\n"
                      "内容：" % interest_line + t[:1500])
            url = ("http://127.0.0.1:%d%s/chat?pet=%s&surface=%s&nostore=1&plain=1"
                   % (p, PET_PATH_PREFIX,
                      urllib.parse.quote(str(pet or "main")),
                      urllib.parse.quote(str(surface or "web"))))
            r = _http_json(url, {"text": prompt}, timeout=20)
            if isinstance(r, dict) and r.get("ok"):
                ans = str(r.get("text") or "").strip()
                level = "一般"
                if "超感兴趣" in ans:
                    level = "超感兴趣"
                elif "感兴趣" in ans:
                    level = "感兴趣"
                # 主题词：第二行
                topic = ""
                parts = [x.strip() for x in ans.splitlines() if x.strip()]
                if level == "超感兴趣" and len(parts) >= 2:
                    # 取含「超感兴趣」那一行之后的第一个非空行
                    for i, ln in enumerate(parts):
                        if "超感兴趣" in ln:
                            if i + 1 < len(parts):
                                topic = parts[i + 1]
                            break
                    # 清理：去掉可能的标点/前缀
                    topic = re.sub(r"^[：:、\-\s]+", "", topic)[:20]
                log("   [深判] %s / 主题=%r" % (level, topic))
                return level, topic
    except Exception as e:
        log("   [深判] 异常: %s，按「一般」处理" % e)
    return "一般", ""


# ============================================================
# 写 bili-picks.json —— 把转录交给插件自己判断
# ============================================================
# 插件侧读法（voice-module.js）：
#   readBiliPicks() 只在 date 等于今天时返回 picks
#   biliPickLines(3) 取前 3 条，拼成 "- 《title》（UP：up；desc）"
#   然后注入碎碎念 prompt 的【今天在B站刷到的好玩东西】
#
# ⚠ 因此 desc 里不能有换行（会破坏 prompt 的列表格式），
#   而且不能太长（3 条一起塞 prompt，撑爆上下文）。

DESC_SEP = "｜"          # 原简介与转录之间的分隔符
EMPTY_DESCS = ("", "-", "—", "无", "暂无", "暂无简介")


def _sanitize_desc(s):
    """压成单行：换行/制表/连续空白全部变一个空格；去掉会破坏 prompt 的符号。"""
    s = (s or "").replace("\r", " ").replace("\n", " ").replace("\t", " ")
    s = re.sub(r"\s+", " ", s).strip()
    # 「【】」会被插件当成记忆段落标签，这里换成普通括号
    s = s.replace("【", "(").replace("】", ")")
    return s


def _clip(s, n):
    if n <= 0:
        return ""
    return s if len(s) <= n else s[:n]


def _today():
    return datetime.date.today().isoformat()


def build_merged_desc(original_desc, transcript):
    """新的 desc = 原desc + '｜' + 转录；原 desc 为空/'-' 时只用转录。

    两边都会先去换行、再按 transcriptMaxChars / descMaxChars 截断。
    """
    orig = _sanitize_desc(original_desc)
    if orig in EMPTY_DESCS:
        orig = ""
    tr = _sanitize_desc(transcript)
    tr = _clip(tr, int(CONFIG.get("transcriptMaxChars") or 200))

    if not tr:
        return _clip(orig, int(CONFIG.get("descMaxChars") or 400))
    if not orig:
        return tr

    budget = int(CONFIG.get("descMaxChars") or 400) - len(orig) - len(DESC_SEP)
    if budget <= 0:
        # 原简介本身就很长：保原简介，转录放不下就丢掉后半截
        return _clip(orig, int(CONFIG.get("descMaxChars") or 400))
    return orig + DESC_SEP + _clip(tr, budget)


def _load_picks_file():
    """读 bili-picks.json。不存在/坏掉 → 返回空骨架（永不抛）"""
    path = CONFIG["biliPicksPath"]
    skeleton = {"date": _today(), "at": int(time.time() * 1000), "picks": []}
    try:
        if not os.path.exists(path):
            log("   (bili-picks.json 不存在，将新建)")
            return skeleton, False
        with open(path, encoding="utf-8") as f:
            d = json.load(f)
        if not isinstance(d, dict) or not isinstance(d.get("picks"), list):
            log("   !! bili-picks.json 结构不认识，按空骨架处理")
            return skeleton, False
        return d, True
    except Exception as e:
        log("   !! 读 bili-picks.json 失败: %s" % e)
        return skeleton, False


def write_to_bili_picks(bvid, title, up, transcript, original_desc="-"):
    """把转录文字合并进 bili-picks.json。失败不抛异常，只记日志。

    规则：
      1) 必须合并写入 —— 绝不覆盖 picks 里其他视频
      2) 按 bvid 匹配：已有就更新它的 desc；没有就追加一条
      3) desc 里不许有换行（会破坏插件 prompt 的列表格式）
      4) 转录截断到 transcriptMaxChars
      5) date 不是今天 → 保留旧条目，但 date/at 换成今天的（插件只认今天）

    返回 dict: {"ok": bool, "action": "updated"/"appended"/"skipped"/"error",
                "desc": 新 desc, "descLen": int, "total": picks 条数, "reason": str}
    """
    result = {"ok": False, "action": "skipped", "desc": "", "descLen": 0,
              "total": 0, "reason": None}

    if not CONFIG.get("writePicksFile", True):
        result["reason"] = "writePicksFile=false，未写入"
        log("   (writePicksFile=false，跳过写 bili-picks.json)")
        return result

    new_desc = build_merged_desc(original_desc, transcript)
    result["desc"] = new_desc
    result["descLen"] = len(new_desc)

    if not _sanitize_desc(new_desc):
        result["reason"] = "合并后 desc 为空，未写入"
        log("   (合并后 desc 为空，跳过写 bili-picks.json)")
        return result

    try:
        data, existed = _load_picks_file()
        picks = data.get("picks") or []
        if not isinstance(picks, list):
            picks = []

        action = None
        for p in picks:
            if isinstance(p, dict) and p.get("bvid") == bvid:
                p["desc"] = new_desc
                # 原条目没有 url / title 时顺手补齐（插件只看到 title/up/desc）
                if not p.get("url"):
                    p["url"] = "https://www.bilibili.com/video/" + bvid
                if not p.get("title") and title:
                    p["title"] = _clip(_sanitize_desc(title), 60)
                if not p.get("up") and up:
                    p["up"] = _sanitize_desc(up)
                action = "updated"
                result["ok"] = True
                break

        if action is None:
            picks.append({
                "bvid": bvid,
                "title": _clip(_sanitize_desc(title) or bvid, 60),
                "up": _sanitize_desc(up),
                "desc": new_desc,
                "views": 0,
                "duration": 0,
                "url": "https://www.bilibili.com/video/" + bvid,
            })
            action = "appended"
            result["ok"] = True

        # 插件只认 date == 今天；旧日期要改成今天，但条目全部保留
        old_date = data.get("date")
        if old_date != _today():
            log("   (bili-picks.json 旧日期 %s → 改为 %s，条目全部保留)"
                % (old_date, _today()))
        data["date"] = _today()
        data["at"] = int(time.time() * 1000)
        data["picks"] = picks

        # 原子写：先写 .tmp 再 replace，避免插件事读到半截 JSON
        path = CONFIG["biliPicksPath"]
        os.makedirs(os.path.dirname(path), exist_ok=True)
        tmp = path + ".tmp"
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(data, f, ensure_ascii=False, indent=2)
        os.replace(tmp, path)

        result["action"] = action
        result["total"] = len(picks)
        log("   ★ 已写入 bili-picks.json（%s）: bvid=%s desc=%d 字，共 %d 条"
            % (action, bvid, len(new_desc), len(picks)))
        return result
    except Exception as e:
        result["action"] = "error"
        result["reason"] = str(e)[:120]
        log("   !! 写 bili-picks.json 失败（不影响本次浏览）: %s" % e)
        return result


# ============================================================
# 转录分批投喂（临时接管 bili-picks.json → /whisper → 还原）
#
# 接管不是「看视频期间持续占用」，而是「分批投喂」用的临时通道：
#   备份原文件 → 清空 picks → 每批写入 → POST /whisper 立即说一次
#   → 全部喂完 → 逐字节还原 → 碎碎念恢复常态
# 还原挂在调用方的 try/finally 里，任何异常/中断都必须还原。
# ============================================================
PET_PATH_PREFIX = "/dsh-pet-7340"
_PLUGIN_PORT_CACHE = {"port": None, "at": 0.0}
_PLUGIN_PORT_TTL = 600.0          # 命中后 10 分钟内复用，失败不缓存

# 切分时优先在这些字符之后断开（句读/空白），避免把词切成两半
_CHUNK_BREAKS = u"。！？；!?;\n\r\t,.，、：:…）)】」』》"


def _sha256_bytes(b):
    return hashlib.sha256(b or b"").hexdigest()


def chunk_transcript(text, max_chars=1200):
    """把长转录按 max_chars 切成多批。**不截断内容，是切分**。

    返回 [(批次号, 文本片段), ...]，批次号从 1 开始。
    保证：''.join(片段) == 原文（一个字都不丢，验收基线）。
    """
    text = text if isinstance(text, str) else ""
    if not text:
        return []
    try:
        max_chars = int(max_chars)
    except Exception:
        max_chars = 1200
    if max_chars <= 0:
        max_chars = 1200

    out = []
    n = len(text)
    i = 0
    while i < n:
        left = n - i
        if left <= max_chars:
            out.append(text[i:])
            break
        hard_end = i + max_chars
        # 在最后 40% 的窗口里回退找句读；找不到就硬切（保证有进展）
        floor = i + max(1, int(max_chars * 0.6))
        cut = -1
        for j in range(hard_end, floor - 1, -1):
            if text[j - 1] in _CHUNK_BREAKS:
                cut = j
                break
        if cut <= i:
            cut = hard_end
        out.append(text[i:cut])
        i = cut
    return [(k + 1, seg) for k, seg in enumerate(out)]


def takeover_bili_picks():
    """临时接管 bili-picks.json。

    ① 读原文件字节存进备份（不存在则记 existed=False）
    ② 把 picks 清空、date 改成今天（插件只认今天）
    ③ 返回备份对象（含原始字节 + sha256 + 是否原本存在）

    备份对象里 readOk=False 表示「没读到原文件」，此时 restore 会跳过，
    避免在不知道原内容的情况下误删文件。
    """
    path = CONFIG["biliPicksPath"]
    backup = {"path": path, "existed": False, "bytes": None,
              "sha256": None, "readOk": False, "at": int(time.time())}

    # ① 备份
    try:
        if os.path.exists(path):
            with open(path, "rb") as f:
                raw = f.read()
            backup["existed"] = True
            backup["bytes"] = raw
            backup["sha256"] = _sha256_bytes(raw)
            backup["readOk"] = True
            log("   [接管] 已备份 bili-picks.json %d 字节 sha256=%s"
                % (len(raw), backup["sha256"][:16]))
        else:
            backup["readOk"] = True
            log("   [接管] bili-picks.json 不存在（还原时将保持「不存在」）")
    except Exception as e:
        log("   !![接管] 备份失败，放弃接管（不会改动原文件）: %s" % e)
        return backup

    # ② 清空 + ③ date=今天
    try:
        data = {"date": _today(), "at": int(time.time() * 1000), "picks": []}
        os.makedirs(os.path.dirname(path), exist_ok=True)
        tmp = path + ".tmp"
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(data, f, ensure_ascii=False, indent=2)
        os.replace(tmp, path)
        log("   [接管] 已清空 picks，date=%s（插件只认今天）" % _today())
    except Exception as e:
        log("   !![接管] 清空 bili-picks.json 失败: %s（仍会尝试还原）" % e)
    return backup


def restore_bili_picks(backup):
    """把备份原样写回。

    - 原本存在 → 写入原始字节，并校验 SHA256 / 逐字节一致
    - 原本不存在 → 删除文件（保持「不存在」）
    - 失败不抛异常，只记日志（返回 False）
    """
    if not isinstance(backup, dict) or not backup.get("readOk"):
        log("   !![还原] 无可用备份，跳过（不动 bili-picks.json）")
        return False
    path = backup.get("path") or CONFIG["biliPicksPath"]
    try:
        if backup.get("existed"):
            raw = backup.get("bytes")
            if raw is None:
                log("   !![还原] 备份字节缺失，跳过（避免破坏原文件）")
                return False
            tmp = path + ".tmp"
            with open(tmp, "wb") as f:
                f.write(raw)
            os.replace(tmp, path)
            with open(path, "rb") as f:
                now_raw = f.read()
            want = backup.get("sha256") or _sha256_bytes(raw)
            now = _sha256_bytes(now_raw)
            same = (now_raw == raw) and (now == want)
            log("   [还原] 写回 %d 字节" % len(now_raw))
            log("   [还原] 原 sha256 = %s" % want[:16])
            log("   [还原] 现 sha256 = %s  → %s"
                % (now[:16], "逐字节一致 OK" if same else "不一致 FAIL"))
            return same
        else:
            if os.path.exists(path):
                os.remove(path)
                log("   [还原] 原本不存在 → 已删除 bili-picks.json")
            else:
                log("   [还原] 原本不存在 → 文件也不存在，无需删除")
            return True
    except Exception as e:
        log("   !![还原] 失败: %s" % e)
        return False


# ---- 插件端口探测（进程链 → netstat → 候选端口 → /dsh-pet-7340/config 验证）----
def _parent_pid_chain(depth=5):
    """从当前进程向上追父进程链（拿不到就返回空列表）"""
    chain = []
    try:
        pid = os.getpid()
        script = ("$p=%d;$o=@();for($i=0;$i -lt %d;$i++){"
                  "$pr=Get-CimInstance Win32_Process -Filter \"ProcessId=$p\" "
                  "-ErrorAction SilentlyContinue;if(-not $pr){break};"
                  "$p=$pr.ParentProcessId;if(-not $p -or $p -le 4){break};$o+=$p};"
                  "($o -join ',')" % (pid, depth))
        out = subprocess.run(
            ["powershell", "-NoProfile", "-NonInteractive", "-Command", script],
            capture_output=True, timeout=8)
        text = (out.stdout or b"").decode("utf-8", "replace")
        for s in re.split(r"[,\r\n]+", text):
            s = s.strip()
            if s.isdigit():
                chain.append(int(s))
    except Exception:
        pass
    return chain


def _listening_ports_of_pids(pids):
    """netstat 解析：属于这些 pid 的 LISTENING 端口（失败返回空）"""
    out_ports = []
    if not pids:
        return out_ports
    targets = set(str(p) for p in pids)
    try:
        r = subprocess.run(["netstat", "-ano", "-p", "TCP"],
                           capture_output=True, timeout=10)
        text = (r.stdout or b"").decode("utf-8", "replace")
        seen = set()
        for line in text.splitlines():
            if "LISTENING" not in line:
                continue
            parts = line.split()
            if len(parts) < 5 or parts[-1] not in targets:
                continue
            m = re.search(r":(\d+)$", parts[1])
            if not m:
                continue
            p = int(m.group(1))
            if p in seen:
                continue
            seen.add(p)
            out_ports.append(p)
    except Exception:
        pass
    return out_ports


def _scan_all_listening_ports():
    """列出本机所有处于 LISTENING 的 TCP 端口（去重、排序）。
    用于 discover_plugin_port 的最后兜底：候选为空时逐个验业务指纹。
    排除已知的系统端口，减少探测次数。"""
    out = []
    try:
        # netstat 比 Get-NetTCPConnection 快很多
        r = subprocess.run(["netstat", "-ano", "-p", "TCP"],
                           capture_output=True, timeout=8)
        text = (r.stdout or b"").decode("utf-8", "replace")
        skip = {80, 135, 139, 443, 445, 902, 912, 5938}   # 常见的系统/无关端口
        for line in text.splitlines():
            if "LISTENING" not in line:
                continue
            parts = line.split()
            if len(parts) < 2:
                continue
            addr = parts[1]
            if ":" not in addr:
                continue
            try:
                port = int(addr.rsplit(":", 1)[1])
            except Exception:
                continue
            if port in skip or port in out:
                continue
            # 只保留本机回环/任意地址上的高位端口（DSH 端口通常 1000-65535）
            if port < 1000:
                continue
            out.append(port)
        out.sort()
    except Exception:
        pass
    return out


def _probe_plugin(port):
    """GET /dsh-pet-7340/config 必须 2xx 且带 main.pets 才算插件端口"""
    try:
        raw = urllib.request.urlopen(
            "http://127.0.0.1:%d%s/config" % (port, PET_PATH_PREFIX), timeout=3).read()
        j = json.loads(raw.decode("utf-8", "replace"))
        pets = ((j or {}).get("main") or {}).get("pets")
        return isinstance(pets, list) and len(pets) > 0
    except Exception:
        return False


def discover_plugin_port(force=False):
    """探测插件端口。成功返回端口并缓存；失败返回 None（不缓存，下次可重试）"""
    now = time.time()
    cached = _PLUGIN_PORT_CACHE.get("port")
    if not force and cached and (now - _PLUGIN_PORT_CACHE.get("at", 0)) < _PLUGIN_PORT_TTL:
        return cached

    cands = []
    try:
        explicit = int(CONFIG.get("pluginPort") or 0)
    except Exception:
        explicit = 0
    if explicit > 0:
        cands.append(explicit)
    cands.extend(_listening_ports_of_pids(_parent_pid_chain()))
    for p in (CONFIG.get("pluginPortCandidates") or []):
        try:
            cands.append(int(p))
        except Exception:
            pass

    # ⭐ 兜底 A：环境变量（helper spawn 时可注入 DSH_WEB_URL 或 DSH_PLUGIN_PORT）
    try:
        for env_key in ("DSH_PLUGIN_PORT", "DSH_WEB_URL"):
            v = os.environ.get(env_key) or ""
            if v:
                m = re.search(r":(\d{2,5})", v) if ":" in v else re.match(r"^(\d{2,5})$", v)
                if m:
                    cands.append(int(m.group(1)))
    except Exception:
        pass

    # ⭐ 兜底 B：扫本机所有 LISTENING 端口，逐个验业务指纹（最慢但最可靠）
    #          只在前面所有候选都为空时启用，避免每次都扫（多花 1-3 秒）
    if not cands:
        log("   [插件] 候选为空，扫描全部监听端口...")
        try:
            cands.extend(_scan_all_listening_ports())
        except Exception as e:
            log("   [插件] 扫描监听端口失败: %s" % e)

    tried = []
    for p in cands:
        if p in tried:
            continue
        tried.append(p)
        if _probe_plugin(p):
            _PLUGIN_PORT_CACHE["port"] = p
            _PLUGIN_PORT_CACHE["at"] = now
            log("   [插件] 端口探测成功: %d" % p)
            return p
    log("   [插件] 端口探测失败（试过 %s）"
        % (", ".join(str(x) for x in tried) if tried else "无候选"))
    return None


def _pet_surface(port):
    """取 pet/surface，让请求匹配插件的 display 配置"""
    try:
        raw = urllib.request.urlopen(
            "http://127.0.0.1:%d%s/config" % (port, PET_PATH_PREFIX), timeout=4).read()
        j = json.loads(raw.decode("utf-8", "replace"))
        pets = ((j or {}).get("main") or {}).get("pets") or []
        if pets and isinstance(pets[0], dict):
            return (pets[0].get("id") or "main", pets[0].get("display") or "web")
    except Exception:
        pass
    return ("main", "web")


def trigger_whisper(timeout=None):
    """POST /whisper 让插件立刻读 bili-picks.json 并说一次。永不抛异常。

    返回 {"ok","status","text","reason","port","url"}。
    超时/连接失败只记日志，由调用方继续下一批。
    """
    res = {"ok": False, "status": None, "text": None,
           "reason": None, "port": None, "url": None}
    if not CONFIG.get("feedEnabled", True):
        res["reason"] = "feedEnabled=false"
        return res
    try:
        tsec = float(timeout if timeout is not None else
                     (CONFIG.get("whisperTimeoutSeconds") or 30))
    except Exception:
        tsec = 30.0

    def _post(port):
        pet, surface = _pet_surface(port)
        url = ("http://127.0.0.1:%d%s/whisper?pet=%s&surface=%s"
               % (port, PET_PATH_PREFIX,
                  urllib.parse.quote(pet), urllib.parse.quote(surface)))
        req = urllib.request.Request(
            url, data=b"{}", method="POST",
            headers={"Content-Type": "application/json"})
        with urllib.request.urlopen(req, timeout=tsec) as r:
            status = r.getcode()
            body = r.read().decode("utf-8", "replace")
        j = {}
        if body.strip():
            try:
                j = json.loads(body)
            except Exception:
                j = {}
        return status, j, url

    port = discover_plugin_port()
    if not port:
        res["reason"] = "插件端口探测失败，跳过投喂"
        log("   !![投喂] %s" % res["reason"])
        return res

    res["port"] = port
    try:
        status, j, url = _post(port)
        res["url"] = url
        res["status"] = status
        res["ok"] = bool(j.get("ok"))
        res["text"] = j.get("text")
        if not res["ok"]:
            res["reason"] = j.get("reason") or j.get("message") or "插件返回 ok=false"
        return res
    except urllib.error.HTTPError as e:
        res["status"] = e.code
        res["reason"] = "HTTP %s" % e.code
    except Exception as e:
        # 端口可能变了（DSH 重启）：清缓存重探一次
        res["reason"] = "%s: %s" % (type(e).__name__, str(e)[:80])
        log("   !![投喂] /whisper 第一次失败: %s，重探端口再试一次" % res["reason"])
        port2 = discover_plugin_port(force=True)
        if port2:
            res["port"] = port2
            try:
                status, j, url = _post(port2)
                res["url"] = url
                res["status"] = status
                res["ok"] = bool(j.get("ok"))
                res["text"] = j.get("text")
                if not res["ok"]:
                    res["reason"] = j.get("reason") or "插件返回 ok=false"
                return res
            except Exception as e2:
                res["reason"] = "%s: %s" % (type(e2).__name__, str(e2)[:80])
        return res
    log("   !![投喂] %s" % res["reason"])
    return res


def feed_batch(batch_idx, batch_total, chunk, title, bvid):
    """投喂一批：写 bili-picks.json（只这批，desc=纯转录）→ POST /whisper。

    返回 {"ok","descLen","items","status","text","reason","batch","total"}
    不抛异常；失败只记日志，由调用方继续下一批。
    """
    res = {"ok": False, "descLen": 0, "items": 0, "status": None,
           "text": None, "reason": None, "batch": batch_idx, "total": batch_total}
    max_chars = int(CONFIG.get("feedBatchMaxChars") or 1200)
    max_items = max(1, int(CONFIG.get("feedBatchMaxItems") or 3))

    # desc 只放转录：不要简介，不要 '｜' 分隔符
    desc = _sanitize_desc(chunk)          # 压成单行 + 【】→()
    desc = desc.replace(u"【", "").replace(u"】", "")   # 硬要求：彻底去掉【】
    desc = re.sub(r"\s+", " ", desc).strip()
    if not desc:
        res["reason"] = "批次内容为空"
        log("   !![投喂] 第 %d/%d 批内容为空，跳过" % (batch_idx, batch_total))
        return res
    if len(desc) > max_chars:
        log("   !![投喂] 第 %d/%d 批 %d 字 > 上限 %d（切分异常，仍照发）"
            % (batch_idx, batch_total, len(desc), max_chars))
    res["descLen"] = len(desc)

    items = [{
        "bvid": bvid,
        "title": _clip(_sanitize_desc(title) or bvid, 60),
        "up": "",
        "desc": desc,
        "views": 0,
        "duration": 0,
        "url": "https://www.bilibili.com/video/" + bvid,
    }][:max_items]
    res["items"] = len(items)

    # ① 写入这一批（date 必须是今天，否则插件读不到）
    try:
        path = CONFIG["biliPicksPath"]
        data = {"date": _today(), "at": int(time.time() * 1000), "picks": items}
        os.makedirs(os.path.dirname(path), exist_ok=True)
        tmp = path + ".tmp"
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(data, f, ensure_ascii=False, indent=2)
        os.replace(tmp, path)
        log("   [投喂] 第 %d/%d 批已写入：%d 条 %d 字（desc 含换行=%s，含｜=%s）"
            % (batch_idx, batch_total, len(items), len(desc),
               "\n" in desc, u"｜" in desc))
    except Exception as e:
        res["reason"] = "写 bili-picks.json 失败: %s" % e
        log("   !![投喂] %s" % res["reason"])
        return res

    # ② 让它立刻读并说一次
    w = trigger_whisper()
    res["status"] = w.get("status")
    res["text"] = w.get("text")
    res["ok"] = bool(w.get("ok"))
    res["port"] = w.get("port")
    if w.get("ok"):
        log("   [投喂] 第 %d/%d 批 /whisper HTTP %s → 《%s》"
            % (batch_idx, batch_total, w.get("status"), (w.get("text") or "")[:80]))
    else:
        res["reason"] = w.get("reason")
        log("   !![投喂] 第 %d/%d 批 /whisper 未成功（HTTP %s）: %s"
            % (batch_idx, batch_total, w.get("status"), w.get("reason")))
    return res


def feed_transcript_in_batches(transcript, title, bvid):
    """把长转录分批投喂给插件；**无论如何都还原** bili-picks.json。

    返回汇总 dict（含每批字数、/whisper 返回、还原校验结果）。
    """
    summary = {"enabled": bool(CONFIG.get("feedEnabled", True)),
               "batches": 0, "fed": 0, "ok": False, "chunkLens": [],
               "whisper": [], "restored": False, "restoreSha256": None,
               "reason": None}
    if not summary["enabled"]:
        summary["reason"] = "feedEnabled=false"
        return summary

    max_chars = int(CONFIG.get("feedBatchMaxChars") or 1200)
    chunks = chunk_transcript(transcript, max_chars)
    summary["chunkLens"] = [len(seg) for _, seg in chunks]
    summary["batches"] = len(chunks)
    if not chunks:
        summary["reason"] = "转录为空"
        return summary

    log("   [投喂] 转录 %d 字 → 切 %d 批（每批 ≤%d 字）"
        % (len(transcript), len(chunks), max_chars))
    log("   [投喂] 各批字数: %s（合计 %d = 原文 %d，%s）"
        % (summary["chunkLens"], sum(summary["chunkLens"]), len(transcript),
           "未丢字" if sum(summary["chunkLens"]) == len(transcript) else "字数不符"))

    backup = takeover_bili_picks()
    try:
        for idx, seg in chunks:
            r = feed_batch(idx, len(chunks), seg, title, bvid)
            summary["whisper"].append(r)
            if r.get("ok"):
                summary["fed"] += 1
            if idx < len(chunks):
                time.sleep(0.6)          # 给它一点时间说完，别把气泡叠在一起
    except BaseException as e:           # 含 KeyboardInterrupt，一律往下走还原
        summary["reason"] = "投喂中断: %s" % (type(e).__name__)
        log("   !![投喂] 中断（%s），继续还原" % e)
    finally:
        summary["restored"] = restore_bili_picks(backup)
        try:
            if os.path.exists(CONFIG["biliPicksPath"]):
                with open(CONFIG["biliPicksPath"], "rb") as f:
                    summary["restoreSha256"] = _sha256_bytes(f.read())
        except Exception:
            pass

    summary["ok"] = bool(summary["restored"] and summary["fed"] > 0)
    log("   [投喂] 完成：%d/%d 批成功说话；还原=%s"
        % (summary["fed"], summary["batches"],
           "OK" if summary["restored"] else "FAIL"))
    return summary


# ============================================================
# 主流程
# ============================================================
def main():
    dry_run = "--dry-run" in sys.argv
    reset = "--reset" in sys.argv
    use_emotion = "--no-emotion" not in sys.argv
    use_picks = "--no-picks" not in sys.argv
    force = "--force" in sys.argv
    if not use_picks:
        CONFIG["writePicksFile"] = False

    os.makedirs(HERE, exist_ok=True)

    # ---- 运行锁（防自己叠自己）----
    lock = RunLock()
    if not force:
        if not lock.acquire():
            log(">> 已有一个 autobrowse 在跑（%s 里记着 pid），本次退出" % CONFIG["lockPath"])
            return 0
        log(">> 已获得运行锁 %s" % CONFIG["lockPath"])

    try:
        return _run(dry_run, reset, use_emotion, use_picks, force)
    finally:
        lock.release()


def _run(dry_run, reset, use_emotion, use_picks, force):
    # ⓪ 设置页总开关：关 = 不再自动触发；--force（插件「刷新视频」按钮）绕过
    if not CONFIG.get("enabled", True) and not force:
        log(">> 自主刷B站已关闭（可在设置页开启；手动刷新不受影响）")
        return 0

    st = load_state()
    if reset:
        st = default_state()
        save_state(st)
        log(">> --reset: 已重置当日状态")

    log("=" * 60)
    log("B站自主浏览 阶段 2+4（无 LLM、无规则判断）启动")
    log("=" * 60)
    log("CONFIG:")
    for k in ("dailyMinutesBudget", "perVideoJudgeSeconds", "maxVideosPerRun",
              "maxRunsPerDay", "processVolume", "minAudioPeak", "loadWaitSeconds",
              "transcriptMaxChars", "descMaxChars", "writePicksFile",
              "feedEnabled", "feedBatchMaxChars", "feedBatchMaxItems",
              "whisperTimeoutSeconds"):
        log("   %-22s = %s" % (k, CONFIG.get(k)))
    log("   %-22s = %s" % ("情绪回写", "开" if use_emotion else "关（--no-emotion）"))
    log("   %-22s = %s" % ("写 bili-picks", "开" if use_picks else "关（--no-picks）"))
    log("   %-22s = %s" % ("bili-picks 路径", CONFIG["biliPicksPath"]))
    log("-" * 60)
    remaining = max(0, CONFIG["dailyMinutesBudget"] - st["usedMinutes"])
    log("今日已用: %d 分钟 / 上限 %d 分钟 → 剩余 %d 分钟"
        % (st["usedMinutes"], CONFIG["dailyMinutesBudget"], remaining))
    log("今日已运行: %d 次 / 上限 %d 次" % (st["runs"], CONFIG["maxRunsPerDay"]))
    log("已看过: %d 个视频" % len(st["seenBvids"]))

    if not force:
        if remaining <= 0:
            log(">> 当天额度已用完，退出")
            return 0
        if st["runs"] >= CONFIG["maxRunsPerDay"]:
            log(">> 当天运行次数已达上限 %d，退出" % CONFIG["maxRunsPerDay"])
            return 0

    # ---- 中断检测基线：开工时记下用户最后一条消息 ----
    interrupt = Interrupt()
    log("中断基线: 用户最后一条消息 ts=%s" % (interrupt.baseline or "无"))

    # ---- 1. 情绪 ----
    emotion, emo_raw = read_emotion()
    live = emotion_state()
    log("-" * 60)
    log("情绪: %s（文件） / %s（模块实时）"
        % (emotion, (live or {}).get("current", "模块不可用")))
    log("搜索方向(情绪): %s" % ", ".join(EMOTION_KEYWORDS.get(emotion, [])))

    # ---- 2. 兴趣（阶段 2：记忆为主，配置为辅，纯代码无 LLM）----
    interests, interest_meta = [], {}
    if "--no-interest" in sys.argv:
        log(">> --no-interest: 不提取兴趣，只用情绪词")
    else:
        log("-" * 60)
        log("从记忆提取兴趣（纯代码挖掘，无 LLM）...")
        try:
            import interest as interest_mod
            interest_meta = interest_mod.extract_interests()
            interests = interest_meta.get("interests") or []
            log("兴趣 %d 个（来源 %s，耗时 %.2fs）: %s"
                % (len(interests), interest_meta.get("source"),
                   interest_meta.get("elapsedSec") or 0, ", ".join(interests)))
            if interest_meta.get("error"):
                log("   注: %s" % interest_meta["error"])
        except Exception as e:
            log("!! 兴趣提取失败（降级到配置兜底词）: %s" % e)
            interests = list(CONFIG.get("fallbackInterests") or [])
            interest_meta = {"source": "config-fallback", "error": str(e)[:80]}

    # ---- 3. 搜索 ----
    log("-" * 60)
    log("搜索候选...")
    client = BiliClient()
    if CONFIG["searchWarmup"]:
        log("   预热 session（访问首页拿 buvid，否则 412）...")
    client.warmup()
    cands = collect_candidates(client, emotion, set(st["seenBvids"]),
                               interests=interests, interrupt=interrupt)

    log("-" * 60)
    log("候选视频 %d 个：" % len(cands))
    for i, c in enumerate(cands[:25], 1):
        m, s = divmod(c["durationSec"], 60)
        log("  %2d. [%s] %02d:%02d  play=%-9s 《%s》  (%s|%s)"
            % (i, c["bvid"], m, s, c["play"], c["title"][:40],
               c["author"][:14], c.get("kwKind", "-")))
    if not cands:
        log(">> 没有候选视频，退出")
        return 0

    if dry_run:
        log(">> --dry-run: 到此为止，不打开浏览器")
        return 0

    # ---- 4. 真正打开 ----
    log("-" * 60)
    log("开始逐个尝试（剩余额度 %d 分钟）" % remaining)
    AudioUtilities, np, sc = _import_audio()
    log("音频栈就绪（pycaw 已先于 soundcard 初始化）")

    st["runs"] += 1
    save_state(st)

    attempts = 0
    no_content_streak = 0
    full_watched = 0          # ④：本次已看完的完整视频数（上限 maxFullWatch）
    results = []
    # ⭐ 超感兴趣扩展用：记录本轮所有出现过的 bvid（初始候选 + 动态追加），防重复
    seen_bvids = set(c["bvid"] for c in cands)

    for c in cands:
        # 判断②（看完完整内容后的三档）本条的判定结果，默认空
        deep_level, deep_topic = "", ""
        if attempts >= CONFIG["maxVideosPerRun"]:
            log(">> 达到单次尝试上限 %d，停止" % CONFIG["maxVideosPerRun"])
            break
        if interrupt.should_stop():
            log(">> ✋ %s，本次浏览提前结束" % interrupt.reason)
            break
        remaining = max(0, CONFIG["dailyMinutesBudget"] - st["usedMinutes"])
        if remaining <= 0:
            log(">> 额度用完，停止")
            break

        # 额度预筛：只是「剩余额度够不够试一下」的粗筛，不等于真实计费。
        # 用户决策 3B：真实记账只算实际播放秒数（见循环后 played_total），
        # 所以这里不能因为时长长就整条跳过——否则永远看不满 maxFullWatch 个完整视频。
        # 只要有 1 分钟以上额度就允许尝试（完整播放时长会被 min(时长, 剩余秒数) 截断）。
        # remaining>0 已在上方 L2082 保证，这里不再重复判断。

        attempts += 1
        log("")
        log("=" * 60)
        log("[%d] %s  (剩余额度 %d 分钟，实际按播放计)" % (attempts, c["bvid"], remaining))
        log("     《%s》" % c["title"][:60])
        log("     时长 %ds  play=%s  关键词=%s(%s)"
            % (c["durationSec"], c["play"], c["keyword"], c.get("kwKind", "-")))

        proc = None
        tree = set()
        tv = None
        clamper = None
        restore_vol = 1.0
        orig_vol = None
        peak = 0.0
        text = ""
        ok = False
        reason = ""
        picks_res = {}
        written = False
        emo = None
        played_total = 0.0       # 3B：本视频实际播放秒数（只算播放，转录不算）
        try:
            proc, tree = launch_video(c["bvid"])

            # ⭐ 立刻启动音量压低器：视频一开始出声就压到 processVolume，不再等 loadWaitSeconds
            clamper = VolumeClamper(
                AudioUtilities,
                lambda: all_pids_of(proc, tree),
                CONFIG["processVolume"],
            ).start()
            try:
                # 等加载 + 播放开始，期间轮询音频会话
                log("     等待加载 %ds ..." % CONFIG["loadWaitSeconds"])
                sess = []
                for waited in range(0, CONFIG["loadWaitSeconds"], 3):
                    time.sleep(3)
                    if interrupt.should_stop():
                        log("     ✋ %s" % interrupt.reason)
                        break
                    live_pids = all_pids_of(proc, tree)
                    sess = browser_audio_sessions(AudioUtilities, live_pids)
                    if sess:
                        log("     t=%2ds 找到浏览器音频会话 %d 个" % (waited + 3, len(sess)))
                        break
                    log("     t=%2ds 暂无音频会话" % (waited + 3))

                if interrupt.should_stop():
                    reason = "中断: %s" % interrupt.reason
                elif not sess:
                    log("     !! 全程没有音频会话（视频可能未播放/被限流），跳过")
                    reason = "无音频会话"
                else:
                    # 选最新/最响的那个会话：优先取有声音的
                    target = None
                    for s in sess:
                        try:
                            if s.SimpleAudioVolume.GetMasterVolume() > 0:
                                target = s
                                break
                        except Exception:
                            pass
                    target = target or sess[0]
                    tv = target.SimpleAudioVolume
                    try:
                        # ⭐ 固定初始值 1.0，不读当前值 —— 避免"上次残留的 0.08 被当成原值"导致永久卡住
                        orig_vol = 1.0
                        log("     目标会话 pid=%s（强制基准音量=%.2f，不读残留值）"
                            % (target.ProcessId, orig_vol))
                        # clamper 已在后台持续压低；这里只做一次确认并把目标会话纳入恢复集
                        tv.SetMasterVolume(CONFIG["processVolume"], None)
                        log("     已调低到 %.3f（用户几乎听不到，但 loopback 仍可录）"
                            % CONFIG["processVolume"])
                        time.sleep(0.5)
                        log("     确认当前音量=%.3f" % tv.GetMasterVolume())
                    except Exception as e:
                        log("     !! 调音量失败: %s" % e)
                        tv = None

                    # 录音（20 秒判断用）
                    log("     录 %ds ..." % CONFIG["perVideoJudgeSeconds"])
                    peak, wav = record_audio(sc, np, CONFIG["perVideoJudgeSeconds"],
                                             all_pids_of(proc, tree), AudioUtilities)
                    log("     ★ 录音峰值 = %.5f （阈值 %.5f）" % (peak, CONFIG["minAudioPeak"]))

                    # ⭐ 2026-12-12 改造：不再暂停视频（空格 toggle 不可靠）。
                    #    视频继续播放；20 秒录音只用于判断，后续「看完」继续在同一播放流上录。
                    #    转录期间约 8 秒音频丢失（用户已确认可接受）。
                    #    VolumeClamper 继续在后台把音量压到 processVolume，全程几乎听不到。
                    restore_vol = 0.0    # 最终静音（浏览器马上就关，别再出声）

                    if peak < CONFIG["minAudioPeak"]:
                        log("     !! 峰值过低，判定无效音频，跳过转录")
                        text = ""
                    else:
                        log("     转录中...")
                        text = transcribe(wav)
                        log("     ★ 转录文字: 《%s》" % (text[:200] if text else "(空)"))

                    # ---- ② + ⑨：判断这段（20秒）转录值不值得看完整视频 ----
                    # ⑨ 的 LLM 判断已并入 judge_auto（LLM 优先 → 规则兜底）
                    worth, judge_note = judge_auto(text)
                    log("     ★ 判断: %s (%s)" % ("值得看" if worth else "不值得", judge_note))

                    if worth:
                        # ---- ④：最多看 maxFullWatch 个完整视频 ----
                        max_full = int(CONFIG.get("maxFullWatch", 3) or 3)
                        if full_watched < max_full:
                            # ⭐ 目标时长 = 视频时长 - 已录的20秒，受 maxWatchSeconds 与剩余额度双重限制
                            _max_watch = float(CONFIG.get("maxWatchSeconds", 600) or 600)
                            _dur = float(c.get("durationSec") or 0) or float(CONFIG["perVideoJudgeSeconds"])
                            target_secs = max(0.0, _dur - float(CONFIG["perVideoJudgeSeconds"]))
                            target_secs = min(target_secs, _max_watch, max(0.0, float(remaining) * 60.0))
                            log("     [看完] 判定值得，继续录剩余 %.0f 秒（视频总时长 %.0f 秒）"
                                % (target_secs, _dur))
                            f_peak, f_wav, f_played, f_ok, f_stop = record_continuous(
                                proc, tree, target_secs, sc, np, AudioUtilities,
                                interrupt=interrupt,
                                silence_limit=float(CONFIG.get("watchSilenceLimitSec", 15) or 15))
                            log("     [看完] 续录 %.1f 秒（峰值 %.5f, ok=%s, 原因=%s）"
                                % (f_played, f_peak, f_ok, f_stop))
                            # 完整转录：⚠ 不拼接 wav_a 与 wav_b（格式/采样率要一致才安全），
                            #   只用续录的 f_wav 转录；续录失败才退回 20 秒转录（text 保持原值）。
                            full_text = ""
                            if f_wav and f_ok:
                                log("     [看完] 转录完整音频...")
                                full_text = transcribe(f_wav)
                            if full_text:
                                f_usable, f_note = is_usable_transcript(full_text)
                                if f_usable:
                                    deep_level, deep_topic = judge_deep(full_text, interests)
                                    log("     [看完] 完整内容判定: %s（主题=%r）"
                                        % (deep_level, deep_topic))
                                    text = full_text
                                else:
                                    log("     [看完] 完整转录不可用(%s)，沿用 20 秒转录" % f_note)
                            else:
                                log("     [看完] 未拿到完整音频，沿用 20 秒转录")
                            full_watched += 1
                            # 记账：played = 已录的 20 秒 + 实际续录秒数
                            played_total = max(0.0, f_played) + float(CONFIG["perVideoJudgeSeconds"])
                            cost_min = max(1, int(round(played_total / 60.0)))
                            log("     [记账] 按播放 %.1f 秒计 %d 分钟" % (played_total, cost_min))
                        else:
                            log("     [看完] 本次已看满 %d 个完整视频，跳过完整播放，沿用 20 秒转录"
                                % max_full)
                    else:
                        log("     [判断] 不值得看完整视频，跳过（不投喂）")
                        ok = False
                        reason = "判断不值得: %s" % judge_note

                    # ---- 只有「值得」或「已看满上限」才投喂；不值得直接跳过 ----
                    if worth:
                        ok, reason = is_usable_transcript(text)
                        log("     ★ 转录门槛: %s (%s)" % ("可用" if ok else "不可用", reason))

                        if ok:
                            if CONFIG.get("feedEnabled", True):
                                # ⭐ 分批投喂：临时接管 → 每批 /whisper → 必然还原
                                log("     ★ 分批投喂转录给插件（临时接管 bili-picks.json）...")
                                feed_sum = feed_transcript_in_batches(
                                    text, c["title"], c["bvid"])
                                picks_res = {
                                    "ok": bool(feed_sum.get("ok")),
                                    "action": "fed%s" % (
                                        "Restored" if feed_sum.get("restored") else "RestoreFail"),
                                    "descLen": (feed_sum.get("chunkLens") or [0])[0],
                                    "total": feed_sum.get("batches"),
                                    "feed": feed_sum,
                                }
                                written = bool(feed_sum.get("ok"))
                                log("     ★ 投喂摘要: 批数=%s 字数=%s 成功=%s/%s 还原=%s sha=%s"
                                    % (feed_sum.get("batches"), feed_sum.get("chunkLens"),
                                       feed_sum.get("fed"), feed_sum.get("batches"),
                                       "OK" if feed_sum.get("restored") else "FAIL",
                                       (feed_sum.get("restoreSha256") or "-")[:16]))
                            else:
                                log("     ★ 写 bili-picks.json（供插件自判）...")
                                picks_res = write_to_bili_picks(
                                    c["bvid"], c["title"], c["author"], text,
                                    original_desc=(c.get("desc") or "-"))
                                written = bool(picks_res.get("ok"))
                            if written:
                                log("     ★ desc 实际长度 %d 字（无换行=%s）"
                                    % (picks_res.get("descLen") or 0,
                                       "\n" not in (picks_res.get("desc") or "")))
                            else:
                                log("     !! 未写入: %s" % picks_res.get("reason"))

                        # ---- 阶段 1 能力：看完视频后更新情绪 ----
                        if use_emotion and text:
                            log("     情绪回写（/emotion/observe）...")
                            emo = update_emotion_from_text(text)
                            if emo.get("ok"):
                                log("     ★ 视频内容情绪 = %s (score=%s)"
                                    % (emo.get("videoEmotion"), emo.get("score")))
                                log("     ★ 情绪状态: %s -> %s  动画=%s"
                                    % (emo.get("before"), emo.get("after"), emo.get("anim")))
                            else:
                                log("     !! 情绪未更新: %s" % emo.get("reason"))
            finally:
                # ⭐ 无论成功/异常/中断，都停掉音量监视线程（防线程泄漏）
                try:
                    clamper.stop(restore=False)
                except Exception:
                    pass
        except Exception as e:
            log("   !! 处理 [%s] 异常: %s" % (c["bvid"], e))
            traceback.print_exc()
            reason = "异常: %s" % str(e)[:60]
        finally:
            # ⭐ 兜底：无论走到哪，都确保 clamper 线程已停止（防线程泄漏）
            if clamper is not None:
                try:
                    clamper.stop(restore=False)
                except Exception:
                    pass
            # ⭐ 恢复音量：默认 1.0（消除 0.08 残留）；但若本次录音后「暂停未生效」，
            #    restore_vol 已置 0.0，绝不能把声音再放出来
            if tv is not None:
                try:
                    tv.SetMasterVolume(restore_vol, None)
                    now = tv.GetMasterVolume()
                    log("     ★ 音量已恢复: %.3f -> %.3f （目标 %.1f）"
                        % (CONFIG["processVolume"], now, restore_vol))
                except Exception as e:
                    log("     !! finally 恢复音量失败: %s" % e)
            # 关掉我们打开的浏览器
            try:
                close_browser(proc, tree)
            except Exception as e:
                log("     !! 关闭浏览器失败（请手动关闭本次独立窗口）: %s" % e)

        # 记账（3B：cost_min 已按实际播放秒数算；没看完整则 played_total=0 → 记 1 分钟尝试成本）
        if played_total <= 0:
            cost_min = 1
        st["usedMinutes"] += cost_min
        if c["bvid"] not in st["seenBvids"]:
            st["seenBvids"].append(c["bvid"])
        st["history"].append({
            "bvid": c["bvid"],
            "title": c["title"],
            "duration": c["durationSec"],
            "playedSeconds": round(played_total, 1),
            "transcript": text[:500],
            "at": int(time.time()),
            "peak": round(peak, 6),
            "transcriptUsable": bool(ok),
            "reason": reason,
            "costMinutes": cost_min,
            "keyword": c["keyword"],
            "picksWritten": bool(written),
            "picksAction": picks_res.get("action"),
            "picksDescLen": picks_res.get("descLen"),
            "emotion": ({"videoEmotion": emo.get("videoEmotion"),
                         "before": emo.get("before"),
                         "after": emo.get("after")} if emo and emo.get("ok") else None),
        })
        save_state(st)
        results.append((c, ok, reason))
        log("     >> 记账: usedMinutes=%d/%d, seen=%d"
            % (st["usedMinutes"], CONFIG["dailyMinutesBudget"], len(st["seenBvids"])))

        # ---- 判断②三档决定后续（用户决策 2026-12-12）----
        #   一般   → 结束本轮（整个 for 循环）
        #   感兴趣 → 什么也不做，继续下一条
        #   超感兴趣 → 搜索同类并动态追加到本轮候选（受 20 条 + 60 分钟约束）
        if deep_level == "一般":
            log("     [看完] 判定「一般」→ 结束本轮")
            break                                    # ⭐ 结束整个 for 循环
        if deep_level == "超感兴趣" and deep_topic:
            log("     [扩展] 超感兴趣，搜索同类「%s」..." % deep_topic)
            try:
                extra_items = client.search(deep_topic)
                added = 0
                _expand_cap = int(CONFIG.get("expandMaxPerSearch", 10) or 10)
                for v in extra_items:
                    c2 = _item_to_cand(v, kw=deep_topic, kind="expand")
                    if not c2 or c2["bvid"] in seen_bvids or c2["bvid"] in seen:
                        continue
                    seen_bvids.add(c2["bvid"])
                    cands.append(c2)             # ⭐ 动态追加到本轮候选
                    added += 1
                    if added >= _expand_cap:     # 单次扩展上限（可多轮扩展），防一次加太多
                        break
                log("     [扩展] 加入 %d 条同类候选（本轮总候选 %d 条）"
                    % (added, len(cands)))
            except Exception as e:
                log("     [扩展] 搜索失败: %s" % e)

        if ok:
            no_content_streak = 0
            log("     ✅ 本视频已拿到可用转录并写入 bili-picks，记账完成")
            # ④：看满 maxFullWatch 个完整视频才停；否则继续下一个候选
            #   （原逻辑「一次只认真看一个 → break」会让 maxFullWatch 变成死代码）
            _max_full = int(CONFIG.get("maxFullWatch", 3) or 3)
            if full_watched >= _max_full:
                log(">> 已看满 %d 个完整视频（maxFullWatch=%d），停止" % (full_watched, _max_full))
                break
            log(">> 继续下一个候选（本次已看 %d/%d 个完整视频）"
                % (full_watched, _max_full))
        else:
            no_content_streak += 1
            log("     ✗ 没拿到可用转录，连续 %d/%d"
                % (no_content_streak, CONFIG["maxConsecutiveNoContent"]))
            if no_content_streak >= CONFIG["maxConsecutiveNoContent"]:
                log(">> 连续 %d 个视频没拿到可用转录，停止（不要无限刷）"
                    % no_content_streak)
                break

    log("")
    log("=" * 60)
    log("本次结束")
    if interrupt.reason:
        log("   中止原因: %s" % interrupt.reason)
    log("   尝试 %d 个视频" % attempts)
    for c, ok, reason in results:
        log("   [%s] %s  《%s》" % ("OK " if ok else "NG ", c["bvid"], c["title"][:30]))
    log("   今日 usedMinutes=%d/%d  runs=%d/%d  seen=%d"
        % (st["usedMinutes"], CONFIG["dailyMinutesBudget"],
           st["runs"], CONFIG["maxRunsPerDay"], len(st["seenBvids"])))
    log("=" * 60)
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except KeyboardInterrupt:
        log("用户中断")
        sys.exit(130)
    except Exception:
        log("致命异常：")
        traceback.print_exc()
        sys.exit(1)
