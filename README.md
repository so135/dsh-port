# dsh-port

DeepSeek Harness 的**整机搬家**工具：把历史对话、附件、工作区源码、记忆与配置打成一个可移植 ZIP，
在另一台机器导入后，会话回到侧栏、源码回到工作区、提示词与预设回到 `$DSH_HOME`，接着干。

仓库里是同一格式的两种实现，生成的包可以互相导入：

| 目录 | 形态 | 用法 |
|---|---|---|
| [`plugin/`](plugin/) | DSH 插件（bundle），出现在「插件 → 已安装」 | 会话右上角菜单一键导出；`/port` 斜杠命令；`port_export` / `port_import` 工具 |
| [`cli/`](cli/) | 单文件 Python 脚本，无需安装 DSH 插件 | `python dsh-port.py export/import/list/verify` |

## 包里有什么

```
dsh-port.json                              清单（五节 + 每条 sha256）
README.txt
sessions/<id>/session.v<N>.jsonl.zstd       历史对话（原始日志，逐字节保留）
attachments/…                              对话引用过的图片与文件（内容寻址）
workspace/<相对路径>                        工作区源码树
memory/…                                   记忆与配置
```

`memory/` 收录 `prompt-inject.md`、`AGENTS.md` / `CLAUDE.md` 链、`.agent-presets`、
`redteam` 知识库与 skills、`llm-deepseek/files-v3.json` 上传索引、
`storages/workspace.json` 工作区归属、`profiles/*/cordis.patch.yml` 插件配置。

相同字节在包内只存一份（跨节按 sha256 去重）。

## 三步换机

```bash
# 1. 旧机器导出（默认：会话 + 附件 + 工作区源码 + 记忆）
/port export --cwd "C:\Users\me\Documents\deepseek-harness\default-workspace"

# 2. 拷贝 full.zip 到新机器，完全退出 DeepSeek Harness

# 3. 新机器导入
/port import D:\port\full.zip --cwd "D:\work\ws"
# 重启 DeepSeek Harness
```

Python 版等价：

```bash
python dsh-port.py export -o full.zip --cwd "<工作区>"
python dsh-port.py verify full.zip
python dsh-port.py import full.zip --cwd "<目标工作区>"
```

## 工作区模式

| 模式 | 收什么 | 本机实测 |
|---|---|---|
| `source`（默认） | 按扩展名白名单的文本/代码，跳过 `node_modules`、`.git`、`__pycache__` 等 | 4430 文件 / 54.8 MiB |
| `all` | 除跳过目录外全收（截图、apk、exe） | 工作区总量级 |
| `none` | 不收工作区 | 0 |

单文件默认上限 8 MiB（`source`）/ 256 MiB（`all`），总量上限 2 GiB。

## 冲突策略（默认不破坏目标机）

| 内容 | 默认 | 强制覆盖 |
|---|---|---|
| 会话（同 id） | 跳过 | `--overwrite` |
| 工作区文件（内容不同） | 另存 `xxx.importedN` | `--force-workspace` |
| 记忆文件（内容不同） | 备份 `.dsh-port.bak` + 旁挂 `.dsh-port-imported` | `--force-memory` |
| `storages/workspace.json` | 并集合并，按路径匹配工作区 | 不提供覆盖 |
| `.credentials.yaml` | 默认**不打包**；`--secrets` 才收，导入只旁挂 | — |

导入前请完全退出 DeepSeek Harness（会话列表与配置在启动时读取），导入后重启生效。

## 为什么导入后 DSH 真的认

不是「看起来像」，是按 DSH 0.3.x 的磁盘契约写回（读源码确认）：

1. **目录**：`sessions/<projectKey(cwd)>/<id>/session.v<N>.jsonl.zstd`，
   `projectKey` 把 `/ \ :` 收敛成 `-`、其余码元转 `~XXXX`（按 UTF-16 码元，中文与代理对一致）、截 251 字符再包 `--…--`。
2. **日志**：多帧拼接 zstd + JSONL，首行是 `{"type":"session",…}` 头。导出逐字节搬运；
   改写 `cwd` 时解出全部帧、重写首行、压成一个带 checksum 的单帧——DSH 读取器逐帧扫描、追加时尾部再加一帧，单帧完全兼容。
3. **附件**：内容寻址。图片 `attachments/v1/objects/<2>/<sha256>`；
   文件写 `file-objects/…` **加**按名别名 `files/<2>/<sha256>/<名字>`（读取走别名）。
4. **派生缓存**：导入时删掉 `storages/session_projcache/sessions/<id>.json`，让 DSH 重新投影。
5. **工作区归属**：`storages/workspace.json` 做并集合并，侧栏才有分组。

## 验证记录

在本机 36 个会话的真实数据上跑通：

```
会话 36 · 事件 20824 · 附件 160 · 会话产物 185
工作区源码 4430（source，54.8MiB）· 记忆 38 · 包 129.5MiB
```

- Python 版校验该包：`36 会话 · 160 附件 · 185 产物 · 4430 工作区文件 · 38 记忆文件` 全部通过
- Python 版导入临时 home：会话 36、附件 160、工作区 4361 还原、记忆 37 + workspace.json 合并 1 处
- 插件版导出后由 Python 版校验同样通过（两种实现互通）

## 安装插件

```bash
# 方式一：DSH 插件页 → 添加插件 → 选择 plugin/ 目录
# 方式二：把 plugin/ 放进 profile 的依赖，或用 plugin_manager install_bundle 指向该目录
```

CLI 版只需 `python -m pip install zstandard`（也支持 `pyzstd` 或系统 `zstd`）。

## 边界

- 只导出**已提交**的会话日志，正在生成中的最后一条消息不在包内。
- `source` 模式按扩展名白名单收文件，冷门扩展名可能被跳过；需要时用 `--workspace all`。
- 包内含对话原文与提示词，属隐私数据，别随手发出去。

## 许可

MIT
