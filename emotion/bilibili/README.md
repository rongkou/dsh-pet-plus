# 桌宠自主刷 B站 —— 阶段 1 + 2 + 3 + 4

独立 Python 脚本组，完成「**空闲触发 → 读记忆提兴趣 → 搜索 → 打开 → 录音 → 转录 → LLM 判断 → 回写情绪**」的完整闭环。

不修改插件任何原有文件（`emotion/` 下除 `bilibili/` 外全部只读），完全不碰 DSH。
**回滚 = 删掉本目录。**

## 目录内容

| 文件 | 说明 | 阶段 |
|---|---|---|
| `autobrowse.py` | 主脚本：搜索→打开→录音→转录→判断→情绪回写 | 1 + 3 + 4 |
| `interest.py` | 从记忆里挖兴趣词（Ollama 挑选，规则兜底） | 2 |
| `trigger.py` | 空闲检测 + 定时触发 + 停止控制 | 4 |
| `config.json` | 全部可调参数（脚本内置默认值，此文件覆盖） | 2 |
| `state.json` | 运行状态（额度/次数/已看列表/历史），自动生成 | 1 |
| `autobrowse.log` / `trigger.log` | 运行日志，append 写入 | 1 / 4 |
| `last_audio.wav` | 上一次判定的录音（16kHz 单声道），便于排查 | 1 |
| `run.lock` | 运行锁（运行中出现，结束时自动删除） | 4 |
| `STOP` | 只有 `trigger.py --stop` 时才出现，作用是立刻中止 | 4 |
| `_chromeprofile/` | 脚本专用的独立 Chrome profile，自动生成 | 1 |

## 用法

```bash
# —— 主流程 ——
python autobrowse.py                # 完整跑一次
python autobrowse.py --dry-run      # 只搜索+打印候选，不开浏览器不录音
python autobrowse.py --reset        # 重置当天额度与运行次数
python autobrowse.py --no-llm       # 关掉 LLM，全用规则（验证降级）
python autobrowse.py --no-emotion   # 不回写情绪
python autobrowse.py --no-interest  # 不提取兴趣，只用情绪词搜
python autobrowse.py --force        # 跳过锁与额度检查（调试）

# —— 兴趣 ——
python interest.py                  # 打印当前提取到的兴趣词
python interest.py --json           # JSON 输出
python interest.py --no-llm         # 强制规则模式
python interest.py --debug          # 打印候选池与判分
python interest.py --warm           # 只后台预热模型，不提取

# —— 触发 ——
python trigger.py --check           # 只判断「现在该不该跑」，列出每个条件的实测值
python trigger.py --once            # 判断一次，该跑就跑
python trigger.py --loop            # 常驻，每 checkIntervalMinutes 分钟判断一次
python trigger.py --status          # 状态一览
python trigger.py --stop            # 立刻停：写 STOP + 杀 autobrowse 进程树
python trigger.py --clear-stop      # 解除 STOP
```

## 四个能力

### 能力 1：看完视频更新情绪

转录完成后调 **`POST /emotion/observe`**（不是 `/classify`）：

```python
r = _http_json(base + "/emotion/observe", {"text": text[:2000]})
# → {"ok":true,"emotion":"厌恶","score":0.418,"state":{...},"anim":{...}}
```

`observe` 会让情绪模块自己：识别内容情绪 → 更新自身状态 → 播动画。
所以它看完开心的视频自己心情会变好，看完晦气的东西自己会变糟。

`state.json` 的 `history[]` 里会记下每次的 `before / videoEmotion / after`。

**降级**：情绪模块不可用时只记一条日志并跳过，主流程照跑。

### 能力 2：从记忆提取兴趣（记忆为主，配置为辅）

三级数据源：`memory.json`（主）→ `state.json` 的 `history`（同主题延伸）→ `config.json` 的 `fallbackInterests`（兜底）。

**两段式设计**（这是踩出来的，不是设计洁癖）：

1. **确定性挖候选**（0 毫秒）：从记忆里的《标题》、`UP：` 名、历史视频标题里提实体；
   被更长词包含的短词剔除；模板消息先按原文去重再统计。
2. **LLM 只做挑选**：把 10 来个候选丢给 `qwen2.5:7b`，让它挑 3-5 个「适合搜 B 站」的。

为什么不直接把整段对话喂给 LLM：

| 方案 | prompt tokens | 实测耗时 | 输出质量 |
|---|---|---|---|
| 整段对话直接提取 | 472~715 | **25~34s**（必超时） | 混进"主人""被窝"等非实体 |
| 两段式（数量挑选） | ~200 | **1.8~5.3s** | 干净的实体词 |

原因：本机 Ollama 是**纯 CPU**（`size_vram: 0`），prefill 约 1.5~2ms/token，200 token 的 prefill 就要 3-4s。
prompt 超 400 token 时必然撞 10 秒超时。

**memory.json 的两个坑**：
- 宿主会把「记忆注入 + 一长串指令」当成 user 消息写进去，占了 249/251 条。必须按 `【你脑子里的记忆】`、`请从记忆或桌面上` 等标记剔掉指令尾巴，只留「你：…」这类桌宠抛出的话题。
- 同一批模板被写了几百遍，**先按原文去重**再统计频次，否则数字全是假的。

### 能力 3：LLM 判断有趣/无聊

```python
ok, reason, meta = judge_auto(text, use_llm=True)
```

prompt 只要求输出一个词「有趣 / 无聊」，`num_predict=8`，实测 1.2~5.7s。

**四重降级**（按顺序，永不卡死）：

| 情况 | 行为 |
|---|---|
| 转录为空 | 直接判无聊，不发请求 |
| `/api/ps` 说模型没驻留 | 跳过 LLM，走规则（冷启实测 42s，硬等必超时） |
| `/api/ps` 探不通 | 跳过 LLM，走规则（同端口，`generate` 一样会失败） |
| 请求超过 `llmTimeoutSeconds` | 走规则，reason 里写明超时 |
| LLM 输出无法解析 | 走规则，reason 里附上原文 |

规则兜底就是阶段 1 的 `judge()`：字数 / 重复度 / 语气词占比 / 噪声模式。

### 能力 4：空闲触发 + 可中断

```bash
python trigger.py --loop
```

每 5 分钟检查，**四个条件全满足**才跑：

| # | 条件 | 实测值来源 |
|---|---|---|
| ① | 距用户上次真说话 ≥ 30 分钟 | `memory.json` 里最后一条**非模板**的 user 消息的 ts |
| ② | 今日运行次数 < 3 | `state.json` 的 `runs` |
| ③ | 今日额度没用完 | `state.json` 的 `usedMinutes` |
| ④ | 没有别的实例在跑 | `run.lock` 里的 pid 是否还活着 |

**为什么只认「非模板的 user 消息」**：宿主每 1-2 分钟就往 memory.json 写一条模板注入消息（role 仍是 `user`）。
按"最后一条 user 消息"算，空闲时长永远超不过 2 分钟，触发条件永远等不到。
用户一条真话都没说过时，退到「桌宠运行了多久」—— 这期间确实没人开口，当下限是安全的。

**可中断**（两层）：
- `autobrowse.py` 每个循环都检查 `Interrupt.should_stop()`：memory.json 出现新的真实 user 消息 → 立刻停；`STOP` 文件存在 → 立刻停。
- `trigger.py --stop`：写 `STOP` + 按 pid 杀 `autobrowse` 的整个进程树 + 清锁。

## 硬约束落实情况

| 约束 | 落实 |
|---|---|
| 不改插件 | 新增文件全在 `emotion/bilibili/`；`emotion/` 其它内容一行未动 |
| 不改 DSH | 没有任何 DSH 侧改动 |
| 可回滚 | 删 `emotion/bilibili/` 即完全还原 |
| LLM 全部 10s 超时 | 每个 HTTP 调用都带 `timeout=`，且有前置 `/api/ps` 探测 |
| Ollama 不可用优雅降级 | 用规则判断 + 配置兴趣 |
| 情绪模块不可用也能跑 | `_http_json` 永不抛，失败只记日志 |
| 不能自己叠自己 | `run.lock`（pid 存活判定 + 陈旧锁自动清理） |
| 用户回来能中断 | 真实用户消息检测 + `STOP` 文件双层 |

## 配置项（`config.json`）

```json
{
  "dailyMinutesBudget": 60,
  "perVideoJudgeSeconds": 20,
  "maxVideosPerRun": 20,
  "maxRunsPerDay": 3,
  "processVolume": 0.08,
  "minAudioPeak": 0.005,
  "loadWaitSeconds": 12,
  "minTranscriptChars": 8,
  "maxConsecutiveNoContent": 3,

  "idleMinutesBeforeRun": 30,
  "checkIntervalMinutes": 5,

  "emotionApiBase": "http://127.0.0.1:7788",
  "ollamaBase": "http://127.0.0.1:11434",
  "ollamaModel": "qwen2.5:7b",
  "llmTimeoutSeconds": 10,

  "fallbackInterests": ["纪录片", "科普", "萌宠"]
}
```

`interest.py` 还读两个可选键：`memoryPath`（默认 `~/.dsh/dsh-pet/memory.json`）、
`interestCandidateCount`（候选池大小，默认 12）。

## 阶段 1 的机制（保留不变）

### COM 初始化顺序（必须）
`pycaw` 必须先于 `soundcard` 初始化 COM，否则 loopback 录音抛异常：

```python
from pycaw.pycaw import AudioUtilities
_dev = AudioUtilities.GetSpeakers()
_ = _dev.EndpointVolume.GetMute()      # 触发 COM 初始化
import soundcard as sc                  # 之后才能导入
```

### 按进程沙箱化音量
找到浏览器进程的 `SimpleAudioVolume`，调到 `0.08`（**绝不能是 0**，静音会让 loopback 录到全零），
`finally` 里无条件恢复原值。

### 转录
`beam_size=5`，**不加** `initial_prompt`（背景音乐环境下会把提示词本身念出来），
输出用 `opencc` 繁转简。

### B站搜索必须预热
冷 session 直接请求搜索接口会返回 `code=-412 request was banned`。
先 `GET https://www.bilibili.com/` 拿 `buvid3` cookie，再搜索即正常。

### 浏览器隔离
用 `--user-data-dir=<bilibili/_chromeprofile>` 起独立 Chrome 实例 +
`--autoplay-policy=no-user-gesture-required` 保证自动播放。
打开前记录浏览器 pid 快照，关闭时按进程树精确 terminate，不动用户自己的窗口。

### 额度
- 每天总时长上限 60 分钟，单个视频超过 60 分钟按 60 分钟计
- 剩余额度不够的视频直接跳过
- 每天最多运行 3 次，单次最多尝试 20 个
- 连续 3 个视频无实质内容即停止
- 判定为有趣就停（一次只认真看一个，不刷屏）

## 停用 / 回滚

**完全回滚：删掉本目录即可。**

```bash
rm -rf "~/.dsh/profiles/desktop/node_modules/dsh-chatting-pet/emotion/bilibili"
```

脚本不修改插件任何原有文件，不写入 `~/.dsh/` 其它任何位置，
所有产出都在本目录内（state.json / log / wav / lock / _chromeprofile）。

**临时停用（不删文件）**：
```bash
python trigger.py --stop      # 立刻停 + 加 STOP 文件，之后不再触发
python trigger.py --clear-stop
```

## 已知限制

- Ollama 在本机是纯 CPU 推理，模型冷启动 42s。首次调用一定走规则兜底，
  `interest.py --warm` 可以先把它拉进内存（`keep_alive: 30m`）。
- 中文分词没用 jieba（环境里没有），用的是「标题 n-gram + 对话频次 + 包含关系剔除」，
  对中文长标题的切词不如分词器精确，但没有外部依赖。
- 判断只看 20 秒录音，视频真正的开头/高潮可能不在这个窗口里。
- 音频会话只在浏览器进程树内查找；若浏览器以单进程模式运行可能找不到会话。
- 搜索接口风控偶发，靠 warmup + 重试覆盖，不保证 100% 成功。
