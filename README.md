# @rongkuo/dsh-pet-plus

会说话、会记事、会自己找话题的 DSH 桌宠。基于 [dsh-pet](https://github.com/PC2005-cloud/dsh-pet)（MIT）的 fork，内置：

- **语音输出**：Edge 神经语音（免费）/ 阿里云百炼（可选，更会表达情绪）
- **语音聊天**：长按 `C`（可改键）或右键桌宠说话 → 识别 → 桌宠语音回复
- **闲聊模式**：主动搭话；关着时每 1–2 分钟、开着时每 30 秒掷 50%
- **记忆库**：聊天记忆、桌面观察、B站视频、QQ 群记忆
  - 分层记忆：索引 + BM25 检索（bigram 分词），重要性打分 + 热度权重
  - 观察分层：L1 短期记忆（每 30 分钟提炼）+ L2 长期习惯（每天提炼）
  - 自生长人格：traits / preferences 带权重衰减
- **情绪联动**：本地 ONNX 情绪模型（bge-small-zh-emotion），8 种情绪联动
- **音乐播放**：搜索下载（musicdl，酷我主源），歌单池上限 120 首，按情绪 / 时段 / 指令选曲，播完有反应
- **操作电脑（完全权限）**：LLM 规划 → 打开程序 / 点击 / 输入 / 按键 / 滚动
- **人格系统**：内置大肥鱼 / 爱莉希雅，支持导入 `.md`、`.txt`、酒馆 v2 角色卡
- **B站自刷**：设置里扫码绑定，自己拉热门视频，日报进记忆（不依赖 bili-scroll）
- **QQ 人设/记忆**：填 QQ 群号/私聊号即可套用 qq-groupmate 的角色与群聊记忆

## 环境要求

- **DSH**：`0.3.0-rc.2` 至 `0.4.x`（`package.json` 里 `engines.dsh = >=0.3.0-rc.2 <0.5.0-0`，兼容 0.3.x / 0.4.x 线；当前适配目标 `0.4.0-rc.2`）
- **Node.js**：`>= 22.12.0`
- 语音播放需要 Electron（插件自带 `runtime/electron-helper`）；B站自刷需要本机 Chrome；音乐需要 Python 3（musicdl 随包附带）

> ⚠️ 0.2.x 及更早的 DSH 未在本版本适配范围内；0.5.x 及更新版本尚未适配。

## 安装

```powershell
dsh plugin --profile desktop add @rongkuo/dsh-pet-plus
```

或从 GitHub：

```powershell
dsh plugin --profile desktop add github:rongkou/dsh-pet-plus   # 从 GitHub 仓库安装
```

或从 [GitHub Release](https://github.com/rongkou/dsh-pet-plus/releases/tag/v1.2.0) 下载 `rongkuo-dsh-pet-plus-1.2.0.tgz`，解压后在 DSH 插件管理器里「添加插件 → 选本地目录」。

包名带 scope（`@rongkuo/dsh-pet-plus`），DSH 插件管理器里显示的插件名是 `@rongkuo/dsh-pet-plus`（行 id / 短名 `dsh-pet-plus`）；设置页、命令仍沿用原来的名字。

装完重启 DSH。桌面宠物使用 `%DSH_HOME%\dsh-pet\` 作为配置目录（与 dsh-pet 兼容，可与原版互斥安装）。

## 首次配置

打开 **设置 → 桌宠配置** 最下面的「语音」卡片：

1. **语音朗读**：开关
2. **音色**：Edge 免费；阿里云可以直接在设置里填「阿里云 API Key」（存在 `%DSH_HOME%\dsh-chatting-pet\voice\cloud.json`）
3. **人格**：选内置或导入角色卡
4. **B站**：点「绑定 B站账号」扫码；不绑定也能刷热门
5. **QQ号**：填群号/私聊号，套用 qq-groupmate 人设与群记忆
6. **闲聊模式**：右键桌宠或设置里开关；关闭也会主动找你，只是间隔更长

### 搜索 API Key（可选）

搜索功能（每日见闻 / 疑问搜索）需要自备 key，在 DSH 凭证里配置：
- `BAIDU_SEARCH_API_KEY`（百度千帆）和/或 `TAVILY_API_KEY`（Tavily）
没配 key 时搜索功能静默跳过（不会报错）。

数据目录：`%DSH_HOME%\dsh-chatting-pet\voice\`（语音/记忆/B站凭证/音乐歌单；沿用旧目录名以兼容旧数据，与包名无关）。桌宠配置仍写 `%DSH_HOME%\dsh-pet\main-config.jsonc`。

## 隐私

- 桌面观察只读：窗口标题 + OCR 文字，不截图上传、不点击
- B站凭证只存本地；QQ 记忆只读本地文件
- 所有模型调用都走你自己 DSH 里配置的模型，不经过作者

## 更新日志

### v1.2.0（2026-12-31）
- 适配 DSH 0.4 系列：`engines.dsh` 由 `^0.3.0-rc.2` 放宽为 `>=0.3.0-rc.2 <0.5.0-0`，同时保留对 0.3.x 的兼容；当前面向 `0.4.0-rc.2` 验证。
- 修复 WorkBuddy 连接器下桌宠无法对话（403 `account_unavailable`）：对 `workbuddy` / `workbuddy-global` 的模型调用不再传假会话 ID `dsh-pet`（省略后回退全局账号），其他服务商仍保持原调用身份；对话、碎碎念及各项辅助模型调用一并修复。

### v1.1.0（2026-12-18）
- 桌面端新增自主表现统一控制器（`autonomy.js`）：桌面模式在 DSH 持续工作时也能自主移动、转身与做小动作；`fixedEnabled=true` 时仍固定不动。
- 修复「桌宠没有任何移动迹象」：修正工作状态动画无限循环导致随机动作链中断的问题（档位动画播完后继续随机链，再回到工作状态动画）；解锁后主动重抽一次，不再错过首次掷骰。
- 新增 `runtime/electron-helper/autonomy.test.cjs`（16 项测试）、`docs/THIRD_PARTY_NOTICES.md`（Agent Deck / OpenPets MIT 来源声明与 LICENSE 随包）。

## 许可证

MIT。原项目 [dsh-pet](https://github.com/PC2005-cloud/dsh-pet) © PC2005-cloud；本 fork 的语音/人格/记忆/B站部分由 rongkou（原 flhy666）维护。
