# 今日待办（2026-12-08）

1. 给 `run_command` 加命令白名单 + 危险命令拒绝，验收三条反例：`curl https://example.com`、`rm -rf ..`、`echo x > ../outside.txt` 都要被拒并给出人话解释，`npm test` 不受影响（依据 `docs/GAP-ANALYSIS.md` P0 / G1）。
2. 给 `write_file` / `edit_file` 加 unified diff 预览，原内容与新内容落到 `.data/undo/<runId>.json`，对话条目挂「撤销这次改动」；验收：一次 run 改 3 个文件后撤销逐字节还原、重复撤销不误伤（依据 `docs/GAP-ANALYSIS.md` P1 / G2）。
3. 把 `buildWorkspaceMap` 从「目录 + 文件名 + 大小」升级成带 import 依赖边的代码地图，超出 token 预算时优先保留当前入口邻域；验收：10 个问题下首个 `read_file` 命中率 > 70%（依据 `docs/GAP-ANALYSIS.md` P1 / G3）。
