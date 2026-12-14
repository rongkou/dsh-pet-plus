#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
music.py - 音乐模块 Python 端（搜索 / 下载 / 歌单池管理 / 淘汰 / liked / 播放）

设计依据: D:\\DP\\插件\\文档\\音乐播放-完整设计文档.md
硬约束:
  * 所有命令只向 stdout 输出 **单行 JSON**（日志一律走 stderr）
  * liked 歌曲不计入 maxNormalSongs 上限，且永不淘汰
  * musicdl 通过 sys.path.insert(0, lib) 使用，不污染全局环境
  * 所有网络操作带超时，失败返回 {"ok": false, ...} 而不抛异常
"""

import sys
import os
import json
import time
import random
import shutil
import difflib
import tempfile
import subprocess
import argparse
import re

# ----------------------------------------------------------------------------
# 路径
# ----------------------------------------------------------------------------
HERE = os.path.dirname(os.path.abspath(__file__))
LIB_DIR = os.path.join(HERE, 'lib')
FILES_DIR = os.path.join(HERE, 'files')
LIBRARY_PATH = os.path.join(HERE, 'library.json')
CONFIG_PATH = os.path.join(HERE, 'config.json')

if LIB_DIR not in sys.path:
    sys.path.insert(0, LIB_DIR)


# ----------------------------------------------------------------------------
# 日志（一律 stderr，绝不污染 stdout）
# ----------------------------------------------------------------------------
def log(msg):
    try:
        sys.stderr.write('[music] %s\n' % msg)
        sys.stderr.flush()
    except Exception:
        pass


# ----------------------------------------------------------------------------
# 配置文件读写
# ----------------------------------------------------------------------------
def load_config():
    try:
        with open(CONFIG_PATH, 'r', encoding='utf-8') as f:
            return json.load(f)
    except Exception as e:
        log('load_config failed: %s' % e)
        return {}


def save_config(cfg):
    tmp = CONFIG_PATH + '.tmp'
    with open(tmp, 'w', encoding='utf-8') as f:
        json.dump(cfg, f, ensure_ascii=False, indent=2)
    os.replace(tmp, CONFIG_PATH)


def load_library():
    try:
        with open(LIBRARY_PATH, 'r', encoding='utf-8') as f:
            lib = json.load(f)
    except Exception as e:
        log('load_library failed: %s' % e)
        lib = {}
    lib.setdefault('version', 1)
    lib.setdefault('maxNormalSongs', 120)
    lib.setdefault('songs', [])
    lib.setdefault('preferences', {})
    lib['preferences'].setdefault('singers', [])
    lib['preferences'].setdefault('keywords', [])
    lib.setdefault('player', {})
    return lib


def save_library(lib):
    tmp = LIBRARY_PATH + '.tmp'
    with open(tmp, 'w', encoding='utf-8') as f:
        json.dump(lib, f, ensure_ascii=False, indent=2)
    os.replace(tmp, LIBRARY_PATH)


# ----------------------------------------------------------------------------
# 池分类
# ----------------------------------------------------------------------------
def normal_songs(lib):
    return [s for s in lib.get('songs', []) if not s.get('liked')]


def liked_songs(lib):
    return [s for s in lib.get('songs', []) if s.get('liked')]


def library_count(lib):
    n = len(normal_songs(lib))
    l = len(liked_songs(lib))
    return {'normal': n, 'liked': l, 'total': n + l}


def abs_song_path(rec):
    """记录里的 path 可能为 'files/x.flac'（相对 HERE）或绝对路径。"""
    p = rec.get('path') or ''
    if not p:
        return ''
    return p if os.path.isabs(p) else os.path.join(HERE, p)


# ----------------------------------------------------------------------------
# ⭐ 淘汰：liked 不计入上限、永不淘汰
# ----------------------------------------------------------------------------
def ensure_capacity(lib, cfg):
    """加入新歌前确保普通歌 <= maxNormalSongs。被淘汰的都是最旧的普通歌。"""
    limit = int(cfg.get('maxNormalSongs') or lib.get('maxNormalSongs') or 120)
    evicted = []
    while True:
        normal = normal_songs(lib)
        if len(normal) < limit:
            break
        oldest = min(normal, key=lambda s: s.get('addedAt') or 0)
        lib['songs'].remove(oldest)          # 只从 songs 移除普通歌
        try:
            fp = abs_song_path(oldest)
            if fp and os.path.isfile(fp):
                os.remove(fp)
        except OSError:
            pass
        log('淘汰最旧普通歌: %s - %s' % (oldest.get('name'), oldest.get('singers')))
        evicted.append(oldest.get('id'))
    return evicted


# ----------------------------------------------------------------------------
# 工具：路径 / 进程
# ----------------------------------------------------------------------------
def _short_source(source):
    return str(source or '').replace('MusicClient', '').lower() or 'src'


def find_ffbin(name):
    """探测 ffplay / ffprobe：环境变量 > config > 已知路径 > PATH。"""
    env = os.environ.get(name.upper() + '_PATH')
    if env and os.path.isfile(env):
        return env
    cfg = load_config()
    for key in (name + 'Path', 'ffmpegDir'):
        val = cfg.get(key)
        if not val:
            continue
        cand = val if key != 'ffmpegDir' else os.path.join(val, name + '.exe')
        if os.path.isfile(cand):
            return cand
        cand2 = os.path.join(val, 'bin', name + '.exe')
        if os.path.isfile(cand2):
            return cand2
    known = os.path.join('D:\\ffmpeg\\ffmpeg-9.0.2-full_build\\bin', name + '.exe')
    if os.path.isfile(known):
        return known
    found = shutil.which(name)
    return found or ''


def pid_alive(pid):
    if not pid:
        return False
    try:
        import ctypes
        PROCESS_QUERY_LIMITED_INFORMATION = 0x1000
        STILL_ACTIVE = 259
        k32 = ctypes.windll.kernel32
        h = k32.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, False, int(pid))
        if not h:
            return False
        code = ctypes.c_ulong()
        ok = k32.GetExitCodeProcess(h, ctypes.byref(code))
        k32.CloseHandle(h)
        return bool(ok) and code.value == STILL_ACTIVE
    except Exception:
        return False


def kill_pid(pid):
    if not pid:
        return False
    try:
        subprocess.run(['taskkill', '/F', '/PID', str(int(pid))],
                       stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                       timeout=10)
        return True
    except Exception as e:
        log('kill_pid failed: %s' % e)
        return False


def run_with_timeout(fn, timeout):
    """在线程里跑 fn，超时返回 (None, 'timeout')。进程最终用 os._exit 退出，线程不会阻塞。"""
    from concurrent.futures import ThreadPoolExecutor, TimeoutError as FutTimeout
    ex = ThreadPoolExecutor(max_workers=1)
    fut = ex.submit(fn)
    try:
        return fut.result(timeout=timeout), None
    except FutTimeout:
        log('操作超时 (%ss)' % timeout)
        return None, 'timeout'
    except Exception as e:
        log('操作异常: %s' % e)
        return None, str(e)
    finally:
        ex.shutdown(wait=False)


# ----------------------------------------------------------------------------
# musicdl 客户端
# ----------------------------------------------------------------------------
def make_client(sources, count, work_dir):
    from musicdl.musicdl import MusicClient
    cfg = {}
    for src in sources:
        cfg[src] = {'search_size_per_source': int(count),
                    'work_dir': work_dir}
    return MusicClient(music_sources=list(sources),
                       init_music_clients_cfg=cfg,
                       clients_threadings={src: 3 for src in sources})


def search_songs(query, sources, count, timeout):
    """返回 list[SongInfo]（仅有效下载链接），失败返回 []。"""
    def _do():
        tmp = os.path.join(tempfile.gettempdir(), 'dsh-music-tmp')
        client = make_client(sources, count, tmp)
        res = client.search(query)
        out = []
        for src, items in (res or {}).items():
            for s in (items or []):
                try:
                    if s and s.with_valid_download_url:
                        out.append(s)
                except Exception:
                    continue
        return out
    data, err = run_with_timeout(_do, timeout)
    if data is None:
        log('search 失败: %s' % err)
        return []
    return data


def _ffprobe_ok(path):
    """用 ffprobe 验证音频有效：format_name 非空且 duration > 0。"""
    ffprobe = find_ffbin('ffprobe')
    if not ffprobe:
        log('ffprobe 未找到，跳过有效性校验（仅校验文件大小）')
        try:
            return os.path.getsize(path) > 1024
        except OSError:
            return False
    try:
        p = subprocess.run(
            [ffprobe, '-v', 'error', '-show_entries', 'format=duration,format_name',
             '-of', 'json', path],
            stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=30)
        info = json.loads((p.stdout or b'{}').decode('utf-8', 'ignore') or '{}')
        fmt = (info.get('format') or {})
        dur = float(fmt.get('duration') or 0)
        return bool(fmt.get('format_name')) and dur > 0
    except Exception as e:
        log('ffprobe 校验异常: %s' % e)
        return False


def download_song(client, src, song, timeout):
    """下载单首，成功返回 {'abs','rel','bytes','durationSec','ext'}，失败 None。"""
    def _do():
        return client.download({src: [song]})
    done, err = run_with_timeout(_do, timeout)
    if not done:
        log('download 失败(%s): %s' % (src, err))
        return None
    rec = done[0]
    src_path = getattr(rec, 'save_path', None)
    if not src_path or not os.path.isfile(src_path):
        log('下载结果无 save_path: %s' % src_path)
        return None
    ext = (getattr(rec, 'ext', None) or 'flac').lstrip('.').lower()
    ident = str(getattr(rec, 'identifier', None) or int(time.time() * 1000))
    fname = '%s_%s.%s' % (_short_source(src), ident, ext)
    dest = os.path.join(FILES_DIR, fname)
    try:
        os.makedirs(FILES_DIR, exist_ok=True)
        if os.path.exists(dest):
            os.remove(dest)
        shutil.move(src_path, dest)
    except Exception as e:
        log('移动文件失败: %s' % e)
        return None
    if not _ffprobe_ok(dest):
        log('文件校验失败，删除: %s' % fname)
        try:
            os.remove(dest)
        except OSError:
            pass
        return None
    size = 0
    try:
        size = os.path.getsize(dest)
    except OSError:
        pass
    try:
        duration_s = float(getattr(rec, 'duration_s', 0) or 0)
    except Exception:
        duration_s = 0.0
    return {'abs': dest, 'rel': 'files/' + fname, 'bytes': size,
            'durationSec': duration_s, 'ext': ext, 'song': rec}


def add_song(lib, cfg, info, src, emotion):
    """入库：ensure_capacity -> append -> save。返回 (record|None, evicted)。"""
    song = info['song']
    ident = str(getattr(song, 'identifier', None) or os.path.basename(info['rel']))
    sid = '%s_%s' % (_short_source(src), ident)
    for existing in lib['songs']:
        if existing.get('id') == sid:
            log('歌曲已存在，跳过: %s' % sid)
            return None, []
    evicted = ensure_capacity(lib, cfg)
    rec = {
        'id': sid,
        'name': getattr(song, 'song_name', None),
        'singers': getattr(song, 'singers', None),
        'album': getattr(song, 'album', None),
        'emotion': emotion,
        'source': src,
        'ext': info['ext'],
        'bytes': info['bytes'],
        'durationSec': info['durationSec'],
        'path': info['rel'],
        'originUrl': getattr(song, 'download_url', None) if isinstance(getattr(song, 'download_url', None), str) else None,
        'addedAt': int(time.time() * 1000),
        'liked': False,
        'likedAt': None,
        'disliked': False,
        'playedCount': 0,
        'lastPlayedAt': None,
        # ⭐ 2026-12-14 第二批：歌词入库（LRC 原文），供「反应」引用（设计文档问题 3 / 验收 14）
        'lyric': str(getattr(song, 'lyric', None) or '')[:LYRIC_MAX_CHARS],
    }
    # ⭐ 入库时若没有歌词，可按配置尽力补一次（默认关，见 lyric_backfill_enabled）
    if not rec['lyric'] and lyric_backfill_enabled():
        try:
            rec['lyric'] = fetch_lyric_for(rec, cfg, [src])
        except Exception as e:
            log('入库补歌词失败 %s: %s' % (rec.get('name'), e))
    lib['songs'].append(rec)
    save_library(lib)
    return rec, evicted


# ----------------------------------------------------------------------------
# ⭐ 2026-12-14 第二批：歌词（反应引用，设计文档问题 3 / 验收 14）
# ----------------------------------------------------------------------------
# LRC 原文按 20000 字上限截断入库（实测一首 1~7KB；上限足够且不会撑大 library.json）
LYRIC_MAX_CHARS = 20000


def lyric_backfill_enabled():
    """入库时是否顺手补歌词。

    ⚠️ 默认 False：补歌词要再发一次网络搜索（~10-20s/首），会把 replenish/play 拖慢，
       破坏第一批已验收的耗时表现。缺歌词的歌用 `fetch-lyrics` 单独补。
       想入库即补，把 config.lyricOnAdd 设成 true。
    """
    cfg = load_config()
    return bool(cfg.get('lyricOnAdd', False))


def _lrc_to_lines(lyric, max_lines=3, max_chars=200):
    """把 LRC 原文压成前 N 行**歌词正文**（去掉时间标签、制作名单、版权声明、标题行）。

    ⚠️ 实测踩过两个坑（都会让碎碎念把「制作名单」当歌词去说反应）：
       ① 众平台把「词：xx / 曲：xx / 制作人Producer：xx」整段塞在歌词最前面，时间戳都在 00:00.0xx；
       ② 逐字歌词（KRC/QRC）带尖括号位置标记，如「制<7,-7>作<10,-4>人」，必须先剥掉再判。
    ⇒ 判定规则改成「含冒号 + 含制作类词」，而不是要求整行以某个词开头。
    """
    if not lyric:
        return ''
    credit_re = re.compile(
        r'(词|曲|作词|作曲|编曲|制作|录音|混音|母带|监制|出品|策划|统筹|发行|视觉|营销|'
        r'人声|配唱|和声|吉他|贝斯|鼓|弦乐|钢琴|OP|SP)'
        r'|(Lyricist|Composer|Composed|Producer|Produced|Written|Arranger|Arranged|'
        r'Engineer|Studio|Director|Design|Promoter|Planning|Editing|Company|'
        r'Manufactur|Remix|Vocal|Mixed|Mastered|Performed)',
        re.I)
    disclaim_re = re.compile(r'(著作权|版权所有|未经许可|不得使用|本翻译|翻唱)', re.I)
    lines = []
    for ln in str(lyric).split('\n'):
        # ⚠️ 一行可能带多个时间标签（[00:01.00][00:05.00]词），re.sub 逐个剥
        t = re.sub(r'\[[^\]]*\]', '', ln)
        # ⭐ 逐字歌词的尖括号位置标记必须先剥，否则「制<7,-7>作」会把下面的判定骗过去
        t = re.sub(r'<\d+,-?\d+>', '', t).strip()
        if not t:
            continue
        if disclaim_re.search(t):
            continue
        # 含冒号 + 含制作类词 → 制作名单
        if re.search(r'[:：]', t) and credit_re.search(t):
            continue
        # 纯「歌名 - 歌手」样式标题行（无标点、只有一个 " - "、不长）
        if (re.match(r'^.+\s+-\s+.+$', t) and len(t) <= 60
                and t.count(' - ') == 1 and not re.search(r'[，。！？,…]', t)):
            continue
        lines.append(t)
        if len(lines) >= max_lines:
            break
    return ' / '.join(lines)[:max_chars]


def fetch_lyric_for(rec, cfg, sources=None):
    """⭐ 给某条记录补歌词：按「歌名 + 歌手」重新搜同一首，取回 lyric。

    返回到歌词文本（可能为空串）。永不抛异常。
    ⚠️ 会发起网络搜索（~10-20s/首），调用方要控制次数。
    """
    name = str(rec.get('name') or '').strip()
    if not name:
        return ''
    q = (name + ' ' + str(rec.get('singers') or '')).strip()
    for src in _sources_for(cfg, sources):
        try:
            songs = search_songs(q, [src], int(cfg.get('searchCount') or 5),
                                 int(cfg.get('searchTimeoutSec') or 90))
        except Exception as e:
            log('补歌词搜索失败(%s) %s: %s' % (src, name, e))
            continue
        for s in songs or []:
            ly = str(getattr(s, 'lyric', None) or '')
            if not ly.strip():
                continue
            s_name = str(getattr(s, 'song_name', None) or '')
            if not s_name:
                continue
            # ⭐ 校验是同名歌，避免串到别的歌
            ratio = difflib.SequenceMatcher(None, name.lower(), s_name.lower()).ratio()
            s_singer = str(getattr(s, 'singers', None) or '')
            singer_hit = bool(rec.get('singers') and rec.get('singers') in s_singer)
            if ratio < 0.75 and not (ratio >= 0.5 and singer_hit):
                continue
            log('补到歌词: %s <- %s (%s, ratio=%.2f)' % (name, s_name, s_singer or '-', ratio))
            return ly[:LYRIC_MAX_CHARS]
    return ''


# ----------------------------------------------------------------------------
# 关键词 A + B
# ----------------------------------------------------------------------------
def build_query(emotion, cfg, lib, explicit_query=None):
    """优先级：用户明确 query > 记忆偏好(B) > 情绪兜底词(A)。"""
    if explicit_query:
        return explicit_query
    prefs = lib.get('preferences') or {}
    singers = [s for s in (prefs.get('singers') or []) if s]
    keywords = [k for k in (prefs.get('keywords') or []) if k]
    if singers and random.random() < 0.5:
        return random.choice(singers)
    if singers and not keywords:
        return random.choice(singers)
    if keywords:
        return random.choice(keywords)
    kws = (cfg.get('emotionKeywords') or {}).get(emotion) or []
    return random.choice(kws) if kws else '轻音乐'


# ----------------------------------------------------------------------------
# 补歌
# ----------------------------------------------------------------------------
def _sources_for(cfg, srcs=None):
    main = srcs or cfg.get('searchSources') or ['KuwoMusicClient']
    fallback = cfg.get('fallbackSources') or []
    seq = list(main) + [s for s in fallback if s not in main]
    return seq


def download_one(query, cfg, emotion, lib):
    """搜索并下载一首，返回 info dict 或 None。单源失败自动换 fallback。"""
    timeout_search = int(cfg.get('searchTimeoutSec') or 90)
    timeout_dl = int(cfg.get('downloadTimeoutSec') or 120)
    count = int(cfg.get('searchCount') or 5)
    for src in _sources_for(cfg):
        log('搜索源 %s, query=%s' % (src, query))
        songs = search_songs(query, [src], count, timeout_search)
        if not songs:
            log('源 %s 无结果' % src)
            continue
        # 过滤已在库中的
        have = set(s.get('id') for s in lib['songs'])
        for song in songs:
            try:
                sid = '%s_%s' % (_short_source(src), getattr(song, 'identifier', None))
                if sid in have:
                    continue
                tmp = os.path.join(tempfile.gettempdir(), 'dsh-music-tmp')
                client = make_client([src], count, tmp)
                info = download_song(client, src, song, timeout_dl)
                if info:
                    info['source'] = src
                    return info
            except Exception as e:
                log('下载候选异常: %s' % e)
                continue
    return None


def replenish(emotion, cfg, lib, want=None):
    """该情绪可用歌不足时补歌。返回新增条数。"""
    min_avail = int(cfg.get('minAvailablePerEmotion') or 3)
    download_count = int(want or cfg.get('downloadCount') or 3)
    avail = [s for s in normal_songs(lib) if s.get('emotion') == emotion]
    if len(avail) >= min_avail and not want:
        log('情绪 %s 已有 %d 首 >= %d，无需补歌' % (emotion, len(avail), min_avail))
        return 0
    need = max(download_count if want else (min_avail - len(avail)), 1)
    added = 0
    for i in range(need):
        query = build_query(emotion, cfg, lib)
        info = download_one(query, cfg, emotion, lib)
        if not info:
            log('补歌失败（第 %d 次），尝试换关键词' % (i + 1))
            kws = (cfg.get('emotionKeywords') or {}).get(emotion) or ['轻音乐']
            query2 = random.choice(kws)
            info = download_one(query2, cfg, emotion, lib)
        if not info:
            log('补歌中止：无可用来源')
            break
        rec, evicted = add_song(lib, cfg, info, info['source'], emotion)
        if rec:
            added += 1
            log('已入库: %s - %s (%s)' % (rec.get('name'), rec.get('singers'), rec.get('id')))
    return added


# ----------------------------------------------------------------------------
# 选歌
# ----------------------------------------------------------------------------
def pick_song(emotion, cfg, lib):
    """该情绪未播过 -> 该情绪最久没播 -> 任意普通歌。不重复上一首。"""
    player = lib.get('player') or {}
    last_id = player.get('currentSongId')
    pool = [s for s in normal_songs(lib) if s.get('emotion') == emotion]
    if not pool:
        pool = normal_songs(lib)
    if not pool:
        return None
    unplayed = [s for s in pool if not s.get('lastPlayedAt') and not s.get('playedCount')]
    if unplayed:
        cands = [s for s in unplayed if s.get('id') != last_id] or unplayed
        return random.choice(cands)
    ordered = sorted(pool, key=lambda s: s.get('lastPlayedAt') or 0)
    cands = [s for s in ordered if s.get('id') != last_id] or ordered
    return cands[0]


# ----------------------------------------------------------------------------
# 播放控制
# ----------------------------------------------------------------------------
def stop_play(lib=None):
    """杀 ffplay 进程，清播放状态。
    ⭐ 2026-12-14：保留 lastSongId 仅供 status 展示（用户想知道刚才放的什么），
    但【不再】用于 like --current 兜底（用户选 A：只标正在播的）。
    返回被杀的 pid 列表。
    """
    killed = []
    if lib is None:
        lib = load_library()
    player = lib.get('player') or {}
    pid = player.get('pid')
    # ⭐ 必须先判「进程还活着吗」，再决定是 stopped 还是 natural。
    #   实测坑：musicStopOnSpeak=true 时，桌宠每次说话都会来一发 stop，
    #   而这一发很可能**落在 ffplay 已经自然退出之后**（player.pid 还留在文件里）。
    #   旧写法用 bool(player.get('pid')) 判断，会把「自然播完」误标成「被停掉」，
    #   导致反应永远不触发（实测 3 轮里挂 1 轮，就是这个竞态）。
    was_alive = bool(pid and pid_alive(pid))
    if was_alive:
        if kill_pid(pid):
            killed.append(pid)
    # ⭐ 仅记录「刚才放的」供 status 展示，like --current 不看这个字段
    last_id = player.get('currentSongId') or lib.get('lastSongId')
    lib['player'] = {}
    if last_id:
        lib['lastSongId'] = last_id
        lib['lastSongAt'] = int(time.time() * 1000)
    # ⭐ 2026-12-14 第二批：只有「真的杀掉了一个活进程」才算被停掉；
    #   进程早已自己退出 ⇒ 这首歌是自然播完的，stop 只是来收尾，不能覆盖 natural。
    if was_alive:
        lib['lastEndReason'] = 'stopped'
    elif pid and last_id:
        lib['lastEndReason'] = 'natural'
    save_library(lib)
    return killed


def finalize_if_ended(lib):
    """⭐ 2026-12-14 第二批：把「自然播完」收尾。

    ffplay 用 -autoexit 起，整首播完会自己退出 ⇒ player.pid 还在、但进程已死。
    在 status / wait / reaction 里调用它，让「刚播完」对所有查询方口径一致：
      清 player → lastSongId/lastSongAt 落盘 → lastEndReason='natural'
    返回 lastSongId（没有则为 None）。已收尾/仍在播 → 返回 None（不写盘）。
    """
    player = lib.get('player') or {}
    pid = player.get('pid')
    if not pid or pid_alive(pid):
        return None
    last_id = player.get('currentSongId') or lib.get('lastSongId')
    lib['player'] = {}
    if last_id:
        lib['lastSongId'] = last_id
        lib['lastSongAt'] = int(time.time() * 1000)
        lib['lastEndReason'] = 'natural'
    save_library(lib)
    return last_id


def play_file(rel_or_abs, volume, lib, rec=None):
    """起 ffplay（DETACHED，父进程退出后继续播）。先杀旧进程。"""
    path = rel_or_abs if os.path.isabs(rel_or_abs) else os.path.join(HERE, rel_or_abs)
    if not os.path.isfile(path):
        raise RuntimeError('音频文件不存在: %s' % path)
    ffplay = find_ffbin('ffplay')
    if not ffplay:
        raise RuntimeError('未找到 ffplay.exe')
    player = lib.get('player') or {}
    old = player.get('pid')
    if old and pid_alive(old):
        kill_pid(old)
        time.sleep(0.2)
    DETACHED_PROCESS = 0x00000008
    CREATE_NEW_PROCESS_GROUP = 0x00000200
    args = [ffplay, '-nodisp', '-autoexit', '-volume', str(int(volume)), path]
    proc = subprocess.Popen(
        args,
        stdin=subprocess.DEVNULL,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        creationflags=DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP,
        close_fds=True,
    )
    lib['player'] = {
        'pid': proc.pid,
        'currentSongId': (rec or {}).get('id'),
        'name': (rec or {}).get('name'),
        'path': rel_or_abs,
        'volume': int(volume),
        'startedAt': int(time.time() * 1000),
    }
    save_library(lib)
    return proc.pid


# ----------------------------------------------------------------------------
# 喜欢 / 取消喜欢
# ----------------------------------------------------------------------------
def find_songs_by_name(lib, name):
    q = (name or '').strip().lower()
    if not q:
        return []
    scored = []
    for s in lib['songs']:
        n = (s.get('name') or '').lower()
        if q == n:
            scored.append((2.0, s))
        elif q in n or n in q:
            scored.append((1.0, s))
        else:
            r = difflib.SequenceMatcher(None, q, n).ratio()
            if r >= 0.6:
                scored.append((r, s))
    scored.sort(key=lambda x: -x[0])
    return [s for _, s in scored]


def set_liked(name_or_id, value, lib, by_id=False):
    """按歌名（模糊）或 id 找到歌并设置 liked。返回 (rec|None, matched)。"""
    target = None
    if by_id:
        for s in lib['songs']:
            if s.get('id') == name_or_id:
                target = s
                break
        matched = [target] if target else []
    else:
        matched = find_songs_by_name(lib, name_or_id)
        target = matched[0] if matched else None
    if not target:
        return None, matched
    target['liked'] = bool(value)
    target['likedAt'] = int(time.time() * 1000) if value else None
    save_library(lib)
    return target, matched


def like_current(lib, value=True):
    """⭐ 2026-12-14 用户澄清（选 A）：只给【正在播放】的歌打标签。
    没在播 → 返回 (None, [])，由调用方如实说「现在没在放歌」。
    不再用 lastSongId 兜底（那是 12-13 加的反向行为，已撤回）。
    """
    player = lib.get('player') or {}
    sid = player.get('currentSongId')
    if not sid:
        return None, []
    rec, matched = set_liked(sid, value, lib, by_id=True)
    if rec:
        log('like: 用 current songId=%s' % sid)
    return rec, matched


# ----------------------------------------------------------------------------
# 记录偏好
# ----------------------------------------------------------------------------
def add_pref(lib, singer=None, keyword=None):
    prefs = lib['preferences']
    added = []
    if singer:
        singer = singer.strip()
        if singer and singer not in prefs['singers']:
            prefs['singers'].append(singer)
            added.append('singer:' + singer)
    if keyword:
        keyword = keyword.strip()
        if keyword and keyword not in prefs['keywords']:
            prefs['keywords'].append(keyword)
            added.append('keyword:' + keyword)
    save_library(lib)
    return added


# ----------------------------------------------------------------------------
# 命令实现
# ----------------------------------------------------------------------------
def cmd_play(args, cfg, lib):
    emotion = args.emotion or '中性'
    explicit = args.query
    volume = int(cfg.get('musicVolume') or 40)

    rec = None
    if not explicit:
        # 情绪播放：先选歌，没有就补
        rec = pick_song(emotion, cfg, lib)
        if rec is None:
            if cfg.get('autoReplenish', True):
                log('情绪 %s 无歌，触发补歌' % emotion)
                replenish(emotion, cfg, lib)
                rec = pick_song(emotion, cfg, lib)
        if rec is None:
            return {'ok': False, 'action': 'play', 'reason': '无可用歌曲且补歌失败',
                    'libraryCount': library_count(lib)}
    else:
        # 明确 query：搜 + 下 + 播
        info = download_one(explicit, cfg, emotion, lib)
        if not info:
            return {'ok': False, 'action': 'play', 'reason': '搜索/下载失败: %s' % explicit,
                    'libraryCount': library_count(lib)}
        rec, _ = add_song(lib, cfg, info, info['source'], emotion)
        if rec is None:
            # 已在库，找同名
            cands = find_songs_by_name(lib, explicit)
            rec = cands[0] if cands else None
        if rec is None:
            return {'ok': False, 'action': 'play', 'reason': '入库失败',
                    'libraryCount': library_count(lib)}

    pid = play_file(rec['path'], volume, lib, rec)
    rec['playedCount'] = int(rec.get('playedCount') or 0) + 1
    rec['lastPlayedAt'] = int(time.time() * 1000)
    # ⭐ 2026-12-13：双保险，播放成功即记录最后播放的歌（顶层字段，与 player 解耦）
    lib['lastSongId'] = rec.get('id')
    lib['lastSongAt'] = int(time.time() * 1000)
    save_library(lib)
    return {'ok': True, 'action': 'play', 'song': _public_song(rec),
            'pid': pid, 'libraryCount': library_count(lib)}


def cmd_stop(args, cfg, lib):
    killed = stop_play(lib)
    return {'ok': True, 'action': 'stop', 'killedPids': killed,
            'libraryCount': library_count(lib)}


def cmd_like(args, cfg, lib):
    if args.current:
        rec, matched = like_current(lib, True)
        if not rec:
            return {'ok': False, 'action': 'like', 'reason': '当前没有播放中的歌曲',
                    'libraryCount': library_count(lib)}
    else:
        if not args.name:
            return {'ok': False, 'action': 'like', 'reason': '需要 --current 或 --name'}
        rec, matched = set_liked(args.name, True, lib)
        if not rec:
            return {'ok': False, 'action': 'like', 'reason': '未找到歌曲: %s' % args.name,
                    'libraryCount': library_count(lib)}
    return {'ok': True, 'action': 'like', 'song': _public_song(rec),
            'matched': [_public_song(s) for s in matched][:5],
            'libraryCount': library_count(lib)}


def cmd_unlike(args, cfg, lib):
    if not args.name:
        return {'ok': False, 'action': 'unlike', 'reason': '需要 --name'}
    rec, matched = set_liked(args.name, False, lib)
    if not rec:
        return {'ok': False, 'action': 'unlike', 'reason': '未找到歌曲: %s' % args.name,
                'libraryCount': library_count(lib)}
    return {'ok': True, 'action': 'unlike', 'song': _public_song(rec),
            'libraryCount': library_count(lib)}


def cmd_status(args, cfg, lib):
    # ⭐ 2026-12-14 第二批：自然播完的收尾统一在这里做（lastEndReason='natural'）
    finalize_if_ended(lib)
    cnt = library_count(lib)
    by_emotion = {}
    for s in normal_songs(lib):
        e = s.get('emotion') or '未知'
        by_emotion[e] = by_emotion.get(e, 0) + 1
    total_bytes = sum(int(s.get('bytes') or 0) for s in lib['songs'])
    player = lib.get('player') or {}
    playing = bool(player.get('pid') and pid_alive(player.get('pid')))
    # ⭐ 2026-12-13：helper 需要 currentSong（不只 id）直接展示，按 currentSongId 反查完整条目
    current_song = None
    cur_id = player.get('currentSongId')
    if cur_id:
        for s in lib['songs']:
            if s.get('id') == cur_id:
                current_song = _public_song(s)
                break
    # ⭐ 2026-12-13：lastSong（最后播放的歌，停止后仍有）
    last_id = lib.get('lastSongId') or None
    last_song = None
    if last_id:
        for s in lib['songs']:
            if s.get('id') == last_id:
                last_song = _public_song(s)
                break
    return {
        'ok': True,
        'action': 'status',
        'libraryCount': cnt,
        'byEmotion': by_emotion,
        'maxNormalSongs': int(cfg.get('maxNormalSongs') or lib.get('maxNormalSongs') or 120),
        'totalBytes': total_bytes,
        'playing': playing,
        'currentSongId': cur_id,
        'currentSong': current_song,
        'lastSongId': last_id,
        'lastSong': last_song,
        # ⭐ 2026-12-14 第二批：natural = 整首播完（反应调度器只认这个）；stopped = 被手动停
        'lastEndReason': lib.get('lastEndReason') or None,
        'lastReactionSongId': lib.get('lastReactionSongId') or None,
        'songs': [_public_song(s) for s in lib['songs']],
        'preferences': lib.get('preferences') or {},
    }


def cmd_replenish(args, cfg, lib):
    emotion = args.emotion or '中性'
    added = replenish(emotion, cfg, lib, want=args.count)
    return {'ok': True, 'action': 'replenish', 'emotion': emotion,
            'added': added, 'libraryCount': library_count(lib)}


def cmd_pref(args, cfg, lib):
    added = add_pref(lib, singer=args.singer, keyword=args.keyword)
    return {'ok': True, 'action': 'pref', 'added': added,
            'preferences': lib.get('preferences') or {},
            'libraryCount': library_count(lib)}


# ----------------------------------------------------------------------------
# ⭐ 2026-12-14 第二批：预告 + 反应相关命令
# ----------------------------------------------------------------------------
def cmd_pick(args, cfg, lib):
    """⭐ 只选歌、不播放（碎碎念预告用）。

    ⚠️ 硬约束 9：这里【绝不触发补歌】——补歌要 60s+，会把碎碎念整条链路卡死。
       没歌就返回 ok:false，由调用方决定要不要先 replenish。
    """
    emotion = args.emotion or '中性'
    cnt = library_count(lib)
    rec = pick_song(emotion, cfg, lib)
    picked_from = 'normal'
    if not rec:
        # 该情绪没歌 → 退到任意普通歌（仍不补歌）
        normal = normal_songs(lib)
        if normal:
            rec = random.choice(normal)
            log('情绪 %s 无歌，pick 退到任意普通歌: %s' % (emotion, rec.get('name')))
    if not rec:
        # ⭐ 普通歌全空（实测现状：4 首歌全被标了 liked ⇒ normal=0）→ 退到 liked 歌。
        #   liked 只是「免于淘汰」，不代表不能播；不退这一步的话预告永远不会触发。
        liked = liked_songs(lib)
        if liked:
            rec = random.choice(liked)
            picked_from = 'liked'
            log('没有普通歌，pick 退到 liked 歌: %s' % rec.get('name'))
    if not rec:
        return {'ok': False, 'action': 'pick',
                'reason': '没有可放的歌（歌单是空的，先补充歌单）',
                'libraryCount': cnt}
    return {'ok': True, 'action': 'pick', 'song': _public_song(rec),
            'emotion': emotion, 'pickedFrom': picked_from,
            'libraryCount': library_count(lib)}


def cmd_play_song(args, cfg, lib):
    """⭐ 按 id 直接播已选中的歌（预告说完后调用，不再重新选）。"""
    sid = args.id
    if not sid:
        return {'ok': False, 'action': 'play-song', 'reason': '缺少 --id',
                'libraryCount': library_count(lib)}
    rec = None
    for s in lib['songs']:
        if s.get('id') == sid:
            rec = s
            break
    if not rec:
        return {'ok': False, 'action': 'play-song',
                'reason': '歌不在歌单里: %s' % sid,
                'libraryCount': library_count(lib)}
    abs_path = abs_song_path(rec)
    if not abs_path or not os.path.isfile(abs_path):
        return {'ok': False, 'action': 'play-song',
                'reason': '音频文件不存在: %s' % (rec.get('path') or ''),
                'libraryCount': library_count(lib)}
    volume = int(cfg.get('musicVolume') or 40)
    try:
        pid = play_file(rec['path'], volume, lib, rec)
        rec['playedCount'] = int(rec.get('playedCount') or 0) + 1
        rec['lastPlayedAt'] = int(time.time() * 1000)
        lib['lastSongId'] = rec.get('id')
        lib['lastSongAt'] = int(time.time() * 1000)
        # 新一轮播放 ⇒ 上一轮的反应记账/结束原因都作废
        lib['lastEndReason'] = None
        save_library(lib)
        return {'ok': True, 'action': 'play-song', 'song': _public_song(rec),
                'pid': pid, 'libraryCount': library_count(lib)}
    except Exception as e:
        return {'ok': False, 'action': 'play-song', 'reason': str(e)[:200],
                'libraryCount': library_count(lib)}


def cmd_wait(args, cfg, lib):
    """⭐ 阻塞等当前播放结束（轮询 ffplay pid 存活），最多 --timeout 秒。

    ffplay 用 -autoexit 起，播完自己退出 ⇒ pid 不再存活即「播完了」。
    播完时把 lastSongId/lastSongAt 落盘、lastEndReason='natural'，并清 player（供 reaction 读）。
    """
    timeout = int(getattr(args, 'timeout', None) or 600)
    if timeout < 1:
        timeout = 1
    t0 = time.time()
    player = lib.get('player') or {}
    pid = player.get('pid')
    if not pid or not pid_alive(pid):
        return {'ok': True, 'action': 'wait', 'finished': False,
                'reason': '当前没有播放', 'waitedSec': 0.0,
                'lastSongId': lib.get('lastSongId')}
    watching_id = player.get('currentSongId')
    while time.time() - t0 < timeout:
        if not pid_alive(pid):
            # ⭐ 播完了：重新读一次盘（播放期间可能有别的命令改过 library）
            lib2 = load_library()
            p2 = lib2.get('player') or {}
            # 期间换过歌了 ⇒ 这不是「我们等的这首」播完，如实返回、不谎报 finished
            if p2.get('currentSongId') and p2.get('currentSongId') != watching_id:
                return {'ok': True, 'action': 'wait', 'finished': False,
                        'reason': 'wait 期间换了歌',
                        'waitedSec': round(time.time() - t0, 1),
                        'lastSongId': lib2.get('lastSongId')}
            last_id = finalize_if_ended(lib2) or p2.get('currentSongId') or lib2.get('lastSongId')
            return {'ok': True, 'action': 'wait', 'finished': True,
                    'waitedSec': round(time.time() - t0, 1),
                    'lastSongId': last_id}
        time.sleep(1.5)
    return {'ok': True, 'action': 'wait', 'finished': False, 'reason': 'timeout',
            'waitedSec': round(time.time() - t0, 1),
            'lastSongId': lib.get('lastSongId')}


def cmd_reaction(args, cfg, lib):
    """⭐ 输出「刚播完的歌」的名/歌手/歌词片段，供碎碎念说反应（A+C）。

    ⭐ --mark：取用即「记账」（写 lastReactionSongId），保证同一首歌只说一次反应。
       默认不记账 —— 方便手工复跑验收。
    ⚠️ 只对「自然播完」（lastEndReason='natural'）出反应；被手动停掉的不说「刚听完」。
    """
    # 先让「刚播完」收尾（status/wait 都没被调用时也能自洽）
    finalize_if_ended(lib)
    sid = args.id or lib.get('lastSongId')
    if not sid:
        return {'ok': False, 'action': 'reaction', 'reason': '没有刚播完的歌'}
    end_reason = lib.get('lastEndReason') or None
    if not args.id and end_reason == 'stopped':
        return {'ok': False, 'action': 'reaction',
                'reason': '这首歌是被停掉的，不算听完',
                'lastSongId': sid, 'lastEndReason': end_reason}
    if not args.id and (lib.get('lastReactionSongId') or None) == sid:
        return {'ok': False, 'action': 'reaction', 'reason': '这首歌已经反应过了',
                'lastSongId': sid, 'lastReactionSongId': sid}
    rec = None
    for s in lib['songs']:
        if s.get('id') == sid:
            rec = s
            break
    if not rec:
        return {'ok': False, 'action': 'reaction', 'reason': '歌已不在歌单里: %s' % sid}
    if args.mark:
        lib['lastReactionSongId'] = sid
        lib['lastReactionAt'] = int(time.time() * 1000)
        save_library(lib)
    pub = _public_song(rec)
    brief = _lrc_to_lines(rec.get('lyric') or '', 3, 200)
    pub['lyricBrief'] = brief
    pub['hasLyric'] = bool(brief)
    return {'ok': True, 'action': 'reaction', 'song': pub,
            'lastEndReason': end_reason, 'marked': bool(args.mark),
            'libraryCount': library_count(lib)}


def cmd_fetch_lyrics(args, cfg, lib):
    """⭐ 给已有歌曲补歌词（用歌名+歌手重新搜索同一首）。

    ⚠️ 耗时较长（每首 ~10-20s）。调用方超时给 300s。
    --limit N  最多补 N 首（默认全部缺歌词的）
    --force    连已有歌词的也重取
    """
    limit = int(getattr(args, 'limit', None) or 0)
    force = bool(getattr(args, 'force', False))
    ids = getattr(args, 'id', None) or []
    updated, failed, skipped, done = 0, 0, 0, []
    for rec in list(lib['songs']):
        if ids and rec.get('id') not in ids:
            continue
        if rec.get('lyric') and not force:
            skipped += 1
            continue
        if limit and updated >= limit:
            break
        try:
            ly = fetch_lyric_for(rec, cfg)
        except Exception as e:
            log('补歌词异常 %s: %s' % (rec.get('name'), e))
            ly = ''
        if ly:
            rec['lyric'] = ly
            updated += 1
            done.append({'id': rec.get('id'), 'name': rec.get('name'),
                         'chars': len(ly), 'brief': _lrc_to_lines(ly, 1, 60)})
            save_library(lib)     # 每补成一首就落盘，避免长时间跑被中断时全部丢失
        else:
            failed += 1
            done.append({'id': rec.get('id'), 'name': rec.get('name'), 'chars': 0})
    save_library(lib)
    return {'ok': True, 'action': 'fetch-lyrics', 'updated': updated,
            'failed': failed, 'skipped': skipped, 'songs': done,
            'libraryCount': library_count(lib)}


def _public_song(rec):
    if not rec:
        return None
    return {
        'id': rec.get('id'),
        'name': rec.get('name'),
        'singers': rec.get('singers'),
        'album': rec.get('album'),
        'emotion': rec.get('emotion'),
        'source': rec.get('source'),
        'ext': rec.get('ext'),
        'bytes': rec.get('bytes'),
        'durationSec': rec.get('durationSec'),
        'path': rec.get('path'),
        'liked': bool(rec.get('liked')),
        'likedAt': rec.get('likedAt'),
        'playedCount': rec.get('playedCount'),
        'lastPlayedAt': rec.get('lastPlayedAt'),
        'addedAt': rec.get('addedAt'),
        # ⭐ 只暴露歌词长度（LRC 原文可能上万字，status 里塞全量会撑爆响应体）
        'lyricLen': len(rec.get('lyric') or ''),
    }


# ----------------------------------------------------------------------------
# 参数解析
# ----------------------------------------------------------------------------
class _Parser(argparse.ArgumentParser):
    def error(self, message):
        raise RuntimeError(message)


def build_parser():
    p = _Parser(prog='music.py', description='音乐模块 Python 端')
    sub = p.add_subparsers(dest='cmd', required=True)

    sp = sub.add_parser('play')
    sp.add_argument('--emotion', default=None)
    sp.add_argument('--query', default=None)
    sp.set_defaults(func=cmd_play)

    sp = sub.add_parser('stop')
    sp.set_defaults(func=cmd_stop)

    sp = sub.add_parser('like')
    sp.add_argument('--current', action='store_true')
    sp.add_argument('--name', default=None)
    sp.set_defaults(func=cmd_like)

    sp = sub.add_parser('unlike')
    sp.add_argument('--name', default=None)
    sp.set_defaults(func=cmd_unlike)

    sp = sub.add_parser('status')
    sp.add_argument('--json', action='store_true')
    sp.set_defaults(func=cmd_status)

    sp = sub.add_parser('replenish')
    sp.add_argument('--emotion', default=None)
    sp.add_argument('--count', type=int, default=None)
    sp.set_defaults(func=cmd_replenish)

    sp = sub.add_parser('pref')
    sp.add_argument('--singer', default=None)
    sp.add_argument('--keyword', default=None)
    sp.set_defaults(func=cmd_pref)

    # ⭐ 2026-12-14 第二批：预告 + 反应
    sp = sub.add_parser('pick')
    sp.add_argument('--emotion', default=None)
    sp.add_argument('--json', action='store_true')
    sp.set_defaults(func=cmd_pick)

    sp = sub.add_parser('play-song')
    sp.add_argument('--id', default=None)
    sp.add_argument('--json', action='store_true')
    sp.set_defaults(func=cmd_play_song)

    sp = sub.add_parser('wait')
    sp.add_argument('--timeout', type=int, default=600)
    sp.add_argument('--json', action='store_true')
    sp.set_defaults(func=cmd_wait)

    sp = sub.add_parser('reaction')
    sp.add_argument('--id', default=None)
    sp.add_argument('--mark', action='store_true')
    sp.add_argument('--json', action='store_true')
    sp.set_defaults(func=cmd_reaction)

    sp = sub.add_parser('fetch-lyrics')
    sp.add_argument('--id', action='append', default=None)
    sp.add_argument('--limit', type=int, default=0)
    sp.add_argument('--force', action='store_true')
    sp.add_argument('--json', action='store_true')
    sp.set_defaults(func=cmd_fetch_lyrics)
    return p


def main():
    # 把所有库内输出重定向到 stderr，保证 stdout 只剩最终单行 JSON
    sys.stdout.flush()
    saved_stdout_fd = os.dup(1)
    os.dup2(2, 1)
    result = None
    try:
        try:
            parser = build_parser()
            args = parser.parse_args()
            cfg = load_config()
            lib = load_library()
            result = args.func(args, cfg, lib)
        except SystemExit as e:
            result = {'ok': False, 'reason': '参数错误: %s' % e}
        except Exception as e:
            import traceback
            traceback.print_exc(file=sys.stderr)
            result = {'ok': False, 'reason': '%s: %s' % (type(e).__name__, e)}
    finally:
        if result is None:
            result = {'ok': False, 'reason': 'unknown'}
        try:
            sys.stdout.flush()
            os.dup2(saved_stdout_fd, 1)
            os.close(saved_stdout_fd)
        except Exception:
            pass
    # 单行 JSON 到真实 stdout（强制 UTF-8 字节，避免 Windows 控制台 GBK 编码导致 helper 按 UTF-8 解析时乱码）
    payload = (json.dumps(result, ensure_ascii=False) + '\n').encode('utf-8')
    try:
        sys.stdout.buffer.write(payload)
        sys.stdout.buffer.flush()
    except Exception:
        os.write(1, payload)
    # 强制退出，避免超时残留的非守护线程阻塞进程
    os._exit(0)


if __name__ == '__main__':
    main()
