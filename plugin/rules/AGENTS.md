# Antigravity 与 Claude Code 协作

当用户要求通过 commandclaude 派工时，由 AGY 确定任务范围、接口和验收条件，Claude Code 执行实现或审查，AGY 检查最终差异和验证结果。

- 同一 conversation 串行使用同一会话。优先沿用原始 cwd，避免覆盖正在运行的任务。需要独立审查时用 worker_review 的 fresh_session。
- 默认继承用户的 Claude Code 配置。只读分析用 worker_review。未经用户授权不要提升权限。allowed_paths 仅用于提示与审计。
- 长任务返回 running 时，使用返回的 await_command 等待。重启后先用 worker_status 核对任务。取消前确认目标 job_id。
- 检查越界改动、失败命令、审查遗漏及验证结果。保护用户已有修改，未经许可不要回滚。
