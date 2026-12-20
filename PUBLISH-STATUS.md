# 发布到 GitHub —— 待你完成一步授权

## 当前状态

| 步骤 | 状态 |
|---|---|
| 仓库整理 | ✅ 完成：`C:\Users\os\Documents\dsh-port`（21 个文件，169 KiB） |
| 密钥扫描 | ✅ 无真实凭据；只有 `tokenize` 这类标识符 |
| 本地提交 | ✅ `de476de feat: DSH 整机搬家工具（插件 + Python CLI）` |
| GitHub 认证 | ⏳ **等你授权**：设备码 `E7B3-8B60` |
| 创建远程仓库并推送 | 待认证后自动执行 |

## 为什么卡在认证

这台机器上原本的 GitHub 凭据都失效了：

- 保存的 git 凭据是 `71ggo` + 一个 40 字符 `ghp_…` token → 调用 API 返回 **401**
- `~/.ssh/id_ed25519`、`id_rsa` 存在，但 `ssh -T git@github.com` 返回 **Permission denied (publickey)**
- `gh auth status`：未登录任何 host
- 端口 22 / 443 都能连通，纯粹是凭据问题，不是网络问题

## 你要做的一步

1. 打开 https://github.com/login/device
2. 输入一次性码 **`E7B3-8B60`**
3. 授权 `GitHub CLI`（scope：`repo`、`read:org`）

授权完成后告诉我，我会立即：

```bash
gh repo create dsh-port --public --description "DeepSeek Harness 整机搬家：对话+附件+工作区源码+记忆" --source . --push
```

## 如果设备码已过期

`gh auth login --web` 的码约 15 分钟有效。过期后我重新起一次，给你新码；或者你也可以自己跑：

```bat
cd C:\Users\os\Documents\dsh-port
gh auth login --hostname github.com --git-protocol https --web --scopes repo,read:org
gh repo create dsh-port --public --source . --push
```

## 将要发布的内容

```
dsh-port/
├─ README.md              仓库说明：四节包结构、三步换机、冲突策略、验证记录
├─ LICENSE                MIT
├─ .gitignore             排除迁移包（体积大且含隐私）
├─ plugin/                DSH 插件
│  ├─ index.js            /port 命令、下载路由、port_export/port_import
│  ├─ client.js           会话头部菜单项
│  ├─ lib/port.js         迁移核心（会话/附件/工作区/记忆）
│  ├─ lib/zip.js          无依赖 ZIP 读写
│  ├─ docs/DETAIL.md      插件详情页正文
│  ├─ locale/{zh,en}.json 插件列表标题与描述
│  ├─ icon.svg            插件图标
│  └─ test/               端到端自测
└─ cli/
   ├─ dsh-port.py         单文件 Python 实现（同 v2 包格式）
   ├─ export.cmd / import.cmd
   └─ test/check-logs.js  用 Node 复验日志
```

不含任何会话数据、附件、`prompt-inject.md` 或凭据。
