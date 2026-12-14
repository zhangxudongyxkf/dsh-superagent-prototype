# AGENTS.md

本文件是本仓库的智能体工作约定，内容来自 2026-12-01 ~ 12-04 的 17 次历史会话中被反复提出的要求（同一句话重复最多的排在最前）。

DSH 默认只加载 `AGENTS.md` / `CLAUDE.md`，根目录的 `AGENT.md` 不会被读取；改约定请改本文件。

## 0. 三件最先记住的事

1. **跑着的服务在远端 `zxd-hmagent`，不在你打开的 Windows 目录，也不在本机 WSL 里。** 改前两份副本对线上都没有任何影响。
2. **运维只走 `scripts/dsh-superagent` 并读退出码**（在远端执行），不要 `kill` / `pkill`。
3. **结构级改动先给方案，等确认再动手**；全程中文，先给结论。

## 1. 两条路径

| 用途 | 位置 |
| --- | --- |
| **唯一开发副本 + 线上部署**（`zxd-hmagent`，用户 `zxd`，Ubuntu 26.04） | `/home/zxd/src/dsh-superagent-prototype` |
| 运行时状态（SQLite、worker-bin、work 目录） | `/home/zxd/.dsh/state/superagent` |
| 启动日志（远端） | `<仓库>/.artifacts/dsh-superagent-superagent-<日期>-<时间>-<pid>.log` |
| 冷备（本地 WSL，2026-12-11 起停用，不再开发） | `/home/zhang/src/dsh-superagent-prototype` |
| 冷备（Windows，同上） | `C:\Users\zhang\dsh-superagent-prototype` |

- **远端能直连 github**，`origin` 是 `git@github.com:zhangxudongyxkf/dsh-superagent-prototype.git`（SSH），可正常 `fetch` / `push`。
- **不要用 HTTPS 拉远端**：同一条链路 HTTPS 的 TCP 握手实测 35.8 秒（`connect=35.83s tls=36.06s`），`git push` 会撞超时；SSH 是瞬时的。https 地址保留为 `github-https` 远程作回退。
- 本地两份是冷备，只用于回滚；需要时用 `git pull` 对齐，**不要手工整目录覆盖**。
- 读代码、改配置、改凭据、构建、重启、验证，**一律在远端那份**。
- 历史上"只改了 Windows 副本就以为做完"被用户重述过 4 次，第一次就把作用域锁死；2026-12-11 起用户已明确只在 3083（`zxd` profile）开发，Windows 副本不再是会话工作目录。

标准调用形态（注意 PowerShell 会把 `$` 吃掉，复杂脚本用 `bash -s` 传）：

```sh
ssh zxd-hmagent "cd /home/zxd/src/dsh-superagent-prototype && <命令>"
# 复杂脚本：写成本地 .sh，去 CR 后喂给远端
$s = (Get-Content script.sh -Raw) -replace "`r",""
$s | ssh zxd-hmagent "bash -s"
```

改动生效的完整链路，缺一步都等于没改：

```sh
# 1) 改代码（远端那份）
# 2) 构建 + 重启（远端）
ssh zxd-hmagent "cd /home/zxd/src/dsh-superagent-prototype && pnpm build && scripts/dsh-superagent --profile superagent --respect-stop restart"
# 3) 确认（退出码 0 才算完）
ssh zxd-hmagent "cd /home/zxd/src/dsh-superagent-prototype && scripts/dsh-superagent --profile superagent status"
```

## 2. 环境事实

- 线上主机：`zxd-hmagent`（`hmagent.work:21022`，用户 `zxd`，hostname `BlueZone4090`，Ubuntu 26.04，WSL2 内核，systemd 可用，31G 内存）。
- 服务：DSH profile `superagent`，`systemd --user` 单元 `dsh-superagent.service`（`Type=oneshot` + tmux 会话 `dsh-superagent`），面板 `127.0.0.1:3082`，**必须 SSH 隧道访问**：`ssh -N -L 3082:127.0.0.1:3082 zxd-hmagent`。
- 第二个 profile `zxd`（通用 web，端口 3083）：单元 `dsh-zxd.service`（`Type=simple`，`Restart=on-failure`，挂了会自动拉起）。两个单元的 `EnvironmentFile` 都是 `~/.dsh/superagent.env`。
- 工具链（远端）：Node **24.24.0**（`~/.local/opt/node-v24.24.0-linux-x64`，`~/.local/bin/{node,npm,pnpm}` 是软链）、pnpm `11.7.0`、`@deepseek-ai/dsh@0.3.0-rc.1`（装在 `~/.local/opt/dsh-0.3.0-rc.1`，`~/.local/bin/dsh` 软链指向它的 `bin/dsh`；旧的 0.2.3-alpha.4 仍在 `~/.local/opt/node-v24.24.0-linux-x64/lib/node_modules` 下，回滚只需把软链指回去）、`@larksuite/cli@1.0.100`、`gh`（agent 账号 `zxd0000007`）、`git-lfs 3.4.1`；`engines.dsh: ^0.3.0-rc.1`。DSH 0.3 要求 Node `^24.22.3 || >=26.13.1`。
- 自启：`loginctl show-user zxd -p Linger` 必须是 `Linger=yes`，否则会话退出后 `--user` 单元会被停掉。两个单元都已 `systemctl --user enable`。
- 本地（Windows + WSL Ubuntu-24.04）那份**已停用**：服务 `manually_stopped: true`，计划任务 `dsh-superagent-start` / `dsh-superagent-watchdog` 已 `Disabled`，DSH 每小时自检已 `paused`。不要擅自恢复，否则两台机器抢同一个 AtomGit 仓库和飞书群。
- 面板 token 每次重启都会变：`ssh zxd-hmagent "grep -ho 'http://127.0.0.1:3082/?token=[^ ]*' ~/src/dsh-superagent-prototype/.artifacts/*.log | tail -1"`。

## 3. 运维：唯一允许的方式（在远端执行）

```sh
ssh zxd-hmagent "cd /home/zxd/src/dsh-superagent-prototype && scripts/dsh-superagent --profile superagent status"
ssh zxd-hmagent "cd /home/zxd/src/dsh-superagent-prototype && scripts/dsh-superagent --profile superagent start"
ssh zxd-hmagent "cd /home/zxd/src/dsh-superagent-prototype && scripts/dsh-superagent --profile superagent --respect-stop restart"
ssh zxd-hmagent "cd /home/zxd/src/dsh-superagent-prototype && scripts/dsh-superagent --profile superagent stop"
```

- 单元层操作：`systemctl --user {status,start,stop,restart} dsh-superagent.service`；**不要** `kill` 进程、不要手删 tmux 会话。
- `scripts/dsh-superagent` 靠 `/orchestrator/api/state` 判活，只适用于装了本插件的 profile。`zxd`（通用 web profile）没有这个接口，用 `systemctl --user ... dsh-zxd.service` 管。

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

- AtomGit 个人访问令牌放在 `/home/zxd/.dsh-superagent/atomgit-token`（`600`），令牌**不进 settings 库、不进执行环境**，只有 Source 自己读。飞书 bot 的 app secret 在 `~/.local/share/lark-cli`（受 `master.key` 加密）+ `~/.lark-cli-dsh-superagent/config.json`。
- 执行环境的 `worker-bin` / `worker-gitconfig` 由程序生成，手工改会被 setup 拒绝。
- `stateDir` 里的 `orchestrator.sqlite` 是唯一真实数据；升级前先备份，被新版本迁移过的库不能用旧版本打开。
- 需要暴露给 Ticket 的变量形如 `DSH_SUPERAGENT_*`（`FORGE` / `REPOSITORY` / `DIR` / `NAME` / `TICKET`），prepare 命令按 `DSH_SUPERAGENT_FORGE` 分支。

## 9. 当前线上状态（2026-12-11，随实际变化更新）

| 项 | 值 |
| --- | --- |
| 主机 | `zxd-hmagent`（`hmagent.work:21022`，用户 `zxd`） |
| DSH | `@deepseek-ai/dsh@0.3.0-rc.1`（`~/.local/opt/dsh-0.3.0-rc.1`，`~/.local/bin/dsh` 软链；`zxd` profile 仍是重启前的 0.2.3-alpha.4 进程） |
| 服务 | `systemd --user` 单元 `dsh-superagent.service`，`ready`，单实例，`manually_stopped: false`；`Linger=yes` |
| 仓库副本 | `/home/zxd/src/dsh-superagent-prototype` @ `ca38127`，`origin` = SSH（`github-https` 为回退）；`lib/` 由远端 `pnpm build` 生成 |
| 状态库 | `/home/zxd/.dsh/state/superagent/orchestrator.sqlite`（40 ticket / 366 trigger / 121 thread，迁移时校验一致） |
| GitHub Source | **已关闭**（`enabled: false`，health `paused`），仓库 `zhangxudongyxkf/dsh-superagent-prototype` |
| AtomGit Source | 开启，`soul_like/GameAgentDemo`，base `feat/memory-episode`、upstream `HMAgent/GameAgentDemo`，轮询 120s，通知群 `oc_a2f985…` |
| Feishu Source | 开启，`lark-bot` CLI（`@larksuite/cli@1.0.100`），监听群 `oc_287f1df5ccb6cf1f29967a60ada49f8a`（仅 @），私聊开 |
| Policy | GitHub `zhangxudongyxkf`；AtomGit `soul_like`；Feishu 用户 `ou_8858…` |
| Executor | `maxWorkers: 3`；prepare 按 `DSH_SUPERAGENT_FORGE` 分支：GitHub 用 `/home/zxd/src/agent-target`，其余来源用 `/home/zxd/src/gitcode-target` 基仓（已 clone，`feat/memory-episode`）做 `fetch + worktree add` |
| Eval | `mode: auto`，超时 120s |
| 第二个 profile | `zxd`（通用 web，`dsh-zxd.service`，`127.0.0.1:3083`，`Type=simple`；默认模型 `volcengine-gateway / volcengine/deepseek-v4.1-flash`，与开发会话一致） |
| 看门狗 | DSH 定时任务 `watchdog-dsh-superagent`（`~/.dsh/storages/schedule.json`，每小时 `:00`，target `new_once`），只由 `zxd` profile 托管；superagent 侧 `schedule` / `ui-schedule` 已 `disabled: true` |
| 冷备 | 本地 WSL 与 Windows 两份：服务已停、自启与定时自检已禁用，只作回滚，**不再开发** |

历史决策，别重复讨论：webhook 方案已放弃（改用轮询 notifications）；机器人 GitHub 账号从 `zxdgamelife` 换成 `zxd0000007`；2026-12-11 从本地 WSL 迁到 `zxd-hmagent`。

## 10. 踩过的坑

- **AtomGit 合并请求接口返回对象，不是数组**：曾出现"连续 4 次轮询失败 … merge request !2: expected array, received object"。解析前先判类型。
- **AtomGit `notifications` 返回 `{ "list": [...] }`**，不是裸数组；`unread` 默认 `true` 会漏掉已读消息。
- **限流**：约 400 次/分钟；`per_page` 默认 20、上限 100；排序参数是 `direction` 不是 `order`。
- **`sources.spec.ts:1097` 的 Feishu health 断言偶发失败**（默认分支已在 `running` 状态，期望 `error`）。先单独跑该文件确认是不是这个已知问题，不要顺手改断言。
- **面板不在本机**：线上在远端 `127.0.0.1:3082`，本机浏览器必须走 `ssh -N -L 3082:127.0.0.1:3082 zxd-hmagent`；旧文档里"依赖 WSL2 localhost 转发直接开"的说法已过期。
- **HTTPS 到 github 在这台机器上极慢**：实测 TCP 握手 35.8 秒（`connect=35.83s tls=36.06s`），`git push` 常撞超时；SSH 是瞬时的（`fetch` 4.25s、`push` 立即）。用 SSH remote，https 留作 `github-https` 回退。注意 11:14 那次 10 秒 `curl` 超时曾被误判成"github 不可达"，实际能连——别再用短超时下结论。
- **远端 git 原本没有凭据和身份**：已配 `user.name`/`user.email`（`soul_like` / `zhangxudong59@h-partners.com`）与 https 的 `gh-agent` 凭据助手；SSH 走 `~/.ssh/id_ed25519`，认出的账号是 `zhangxudongyxkf`（不是机器人 `zxd0000007`）。
- **非 GitHub 来源的 prepare 必须有基仓**：缺 `/home/zxd/src/gitcode-target` 时报 `The prepare command failed: fatal: cannot change to '…': No such file or directory`，建一个 `--depth 1 --branch feat/memory-episode` 的克隆即可。
- **基仓缺 `git-lfs` 时 worktree checkout 会失败**：`worker-gitconfig` 里 `filter.lfs` 是 `required = true`，报 `git-lfs filter-process: 1: git-lfs: not found` + `fatal: the remote end hung up unexpectedly`。装到 `~/.local/bin/git-lfs` 即可（不需要 root）。
- **重试失败的 Ticket 会撞分支**：上一次 prepare 已经建过 `agent/<name>` 分支，重试报 `a branch named 'agent/…' already exists`；先 `git -C <基仓> branch -D` 或删掉残留 worktree 再重试。
- **`systemd` 的 `EnvironmentFile` 不认 `export`**：`export FOO=bar` 会被静默忽略（journal 里有一行 *Ignoring invalid environment assignment*），写成 `FOO=bar`。
- **PowerShell 会展开 `$`**：`ssh host "… $HOME …"` 里的 `$HOME` 会被本机替换掉，复杂命令写成 `.sh` 去掉 CR 后 `ssh host "bash -s"` 传。
- **不要在 agent 的 bash 里直接跑 `scripts/dsh-superagent`**：agent 的 shell 属于 `dsh-zxd.service` 的 cgroup，这样起的 tmux server 也在里面，重启 3083 的 profile 时整组被杀，superagent 跟着一起没（2026-12-14 撞过）。要让它归属自己的单元，用 `systemctl --user {start,restart} dsh-superagent.service`。
- **lark-cli 的 keysigner 目录丢 `+x` 会让 feishu 起不来**：`~/.local/share/lark-cli/keysigner` 变成 `drw-------` 时，lark-cli 报 `[WARN] local DPoP setup failed … failed to acquire key storage lock`，`scripts/dsh-superagent start` 据此退出 2、systemd 判启动失败。`chmod 700 ~/.local/share/lark-cli/keysigner` 后从 systemd 重启即可。
- **WSL 系主机没有公网入站能力**（远端同样是 WSL2 内核）：需要回调地址的接入（如 WeLink）做不了；飞书能用是因为走长连接拉取。

## 11. 不要做

- 不要 `kill` / `pkill` dsh 进程，不要手删 `dsh-*` 的 tmux 会话或 systemd 单元；一律用 `scripts/dsh-superagent` 或 `systemctl --user`。
- 不要在 `status` 退出 2 / 3 时重启；不要拉起 `manually_stopped` 的服务。
- 不要只改 Windows 副本就宣称改完，也不要手改 `lib/`。
- 不要输出或提交任何 token / 密钥 / app secret。
- 不要在健康（退出码 0）时汇报，不要重复报告同一个问题。
- 不要把 `.artifacts` 日志整段贴给用户。
- 不要绕过 setup 直接往 `worker-bin` / `worker-gitconfig` 里塞文件。
- 不要把服务搬回本地 WSL，也不要恢复本地的计划任务和每小时自检：会双开，两台机器抢同一个 AtomGit 仓库和飞书群。回滚是显式操作，要先问用户。

---

数据来源：`C:\Users\zhang\.dsh\sessions\--C-Users-zhang-dsh-superagent-prototype--\*`（每个会话一个 `session.v4.jsonl.zstd`，zstd 压缩的 JSONL，`user/message` 与 `agent/inbox/spliced` 事件是用户原话）。需要重新提炼时，解压后按 `time` 排序取用户消息即可。约定发生变化时改本文件，不要另开一份。
