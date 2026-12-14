# 情绪模块（外加模块，不属于插件本体）

> **一句话**：`emotion\` 是**独立外加**的第三方模块，不是 `dsh-chatting-pet` 插件的一部分。
> 它只通过 HTTP 调用插件已有的动画接口，插件代码一行都没改。
> **不想要了，删掉整个 `emotion\` 目录即可，插件不受任何影响。**

---

## 1. 这是什么

输入一句中文，判断情绪（`开心` `生气` `伤心` `焦虑` `中性`），
可选地把对应情绪映射成插件动画播放。

- 分类：BGE 小模型（ONNX，纯本地 CPU 推理）+ 锚句最大相似度
- 服务：`node` 起的独立 HTTP 服务，默认 `127.0.0.1:7788`
- 动画：`POST` 到插件 `/dsh-pet-7340/anim`，**插件不可用时 classify 照常返回**（fail-open）

**与插件本体的边界**：

| 项目 | 说明 |
|---|---|
| 是否修改插件文件 | **否**，`lib/` `runtime/` `package.json` `assets/` `src/` `scripts/` 全部原样 |
| 依赖方向 | 情绪模块 → 插件（单向，仅 HTTP） |
| 插件不启动时 | 情绪服务仍可启动、仍有分类结果，只有 `anim.ok=false` |

---

## 2. 目录结构

```
emotion\
├── emotion-service.js        HTTP 服务入口
├── config.json               配置（三个资源路径留空 = 用本目录下的默认位置）
├── start.bat / stop.bat      一键启动 / 停止（路径全部相对批处理自身位置）
├── README.md                 模块原始说明（设计/接口/算法细节）
├── README-EMOTION.md         本文件（加载/卸载/升级须知）
├── lib\
│   ├── anchors.js            情绪标签 + 锚句 + 情绪→动画映射
│   ├── detector.js           分词 + ONNX 推理 + 分类
│   ├── anim-client.js        调用插件动画接口（永不 throw）
│   ├── state.js              情绪状态持久化 + 时间衰减
│   └── logger.js             日志写 data\service.log
├── model\
│   ├── bge-small-zh-emotion.onnx       模型图
│   ├── bge-small-zh-emotion.onnx.data  外部权重（必须与 .onnx 同目录）
│   └── vocab.txt                       词表
├── node_modules\
│   ├── onnxruntime-node\               已裁掉 darwin / linux，只留 win32
│   └── onnxruntime-common\             onnxruntime-node 的必需依赖
└── data\                     运行时生成：service.log / service.pid / emotion.json
```

---

## 3. 启动 / 停止

**方式 A：批处理（推荐）**

```bat
emotion\start.bat      :: 后台最小化启动 + 6 秒后自动打 /health
emotion\stop.bat       :: 按 data\service.pid 或端口反查，确认是 emotion-service.js 才杀
```

**方式 B：直接跑**

```bat
cd /d "C:\Users\Administrator\.dsh\profiles\desktop\node_modules\dsh-chatting-pet\emotion"
node emotion-service.js
```

> 不需要改任何配置、不需要设置环境变量，`node emotion-service.js` 就能起来：
> 模型/词表/onnxruntime 三个路径默认都相对 `emotion-service.js` 所在目录解析。

**接口自测**

```bat
curl http://127.0.0.1:7788/health
curl -X POST http://127.0.0.1:7788/emotion/classify -H "Content-Type: application/json" -d "{\"text\":\"气死我了\"}"
curl http://127.0.0.1:7788/emotion/state
```

**换端口**：改 `emotion\config.json` 的 `"port"`。`start.bat` / `stop.bat` 会自动读它。

---

## 4. 如何完全移除

**删掉 `emotion\` 整个目录即可。**

```bat
:: 1. 先停服务
emotion\stop.bat
:: 2. 再删目录
rmdir /s /q "C:\Users\Administrator\.dsh\profiles\desktop\node_modules\dsh-chatting-pet\emotion"
```

插件不受任何影响：

- 插件没有任何代码 `require` 本目录下的文件；
- 插件的 `package.json` / `lib/` / `runtime/` 里没有指向本目录的引用；
- 本模块对插件只有一次性的 HTTP 调用，删除后插件只是"不再收到动画请求"。

> 反过来说：**插件不启动，情绪服务也不会崩**，只是动画部分返回 `ok:false`。

---

## 5. 插件升级须知（重要）

`emotion\` 放在插件的安装目录里（`node_modules\dsh-chatting-pet\emotion\`），
**插件升级 / 重装时这个目录可能被整个覆盖或清空**。

升级后请检查：

```bat
dir "C:\Users\Administrator\.dsh\profiles\desktop\node_modules\dsh-chatting-pet\emotion"
```

- 目录还在 → 正常，直接 `start.bat`；
- 目录没了 → 把备份的 `emotion\` 整个拷回来，再 `start.bat`。

**升级不会破坏本模块**，因为：

- 三个资源路径都相对 `__dirname` 解析（源码里 `DEFAULTS` 常量 + `resolveResourcePaths()`）；
- `config.json` 里这三项留空字符串 `""` 即表示"用默认"，不会因为换了盘符/路径而失效；
- `data\` 是运行时自己 `mkdir` 的，不缺也能起。

**保留旧数据**：升级前把 `emotion\data\emotion.json` 备份一下，
回来覆盖同名文件即可恢复历史情绪状态和 `shifts` 计数。

---

## 6. 三个资源路径是怎么解析的

`emotion-service.js` 顶部：

```javascript
const ROOT = __dirname;
const DEFAULTS = {
  modelPath: path.join(ROOT, 'model', 'bge-small-zh-emotion.onnx'),
  vocabPath: path.join(ROOT, 'model', 'vocab.txt'),
  ortPath:   path.join(ROOT, 'node_modules', 'onnxruntime-node'),
};
```

- `config.json` 里 `modelPath` / `vocabPath` / `ortPath` 为 `""`（或省略）→ 用上面的默认值；
- 填了非空字符串 → 按 `path.resolve(ROOT, 值)` 解析，**绝对路径可作可选覆盖**（调试用）。

因此**整目录搬家、换盘符、打包分发都不需要改配置**。

---

## 7. 体积说明

`onnxruntime-node` 的预编译二进制原本带了三个平台（darwin/linux/win32 合计约 293 MB）。
本目录**只保留 `win32`**，删掉了 `darwin\` 和 `linux\`：

| 平台 | 原大小 | 本目录 |
|---|---|---|
| win32 | 136.07 MB | ✅ 保留 |
| darwin | 86.77 MB | ❌ 已删 |
| linux | 70.47 MB | ❌ 已删 |

`win32\` 下的 `arm64\` 和 `x64\` 都留着（onnxruntime 运行时按 `process.arch` 自动选，删错了会起不来）。

需要搬到非 Windows 平台时：从官方 `npm pack onnxruntime-node` 里补回对应平台目录。

---

## 8. 排错

| 现象 | 原因 | 处理 |
|---|---|---|
| `/health` 返回 `ready:false` | 模型或词表没加载上 | 看 `data\service.log` 里的 `模型/词表加载失败` 行 |
| `Cannot find module 'onnxruntime-node'` | `node_modules\onnxruntime-node` 丢了 | 从备份拷回，或 `npm i onnxruntime-node` |
| `onnxruntime_binding.node` 加载失败 | 平台目录被删错 / 架构不匹配 | 确认 `bin\napi-v6\win32\<arch>\` 存在 |
| `EADDRINUSE` | 端口被占（常见：源目录的 7788 还开着） | 改 `config.json` 的 `port`，或先停掉旧实例 |
| 分类一直 `中性` | 文本太短/太中性，或 `confidenceThreshold` 偏高 | 调 `config.json` 的 `confidenceThreshold`（默认 0.4） |
| 动画没反应 | 插件没开或端口不对 | 看 `/health` 的 `pluginPort`；改 `config.json` 的 `pluginPorts` |

---

## 9. 备份

本模块的**原始开发目录**（含训练脚本、审计文件、调参过程）保留在：

```
D:\DP\插件\情绪模块\
```

那份是完整来源，本目录只是"可随插件打包的运行副本"，两者互不影响。
