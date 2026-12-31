# CLI 思考强度兼容

CLI Link 后台接受 Codex 的 `ultra` 和 Claude Code 的 `ultracode`，按各自原名传给 CLI。当原生会话元数据或保存偏好中确实记录这些值时，读回、保存和重新启动不会再因 CLI Link 的白名单拒绝。省略思考强度时仍继承原有默认值；不会自动开启高档位、工作流或额外并发，也不替 CLI 绕过模型、设置或组织限制。

两者含义不同：

- Codex 使用 `model_reasoning_effort="ultra"`。官方配置说明列出了该值，并明确可用档位取决于模型和客户端：[OpenAI Codex 配置参考](https://developers.openai.com/codex/config-reference)。
- Claude Code 的 `--effort ultracode` 是兼容入口，本机 2.1.316 的解析器确实接受它。它将思考档位解析为 `xhigh`，并请求常驻动态工作流编排；不是比 `max` 更深的单次思考。实际生效仍要求启用 Dynamic workflows 且模型支持。该版本的 `/effort ultracode` 是会话开关，保留当前思考档位；CLI Link 不把这个独立开关伪装成读回的思考档位，也不擅自开启它。

2026-11-01 本机核验只运行版本/帮助并检查安装包，未调用模型：CLI Link 的用户级 `KELIVO_BRIDGE_CODEX_BIN` 仍指向 Codex 0.153.4。该版本内置目录含 `gpt-6-astra` 的 `ultra`，但没有 `gpt-6.1-sol` 预设，因此本修正不能保证旧 CLI 菜单提供这个模型及其所有档位。更新本地 Codex CLI 需单独获准；本次没有升级依赖、替换程序、切换模型或改变已运行窗口。

新建窗口与下次启动设置现已列出对应选项；`ultracode` 明确标为动态工作流，选中后显示其含义和原生条件。默认仍为“原生默认”，切换客户端不会沿用另一个客户端独有的选项。
