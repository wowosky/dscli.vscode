# dscli VSCode Extension

[![VS Code Version](https://img.shields.io/badge/VS%20Code-%3E%3D1.85.0-blue)](https://code.visualstudio.com/)
[![License](https://img.shields.io/badge/License-Apache%202.0-blue.svg)](https://opensource.org/licenses/Apache-2.0)
![Version](https://img.shields.io/badge/version-0.6.0-green)

将 [dscli](https://github.com/dscli/dscli) 的 AI 编程能力集成到 VSCode，提供对话式代码助手体验。

扩展本身是一个轻量 UI 层，所有智能能力（对话、工具调用、项目上下文、技能系统）由 dscli CLI 后端提供。

---

## 界面预览

![聊天面板](images/screenshot-chat.PNG)

<!-- markdownlint-disable-next-line MD036 -->
*在 VSCode 面板中与 AI 助手对话 — 支持 Markdown 渲染、代码高亮和流式实时输出*

---

## 功能特性

- **多项目独立聊天面板** — 每个项目目录拥有独立面板，互不干扰（支持多根工作区）
- **对话历史自动加载** — 打开面板自动加载最近历史记录，向上滚动可加载更早消息
- **流式实时输出** — 响应逐字显示，可随时停止；可在设置中关闭流式模式
- **Markdown 渲染** — 代码块、粗体、斜体、行内代码
- **文件分析** — 一键将当前文件发送给 AI 分析
- **发送代码上下文** — 快捷键 `Alt+L` 将选中代码或当前文件发送到聊天面板
- **智能欢迎语** — 使用配置的助手名或项目维护者名，问候更亲切
- **面板级中断** — 只中断当前激活面板的响应，其他面板不受影响
- **安全凭证管理** — API Key 通过 VSCode SecretStorage 存储，不写磁盘
- **紧急终止** — 一键终止所有 dscli 子进程，应对卡死场景
- **状态栏入口** — 状态栏显示当前项目名，点击快速打开聊天面板
- **AskUser 支持** — 自动检测 VSCode CLI 并设置 `EDITOR` 环境，支持交互式提问

---

## 前置要求

| 依赖 | 用途 | 安装方式 |
| ---- | ---- | ---- |
| **dscli CLI** | AI 对话后端 | `go install github.com/dscli/dscli@latest` |
| **DeepSeek API Key** | 大模型认证 | [platform.deepseek.com](https://platform.deepseek.com/) |

验证 dscli 安装：

```bash
dscli version
```

> 💡 扩展依赖 dscli 的 `history list --json` 等接口，请保持 dscli 为最新版本。

---

## 安装

### 方法一：从 VSIX 安装

1. 从 [Releases](https://github.com/dscli/dscli.vscode/releases) 下载最新 `.vsix` 文件
2. 安装：

   ```bash
   code --install-extension dscli-vscode-x.y.z.vsix
   ```

3. 重启 VSCode（`Cmd+Q` 后重新打开）

### 方法二：从源码构建

```bash
git clone https://github.com/dscli/dscli.vscode.git
cd dscli.vscode
npm install
npm run build
code --install-extension dscli-vscode-*.vsix
```

---

## 快速开始

1. **设置 API Key**（必须）：`Cmd+Shift+P` → `dscli: Set API Key`，粘贴 `sk-...` 密钥
2. **打开聊天面板**：`Cmd+Shift+P` → `dscli: 打开 dscli 聊天面板`，或点击状态栏 `$(hubot) dscli: 项目名`
3. **开始对话**：输入问题，AI 助手将结合当前项目的上下文回答

---

## 配置

打开设置（`Cmd+,`）并搜索 `dscli`：

| 配置项 | 默认值 | 说明 |
| ------ | ------ | ---- |
| `dscli.executablePath` | `dscli` | dscli CLI 路径。若不在 PATH 中，设置为完整路径（如 `/Users/username/go/bin/dscli`） |
| `dscli.model` | `deepseek-chat` | 使用的模型：`deepseek-chat`（通用对话）、`deepseek-reasoner`（深度推理） |
| `dscli.agentName` | *(空)* | AI 助手名字，用于欢迎消息。留空时自动使用项目维护者名 |
| `dscli.streaming` | `true` | 流式输出。开启后逐字显示回复；关闭后等待完整回复一次性显示 |

> ⚡ 配置修改**即时生效**，无需重启 VSCode（v0.6.0 起移除了配置缓存）。

---

## 使用指南

### 命令

| 命令 | 操作 |
| ---- | ---- |
| `dscli: 打开 dscli 聊天面板` | 打开当前项目的聊天面板 |
| `dscli: 为指定文件夹打开聊天面板` | 为选定的文件夹/项目打开独立聊天面板 |
| `dscli: 列出并切换活跃面板` | 在多个活跃面板之间切换 |
| `dscli: 分析当前文件` | 将当前文件发送给 AI 分析 |
| `dscli: 发送代码上下文到聊天面板` | 将选中代码或当前文件发送到聊天面板 |
| `dscli: Set API Key` | 设置 DeepSeek API Key |
| `dscli: 检查系统状态` | 检查 dscli 安装与配置状态 |
| `dscli: 清空对话历史` | 清空当前对话历史 |
| `dscli: 中断当前操作` | 中断当前面板的 AI 响应 |
| `dscli: Emergency Kill All — 终止所有 dscli 进程` | 紧急终止所有 dscli 子进程（卡死时使用） |

### 快捷键

| 快捷键 | 操作 |
| ------ | ---- |
| `Alt+L` | 发送选中代码/当前文件到聊天面板（编辑器聚焦时） |

### 界面操作

- **停止按钮**：流式输出时点击面板中的"停止"按钮可中断响应
- **历史记录**：打开面板自动加载最近 20 条消息，向上滚动到顶部自动加载更早消息（首次最多拉取 50 条，按需翻倍扩大窗口）
- **多面板**：不同项目目录各自独立面板，可用"列出并切换活跃面板"快速切换
- **右键菜单**：在资源管理器中右键文件夹 → "打开 dscli 聊天面板"

---

## 故障排除

### 扩展一直显示 "activating"

1. 确认 `package.json` 中没有 `"type": "module"` 字段
2. `Cmd+Shift+P` → `Developer: Toggle Developer Tools` → 查看 Console 错误
3. 重新编译安装：`npm run build`

### "dscli: command not found"

```bash
# 确认安装
which dscli

# 如果找不到，确保 GOPATH/bin 在 PATH 中
export PATH=$PATH:$(go env GOPATH)/bin

# 或在 VSCode 设置中指定完整路径
# 设置 → 搜索 dscli.executablePath → 设置为完整路径
```

### "API Key 未配置"

执行 `Cmd+Shift+P` → `dscli: Set API Key` 设置密钥。

### 无响应 / 响应不显示

1. 确认网络可访问 DeepSeek API
2. 确认 API Key 有效且有余额
3. 在终端测试：`echo "hello" | dscli chat`
4. 若面板卡死无响应，执行 `dscli: Emergency Kill All` 终止所有 dscli 进程后重试

### 历史记录未显示

1. 确认聊天面板对应正确的项目目录（历史记录按工作目录隔离）
2. 在终端验证历史存在：`cd <项目目录> && dscli history list --histsize 5`
3. 若加载失败，面板会显示错误提示——对话数据仍保存在 dscli 数据库中，并未丢失

---

## 更新日志

### v0.6.0

- 发送代码上下文：`Alt+L` 或命令面板发送选中代码/文件到聊天面板
- 流式输出开关：`dscli.streaming` 配置（默认开启）
- 紧急终止：`dscli: Emergency Kill All` 一键终止所有 dscli 进程
- 智能欢迎语：使用 `dscli.agentName` 或项目维护者名
- 配置即时生效：移除配置缓存，修改设置无需重启
- 历史加载优化：限制加载窗口与缓冲上限（200MB），防止超大历史导致崩溃
- 使用 `--json` 解析项目列表（带文本回退）

### v0.5.0

- 多实例聊天面板：每个项目目录独立面板（支持多根工作区）
- 对话历史自动加载：打开面板自动加载，向上滚动分页加载更早消息
- 面板级中断：只中断当前激活面板
- AskUser 支持：自动检测 VSCode CLI 并设置 `EDITOR` 环境

### v0.3.1

- 首个发布版本：聊天面板、流式输出、文件分析、API Key 安全存储

---

## 卸载

```bash
code --uninstall-extension dscli.dscli-vscode
```

---

## 许可证

Apache License 2.0 — Copyright © 2025-2026 [dscli](https://github.com/dscli)

## 链接

- [dscli 命令行工具](https://github.com/dscli/dscli)
- [DeepSeek 开放平台](https://platform.deepseek.com/)
- [问题反馈](https://github.com/dscli/dscli.vscode/issues)
