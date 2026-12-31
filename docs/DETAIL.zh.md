# @rongkuo/dsh-pet-plus

会说话的桌宠（DeepSeek Harness 插件）。在 [dsh-pet](https://github.com/PC2005-cloud/dsh-pet)（MIT，版权 PC2005-cloud）基础上扩展。

## 功能

- **语音输出**：Edge 神经语音（免费）/ 阿里云百炼（可选）
- **语音聊天**：长按 `C`（可改键）或右键桌宠说话 → 识别 → 语音回复
- **闲聊模式**：主动搭话
- **记忆系统**：分层记忆（对话记忆 + 桌面观察 + B站视频 + 知识库）
  - 索引 + BM25 检索（bigram 分词）
  - 重要性打分 + 热度权重
  - 观察数据分层：L1 短期记忆（每 30 分钟提炼）+ L2 长期习惯（每天提炼）
  - 自生长人格（traits / preferences，带权重衰减）
- **情绪模块**：本地 ONNX 情绪模型（bge-small-zh-emotion），8 种情绪联动
- **B站自刷**：自动拉首页推荐、粗筛、看完整视频、语音转录、兴趣度判定
- **音乐播放**：
  - 搜索与下载（musicdl，酷我主源）
  - 歌单池上限 120 首（喜欢的不计入、永不淘汰）
  - 按情绪 / 时段 / 用户指令播放
  - 碎碎念预告 + 播完反应（「好听才反应」）
- **操作电脑（完全权限）**：LLM 规划 → 打开程序 / 点击 / 输入 / 按键 / 滚动
- **设置页**：9 个区块（性格与人格 / 记忆与学习 / 语音 / 说话方式 / 内容源 / 操作电脑 / 模型与密钥 / 高级 / 音乐）

## 环境要求

- **DSH**：`0.3.0-rc.2` 至 `0.4.x`（`engines.dsh = >=0.3.0-rc.2 <0.5.0-0`，兼容 0.3.x / 0.4.x）
- **Node.js**：`>= 22.12.0`
- 语音播放需要 Electron（随包附带 `runtime/electron-helper`）；B站自刷需要本机 Chrome；音乐需要 Python 3（musicdl 随包附带）

## 安装

```powershell
dsh plugin --profile desktop add @rongkuo/dsh-pet-plus
```

包名带 scope：`@rongkuo/dsh-pet-plus`（bundle 行 id / 短名 `dsh-pet-plus`）。

或从 GitHub Release 下载 `.tgz`，在 DSH 插件管理器里「添加插件 → 选本地目录」；也可直接 `dsh plugin --profile desktop add github:rongkou/dsh-pet-plus`。

## 搜索 API Key（可选）

搜索功能（每日见闻 / 疑问搜索）需要自备 key，在 DSH 凭证里配置 `BAIDU_SEARCH_API_KEY`（百度千帆）和/或 `TAVILY_API_KEY`（Tavily）；没配 key 时搜索功能静默跳过（不会报错）。

## 数据目录

`%DSH_HOME%\dsh-chatting-pet\voice\`（语音/记忆/B站凭证/音乐歌单；沿用旧目录名以兼容旧数据）

## 隐私

- 桌面观察只读（窗口标题 + OCR 文字），不截图上传
- B站凭证 / 音乐歌单只存本地
- 模型调用走你自己 DSH 配置的模型，不经过作者

## 已知限制

- 音乐功能默认关闭，需在设置页开启并自行承担使用风险（musicdl 为 PolyForm Noncommercial 许可）
- 纯音乐（无歌词）的「好听判定」依据不足，可能判「一般」而不反应
- Electron 应用（如豆包）的输入自动化受 UIA 限制，可能失败

## 许可证

MIT（见 LICENSE）。原项目 [dsh-pet](https://github.com/PC2005-cloud/dsh-pet) © PC2005-cloud。
