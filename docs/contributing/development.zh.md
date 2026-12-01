# 开发

[English](development.md) · 中文

## 环境

- Node.js 22.19+ 或 24+、pnpm 11（版本固定在 `package.json` 的 `packageManager` 里）、Git；Windows 上运行 hook 需要 Git Bash；
- [Bun](https://bun.sh)：OpenCode 运行时的测试会在其中加载真实插件；
- 仅端到端测试需要：全局安装 DSH 0.2.2-rc.3 或更新，`dsh` 在 `PATH` 上。

```sh
git clone https://github.com/kirkchinese/harness-forge.git
cd harness-forge
pnpm install
```

## 构建、类型检查、测试

```sh
pnpm build        # 依次构建 core、plugin 和工作台客户端 bundle
pnpm typecheck    # core、plugin（主机端和客户端）、testkit
pnpm test         # core、plugin、testkit 的单元测试（vitest）
```

plugin 通过 core 构建出的 `lib/` 引用它，所以新克隆的仓库要先构建一次 core（`pnpm --filter @kirkchinese/harness-forge-core build`），再对 plugin 做类型检查或测试。单独一个包：

```sh
pnpm --filter @kirkchinese/harness-forge-core test
pnpm --filter @kirkchinese/harness-forge test
pnpm --filter @kirkchinese/harness-forge test -- hooks   # 文件名含 "hooks" 的测试
```

CI（[`ci.yml`](../../.github/workflows/ci.yml)）在 Linux、Windows、macOS 上运行这些命令。

**单元测试从不启动包启动器。** 启动器会下载并运行第三方代码，测试一旦走到它，就是在真的运行插件。每个 Vitest 配置都把 [`scripts/launcher-tripwire.mjs`](../../scripts/launcher-tripwire.mjs) 列为全局 setup：它把 `npx`、`uvx`、`uv`、`bunx`、`pipx`、`docker`、`pnpm`、`yarn`、`npm`、`bun`、`deno` 的桩程序放到 PATH 最前面，每个桩只记录参数、以 127 退出，什么都不运行；只要有桩被调用，整次运行在结束时失败并列出这些调用（Workbench 查找 Bun 用的 `bun --version` 除外）。请给测试一个桩程序。确实需要真程序的测试（例如 Forge 自己对本地仓库运行的 `npm install`），通过 `packages/plugin/test/launchers.ts` 里的 `realLauncher` 或 `useRealLauncher` 显式取得。OpenCode 运行时测试需要真的 Bun（`BUN_PATH`、`~/.bun/bin` 或 PATH），没有时跳过。

**单元测试不在临时目录里留下任何东西。** [`scripts/test-tmpdir.mjs`](../../scripts/test-tmpdir.mjs) 同样是每个 Vitest 配置的全局 setup：它把 `TMPDIR`（Windows 上还有 `TEMP` 和 `TMP`）指向本次运行自己的目录，运行结束时整个删除。这样，即使测试或它所在的 worker 在自己清理之前就结束了，用 `mkdtempSync(join(tmpdir(), …))` 建的目录也会被删掉。测试仍应自己删除建的东西，运行目录只是兜底。

## 端到端测试

```sh
pnpm e2e            # 全部检查
pnpm e2e hook       # 名字含 "hook" 的检查
```

它在沙箱里（独立的 `DSH_HOME` 和 `HOME`，不碰你真实的设置）启动 `PATH` 上的 `dsh`，安装打包好的插件，用脚本化的模型和仓库内的测试夹具驱动无界面会话：不需要模型密钥，也不下载第三方插件。检查项包括技能、命令、智能体、hook、MCP、`~/.claude` 设置、Codex 插件、指令文件和会话导入。CI（[`e2e.yml`](../../.github/workflows/e2e.yml)）在 DSH 0.2.2-rc.5 和 0.2.2-rc.3 上运行。选项和排查方法见 [`packages/testkit`](../../packages/testkit/README.md)。

## 真实插件语料检查

```sh
pnpm build
node scripts/corpus-check.mjs                     # 对所有插件做静态检查
node scripts/corpus-check.mjs --sandbox           # 另外启动白名单插件的 MCP 服务器
node scripts/corpus-check.mjs --external none --source chrome-devtools   # 快速：只看一个来源，不拉其他仓库
```

我们自己写的测试夹具碰不到真实世界的目录结构。这个检查用 Forge 自己的拉取代码读取 Forge 默认市场（`DEFAULT_MARKETPLACES`）和 [`scripts/corpus-check/sources.json`](../../scripts/corpus-check/sources.json) 里仓库的插件，按它们自带清单的每种方言分别扫描，检查能抓住一整类问题的不变量。逻辑在 [`checks.ts`](../../scripts/corpus-check/checks.ts)，单元测试在 testkit 里；方言提供哪些变量取自被检查构建自己的运行时表（`plugin-environment.ts`）。

| Id | 抓什么 | 来自哪类问题 |
| --- | --- | --- |
| `duplicate-server` | 同一插件里声明名相同、或启动同一命令/URL 的两个 MCP 部件 | Claude 插件的 `mcp.json` 和 `.mcp.json` 都被挂载，名字带哈希后缀 |
| `foreign-file` | 部件来自方言不读的文件（目前是 Claude Code 文档列出的那一套） | Claude 插件读了 `mcp.json`；平铺的 `.md` 被当成技能；市场根目录条目没列出的技能 |
| `unknown-variable` | 别的 harness 提供的 `${VAR}`、未声明的 `user_config` 键、Forge 原样留下的变量；环境变量只作信息 | Claude `.mcp.json` 里的 `${PLUGIN_DATA}` |
| `scan-runtime-agree` | 扫描和 hook 解析器读出的事件/处理器类型不同；计划挂载但配置构建器拒绝的 MCP 部件；两个部件撞同一服务器名 | Codex 内联 hook 被扫描器和运行时解析得不一样 |
| `lossless-json` | 扫描结果或计划不是无损 JSON（模型工具就是这样返回的） | 带 `undefined` 的结果让模型工具出错 |
| `data-dir-ready` | （`--sandbox`）引用数据目录的服务器启动时目录还不存在；同时启动服务器并数工具 | `npx --prefix ${CLAUDE_PLUGIN_DATA}` 报 ENOENT |
| `zero-components` | 插件读出来什么都没有（失败），或内容摘要一个文件都没算（信息） | 只有根目录 `SKILL.md` 的仓库被读成空（Humanizer-zh） |
| `root-skill` | 根目录有 `SKILL.md` 却没有技能部件读它 | 同上 |
| `dropped-link` | Forge 复制拉取的插件时丢掉了指向插件内部的链接（Claude Code 只拒绝指向插件外的链接） | `skills/<name>/SKILL.md` 链接到根目录 `SKILL.md`，插件被读成空（browser-harness） |
| `host-tool-mention` | （信息）技能让模型调用既不是 DSH 也不是插件自己的工具。反引号包起来的 snake_case 名称在“call/invoke/调用”之后或“tool/工具”之前才算，跟在“use/run/使用”之后的多半是参数，不算；`otherHarnessTools` 里的名称和 `mcp__…` 名称无论用哪个动词都算。声明了 MCP 服务器的插件只产生一条 `unknown-with-mcp` 发现（“未验证”的工具名），列出其自带服务器可能提供的名称（与运行时的假设一致）。Markdown 报告按提到该工具的插件数排序，并逐插件列出全部 `other-harness-tool` 发现；所有发现都在 `corpus-report.json` 中 | Codex 技能调用 `create_spaces_artifact` |
| `scan-error` | 暂存、扫描或制定计划时的任何异常 | — |

真实使用中发现的新一类问题，就在这里加一个不变量、在这张表加一行。`--sandbox` 只启动 `sources.json` 白名单里插件的 MCP 服务器：临时 HOME、DSH_HOME 和数据目录，有超时，结束后杀掉整个进程组。`--packages <dir>` 检查另一个构建；`--compare <dir>` 再用那个构建读一遍所有插件，列出部件有变化的插件并按原因分组，用来审查扫描器改动；`--pins <pins.json>` 重扫某次运行记录下的提交。所有东西缓存在临时目录（`--cache`）；报告是 `<cache>/report`（`--out`）下的 `corpus-report.json` 和 `corpus-report.md`。只有加 `--strict` 才以非零退出，信息类发现从不导致失败。CI（[`corpus.yml`](../../.github/workflows/corpus.yml)）每周和手动运行静态检查，从不在 pull request 上运行，并上传报告。

## 在自己的 DSH 里试用

在真实 DSH 里看到改动最快的方法是 `E2E_KEEP=1 pnpm e2e`，它会保留沙箱 profile。要把本地构建装进你自己的 profile，请用一个临时 profile，照端到端测试的做法（[`packages/testkit/src/dsh.ts`](../../packages/testkit/src/dsh.ts) 里的 `createProfile`）：用 `pnpm --filter <package> pack` 打包 core 和 plugin，让 profile 里的 `@kirkchinese/harness-forge-core` 指向 core 的 tarball（plugin 按版本依赖 core），再用 `dsh plugin --profile <name> add` 安装这两个 tarball。重新安装后重启 DSH。

## 约定

- **core 保持纯净**：不引用 DSH，没有进程级状态；需要 DSH 的东西放在 plugin 里。
- **从 DSH 取用的一切都经过 `packages/plugin/src/dsh/`。** 新用到的服务或事件写进 `dsh/host.ts` 的清单，并注明声明它的 DSH 包。见 [架构](../architecture/overview.zh.md#与-dsh-的接口)。
- **各行之间不互相 import。** 它们通过共享服务和 [`forge/contract.ts`](../../packages/plugin/src/forge/contract.ts) 协作。
- **缺口不丢弃。** 无法映射的部分留在组件模型里，并带上说明原因的缺口。
- **工作台只通过 `harnessCompat` Remote 方法调用主机端。** 新方法加进 `src/workbench/remote.ts` 的 `REMOTE_METHODS`（`test/typert.test.ts` 会对照服务核对这份清单）。
- **面向用户的文字中英双语。** 各行的标题和说明在 `packages/plugin/locale/<row>/{en,zh}.json`，工作台的文字在客户端的 locale 文件里。代码和注释用英文。

## 添加一种方言

方言指 Harness Forge 能读取其插件的一种工具。

1. **core：编写方言。** 新建 `packages/core/src/dialects/<id>/index.ts`，导出一个 `Dialect`（`src/dialects/types.ts`）：它的 `id` 和 `label`、识别其插件根目录的 `markers`（清单、无清单的目录结构或通用格式兜底），以及 `scan`：把各部分映射到组件模型（技能、命令、智能体、hook、MCP、设置、代码、界面）。没有映射的成为 `other` 组件，从而显示为缺口。如果它的插件符合已有布局，`scan` 可以调用 `scanPlugin`（`src/manifest.ts`），文件夹没有清单时传入 `manifest` 覆盖；新的约定加进 `ManifestKind`（`src/types.ts`）。可选成员给出它安装插件的位置（`discoveryRoots`）、用户自己的资产（`user`）、它记录的插件（`harnessPlugins`）、项目资产（`projectAssets`）和会话来源（`sessions`）。
2. **core：注册。** 内置方言加进 `src/dialects/registry.ts` 的列表，外部的调用 `registerDialect`。发现、`detectSource`、`scanRoot`、账本、模型工具和工作台都从注册表取用。
3. **core：评估。** 如果它有 DSH 运行不了的部分，确认 `collectGaps`（`src/assess.ts`）会用清楚的说明报告出来。
4. **plugin：处理不同之处。** 如果它的 hook 使用自己的工具名，在 `src/hooks/vocabulary.ts` 里加一个方言；如果它有代码运行时，需要新的挂载类型和一行（见下）。
5. **会话（可选）。** 会话来源实现 `core/src/sessions/adapter.ts` 里的适配器接口，并通过会话行的 API 提供。
6. **测试。** 在 `packages/core/test` 里加扫描测试（测试在临时目录里构造小的插件目录）；一等支持的方言还要在 `packages/testkit/fixtures` 里加夹具和一项端到端检查。

## 添加一行

1. 编写 `packages/plugin/src/<row>/row.ts`：`name`（`harness-forge-<row>`）、`inject = [FORGE_SERVICE]`，`apply` 里调用 `rowEffect(ctx, '<row>', forge => start…(ctx, forge))`。每个部分用 `Parts.add` 启动，一个失败不影响其他，最后返回拆除函数。
2. 如果它挂载某类组件：把类型加进 `MountKind` 和 `ROW_OF_KIND`，在 `mountKindOf` 里把计划动作映射过去（都在 `forge/contract.ts`），并用 `forge.registerMounter` 注册挂载器。挂载结果最多是 `mounted`；只有运行证据（`forge.observe`）能让部分变成已验证。
3. 如果其他行需要它提供东西：在 `RowApis` 里加一个 API 接口并用 `forge.provide` 提供。使用方通过 `forge.lookup` 或 `forge.watch` 获取，并且必须能在它缺席时正常工作。
4. 在 `packages/plugin/package.json` 里导出（`./<row>` 和 `./<row>/locale/*.json`），在 `cordis.patch.yml` 里插入，并添加 `locale/<row>/en.json` 和 `zh.json`，写好 `meta.title` 和 `meta.description`。
5. 把它加进 `test/rows.test.ts` 的表格：这个测试先在所有行开启时挂载一个插件，再依次关闭每一行，检查其他行仍然正常。
6. 在两份 README 的行表格和 [架构](../architecture/overview.zh.md) 文档里写上它。

## 发布

plugin 以 `"workspace:*"` 依赖 core。**请用 pnpm 发布，不要用 `npm publish`**：`pnpm publish` 会在打包后的清单里把 `workspace:*` 换成 core 的真实版本，而 `npm publish` 会把字面的 `workspace:*` 发出去，用户安装会失败。

1. 修改 `packages/core/package.json` 和 `packages/plugin/package.json` 的 `version`（两者保持一致），在 [`CHANGELOG.md`](../../CHANGELOG.md) 里记录这次发布，CI 通过后合并到 `main`。
2. 检查将要发布的内容：`pnpm build && pnpm check:pack`。它会打包两个包，并在以下情况失败：plugin 打包后的清单里仍有 `workspace:` 范围、写的 core 版本与打包出的不一致、某个 `exports` 目标不在 tarball 里。CI 运行同样的检查（[`ci.yml`](../../.github/workflows/ci.yml) 的 `pack` 任务）。
3. 针对支持的各个 DSH 版本运行 `pnpm e2e`。
4. 按依赖顺序发布两个包，先 core 后 plugin：`pnpm publish -r --access public`（pnpm 会先发布被依赖的包；先加 `--dry-run` 试一次，预发布版本加 `--tag next`）。
5. 打标签（`git tag v<version>`）并推送标签。
6. 包改名时，把旧包名标为弃用，让安装者看到新名字：

```sh
npm deprecate @kirkchinese/dsh-harness-compat "renamed to @kirkchinese/harness-forge"
npm deprecate @kirkchinese/dsh-harness-compat-core "renamed to @kirkchinese/harness-forge-core"
npm deprecate @kirkchinese/dsh-claude-suite "replaced by @kirkchinese/harness-forge; the capability catalog and Recollect are separate plugins"
```

## Pull request

改动保持聚焦，运行 `pnpm typecheck` 和 `pnpm test`，为改变的行为加测试。报告某个插件不能用时，附上一个能复现问题的最小夹具最有帮助。
