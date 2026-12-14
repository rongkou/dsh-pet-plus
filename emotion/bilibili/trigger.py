# -*- coding: utf-8 -*-
"""
空闲触发 —— 阶段 4

每 checkIntervalMinutes 分钟检查一次，三个条件全满足才跑一次 autobrowse.py：
  ① 距上次对话 > idleMinutesBeforeRun（读 memory.json 最后一条消息的 ts）
  ② 今天运行次数 < maxRunsPerDay
  ③ 今天额度还没用完

用法:
    python trigger.py --check      # 只判断「现在该不该跑」，不执行（打印每个条件的实测值）
    python trigger.py --once       # 判断一次，该跑就跑（跑完退出）
    python trigger.py --loop       # 常驻：每 checkIntervalMinutes 分钟判断一次
    python trigger.py --status     # 看当前状态与锁
    python trigger.py --stop       # 写 STOP 文件 + 杀本次 autobrowse 进程树

安全性：只读 memory.json / state.json；不修改插件任何原有文件。
"""

import os
import re
import sys
import json
import time
import datetime
import subprocess

try:
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    sys.stderr.reconfigure(encoding="utf-8", errors="replace")
except Exception:
    pass

HERE = os.path.dirname(os.path.abspath(__file__))
AUTOBROWSE = os.path.join(HERE, "autobrowse.py")
STATE = os.path.join(HERE, "state.json")
LOCK = os.path.join(HERE, "run.lock")
STOP = os.path.join(HERE, "STOP")
TRIGGER_LOG = os.path.join(HERE, "trigger.log")

# 测试用覆盖（不设置则用上面的真实路径）：
#   BILI_STATE=/path/to/fixture_state.json
#   BILI_STOP=/path/to/fixture_STOP
STATE = os.environ.get("BILI_STATE") or STATE
STOP = os.environ.get("BILI_STOP") or STOP

DEFAULT_CONFIG = {
    "idleMinutesBeforeRun": 30,
    "checkIntervalMinutes": 5,
    "maxRunsPerDay": 3,
    "dailyMinutesBudget": 60,
    "memoryPath": os.environ.get("BILI_MEMORY")
                   or os.path.expanduser("~/.dsh/dsh-chatting-pet/voice/memory/dialogue.json"),
}


def log(msg):
    line = "[%s] %s" % (datetime.datetime.now().strftime("%H:%M:%S"), msg)
    print(line, flush=True)
    try:
        with open(TRIGGER_LOG, "a", encoding="utf-8") as f:
            f.write("[%s] %s\n" % (datetime.datetime.now().isoformat(timespec="seconds"), msg))
    except Exception:
        pass


def load_config():
    cfg = dict(DEFAULT_CONFIG)
    try:
        p = os.path.join(HERE, "config.json")
        if os.path.exists(p):
            with open(p, encoding="utf-8") as f:
                d = json.load(f)
            if isinstance(d, dict):
                cfg.update(d)
    except Exception as e:
        log("!! 读 config.json 失败（用默认值）: %s" % e)
    return cfg


def today_str():
    return datetime.date.today().isoformat()


# ============================================================
# 条件 ①：距上次对话多久
# ============================================================
# 宿主会周期性把「记忆注入 + 指令」当 user 消息写进 memory.json，
# 而且桌宠自己也在主动搭话 —— 这些都不是「用户在说话」。
# 若把它们算作活跃，空闲时间永远超不过 2 分钟，触发就永远等不到。
# 所以只认「非模板的 user 消息」= 用户真的开口了。
TEMPLATE_MARKERS = ("【你脑子里的记忆】", "【今天在B站刷到的好玩东西】",
                    "请从记忆或桌面上", "如果桌面上是文档")


def latest_user_ts(cfg):
    """memory.json 里最后一条「用户真的说的话」的时间戳，毫秒。

    返回 (ts, err)。ts=0 表示整份文件里用户一句话都没说过。
    """
    p = cfg.get("memoryPath") or DEFAULT_CONFIG["memoryPath"]
    try:
        with open(p, encoding="utf-8") as f:
            d = json.load(f)
    except Exception as e:
        return 0, "memory.json 读不到: %s" % str(e)[:50]
    msgs = []
    # 新结构优先：{version, pets:{petId:{messages:[...]}}, index}
    if isinstance(d, dict) and isinstance(d.get("pets"), dict):
        pets = d["pets"]
        pet = pets.get("main") or (list(pets.values())[0] if pets else None)
        if isinstance(pet, dict) and isinstance(pet.get("messages"), list):
            msgs = pet["messages"]
    # 旧结构兜底：{main:{main:{messages:[...]}}}（或任意单键往下钻，兼容更早格式）
    if not msgs and isinstance(d, dict):
        node = d
        for _ in range(4):
            if isinstance(node, dict) and isinstance(node.get("messages"), list):
                msgs = node.get("messages")
                break
            if isinstance(node, dict) and len(node) == 1:
                node = list(node.values())[0]
            else:
                break
    if not isinstance(msgs, list) or not msgs:
        return 0, "messages 为空"
    best = 0
    # 全量扫（500 条也就几毫秒），只认非模板的 user 消息
    for m in msgs:
        if not isinstance(m, dict) or m.get("role") != "user":
            continue
        c = m.get("content")
        if not isinstance(c, str):
            continue
        if any(mark in c for mark in TEMPLATE_MARKERS):
            continue      # 模板注入，不是用户在说话
        try:
            best = max(best, int(m.get("ts") or 0))
        except Exception:
            pass
    return best, None


def earliest_ts(cfg):
    """memory.json 里最早一条消息的时间戳（毫秒）—— 用来判定「桌宠本身跑了多久」"""
    p = cfg.get("memoryPath") or DEFAULT_CONFIG["memoryPath"]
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
    ts = [int(m.get("ts") or 0) for m in msgs if isinstance(m, dict) and m.get("ts")]
    return min(ts) if ts else 0


def idle_minutes(cfg):
    """距「用户最后一次真说话」多少分钟。

    用户一条都没说过时，退到「桌宠运行了多久」：
    这期间确实没人开口，所以用它当空闲时长的下限是安全的。
    """
    ts, err = latest_user_ts(cfg)
    if ts:
        return max(0.0, (time.time() * 1000 - ts) / 60000.0), None
    first = earliest_ts(cfg)
    if first:
        mins = max(0.0, (time.time() * 1000 - first) / 60000.0)
        return mins, "用户从未真的开口，改用桌宠运行时长(%.1f 分钟)判定" % mins
    return 0.0, "memory.json 读不出任何时间，保守判定为不空闲"


# ============================================================
# 条件 ②③：次数 / 额度
# ============================================================
def load_state():
    st = {"date": today_str(), "usedMinutes": 0, "runs": 0,
          "seenBvids": [], "history": []}
    try:
        if os.path.exists(STATE):
            with open(STATE, encoding="utf-8") as f:
                d = json.load(f)
            if isinstance(d, dict):
                st.update({k: d.get(k, st[k]) for k in st})
    except Exception as e:
        log("!! 读 state.json 失败（用默认值）: %s" % e)
    if st.get("date") != today_str():
        st = {"date": today_str(), "usedMinutes": 0, "runs": 0,
              "seenBvids": [], "history": []}
        st["_rolled"] = True
    return st


# ============================================================
# 锁
# ============================================================
def lock_holder():
    """返回占用锁的活进程 pid；没有/陈旧 → None"""
    if not os.path.exists(LOCK):
        return None
    try:
        with open(LOCK, encoding="utf-8") as f:
            pid = int(json.load(f).get("pid") or 0)
    except Exception:
        return None
    if not pid:
        return None
    try:
        import psutil
        if psutil.pid_exists(pid):
            return pid
    except Exception:
        pass
    # psutil 不可用时退到 os.kill 探测
    try:
        os.kill(pid, 0)
        return pid
    except Exception:
        return None


# ============================================================
# 判断
# ============================================================
def evaluate(cfg=None, verbose=True):
    """返回 dict: {shouldRun, reasons[], idle, runs, maxRuns, used, budget, lockPid}"""
    cfg = cfg or load_config()
    st = load_state()
    idle, idle_err = idle_minutes(cfg)
    holder = lock_holder()

    reasons = []
    ok_idle = idle >= float(cfg["idleMinutesBeforeRun"])
    ok_runs = st.get("runs", 0) < int(cfg["maxRunsPerDay"])
    ok_budget = st.get("usedMinutes", 0) < int(cfg["dailyMinutesBudget"])
    ok_lock = holder is None
    ok_stop = not os.path.exists(STOP)

    if not ok_stop:
        reasons.append("STOP 文件存在（用户要求停，用 --clear-stop 解除）")
    if not ok_idle:
        reasons.append("刚聊过：空闲 %.1f 分钟 < 要求 %s 分钟"
                       % (idle, cfg["idleMinutesBeforeRun"]))
    if not ok_runs:
        reasons.append("今日运行 %s 次已达上限 %s" % (st.get("runs"), cfg["maxRunsPerDay"]))
    if not ok_budget:
        reasons.append("今日额度 %s/%s 分钟已用完"
                       % (st.get("usedMinutes"), cfg["dailyMinutesBudget"]))
    if not ok_lock:
        reasons.append("已有 autobrowse 在跑（pid=%s）" % holder)

    r = {
        "shouldRun": ok_stop and ok_idle and ok_runs and ok_budget and ok_lock,
        "reasons": reasons,
        "idle": round(idle, 1),
        "idleErr": idle_err,
        "runs": st.get("runs", 0),
        "maxRuns": int(cfg["maxRunsPerDay"]),
        "used": st.get("usedMinutes", 0),
        "budget": int(cfg["dailyMinutesBudget"]),
        "lockPid": holder,
        "stopFile": os.path.exists(STOP),
        "date": st.get("date"),
    }
    if verbose:
        print("=" * 56)
        print("现在该不该跑？  →  %s" % ("该跑 ✅" if r["shouldRun"] else "不该跑 ❌"))
        print("-" * 56)
        print("  ① 空闲   : %.1f 分钟  (要求 >= %s)  %s"
              % (r["idle"], cfg["idleMinutesBeforeRun"], "OK" if ok_idle else "NG"))
        if idle_err:
            print("     注: %s" % idle_err)
        print("  ② 今日次数: %s / %s  %s"
              % (r["runs"], r["maxRuns"], "OK" if ok_runs else "NG"))
        print("  ③ 今日额度: %s / %s 分钟  %s"
              % (r["used"], r["budget"], "OK" if ok_budget else "NG"))
        print("  ④ 运行锁 : %s  %s"
              % (("pid=" + str(holder)) if holder else "空闲", "OK" if ok_lock else "NG"))
        print("  STOP 文件: %s" % ("存在（用户要求停）" if r["stopFile"] else "无"))
        if reasons:
            print("  不跑的原因: " + "；".join(reasons))
        print("=" * 56)
    return r


# ============================================================
# 执行
# ============================================================
def run_autobrowse(cfg, extra_args=None):
    if os.path.exists(STOP):
        log(">> STOP 文件存在，不启动")
        return None
    args = [sys.executable, AUTOBROWSE] + list(extra_args or [])
    log(">> 启动 autobrowse.py ...")
    t0 = time.time()
    try:
        # 独立进程，stdout 直接进 autobrowse.log（脚本自己会写）
        p = subprocess.Popen(args, cwd=HERE,
                             stdout=subprocess.DEVNULL, stderr=subprocess.STDOUT)
        log(">> autobrowse pid=%d 已启动，等待结束..." % p.pid)
        code = p.wait()
        log(">> autobrowse 结束，exit=%s，耗时 %.0fs" % (code, time.time() - t0))
        return code
    except Exception as e:
        log("!! 启动 autobrowse 失败: %s" % e)
        return -1


def do_stop():
    """用户要求立即停：写 STOP 文件 + 杀掉 autobrowse 进程树"""
    with open(STOP, "w", encoding="utf-8") as f:
        f.write(datetime.datetime.now().isoformat())
    log(">> 已写 STOP 文件 %s" % STOP)
    pid = lock_holder()
    if not pid:
        log(">> 没有在跑的 autobrowse（无锁）")
        return
    killed = 0
    try:
        import psutil
        try:
            p = psutil.Process(pid)
            for c in p.children(recursive=True):
                try:
                    c.terminate()
                    killed += 1
                except Exception:
                    pass
            p.terminate()
            killed += 1
        except Exception as e:
            log("!! 终止进程失败（可能已退出）: %s" % e)
    except Exception:
        try:
            os.kill(pid, 9)
            killed += 1
        except Exception as e:
            log("!! 杀进程失败: %s" % e)
    log(">> 已终止 %d 个进程（pid=%d 及其子进程）" % (killed, pid))
    try:
        os.remove(LOCK)
        log(">> 已清除陈旧锁 %s" % LOCK)
    except Exception:
        pass


# ============================================================
# 主入口
# ============================================================
def main():
    cfg = load_config()

    if "--stop" in sys.argv:
        do_stop()
        return 0

    if "--clear-stop" in sys.argv:
        try:
            os.remove(STOP)
            print("已清除 STOP 文件，之后可以恢复触发")
        except Exception as e:
            print("清除失败（可能本来就不存在）: %s" % e)
        return 0

    if "--status" in sys.argv:
        r = evaluate(cfg, verbose=True)
        print("配置: idleMinutesBeforeRun=%s, checkIntervalMinutes=%s"
              % (cfg["idleMinutesBeforeRun"], cfg["checkIntervalMinutes"]))
        return 0

    if "--check" in sys.argv:
        evaluate(cfg, verbose=True)
        return 0

    if "--once" in sys.argv:
        r = evaluate(cfg, verbose=True)
        if not r["shouldRun"]:
            log(">> 条件不满足，不执行")
            return 1
        run_autobrowse(cfg)
        return 0

    if "--loop" in sys.argv:
        interval = max(1, int(cfg["checkIntervalMinutes"])) * 60
        log("=" * 56)
        log("空闲触发已启动：每 %s 分钟检查一次" % cfg["checkIntervalMinutes"])
        log("空闲门槛 %s 分钟 / 每日 %s 次 / 每日 %s 分钟"
            % (cfg["idleMinutesBeforeRun"], cfg["maxRunsPerDay"],
               cfg["dailyMinutesBudget"]))
        log("=" * 56)
        try:
            while True:
                r = evaluate(cfg, verbose=True)
                if r["shouldRun"]:
                    log(">> 三个条件都满足，触发一次")
                    run_autobrowse(cfg)
                else:
                    log(">> 本次不触发")
                time.sleep(interval)
        except KeyboardInterrupt:
            log("用户中断 --loop")
            return 130
        return 0

    print(__doc__)
    return 0


if __name__ == "__main__":
    sys.exit(main())
