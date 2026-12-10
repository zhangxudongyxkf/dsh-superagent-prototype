# AGENTS.md

本文件是本仓库的智能体工作约定，内容来自 2026-12-01 ~ 12-04 的 17 次历史会话中被反复提出的要求（同一句话重复最多的排在最前）。

DSH 默认只加载 `AGENTS.md` / `CLAUDE.md`，根目录的 `AGENT.md` 不会被读取；改约定请改本文件。

## 0. 三件最先记住的事

1. **跑着的服务在 WSL，不在你打开的 Windows 目录。** 改 Windows 副本对线上没有任何影响。
2. **运维只走 `scripts/dsh-superagent` 并读退出码**，不要 `kill` / `pkill` / `wsl --shutdown`。
3. **结构级改动先给方案，等确认再动手**；全程中文，先给结论。

## 1. 两条路径

| 用途 | 路径 |
| --- | --- |
| DSH 会话默认工作目录（Windows 副本） | `C:\Users\zhang\dsh-superagent-prototype` |
| 真正在跑的部署（WSL Ubuntu-24.04，用户 `zhang`） | `/home/zhang/src/dsh-superagent-prototype` |
| 运行时状态（SQLite、worker-bin、work 目录） | `/home/zhang/.dsh/state/superagent` |
| 启动日志 | `<仓库>/.artifacts/dsh-superagent-superagent-<日期>-<时间>-<pid>.log` |

- 两份是同一 git 仓库的两个 clone，用 `git push` / `git pull` 同步，**不要手工拷贝覆盖**。
- 读代码哪份都行；**改配置、改凭据、构建、重启、验证一律在 WSL 那份**。
- 历史上"只改了 Windows 副本就以为做完"被用户重述过 4 次（同一需求连发 4 条，每次补一层限定词"wsl内""dsh服务""github机器人账号"）。第一次就把作用域锁死。

标准调用形态：

```sh
wsl.exe -d Ubuntu-24.04 -u zhang --cd /home/zhang/src/dsh-superagent-prototype -- bash -lc "<命令>"
```

改动生效的完整链路，缺一步都等于没改：

```sh
# 1) 改代码（两份都改，或改 WSL 那份）
# 2) 构建 + 重启（在 WSL 里）
wsl.exe -d Ubuntu-24.04 -u zhang --cd /home/zhang/src/dsh-superagent-prototype -- bash -lc "pnpm build && scripts/dsh-superagent --profile superagent restart"
# 3) 确认
wsl.exe -d Ubuntu-24.04 -u zhang --cd /home/zhang/src/dsh-superagent-prototype -- bash -lc "scripts/dsh-superagent --profile superagent status"
```

## 2. 环境事实

- WSL：`Ubuntu-24.04`，systemd 已开，用户 `zhang`；`wsl.exe` 会自动把 WSL 拉起来。
- 服务：DSH profile `superagent`，面板 `http://127.0.0.1:3082`（依赖 WSL2 的 localhost 转发），tmux 会话名 `dsh-superagent`。
- 工具链：Node **24.24.0**（`~/.local/opt/node` → `node-v24.24.0-linux-x64`，旧的 `node-v22.23.5-linux-x64` 目录保留可回滚）、pnpm `11.7.0`、git 2.32+、tmux；`engines.dsh: ^0.2.3-alpha.4`。DSH 0.2.3 要求 Node `^24.22.3 || >=26.13.1`，升 Node 前先 `npm i -g @deepseek-ai/dsh@<版本>` 会报 EBADENGINE。
- 自启与自愈（Windows 侧，已实测可用）：
  - 计划任务 `dsh-superagent-start`：登录后延迟 30 秒拉起 WSL 与服务。
  - 计划任务 `dsh-superagent-watchdog`：每小时 `:30` 只做恢复；退出码 2/3 时不动手。
  - 脚本 `%USERPROFILE%\.dsh\autostart\superagent.ps1`，日志 `%USERPROFILE%\.dsh\autostart\superagent.log`。
  - DSH 定时任务：每小时 `:00`「自检并恢复 dsh-superagent 服务」，正常时**不回复**。
- 面板 token 每次重启都会变，URL 里的 `?token=` 要重新取，不要复用旧链接。

## 3. 运维：唯一允许的方式

```sh
scripts/dsh-superagent --profile superagent status
scripts/dsh-superagent --profile superagent start
scripts/dsh-superagent --profile superagent --respect-stop restart
scripts/dsh-superagent --profile superagent stop
```

| 退出码 | 含义 | 该做什么 |
| --- | --- | --- |
| `0` | 正常运行 | 什么都不做，也不要发消息 |
| `1` | 没跑 / 跑了两份 / 不响应 / runtime 报错 | 先看输出里 `manually_stopped`；为 `true` 说明是人工停止，**保持不动**；否则 `--respect-stop restart` |
| `2` | 某个部件报错（Source、`sync:<id>`） | **不要重启**，把 `errors` 里每个部件连同 `detail` 报给用户 |
| `3` | 等待 setup | **不要重启**，把 `setup` 缺什么报给用户 |

硬规则：

- `--respect-stop` 必须带，否则会把用户手动停掉的服务拉起来。
- 同一条问题已经报过，不要再报一次。
- 不要贴 `.artifacts/**.log` 原文，读完给结论。
- 重启会中断正在跑的 Executor，重启前先看 `status` 里的 `load.running`。

## 4. 与用户协作的方式

- **中文回答**。英文只出现在代码、标识符、原始报错里。
- **先结论，再证据**；引用代码给 `file:line`，引用外部文档给 URL，不要凭记忆下结论。
- **方案先行，但有分界**：接入新平台、改结构、迁移部署、批量重构 → 先说方案并等确认（"先给方案，不改代码"）；已有方案下的小改、配置修补、明确指令 → 直接做。
- 回答短。用户消息常常只有 5–20 字（"好了""发布了""2个都加下"），不要过度解读，也不要顺手改别的东西。
- 不输出访问令牌、密钥、app secret；不要把它们写进日志或提交。
- 交付时主动给出可观测入口：面板地址、`status` 命令、日志路径，不要等用户问（历史上用户为此追问过 3 次）。
- 破坏性操作（清历史数据、删库、重装 profile）先 `stop` 再动，动完按需 `start`。
- 验收标准是**端到端真实触发**（真实仓库提 issue / 群里 @ 机器人 → Ticket 出现在面板 → 原会话收到回复），不是 `pnpm check` 绿。

## 5. 代码地图

```
src/core/      领域模型：Ticket、Trigger、Thread、policy 语义、错误形态
src/app/       orchestrator 服务：settings、api、views、runtime、sessions、migration
src/sources/   SourceKind 实现：github*、atomgit*、feishu*，契约在 kind.ts
src/executor/  Executor Session 的创建与后台执行
src/infra/     环境、命令、health、路径等基础设施
src/client/    React 面板（app.tsx、views、locales.ts、client.css）
prompts/       提示词与团队分节（team/*.md）
skills/        随包分发的 skill 文档
tests/         与 src 一一对应的 spec
lib/           tsdown 构建产物，**不要手改**
```

- 插件入口同时登记在两处：`cordis.patch.yml`（bundle 层，`dsh-superagent` / `-github` / `-feishu` / `-atomgit`）与 `package.json` 的 `exports` + `dsh.bundle`。新增 Source 两处都要加，漏一处插件加载不到。
- 文案是 `{ zh, en }` 的 `Localized`，中文写 `locale/*.json` 与 `src/client/locales.ts`，两边保持同步。
- `docs/` 是带编号的设计文档，`docs/006-deployment.md` 是运维手册（Troubleshooting 一节优先查它）。

## 6. 改代码的规矩

- 提交前跑 `pnpm check`（= `pnpm typecheck && pnpm test && pnpm build`）；只改前端也要跑，`lib/` 是构建产物且被 git 忽略。
- 新模块配一个同名 spec：`tests/<name>.spec.ts`，风格照抄邻近文件。
- 外部输入（设置、source config、API body）用 zod 校验，错误走 `src/core/errors.ts` 的既有形态，不自造返回结构。
- 不要为了让测试变绿而改断言；也不要为了走通流程加 `any` / `@ts-ignore`。
- 新增依赖要克制：Node 内置能做的不要引包。

## 7. 新增一个 Source（照抄，不要自造）

历史教训：GitCode 曾被改成 only 再整体回滚。现在的结果是 **GitHub 为主、AtomGit（GitCode）可选的第二个 Source**，两者并存、不互斥。

清单：

1. 读 `src/sources/kind.ts` 的 `SourceKind` 契约，照 `github.ts` 的结构实现：`kind` / `title` / `description` / `schema` / `fields` / `health`，以及可选的 `facts` / `scope` / `channel` / `threadContext` / `find` / `repliesTo` / `policy`。
2. 触发语义必须和 GitHub 对齐：谁能触发、按什么触发（assignee？作者？@ 提及？）、policy 白名单怎么判定。不要另起一套规则。
3. `cordis.patch.yml` 与 `package.json` 双处注册；watch 入口文件名与 `exports` 一致。
4. 在 `skills/` 下补对应 SKILL.md，在 `SETUP.md` 与 `docs/006-deployment.md` 补账号与令牌步骤。
5. 补 `tests/<source>.spec.ts`，并验证 `status` 里 `health.<source>` 变成 `ready`。

## 8. 密钥与状态

- AtomGit 个人访问令牌放在 `/home/zhang/.dsh-superagent/atomgit-token`（`600`），令牌**不进 settings 库、不进执行环境**，只有 Source 自己读。
- 执行环境的 `worker-bin` / `worker-gitconfig` 由程序生成，手工改会被 setup 拒绝。
- `stateDir` 里的 `orchestrator.sqlite` 是唯一真实数据；升级前先备份，被新版本迁移过的库不能用旧版本打开。
- 需要暴露给 Ticket 的变量形如 `DSH_SUPERAGENT_*`（`FORGE` / `REPOSITORY` / `DIR` / `NAME` / `TICKET`），prepare 命令按 `DSH_SUPERAGENT_FORGE` 分支。

## 9. 当前线上状态（2026-12-10，随实际变化更新）

| 项 | 值 |
| --- | --- |
| DSH | `@deepseek-ai/dsh@0.2.3-alpha.4`（npm 全局装在 `~/.local`，Node 24.24.0） |
| 服务 | `ready`，单实例，`manually_stopped: false` |
| GitHub Source | **已关闭**（`enabled: false`，health `paused`），仓库 `zhangxudongyxkf/dsh-superagent-prototype` |
| AtomGit Source | 开启，`soul_like/GameAgentDemo`，轮询 120s |
| Feishu Source | 开启，`lark-bot` CLI，监听群 `oc_287f1df5ccb6cf1f29967a60ada49f8a`（仅 @），私聊开 |
| Policy | GitHub `zhangxudongyxkf`；AtomGit `soul_like`；Feishu 用户 `ou_8858…` |
| Executor | `maxWorkers: 3`；prepare 两条都走 worktree：GitHub 用 `/home/zhang/src/agent-target`，其余来源（GitCode、飞书）默认用 `/home/zhang/src/gitcode-target` 基仓 |
| Eval | `mode: auto`，超时 120s |

历史决策，别重复讨论：webhook 方案已放弃（改用轮询 notifications）；机器人 GitHub 账号从 `zxdgamelife` 换成 `zxd0000007`。

## 10. 踩过的坑

- **AtomGit 合并请求接口返回对象，不是数组**：曾出现"连续 4 次轮询失败 … merge request !2: expected array, received object"。解析前先判类型。
- **AtomGit `notifications` 返回 `{ "list": [...] }`**，不是裸数组；`unread` 默认 `true` 会漏掉已读消息。
- **限流**：约 400 次/分钟；`per_page` 默认 20、上限 100；排序参数是 `direction` 不是 `order`。
- **`sources.spec.ts:1097` 的 Feishu health 断言偶发失败**（默认分支已在 `running` 状态，期望 `error`）。先单独跑该文件确认是不是这个已知问题，不要顺手改断言。
- **WSL 没有公网入站能力**：需要回调地址的接入（如 WeLink）在 WSL 里无法完成；飞书能用是因为它走长连接拉取，不需要公网入口。这个差异容易被误类推。
- **面板 3082 依赖 WSL2 转发**：WSL 重启、`wsl --shutdown`、空闲回收后，URL 与 token 都会变。

## 11. 不要做

- 不要 `kill` / `pkill` dsh 进程，不要 `wsl --shutdown`；一律用 `scripts/dsh-superagent`。
- 不要在 `status` 退出 2 / 3 时重启；不要拉起 `manually_stopped` 的服务。
- 不要只改 Windows 副本就宣称改完，也不要手改 `lib/`。
- 不要输出或提交任何 token / 密钥 / app secret。
- 不要在健康（退出码 0）时汇报，不要重复报告同一个问题。
- 不要把 `.artifacts` 日志整段贴给用户。
- 不要绕过 setup 直接往 `worker-bin` / `worker-gitconfig` 里塞文件。
- 不要在没被要求时主动提"搬出 WSL"：用户问过为什么部署在 WSL，随后选择继续留在 WSL 并补了自启。

---

数据来源：`C:\Users\zhang\.dsh\sessions\--C-Users-zhang-dsh-superagent-prototype--\*`（每个会话一个 `session.v4.jsonl.zstd`，zstd 压缩的 JSONL，`user/message` 与 `agent/inbox/spliced` 事件是用户原话）。需要重新提炼时，解压后按 `time` 排序取用户消息即可。约定发生变化时改本文件，不要另开一份。
