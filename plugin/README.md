# dsh-port（DSH 插件，v2）

整机搬家：把**历史对话 + 附件 + 工作区源码 + 记忆**打成同一个包，在另一台机器导入。

## 三类入口

| 位置 | 操作 |
|---|---|
| 会话右上角「更多操作」 | **导出为迁移包（dsh-port）** → 下载 `dsh-port-<会话id>.zip`（含该会话 + 附件 + 工作区 + 记忆） |
| 对话斜杠命令 | `/port export`、`/port import <zip> --cwd …`、`/port list`、`/port verify` |
| Agent 工具 | `port_export`、`port_import`（参数与命令一致） |

## 包里的四节

```
dsh-port.json                            清单（五节 + 每条 sha256）
README.txt
sessions/<id>/session.v<N>.jsonl.zstd     历史对话（逐字节保留原始日志）
attachments/…                             对话引用过的图片与文件（内容寻址）
workspace/<相对路径>                       工作区源码树
memory/…                                  记忆与配置
```

`memory/` 收录（导入后落到 `$DSH_HOME` 对应位置）：

| 源 | 导入目标 | 冲突策略 |
|---|---|---|
| `prompt-inject.md` / `prompt-inject.local.md` | 同名 | 先备份 `.dsh-port.bak`，默认旁挂 `.dsh-port-imported` |
| `$DSH_HOME/AGENTS.md`、`CLAUDE.md` | 同名 | 同上 |
| 工作区 `AGENTS.md` / `CLAUDE.md` | 同名 | 同上 |
| `.agent-presets/**` | `.agent-presets/**` | 同上 |
| `redteam/**`（知识库、skills、POCs） | `redteam/**` | 同上 |
| `skills/**` | `skills/**` | 同上 |
| `llm-deepseek/files-v3.json`（上传索引） | 同名 | 同上 |
| `storages/workspace.json` | 同名 | **合并**：按路径匹配工作区，会话 id 取并集 |
| `profiles/*/cordis.patch.yml`、`cordis.yml` | 同名 | 默认旁挂，不覆盖目标机配置 |
| `.credentials.yaml` | 同名 | 仅 `--secrets` / `include_secrets` 时打包，且只旁挂 |

## 命令

```bash
# 导出（默认：会话 + 附件 + 工作区 source + 记忆）
/port export --cwd "C:\Users\me\Documents\deepseek-harness\default-workspace"

/port export --cwd ... --workspace all      # 连二进制一起收（截图、apk、exe）
/port export --cwd ... --workspace none     # 只要对话与记忆
/port export --session session-xxxx         # 只导一个会话
/port export --no-memory                    # 不带记忆
/port export --secrets                      # 连凭据一起（谨慎）

# 导入（目标机器，先退出 DSH）
/port import D:\port\full.zip --cwd "D:\work\ws"
/port import D:\port\full.zip --cwd "D:\work\ws" --force-workspace --force-memory   # 直接覆盖
/port import D:\port\full.zip --cwd "D:\work\ws" --no-workspace                     # 只还原对话与记忆

# 查看 / 校验
/port list   D:\port\full.zip
/port verify D:\port\full.zip
```

Python 版（`../dsh-port/dsh-port.py`，同一包格式）等价：

```bash
python dsh-port.py export -o full.zip --cwd "<工作区>"
python dsh-port.py verify full.zip
python dsh-port.py import full.zip --cwd "<目标工作区>"
```

## 工作区模式的取舍

| 模式 | 收什么 | 典型体积（本机实测） |
|---|---|---|
| `source`（默认） | 按扩展名白名单的文本/代码，跳过 `node_modules`、`.git`、`__pycache__` 等 | 4430 个文件 / 54.8 MiB |
| `all` | 除跳过目录外全收（截图、二进制） | ~7.9 GiB（本机工作区总量） |
| `none` | 不收工作区 | 0 |

单文件默认上限 8 MiB（`source`）/ 256 MiB（`all`），总量上限 2 GiB，超限会跳过并在结果里列出原因。

## 冲突与安全

- **会话**：同 id 默认跳过，`--overwrite` 才替换。
- **工作区文件**：内容一致则跳过；不一致默认另存 `xxx.importedN`，`--force-workspace` 才覆盖。
- **记忆**：不一致先备份 `.dsh-port.bak`，默认旁挂 `.dsh-port-imported`，`--force-memory` 才覆盖。
- **workspace.json** 只做并集合并，不会删掉目标机已有的工作区与会话归属。
- 导入前请**完全退出 DeepSeek Harness**（会话列表与配置在启动时读取）；导入后重启生效。

## 实现

| 文件 | 职责 |
|---|---|
| `index.js` | `/port` 命令、`api/dsh-port.export` 下载路由、两个工具 |
| `client.js` | 会话头部菜单项 |
| `lib/port.js` | 迁移核心：日志解析/重写、附件寻址、工作区遍历、记忆清单、导入合并 |
| `lib/zip.js` | 无依赖 ZIP 读写（deflate + CRC32） |
| `test/core-test.mjs` | 端到端自测：导出→校验→导入临时 home→抽查记忆与源码 |

包内相同内容只存一份（跨节按 sha256 去重），所以「会话产物」与「工作区源码」重叠时不会重复占体积。
