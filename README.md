# commandclaude

让 Antigravity CLI（AGY）把编码、测试和代码审查交给 Claude Code。每个 AGY 对话绑定一个 Claude Code 会话，后续任务自动续聊，重启 AGY 后也能接着做。

## 主要功能

- 后台运行长任务，完成后通知 AGY，支持查看进度和取消任务。
- 支持图片输入、只读审查、Git 差异查看和人工接管。
- 记录每轮 Token 用量、缓存读写和 Claude Code 报告的费用估算。

## 让 AGY 自动安装

复制下面整段提示词，发给本机的 Antigravity CLI（`agy`）即可。首次安装和后续更新都可以用。

```text
请帮我在本机的 Antigravity CLI（AGY）中安装或更新 commandclaude。
仓库地址为 https://github.com/Alibibar/commandclaude.git

1. 检查 Node.js ≥ 22、npm、git、agy 和 claude 是否可用，列出版本。确认 Claude Code 已配置，若需要我登录，请提醒我操作，不要输出密钥。
2. 若 ~/.local/share/commandclaude 不存在，将上述仓库克隆到该目录。若已存在，确认它是该项目的 Git 仓库，再进入目录执行 git pull --ff-only。若无法快进更新，请保留本地修改并报告原因。
3. 在仓库目录运行 npm ci && npm test。确认 TypeScript 构建成功，报告通过、失败和跳过的测试数。若有失败，请先停止安装并说明原因。
4. 执行 npm run install:agy -- --permission-mode inherit，沿用 Claude Code 的权限设置。保留插件严格校验，安装 AGY 插件和 ~/.local/bin/commandclaude 软链接。写入 ~/.gemini 或 ~/.local/bin 需要额外权限时，请申请授权。
5. 运行 commandclaude doctor。若命令不在 PATH 中，改用 ~/.local/bin/commandclaude doctor，并提醒我将 ~/.local/bin 加入 PATH。核对 repo_version 与 plugin_version 一致，确认 plugin_version_match、hooks_file_exists、mcp_entrypoint_exists、agy_ok 和 claude.ok 均为 true。若有异常，请指出具体项目。
6. 完成后提醒我重启 AGY 会话，并给出首次试跑示例，让 AGY 用 worker_review 只读审查当前项目，在另一个终端用 commandclaude watch 查看进度。
```

## 手动安装

需要 Node.js 22 或更高版本、Git，以及已安装并配置好的 `agy` 和 `claude`。仅使用 Claude Code 作为执行端。

```bash
git clone https://github.com/Alibibar/commandclaude.git
cd commandclaude
npm ci
npm run install:agy
commandclaude doctor
```

安装脚本会构建项目、校验并安装 AGY 插件，在 `~/.local/bin` 创建命令软链接。请将该目录加入 PATH，保留项目目录，安装后重启 AGY。

## 使用

在项目目录启动 AGY，试着对它说：

> 用 commandclaude 的 worker_review 只读审查当前未提交的修改，列出可能的回归和缺少的测试。

接着可以在同一对话中说：

> 用 worker_send 让 Claude Code 继续刚才的会话，为第一个问题补充回归测试并运行测试。

也可以在另一个终端查看任务：

```bash
commandclaude watch       # 实时监控
commandclaude sessions    # 查看会话绑定
commandclaude history     # 查看任务历史
commandclaude takeover    # 获取手动恢复会话的命令
```

默认沿用 Claude Code 的非交互权限配置。只读审查限制可用工具，`workspace-write` 对应 `acceptEdits`，不提供操作系统级沙箱。任务记录默认保存在 `~/.commandclaude`，可能包含代码和提示词，请妥善保管。

## 致谢与许可

感谢 [multi-zhangyang](https://github.com/multi-zhangyang) 开源 [commandcodex](https://github.com/multi-zhangyang/commandcodex)，为这个项目提供了灵感和代码基础。commandclaude 基于其 [v2.0.0 源码](https://github.com/multi-zhangyang/commandcodex/commit/1559541) 改造，沿用了持久会话、后台唤醒和 Git 审计机制，并为 Claude Code 重新实现了执行和事件处理。

本项目遵循 [MIT 许可证](LICENSE)，保留原作者的版权声明。
