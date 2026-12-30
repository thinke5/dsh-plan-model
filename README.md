# @thinke5/dsh-plan-model

为 DeepSeek Harness Web 的原生计划模式临时切换主会话模型。规划和执行共享同一份历史；不另建代理，不改写冻结请求，不替换审批卡。自动切换默认关闭。

| 输入区「计划」按钮 | 计划模型菜单 | 临时自定义 | 规划模型设置 |
| :---: | :---: | :---: | :---: |
| [![输入区计划按钮](https://raw.githubusercontent.com/thinke5/dsh-plan-model/main/docs/images/main.png)](https://github.com/thinke5/dsh-plan-model/blob/main/docs/images/main.png) | [![计划模型菜单](https://raw.githubusercontent.com/thinke5/dsh-plan-model/main/docs/images/menu.png)](https://github.com/thinke5/dsh-plan-model/blob/main/docs/images/menu.png) | [![本次临时选择](https://raw.githubusercontent.com/thinke5/dsh-plan-model/main/docs/images/temporary.png)](https://github.com/thinke5/dsh-plan-model/blob/main/docs/images/temporary.png) | [![规划模型设置](https://raw.githubusercontent.com/thinke5/dsh-plan-model/main/docs/images/setting.png)](https://github.com/thinke5/dsh-plan-model/blob/main/docs/images/setting.png) |

## 安装

在已安装 DSH CLI 的环境中，将插件安装到指定 profile：

```sh
dsh plugin --profile <profile> add @thinke5/dsh-plan-model
```

Web：

```sh
dsh plugin --profile web add @thinke5/dsh-plan-model
```

桌面端：

```sh
dsh plugin --profile desktop add @thinke5/dsh-plan-model
```

安装后按宿主提示重启并刷新页面。卸载前先退出所有正在规划的会话并确认模型已恢复，再执行 `dsh plugin --profile web remove @thinke5/dsh-plan-model`（桌面端将 `web` 换成 `desktop`）。

本地开发：在源码目录运行 `pnpm install --frozen-lockfile` 和 `pnpm run build`，再用 `dsh plugin --profile web add "$PWD"`。

## 使用

1. 打开「设置 → 规划模型」，开启自动切换。从宿主目录选择模型，可选推理强度；也可以跟随当前模型，只改强度。首次实际启用覆盖时阅读告知并勾选确认，再保存。插件不收集凭证。
2. 输入区右侧点「计划」：有内容时进入原生计划模式并提交一次，空输入只进模式。运行期间禁用。也可直接用 `/plan`、`/plan 需求` 和原生入口。
3. 点下拉可选本次临时模型、设置会话默认或明确不切换。仅选择不会发送。优先级：**本次临时 > 会话默认 > 全局默认 > 当前模型**，各层不混搭。临时选择在成功进入后消耗，不写入磁盘。
4. 规划中用原生选择器换模只影响本次。更改默认配置下次生效。修改计划或关闭审批不是退出。批准、手动关闭或 `/plan off` 后恢复进入前的供应商、模型和显式强度；原来未指定的强度仍交给适配器。

## 故障和边界

- 插件按钮预检失败不清稿、不主动降级。若已请求原生提交但结果未知，先核对会话，不能盲目重发。原生 `/plan` 可能先清稿，插件可以拒绝错误的模型请求，不能撤回宿主已经接受的输入。
- 批准后原模型不可用时，修复目录后在同一审批链中点「重试恢复并继续」，或暂不执行。若出现「需要核对」，先检查原计划和已执行记录。恢复菜单只调整模式和模型，不补发消息、不重放审批或工具；恢复审阅后如需重新提交计划，请明确发起。
- 跨服务换模可能把**已有对话、代码和工具结果**发送至其他服务。提示按 profile 确认一次，后续更换服务不重复提示。切换可能影响前缀缓存和费用；不预热、不裁剪或复制上下文。
- 数据位于 Web profile 的 `plan-model/`：全局配置和知情标记、会话设置、周期恢复记录。记录有模型标识、强度、阶段、必要的调用标识和错误原因，不保存对话或附件。不要在运行中删除记录。
- 仅提供 Web 交互；选模属于会话，不保证同会话多端并发隔离。普通顾问和子代理不是接管目标。不要与 Advisor led 或其他自动换模插件同时接管同一会话：宿主没有通用选模者标识。插件卸载、未激活或被热替换时无法代为拦截。

## 开发与验证

基线：DSH `0.4.0-rc.1` / `a27af8b272`，已核对兼容 `0.4.1-alpha.1`（`c66d095128`）；`engines.dsh` 为 `>=0.4.0-rc.1 <1.0.0-0`。Node.js 26、pnpm 12、Vite+ 1.12、TypeScript 7.1。构建生成双端入口，React 由宿主提供。

```sh
pnpm install --frozen-lockfile
pnpm check                       # 双端构建、类型检查、单元测试
pnpm pack --pack-destination dist
```
