---
name: cli-supervisor
description: 用 commandclaude 管理 Antigravity 与 Claude Code 的持久配对、代码实现、只读审查和后台任务。
---

# 使用 commandclaude

1. 在目标项目确定 cwd 和本轮验收条件。PreToolUse 钩子会注入 conversation_id。使用独立 MCP 时显式提供稳定的会话标识。
2. 用 worker_send 发送 message、cwd。首次派工可加 context_packet，续聊可传 allowed_paths、verify_commands、acceptance_criteria 和 images。省略 model 和 permission_mode 可沿用 Claude CLI 配置。网络权限由 Claude Code 配置管理。
3. 同一会话串行派工。running 表示尚未完成。将返回的 await_command 作为后台命令执行，或用 worker_wait 等待。遇到宿主重启，先查看 SessionStart 提示，再用 worker_status 核对 job_id，避免重复派工。
4. 使用 worker_review 检查代码。需要独立视角时传 fresh_session=true，对比分支时提供 base_ref。Claude 只能调用 Read、Glob 和 Grep，Git 差异由宿主提供。遇到截断应核对遗漏文件并报告覆盖范围。
5. 用 worker_inspect 读取 last_message、failed_commands 或 turn_diff。长文本通过 offset 继续读取。用 worker_session 查询绑定和历史。需要中断任务时使用 worker_cancel。
6. 核对修改范围、测试证据和未解决问题后再汇报。人工接手前等待当前任务结束，运行 commandclaude takeover 查看恢复命令。
