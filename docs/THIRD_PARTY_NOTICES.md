# 第三方许可声明（THIRD_PARTY_NOTICES）

本插件在 `runtime/electron-helper/vendor/` 下收录了以下两个 MIT 许可项目的部分源码。收录文件仅用于后续代码复用与参考；上游代码正文未做修改，仅在各源文件顶部追加 4 行来源头注释（含 1 行 `//` 分隔），各项目的 `LICENSE` 原文原样保留。

| 项目 | 来源 URL | Commit SHA | Vendored 文件 | LICENSE | 用途 | 是否修改 |
| --- | --- | --- | --- | --- | --- | --- |
| Agent Deck（NeoXider/neoxider-agent-deck，MIT，Copyright (c) 2026 NeoXider） | https://github.com/NeoXider/neoxider-agent-deck | `b9989723cd7daec9f398ecc5b00dc108e2ac593b` | `runtime/electron-helper/vendor/agent-deck/src/pet-roamer.cjs`（上游 `src/pet-roamer.cjs`）<br>`runtime/electron-helper/vendor/agent-deck/src/compact-window.cjs`（上游 `src/compact-window.cjs`）<br>`runtime/electron-helper/vendor/agent-deck/src/window-state.cjs`（上游 `src/window-state.cjs`）<br>`runtime/electron-helper/vendor/agent-deck/src/window-geometry.cjs`（上游 `src/window-geometry.cjs`） | `runtime/electron-helper/vendor/agent-deck/LICENSE`（MIT 全文，原样未改） | 桌面宠物自主漫游（`pet-roamer.cjs`）以及紧凑窗口/窗口状态/窗口几何（`compact-window.cjs`、`window-state.cjs`、`window-geometry.cjs`）的参考实现。**本期仅 vendored 引入并标注，未接线、未启用**：helper 仍由现有 renderer 逐帧驱动窗口，`pet-roamer.cjs` 的主进程窗口移动引擎留待后续步骤。 | 否——上游代码正文未修改；仅在 4 个源文件顶部各追加 4 行来源头注释（`LICENSE` 未改动） |
| OpenPets（OpenPetsHQ/openpets，MIT，Copyright (c) 2026 OpenPets） | https://github.com/OpenPetsHQ/openpets | `8a5de6913508cf34a5a455e65a564e3771ba1160` | `runtime/electron-helper/vendor/openpets/apps/desktop/src/pets/pet-alpha-hit-test.ts`（上游 `apps/desktop/src/pets/pet-alpha-hit-test.ts`）<br>`runtime/electron-helper/vendor/openpets/apps/desktop/src/pets/pet-display-coordinator.ts`（上游 `apps/desktop/src/pets/pet-display-coordinator.ts`） | `runtime/electron-helper/vendor/openpets/LICENSE`（MIT 全文，原样未改） | 像素级 alpha 命中测试（`pet-alpha-hit-test.ts`）与多显示器显示协调（`pet-display-coordinator.ts`）的参考实现。**本期仅 vendored 引入并标注，未接线、未启用**：现有 `pointer-target.js` 的命中/穿透判定与 self displays 处理均未改动。 | 否——上游代码正文未修改；仅在 2 个源文件顶部各追加 4 行来源头注释（`LICENSE` 未改动） |

## 许可全文与分发

许可全文见 runtime/electron-helper/vendor/<project>/LICENSE（Agent Deck：`runtime/electron-helper/vendor/agent-deck/LICENSE`；OpenPets：`runtime/electron-helper/vendor/openpets/LICENSE`）；本插件 `package.json` 的 `files` 已含 `runtime/electron-helper` 与 `docs`，随包分发。

各源文件顶部的来源头注释使用 `See ./LICENSE.`（按统一模板），其中的 `./LICENSE` 指对应项目目录 `runtime/electron-helper/vendor/<project>/LICENSE`。
