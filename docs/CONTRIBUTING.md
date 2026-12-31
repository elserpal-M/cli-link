# Feedback and contributions / 反馈与贡献

CLI Link is a public-test project. Use this repository's Issues for reproducible bugs and feature requests; a PR is welcome but not required to report a problem.

## Report a bug

Include the CLI Link version from **More → Updates** and the build ID shown for portable installations. If the panel cannot open or an older build shows only the version, look up `releaseId` in the matching `.zip.build.json`. Include the Windows and native CLI versions, installation type, shortest reproduction, and expected and actual behavior. Say whether the problem occurs at panel startup, native-window startup, task pickup, execution, result delivery, or recovery.

For startup and update failures, a relevant, redacted error category from `state/lifecycle.jsonl` or `state/update.json` can help. Review any excerpt before posting. Do not attach your complete data directory, CLI home, channel database, `.env`, API keys, access tokens, private conversation text, or raw model/tool streams. Screenshots should hide credentials, private paths, and unrelated conversations. A minimal synthetic example is preferred.

If you find a possible credential exposure, do not post the credential. Report only the affected version, component, and a synthetic reproduction; agree on a private exchange before sharing sensitive details.

## Submit a change

1. Keep the change focused and explain the user-visible problem. Preserve existing task/session identities, history, data protection, and permission boundaries.
2. Implement the change, then run the relevant checks. For code changes use `npm ci`, `npm run check`, and the affected offline tests; run `npm test` for broad changes. `npm run licenses` checks locked dependency license metadata when dependencies change.
3. Use fixtures and disposable data for tests. Ordinary checks require no provider credentials or live model calls. Do not enable optional wakeup/recovery against someone else's running work.
4. Describe what was checked and what remains unverified in the PR. Documentation-only changes need link/content checks, not unrelated model runs.

Preserve `LICENSE`, `NOTICE.md`, and applicable dependency notices. Never commit local state, secrets, or private test evidence. The private npm package flag is intentional; distribution is through the source repository and Windows portable ZIP.

### Temporary test files

When a test uses temporary files or child processes, import `./support/test-temp.mjs` first. Both `npm test` and direct `node --test` use an isolated `run-XXXXXX` directory per test process. Children inherit its `TEMP`, `TMP` and `TMPDIR`. Keep per-case cleanup. The process removes its directory on exit. A forced stop may leave files behind.

The default parent is `cli-link-tests` under the system temporary directory. To move it, put an absolute path in the ignored file `.local/test-temp-root.txt` at the repository root. The environment variable `CLI_LINK_TEST_TEMP_ROOT` overrides that file. Use a dedicated directory so an indexer can exclude just that subtree.

## 中文速览

- 报错请附「更多 → 版本更新」中的当前版本和便携包构建标识、安装方式、最短复现和实际结果，并说明卡在启动、开窗、领取、执行、回传还是恢复。
- 日志只贴相关且已脱敏的片段；不要上传密钥、渠道数据库、原始聊天、完整配置或整个数据目录。
- PR说明解决的问题、改动范围与验证结果。先完成实现，再集中跑相关离线检查。
- 使用临时目录或子进程的测试先导入 `./support/test-temp.mjs`。默认在系统临时目录的 `cli-link-tests` 下按进程隔离。可在仓库的 `.local/test-temp-root.txt` 写入专用目录绝对路径，`CLI_LINK_TEST_TEMP_ROOT` 环境变量优先。正常退出会清理本进程目录，强制终止可能留下残余。索引排除范围应限于这个专用目录。
- 安装、更新和数据相关问题优先分诊；兼容性与体验改进按可复现程度推进，不保证每条Issue的修复时限。
