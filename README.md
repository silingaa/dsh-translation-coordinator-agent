# DSH Lead Coordinator Mode

本项目采用 [MIT 许可证](LICENSE)，版权署名为 silingaa。包保持 `private: true`，防止误发布到 npm；请通过 GitHub 的安装包或源码安装。

> **English summary** — A plugin for DSH (DeepSeek Harness) that adds a Lead coordinator with a read-only Reader and a write-capable Executor sub-agent, plus an optional advisor, behind a Chinese-language UI. Install it from the release asset or build it from source; see the installation section below.

## 三张图看懂

图是给第一次用的人画的：只认蓝框里需要你点的那几步，其余都由系统自己跑。点击图片可放大。截图保存在 GitHub 源码仓库中；安装包只含截图索引，不含图片文件。

### ① 我该点哪个（总览）

![总览：打开新会话后选「协调模式 - Lead 主入口」，再选只读或写入，然后依次选模型、推理强度和顾问，最后由 Lead 干活并用中文汇报](docs/01-overview.png)

### ② 选模式 · 创建 Lead

![流程图 1/2：从选择工作模式到创建 Lead 的完整分支，含只读路线与执行路线、模型与推理强度的三种判断，以及取消的出口](docs/02-create-lead.png)

### ③ 干活 · 检查 · 汇报

![流程图 2/2：一次任务的全过程，含 Reader 与 Executor 两条路线、顾问调用，以及顾问失败后的降级分支](docs/03-work-and-report.png)

## 适合什么任务

新会话请选择 **🟢 协调模式 - Lead 主入口（翻译层）**。建 Lead 时，窗口会先询问你要“只读查看/搜索”还是“需要执行/修改”，再让你选择模型、推理强度以及是否使用顾问。取消工作方式选择不会创建 Lead。

- **只读助手**：读文件、查找和搜索，不能写入、运行命令或派发执行任务。
- **协调助手**：安排、核对和汇报。它通过 `lead_execute` 派出真正动手的执行者，不直接修改项目文件。
- **执行者**：在宿主许可和任务授权范围内使用文件与命令工具；本扩展不为它注册新的派发入口。宿主额外安装的插件仍受宿主自身设置约束。
- **顾问**：只提供第二意见，不暴露工具。设置是会话进程内的状态，彻底重启后应重新确认。

带「内部子角色」提示的模式不要在主窗口单独选。消息成功转交不代表工作已经完成，执行者应回报实际结果和阻塞。

**从 `v0.1.5` 起**：新建 Lead 按同一父窗口顺序显示为 `lead-a[只读]`、`lead-b[执行]` 等，过 `z` 后接 `aa`。正常重启后会从已记录的最大编号往下分配，旧会话的名称不改。任务说明仍单独保留；名称不参与消息投递或权限判定。编号由同一个 DSH 宿主中的插件实例协调；不要用多个独立进程同时写同一个父会话。未加载的 Lead 可从标准名称恢复角色提示，这只是展示。

父窗口可在空闲时由用户输入 `/compact` 压缩自己的历史。不会自动压缩，也不会增加模型可调用的文件、命令或压缩工具。压缩需要可用模型生成摘要。压缩或重启后用 `lead_list` 恢复已有 Lead 的名称、角色和会话 ID。

新建 Lead 和选择顾问时，强度档位及默认值来自 DSH 的模型详情，与原生模型选择器使用相同来源。详情查询失败会提示并暂不列出对应模型；已经运行的 Lead 不会被重新设档。执行单元继续继承派发它的 Lead 的实际档位。

**从 `v0.1.6` 起**：翻译层和只读 Lead 均可用 `skill` 发现并加载可用技能。技能目录只提供简介，按需加载才会读取正文。项目技能按会话工作目录发现，用户级技能也可能出现在目录中。技能指引不授予额外工具权限，也不替代用户对执行任务的授权。

## 安装到测试 Profile

### 0.1.7 候选：按宿主选包

| 实测目标 | 选择 | 工具模式 |
| --- | --- | --- |
| DSH Desktop `0.2.2-rc.1` | `-legacy.tgz` | 保留旧版原生执行器、工具清单限制及执行守卫 |
| DSH `0.3.0-rc.5`、`0.4.0-rc.1` | `-modern.tgz` | 显式原生注册器、逐角色工具白名单及执行守卫 |

两个文件是**同一个插件名与版本**，业务代码相同，一个 Profile 只能选其中一个。未列出的 DSH 版本不视为已兼容；不要根据桌面壳或 Electron 版本选号。旧宿主的同级 Lead 消息需要经父翻译层转发。对应宿主安装文档和实际验收结果见 [验收清单](ACCEPTANCE.md)。

### 从源码打包，再用 DSH 安装

准备 Node.js 与 pnpm 11；如果同时运行两个新版宿主，使用其要求的 Node.js（`^24.22.3 || >=26.13.1`）。在克隆根目录选择一个目标：

```powershell
$Layout = 'modern' # DSH 0.2.2-rc.1 改为 'legacy'
New-Item -ItemType Directory -Force -Path dist | Out-Null
node stage-compat.mjs $Layout "dist/$Layout"
pnpm --dir "dist/$Layout" pack --pack-destination .
$Tgz = (Resolve-Path -LiteralPath "./dist/$Layout/dsh-lead-coordinator-mode-0.1.7.tgz").Path
dsh plugin --profile <测试配置名> add "$Tgz" --ignore-scripts
```

将 `<测试配置名>` 换成已初始化的隔离配置，安装前先退出该配置中的 DSH。也可以直接使用维护者提供的对应宿主后缀安装包；把 `$Tgz` 设为该包的绝对路径。不要手工替换已安装包内的配置。

插件声明了 `@deepseek-ai/schemastery` peer。若宿主未提供该模块且测试 Profile 关闭了自动安装 peer（出现缺失警告或插件加载错误），在该隔离 Profile 另行安装宿主对应版本；本机验证分别使用 `3.19.0`、`3.20.1`、`3.21.0`。
如果 `dsh` 不在 PATH，Windows Desktop 可使用安装目录中的命令包装器，例如：

```powershell
& "D:/应用 安装/DeepSeek Harness/resources/runtime/cli/bin/dsh.cmd" plugin --profile <测试配置名> add "$Tgz" --ignore-scripts
```

新安装时 `add` 会登记依赖和 bundle；不要手改 `package.json` 的 `link:` 或复制包内预设补丁。升级时如果该包曾被移出 bundle 列表，或装过提供同名预设的旧本地版，先在测试配置中移除旧包，再安装新包。

**安装前置验收**：重启 DSH，新建会话，确认模式列表出现绿色入口，且没有红色「加载失败」。若报错，停止后续验收，记录宿主版本、包版本与去敏错误。Desktop 的 `--dump-config` 受宿主限制，不作为预检步骤。

### 每台设备独立配置

**从 `v0.1.4` 起**：执行者自动使用派发它的 Lead 在该轮实际使用的渠道、模型和推理强度，无需单独配置执行路由。旧的 `executorProvider`、`executorModel`、`executorEffort` 仍可留在配置中，但不再控制执行者的渠道或用量。请选择你允许用于执行任务的 Lead 渠道；已启动的执行者不会随 Lead 后续切模而改变，顾问路由仍独立选择。

如需可选的交接落盘目录和通报阈值，在**目标 Profile 自己的** `cordis.patch.yml` 中合并 [配置示例](profile-settings.example.yml)。`handoffDir` 必须是该设备上可写的绝对目录。不要改克隆源码或已安装包，不把密钥写进配置。

若已有 `lead-mode-runtime` 的 `config` 覆盖，请在已有条目中合并值，不重复添加；宿主会整体替换 `config`，需保留你已经设置的自定义阈值。空配置的补丁文件如仅有 `[]`，可替换为示例数组内容；其它无关配置保留。

回滚时备份测试 Profile 设置，退出 DSH，运行 `dsh plugin --profile <测试配置名> remove dsh-lead-coordinator-mode`，只移除本包的设置条目，再重启。不删除测试文件或交接材料。

模型切换说明：空闲时立即切换；运行中排队，等该 Lead 的运行状态回到空闲才切换（多条消息连续处理时不一定在每一条消息后切换）。排队状态不跨宿主重启。

## 验证方式

`0.1.1` 已在第二台 Windows 10 22H2 x64 设备的 DSH Desktop `0.2.2-rc.1` 中通过安装、主入口、取消、实读、实写及重启回滚验收。`0.1.3` 只调整包元数据（`repository`、`peerDependencies`、`files`、`screenshots.json`）、版本号、锁文件和文档，运行代码与已验收的 `0.1.1` 完全相同；不把该验收扩大到顾问、排队切模或其他宿主版本及平台。扩展依赖 DSH 提供的插件和子会话服务，不另启动服务。

`@deepseek-ai/schemastery` 改为 `peerDependencies`（`^3.18.1`），让 DSH 宿主或 Profile 提供兼容版本，避免插件强制携带第二份运行时。若宿主没有向插件暴露可解析的版本，pnpm 仍可能在 Profile 中自动补装该 peer；DSH Desktop `0.2.2-rc.1` 的临时配置实测补装了 `3.19.0`。

`0.1.4` 增加执行路由继承。测试使用真实 DSH 子会话路由解析，核对旧执行路由和待切换模型都不会覆盖当前请求；模型调用仍使用模拟。

在能访问宿主模块的 Node/Electron 环境运行：

```text
node release-test.mjs <旧版宿主 node_modules 目录>
node dist/modern/modern-composition-test.mjs <新版宿主 node_modules 目录>
```

也可设置 `DSH_MODULES_DIR` 后运行 `pnpm test`。若宿主包在 Electron 的 `app.asar` 中，普通 Node 无法访问归档虚拟路径；请从能读取该归档的 DSH 工具会话导入 [release-test.mjs](release-test.mjs)，显式调用 `run({modulesDir, tempBase})`。`tempBase` 是一个已存在的绝对临时目录。

测试用真实宿主代码加载临时 Profile 清单、合成 bundle，并校验包名和导出解析；在真正的预设注册表中挂载角色。模型服务、用户答案和子会话启动使用合成数据，不请求真实模型。注册表测试挂载真实压缩插件，覆盖父窗口手动命令、空历史、忙碌拒绝及无自动监听；不发起真实摘要模型请求，也不等于启动完整 DSH Host。

**陌生设备手动验收**：按 [验收清单](ACCEPTANCE.md) 准备两行样例，逐项核对中文选择窗口、实读、实写、阻塞汇报和回滚。自动化测试也使用真实文件工具在临时目录验证读取、写入和读回，但模型与会话仍为模拟。

## 发布前检查

- 发布时让 [MIT 许可证](LICENSE) 随源码和安装包一同分发。
- 检查发布提交及其历史和打包清单；不要推送内部维护仓库，也不要加入真实 Profile、会话档案或模型凭据。
- 记录陌生设备的 DSH 版本、模型渠道是否可用、执行结果，以及回滚结果。

这些角色工具限制适用于正常的 DSH 工具调用，不是隔离恶意宿主插件的安全沙箱。
