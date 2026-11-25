# G4 升级源 fixtures

本目录文件由 `scripts/g4-generate-legacy-fixtures.mjs` 生成，禁止手工修改。
SQLite 旧库与 Pi 1.5.0 会话均由对应旧版本 worktree 的真实生产代码生成：

- `legacy-v11-34d8ce8.sqlite`：34d8ce8（schema v11，Pi 0.99.1）的 SqliteStore 建库并写入代表性记录。
- `legacy-v16-5b66d92.sqlite`：5b66d92（schema v16，Pi 1.5.0）同上。
- `baseline-head-272b37a.sqlite`：HEAD（272b37a + Pi 1.6.0）基线对照库。
- `pi-0991-34d8ce8-session.jsonl`：真实 Pi 0.99.1 会话（复制自 `../pi-0991-history.jsonl`）。
- `pi-15-5b66d92-session.jsonl`：5b66d92 下用真实 Pi 1.5.0 SDK 与回环 fixture 生成的会话。

记录内容为合成数据，不含任何真实凭据；时间戳固定保证可重复校验。
再生成方式：准备 `.cache/g4-source/{34d8ce8,5b66d92}` worktree 并 `pnpm install --frozen-lockfile` 后运行生成脚本。
