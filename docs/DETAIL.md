# @rongkuo/dsh-pet-plus

A talking desktop pet plugin for DeepSeek Harness, built on top of [dsh-pet](https://github.com/PC2005-cloud/dsh-pet) (MIT, © PC2005-cloud).

## Features

- **Voice output**: Edge neural TTS (free) / Alibaba Cloud Bailian (optional)
- **Voice chat**: hold `C` (rebindable) or right-click the pet to talk → speech recognition → voice reply
- **Small talk mode**: proactive chatter
- **Memory system**: layered memory (conversation + desktop observation + Bilibili videos + knowledge base)
  - index + BM25 retrieval (bigram tokenization)
  - importance scoring + recency weight
  - observation layering: L1 short-term memory (distilled every 30 minutes) + L2 long-term habits (distilled daily)
  - self-growing persona (traits / preferences, with weight decay)
- **Emotion module**: local ONNX emotion model (bge-small-zh-emotion), linked to 8 emotions
- **Bilibili auto-browse**: pulls the home feed, coarse-filters, watches full videos, transcribes speech, and rates interest
- **Music playback**:
  - search & download (musicdl, Kuwo as primary source)
  - playlist pool capped at 120 tracks (favorites are not counted and never evicted)
  - playback driven by emotion / time slot / user command
  - mumbling preview before playing + reaction after it ends ("react only when it's good")
- **Computer control (full permissions)**: LLM planning → launch apps / click / type / press keys / scroll
- **Settings page**: 9 sections (personality / memory & learning / voice / speech style / content sources / computer control / models & API keys / advanced / music)

## Requirements

- **DSH**: `0.3.0-rc.2` through `0.4.x` (`engines.dsh = >=0.3.0-rc.2 <0.5.0-0`; compatible with the 0.3.x and 0.4.x lines)
- **Node.js**: `>= 22.12.0`
- Voice playback needs Electron (bundled via `runtime/electron-helper`); Bilibili auto-browse needs local Chrome; music needs Python 3 (musicdl ships with the package)

## Install

```powershell
dsh plugin --profile desktop add @rongkuo/dsh-pet-plus
```

Package name is scoped: `@rongkuo/dsh-pet-plus` (bundle row id / short name `dsh-pet-plus`).

Or download `.tgz` from a GitHub Release and use "Add plugin → select local directory" in the DSH plugin manager.
Or add directly from GitHub: `dsh plugin --profile desktop add github:rongkou/dsh-pet-plus`.

## Search API keys (optional)

Web search (daily news / question search) needs your own keys configured in DSH credentials: `BAIDU_SEARCH_API_KEY` (Baidu Qianfan) and/or `TAVILY_API_KEY` (Tavily). Without keys, search is skipped silently (no error).

## Data directory

`%DSH_HOME%\dsh-chatting-pet\voice\` (voice / memory / Bilibili credentials / music playlist; legacy directory name, kept for data compatibility).

## Privacy

- Desktop observation is read-only (window titles + OCR text); no screenshots are uploaded
- Bilibili credentials / music playlist are stored locally only
- Model calls go through the model configured in your own DSH; nothing passes through the author

## Known limitations

- Music is disabled by default; enable it in settings and use at your own risk (musicdl is under the PolyForm Noncommercial license)
- "Goodness" detection for instrumental tracks (no lyrics) lacks evidence and may rate them "average" without reacting
- Input automation into Electron apps (e.g. Doubao) is limited by UIA and may fail

## License

MIT (see LICENSE). Original project [dsh-pet](https://github.com/PC2005-cloud/dsh-pet) © PC2005-cloud.
