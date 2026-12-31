# 协作能力本地验收 — 2026-09-29

本轮复用既有协作实现，只新增 `test/collaboration-flow.test.mjs` 补两项组合证据。没有新增调度、自动汇总、合并或接管框架。

## 已执行的组合

`node --test test/collaboration-flow.test.mjs`：3/3通过，0失败/取消/跳过；验证前后测试与src文件哈希一致。首轮2/3的失败源于Codex合成终端缺少heartbeat/history字段，补齐fixture后集中重跑通过，没有修改产品逻辑。

| 组合 | 直接核验 |
| --- | --- |
| C2 Claude空闲窗口 | 合成Stop事件后新任务提醒；真实本地stdio MCP读取同一任务，提醒后attempt仍为0；MCP领取并报告后attempt为1；定向sender替身只收到owner的一份结果，MCP读回同packet。 |
| C2 Codex空闲窗口 | queue替身先idle、新任务queued、再次idle去重；后续相同task/attempt的MCP领取、报告、packet和owner回信检查同上。 |
| C6两项并行工作 | 两个固定task同时领取；只完成第一项时第二项仍in_progress且无packet，主控只能读到第一份结果；第二项完成后按两项task/attempt/packet清单读回，sender各为Claude/Codex，重复投递和旁观Desktop不产生额外回信。 |

提醒来自hook/queue注入，模型执行由测试报告代替，Desktop sender只写内存；实际子进程只运行本地Node MCP服务。创建和领取并发，完成事件按测试顺序注入，因此不宣称两个真实模型并行执行或真实Desktop已收到消息。新增组合及UI4说明的独立窄审未发现阻断。

## 可复用的旧证据

首轮722项中的11个协作测试文件可逐名绑定244个顶层通过记录，覆盖C1派发/领取/checks/review、C2分段提醒、C3显式故障接续、C4修改后重审与角色交换、C5多来源和回信、C6并行与互斥、C7追加要求与停点。当前11个测试及42个src文件匹配后续81项验证保存的前后哈希；协作产品实现没有变化。

首轮未保存协作即时哈希，其关联来自baseCommit、改动清单、TAP与后续精确哈希，不能改写为首轮全树前后哈希齐全或最终整树全量通过。新增组合补齐本地C2/C6接缝，不替代C1–C7的真实原生客户端闭环。

本轮详细日志、输入哈希及独立审查回执保存在维护者的本机证据目录，不随源码或发行包发布。此处描述的是2026-09-29的历史验收，后续安装和实际连接进展见[当前发行说明](RELEASE-0.3.13.md)，不将历史停点作为当前发布状态。
