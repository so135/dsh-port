# dsh-port —— DeepSeek Harness 会话搬家工具

把一台机器上的 **历史对话**、对话里 **引用过的图片/文件附件**、对话中 **生成到工作区的文件**，
打成一个 ZIP；在另一台（装了插件的）DeepSeek Harness 上导入后，这些对话重新出现在侧栏，
点开就能接着聊，附件和工作区文件也都在位。

| 文件 | 作用 |
|---|---|
| `dsh-port.py` | 全部功能（导出 / 导入 / 列目录 / 校验），单文件、无第三方依赖（除 zstd 库） |
| `export.cmd` / `import.cmd` | Windows 双击即用的两个小封装 |
| `test/check-logs.js` | 用 Node（DSH 自己的 zstd 运行时）复验导入结果，可选 |

---

## 0. 前置条件

两端各装一次：

```bat
python -m pip install zstandard
```

也支持 `pyzstd` 或系统里有 `zstd.exe`（三者任一），脚本会自动挑。

导出方需要能读到 `~/.dsh`；导入方需要 **完全退出 DeepSeek Harness** 再导入（正在写日志时替换文件不安全）。

---

## 1. 导出（旧机器）

```bat
python dsh-port.py export -o dsh-bundle.zip
```

实测输出：

```
已导出 → ...\dsh-bundle.zip
  会话 33 个 · 事件 20014 条
  附件 160 个 · 工作区产物 146 个
  打包大小 113.2MiB
```

常用变体：

```bat
python dsh-port.py export -o b.zip --session session-d77eb7c0        :: 只导一个会话（id 前缀即可）
python dsh-port.py export -o b.zip --no-files                         :: 只要对话和附件
python dsh-port.py export -o b.zip --no-attachments                   :: 只要对话
python dsh-port.py export -o b.zip --include-profile                  :: 顺带带上插件/模型配置
python dsh-port.py list   b.zip                                       :: 不解压先看目录
```

包内结构：

```
dsh-port.json                             清单（会话、附件、产物的元数据 + sha256）
README.txt                                给人看的摘要
sessions/<id>/session.v4.jsonl.zstd       会话日志，逐字节原样搬运
attachments/objects/<2>/<sha256>          图片
attachments/file-objects/<2>/<sha256>     文件对象
attachments/files/<2>/<sha256>/<名字>     文件的按名别名（DSH 读取走这条）
workspace-files/<id>/<相对路径>            对话里生成/展示过的工作区文件
profile/<profile>/cordis.patch.yml        可选：源机器插件与模型配置
```

---

## 2. 导入（新机器）

```bat
python dsh-port.py import dsh-bundle.zip --cwd "D:\work\my-workspace"
python dsh-port.py import dsh-bundle.zip --cwd "D:\work\my-workspace" --attach-workspace
```

- `--cwd` 必须是个**已存在的目录**；会话头里记录的工作目录会被改写成它（否则新机器上那个旧路径不存在，
  DSH 无法把会话挂到工作区）。
- `--attach-workspace` 会把导入的会话直接写进 `~/.dsh/storages/workspace.json` 的对应工作区，
  开 DSH 就能在侧栏看到分组（会先备份成 `workspace.json.dsh-port.bak`）。
- 最后 **完全退出再重开 DeepSeek Harness**（会话列表是启动时缓存的分组；导出后再导入的 id 需要重新扫描）。

同机迁移 / 两端路径一模一样时：

```bat
python dsh-port.py import dsh-bundle.zip --keep-cwd --files-target skip
```

这一步是**逐字节复制**，日志字节与原机完全一致（已校验 sha256 相同）。

其它常用开关：

```bat
--session <id前缀>     只导一个会话
--overwrite            目标已有同 id 会话时覆盖（默认跳过）
--dry-run              只打印计划，不落盘
--compression none     目标 profile 关掉了 zstd 时（日志后缀为 .jsonl）用
--preset ""            目标没有该 agentPreset 时清除它（或 --preset standard 改写）
--files-target workspace|subdir|skip
                       产物按原相对路径铺开（默认）/ 集中到 --files-dir 子目录 / 不还原
```

导入实测：

```
已导入到 DSH home：C:\Users\os\.dsh
  目标工作目录：D:\work\my-workspace
  日志压缩方式：zstd
  会话 33 个
  附件恢复 160 个 · 产物落盘 146 个
```

---

## 3. 导入后 DSH 为什么认这些会话

不是「看起来像」：是按 DSH 0.3.x 的真实磁盘契约写回去的（读 `dsh-session-persistence-jsonl`、
`dsh-session-format`、`dsh-attachment-local`、`dsh-workspace` 的源码确认）：

1. **目录布局**：`sessions/<projectKey(cwd)>/<sessionId>/session.v<N>.jsonl.zstd`。
   `projectKey` 把路径里的 `/ \ :` 收敛成 `-`，其余不安全码元（含中文、盘符冒号）转成 `~XXXX`，
   截断到 251 字符再包上 `--...--`。脚本逐码元复刻了同一算法（按 UTF-16 码元，代理对也一致）。
2. **日志容器**：文件是「多帧拼接」的 zstd 流，每帧一段 JSONL，首行是 `{"type":"session",...}` 头。
   导出时原样搬字节；导入改写 `cwd` 时解出全部帧、重写首行、重新压成**一个带 checksum 的合法帧**。
   DSH 的读取器逐帧扫描、逐帧解压，追加时往尾部再压一帧，所以单帧文件完全兼容
   （已用 Node 的 `zlib.zstdDecompressSync` + 复刻的 `scanZstdFrames` 逐条复验：33/33 通过，帧头 checksum 全部置位）。
3. **附件**：内容寻址。图片在 `attachments/v1/objects/<2>/<sha256>`，
   文件在 `file-objects/...` 加一条按名别名 `files/<2>/<sha256>/<名字>`——读取器走的是别名路径，
   所以两者都写，并按 sha256 校验字节。
4. **派生缓存**：`storages/session_projcache/sessions/<id>.json` 是投影缓存。导入时删掉同名项，
   DSH 会重新投影；缓存本身也会按 `formatVersion/createdAt/cwd` 校验，本来就不会误用旧的。
5. **工作区归属**：`storages/workspace.json` 记录「工作区路径 ↔ 会话 id」。
   不写它，会话仍会在「全部会话」列表里，但不会出现在那个路径的侧栏分组里，所以给了 `--attach-workspace`。

**插件差异不用处理**：会话日志是事件流水，插件提供的工具调用在里面只是事件；
目标机器没装某个插件时，那段工具调用显示为通用卡片，历史照样能读、能接着聊。
如果原会话用的 `agentPreset` 目标机器没有，用 `--preset` 改写。

---

## 4. 校验与排错

```bat
python dsh-port.py verify b.zip     :: 解压每个日志、比对 sha256/帧数/头内 id，检查附件与产物摘要
node test\check-logs.js "C:\Users\os\.dsh\sessions"   :: 用 Node 再验一遍（等价 DSH 读取路径）
```

| 现象 | 原因 / 处理 |
|---|---|
| 打开 DSH 看不到新会话 | 没重启；或 `--cwd` 指向了不存在的目录（DSH 认为该会话没有可验证的工作区） |
| 侧栏有会话但没有分组 | 加 `--attach-workspace`（DSH 需已退出），或手动在 DSH 里把它移进工作区 |
| 附件显示「已删除」 | 导出时源机器上那份附件本来就不在了（导出会打印 `附件 sha256:... 不存在`） |
| 图片在，文件打不开 | 目标 profile 的附件目录不同（`$DSH_HOME` 变了）——重新导入到目标 home 即可 |
| `缺少 zstd 支持` | `python -m pip install zstandard` |
| 想验证但不想污染 | 先 `--dry-run`，或 `--home <临时目录>` 演练一遍再正式导入 |
| 会话有重复 | 同 id 默认跳过；`--overwrite` 才替换 |

---

## 5. 边界

- 导出的是**已提交**的日志；正在生成中的最后一条消息不在里面（重启 DSH 后再导即可）。
- 子代理会话是独立目录，会被一并导出（`list` 里标「子代理」）；`--session` 过滤时不会自动带子代理。
- 「产物」的识别范围：工具调用里的 `file_path`/`path`/`files[].path`（`write`、`edit`、`apply_patch`、
  `present` 等）以及 `deliverables/presented` 事件里提到的、**当时确实存在**的文件；
  shell 重定向生成的文件不在识别范围内，需要时用 `--allow-home-files` 或手动拷贝。
- 单文件默认上限 256MiB（`--max-file-bytes`）。
- 包里含对话原文与附件，属于隐私数据，别随手发出去。
