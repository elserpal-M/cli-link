# 工作项彻底删除候选（2026-09-28）

基于 `f99e45c` 的范围预览，补齐实际删除、HTTP 接口和真实工作台入口。只在隔离合成数据上验证；未删除真实历史，未安装或重新打包。

## 行为与边界

- 右键菜单和已归档行提供“彻底删除”，先显示范围、阻止原因，再确认。取消不修改数据；只读模式隐藏操作，服务端继续校验同源、token、确认值及项目范围。
- 范围包含同工作流任务、审查、历次产出和相关消息；输入结果及外部引用仍受保护。活跃执行、检查结算、未确认原生窗口和 Desktop 发送中或送达不明会阻止删除。
- 按 terminal lock → workflow lock 串行化；先在 workflow-state.json 原子移除正文并写回执，再清理旧 tasks/packets/messages 文件。没有删除项目文件、worktree 或 CLI 会话。
- 旧文件清理失败返回 `cleanup_pending`，快照和界面提供重试入口。回执绑定 requestId、target、token、fingerprint 和旧文件 hash；身份变化或目录链接会拒绝清理。重复请求可重试，已删除 ID 不可复用。
- 新 publishPacket 和 acceptStateUpdate 使用 workflow 事务；旧 packet 文件仍兼容读取。迟到消息和引用已删除结果的新工作被拒绝，等待者收到 `task_deleted`，读取删除对象返回 `work_deleted`。
- 取消任务不代表进程退出：cancelled 保留 run lease，删除仍检查执行状态和终端预约。Desktop 结果发送在预约前遇到已删除任务会跳过。

## 接口

```text
GET /api/work/delete-preview?project=...&kind=task|packet&id=...
POST /api/work/delete?project=...
{ "target": { "kind": "task", "id": "..." }, "requestId": "...", "token": "...", "confirmation": "DELETE_WORK" }
```

## 验证记录

1. 首轮集中验证：work-delete-plan、work-deletion、store、workflow、desktop-wake、terminals、dashboard、mcp 八组共 **192/192**，0 失败/取消/跳过；50.435 秒。npm run check 和 git diff --check 通过。
2. 补单快照读取、链接目录保护及 UI 焦点/文案后，work-deletion、workflow、desktop-wake 三组 dot reporter 退出 0；输出没有总数，不另造数量。npm run check:work 通过。
3. 最后补 cancelled run lease 后，原测试会话 59102 因中断无法取回退出码，且进程已退出。重新运行 work-deletion、workflow、coordinator、store 四组（会话 73291），**123/123 通过**，0 失败/取消/跳过，446.943 秒，退出 0。包含取消后保留活进程租约的回归。最终 check:work 和 diff 检查通过。

浏览器在独立可写/只读 fixture（55860/55861）验证：中文范围预览和取消、归档后的直接删除入口、执行中阻止原因及禁用确认、合成 Beta 实际删除后刷新不复现、英文菜单与说明、1280 桌面和 390 窄屏弹窗无横向溢出。只读主列表没有归档/删除操作。

本轮 IAB 鼠标/checkbox 语义点击出现定位偏差，使用键盘 Enter、Shift+F10、Space 完成行为验证；不将其写成鼠标全过。只读展开菜单、完整深浅色/双语/尺寸矩阵留待 UI4 整合。此前 d331d13 的菜单鼠标复验是独立历史证据。本轮没有保存截图文件，也没有独立模型审查或真实渠道执行证明。

## 后续

UI4 原作者仍拥有草稿树。此候选只接功能入口，未改 UI4 草稿。全局 CLI 对话目录、UI4 接真实接口、协作组合验收和最终同版本候选包仍待完成。正式安装、完整重启和发布继续暂停。
