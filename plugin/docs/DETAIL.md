# 会话迁移包（dsh-port）

把 DeepSeek Harness 的**历史对话、附件、工作区源码、记忆与配置**打成同一个可移植 ZIP；
在另一台装了本插件的 DeepSeek Harness 上导入后，会话回到侧栏、源码回到工作区、
提示词与预设回到 `$DSH_HOME`，可以原地接着干。

## 在界面里用

- **会话右上角「更多操作」→ 导出为迁移包（dsh-port）**：把当前会话连同附件、工作区源码与记忆打包下载。
- **插件页（本页）**：显示插件与能力说明，随 profile 安装，重启后仍在。

## 在对话里用

```
/port export --cwd "C:\Users\me\Documents\deepseek-harness\default-workspace"
/port export --cwd ... --workspace all        # 连截图/二进制一起收
/port export --session session-xxxx           # 只导一个会话
/port export --no-memory                      # 不带记忆
/port verify D:\port\full.zip
/port import D:\port\full.zip --cwd "D:\work\ws"
```

Agent 也能直接调用 `port_export` / `port_import`，参数与命令一致。

## 包里的四节

| 节 | 内容 |
|---|---|
| `sessions/` | `session.v<N>.jsonl.zstd` 原始日志，导入时按需改写头里的 cwd |
| `attachments/` | 内容寻址的图片与文件，含按名别名，保证 DSH 读取路径可用 |
| `workspace/` | 工作区源码树（`source` 模式只收文本/代码，跳过 `node_modules`、`.git`、`__pycache__`） |
| `memory/` | `prompt-inject.md`、`AGENTS.md`/`CLAUDE.md` 链、`.agent-presets`、`redteam` 知识库、`skills`、上传索引、`storages/workspace.json`、profile 补丁 |

## 导入时怎么处理冲突

- 会话：同 id 默认跳过，`--overwrite` 才替换。
- 工作区：内容一致跳过；不一致默认另存 `xxx.importedN`，`--force-workspace` 才覆盖。
- 记忆：先备份 `.dsh-port.bak`，默认旁挂 `.dsh-port-imported`，`--force-memory` 才覆盖。
- `workspace.json`：**并集合并**，按路径匹配工作区，不会删除目标机已有归属。

导入前请完全退出 DeepSeek Harness，导入后重启生效。

## 兼容性

- 与随附 `dsh-port.py` 共用 v2 包格式，两种实现互通的包已交叉校验（36 会话 / 160 附件 / 185 产物 / 4430 工作区文件 / 38 记忆条目全部通过）。
- v1 包（只有会话与附件）仍可导入：缺失的 `workspace`/`memory` 节按空处理。
- 相同字节在包内只存一份（跨节 sha256 去重）。

## 已知边界

- 只导出**已提交**的会话日志，正在生成中的最后一条消息不在包内。
- 默认不收 `.credentials.yaml`（`--secrets` 才收，且导入只旁挂）；换机后建议在目标机重新登录。
- `source` 模式按扩展名白名单收文件，冷门扩展名可能被跳过；需要时用 `--workspace all`。
- 工作区总量默认上限 2 GiB，超限会跳过并告警。
