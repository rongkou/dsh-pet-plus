# 情绪模块（emotion-service）

一个**完全独立**的本地情绪识别服务：ONNX 情绪识别 + 情绪状态衰减 + 通过 HTTP 调用
`dsh-chatting-pet` 插件播动画。

它只对插件发起**普通 HTTP 调用**（等价于点一下桌宠），**不读写插件与 DSH 的任何文件**。

---

## 1. 是什么

- **识别**：本地 BGE 小模型（ONNX，543KB + 94.7MB 外部权重），8 类情绪
  开心 / 难过 / 生气 / 惊讶 / 害怕 / 厌恶 / 中性 / 关心
- **算法**：63 条锚句逐条 embed 成 512 维矩阵，待测句取「类内最大余弦相似度」作为类得分
  （策略 C），最高分低于阈值判为「中性」
- **状态**：情绪分数带时间衰减（半衰期 0.5 小时），静置约 2 小时自动回落为「中性」
- **表现**：`observe` 时按情绪挑一个动画名，POST 给正在运行的桌宠插件播放

全部只在本机 `127.0.0.1` 内工作，不联网（模型和词表都是本地文件）。

## 2. 起停

```
双击 start.bat      # 后台最小化启动，端口 127.0.0.1:7788
双击 stop.bat       # 按 PID 文件/端口精确停止，只杀含 emotion-service.js 的进程
```

手动启动也可以：

```
cd /d D:\DP\插件\情绪模块
node emotion-service.js
```

服务日志：`data\service.log`（超过 1MB 自动轮转为 `service.log.1`），同时输出到 stdout。
PID：`data\service.pid`。状态：`data\emotion.json`。

自测：

```
node _selfcheck.js          # 全部 6 段（含 40 句准确率回归）
node _selfcheck.js --acc    # 只跑准确率回归
```

## 3. 接口表

所有接口返回 `Content-Type: application/json; charset=utf-8`，带 CORS `*`。

| 方法 | 路径 | 说明 |
|---|---|---|
| POST | `/emotion/classify` | 只分类，不改状态、不播动画 |
| POST | `/emotion/observe` | 分类 + 更新状态 + 播动画 |
| GET | `/emotion/state` | 读取当前状态（已含衰减） |
| POST | `/emotion/reset` | 重置为中性 |
| GET | `/health` | 健康检查与性能指标 |

### curl 示例

```bat
:: 1) 健康检查
curl http://127.0.0.1:7788/health

:: 2) 只分类
curl -X POST http://127.0.0.1:7788/emotion/classify -H "Content-Type: application/json" -d "{\"text\":\"气死我了\"}"

:: 3) 分类 + 更新状态 + 播动画
curl -X POST http://127.0.0.1:7788/emotion/observe -H "Content-Type: application/json" -d "{\"text\":\"气死我了\"}"

:: 4) 读状态
curl http://127.0.0.1:7788/emotion/state

:: 5) 重置
curl -X POST http://127.0.0.1:7788/emotion/reset
```

### 返回示例

```json
// POST /emotion/classify
{"ok":true,"emotion":"生气","score":0.900195,"elapsedMs":4,
 "classScores":{"开心":0.68502,"难过":0.604564,"生气":0.900195,"惊讶":0.580479,
                "害怕":0.54687,"厌恶":0.6018,"中性":0.513597,"关心":0.504605}}

// POST /emotion/observe
{"ok":true,"emotion":"生气","score":0.900195,"elapsedMs":12,
 "state":{"current":"生气","scores":{...},"updatedAt":1796801581121,"shifts":1,
          "decayed":true,"storedCurrent":"生气","dominance":2.0504,"elapsedHours":0},
 "anim":{"ok":true,"playbackId":"pb-mxft9p3b-c","anim":"点击回应-傲娇生气"}}

// GET /emotion/state
{"ok":true,"current":"生气","scores":{...},"updatedAt":1796801581121,"shifts":1,"decayed":true}

// GET /health
{"ok":true,"ready":true,"port":7788,"pluginPort":3668,"uptimeSec":21,
 "modelLoadMs":155,"anchorMs":263,"avgInferMs":3.67,"animEnabled":true,"memMB":135}
```

错误：`text` 缺失/空/非字符串 → `400 {"ok":false,"error":"text required"}`；
JSON 解析失败 → 400；未知路径 → 404；方法不符 → 405。

**fail-open**：插件不可用时 `classify` / `observe` 照常返回（`observe` 的 `anim` 为
`{"ok":false,"reason":"plugin-unreachable"}`），实测总耗时 < 20ms，远低于 5s 上限。

## 4. 配置项说明（config.json）

| 键 | 默认 | 说明 |
|---|---|---|
| `host` | `127.0.0.1` | 监听地址（建议保持本机） |
| `port` | `7788` | 监听端口 |
| `modelPath` | `...\_onnx_test\bge-small-zh-emotion.onnx` | ONNX 模型路径。**同目录的 `.onnx.data` 权重必须一并存在**，不能只拷 `.onnx` |
| `vocabPath` | `...\bge-small-zh-v1.5\vocab.txt` | 词表，21128 行，0 基行号 = token id |
| `ortPath` | `...\_onnx_test\node_modules\onnxruntime-node` | ORT 绝对路径，按绝对路径 require，不需要 npm install |
| `maxLength` | `64` | 最大 token 数（含 CLS/SEP） |
| `confidenceThreshold` | `0.4` | 最高类得分低于此值判为「中性」 |
| `halfLifeHours` | `0.5` | 情绪衰减半衰期（小时） |
| `neutralRatio` | `1.15` | 主导度 = max/uniform，低于此值判「中性」。**调大更容易回中性** |
| `scoreSharpness` | `2` | observe 时对类得分做幂锐化的指数 |
| `animEnabled` | `true` | 关掉则 observe 完全不发动画请求 |
| `animTimeoutMs` | `3000` | 单次动画请求超时 |
| `classifyTimeoutMs` | `5000` | 识别超时保护上限 |
| `pluginPort` | `null` | 显式指定插件端口；非空时优先使用，跳过自动探测 |
| `pluginPorts` | `[3668,13878,8271,4602]` | 自动探测顺序（3668 是 DSH Web 端口，插件路由挂在其下） |
| `logMaxBytes` | `1048576` | 日志轮转阈值 |

插件侧路由（只读调用，不改配置）：
`GET /dsh-pet-7340/config` → 取 `main.pets[0].display` 当 surface、`main.pets[0].id` 当 pet；
`POST /dsh-pet-7340/anim?pet=<pet>&surface=<surface>`，body `{"name":"<动画名>"}`。

## 5. 回滚方法

```
回滚方法：
1. 运行 stop.bat 停止服务
2. 删除 D:\DP\插件\情绪模块\ 下本次新增的文件（emotion-service.js、lib\、data\、config.json、start.bat、stop.bat、README.md）
3. 插件和 DSH 完全没被改动，无需任何恢复操作

注意：整个 情绪模块 目录里有本次任务之前就存在的调研资产（_onnx_test\、_anchors_v7.py、_final_confirm.py、各 *.md 等），
      删除它们会丢失之前的工作。只想卸载情绪模块时，只删上面第 2 步列出的条目即可。
```

> 补充：本次还新增了一个自测脚本 `_selfcheck.js`，同样可以删除。

## 6. 独立性声明

本模块只对插件发起普通 HTTP 调用（等价于点一下桌宠），**不读写插件与 DSH 的任何文件**，
不修改 DSH 配置，不安装任何 npm 包。所有本次新增的文件都在
`D:\DP\插件\情绪模块\` 目录内。
