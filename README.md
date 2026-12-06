# LaTeX Formula Copy (`latex-copy`) — Antigravity 2.38.0 Plugin

[中文说明](#中文说明) | [English](#english)

---

## 中文说明

专为 **Google Antigravity 2.38.0** 打造的原生插件（Sidecar Web UI Extension），解决聊天窗口中 KaTeX 渲染公式**无法直接复制、鼠标框选复制格式错乱（如上下标拆分、MathML 重复文本）**的痛点。

### 核心功能

- **一键点按复制 LaTeX**：在侧边栏（Auxiliary Side Pane）实时渲染当前对话中的所有数学公式，**单击任意公式卡片即可直接复制干净的 LaTeX 源码**，无需鼠标框选。
- **实时自动同步**：基于 Antigravity 2.38.0 原生 Sidecar 架构，自动识别当前 `conversationId` 并通过 SSE（Server-Sent Events）实时监听对话 `transcript_full.jsonl` / `transcript.jsonl`，助手一输出新公式，侧边栏立即更新。
- **多种复制格式自由切换**：
  - `纯 LaTeX`：`E = mc^2`
  - `自动`：行内自动加 `$...$`，块级自动加 `$$...$$`
  - `$...$` / `$$...$$` / `\(...\) / \[...\]`
- **精准解析、抗误判**：
  - 完整支持 `$$...$$`、`$...$`、`\[...\]`、`\(...\)` 以及 `\begin{align}...\end{align}`、`\begin{equation}...\end{equation}` 等数学环境。
  - 自动跳过代码块（`` ```...``` ``、`~~~...~~~`、行内 `` `...` ``、`<pre>`/`<code>`）和普通货币金额（如 `$100`、`$5 - $10`）。
  - 严格忽略模型内部 `thinking` 字段和工具输出，只提取真正展示在聊天里的公式。
- **支持 Markdown 文档公式**：内置「Markdown 文档」标签页，同步提取当前对话生成的 `.md` Artifact 中的所有公式。
- **零外部依赖**：纯 Node.js（>= 20）ESM 实现，无需 `npm install`，跟随 Antigravity 亮/暗主题自动切换。

### 架构说明（为什么采用原生 Sidecar 侧边栏）

Antigravity 2.38.0 的官方插件系统支持 `skills/`、`rules/`、`hooks.json`、`mcp_config.json` 与 `sidecars/`（`SIDECAR_UI_ENTRYPOINT_AUX_PANE`），出于安全与沙箱隔离原则，不开放向原生聊天 DOM 注入脚本的接口。本插件完全遵循官方插件规范，不修改任何宿主程序文件（不 patch `app.asar`），升级 Antigravity 不会失效。

### 安装方式

1. 将本仓库复制到 Antigravity 全局插件目录：
   - **Windows**：`%USERPROFILE%\.gemini\config\plugins\latex-copy\`
   - **macOS / Linux**：`~/.gemini/config/plugins/latex-copy/`
2. Antigravity 2.38.0 会自动发现并加载该插件（无需重启，或可在 **Customizations / Plugins** 页面确认开启）。
3. 点击侧边栏右上角 `+` 菜单选择 **LaTeX 公式复制**，或在对话中让助手打开公式复制面板。

### 运行测试

```bash
node --test test/*.test.mjs
```

---

## English

A native **Google Antigravity 2.38.0** UI Extension Plugin (`SIDECAR_UI_ENTRYPOINT_AUX_PANE`) that extracts LaTeX math formulas from your active chat outputs and markdown artifacts in real time, renders them with KaTeX in the side pane, and lets you **click any formula to copy clean LaTeX** without broken mouse-selection formatting.

### Installation

Place this directory at `~/.gemini/config/plugins/latex-copy/` (Windows: `%USERPROFILE%\.gemini\config\plugins\latex-copy\`). Antigravity 2.38.0 discovers it automatically.

### Structure

```text
latex-copy/
├── plugin.json                     # Antigravity plugin manifest
├── assets/logo.svg                 # Plugin icon
├── skills/latex-copy/SKILL.md      # Companion skill for opening the sidecar pill
├── sidecars/formula_panel/
│   ├── sidecar.json                # Web UI sidecar manifest (AUX_PANE)
│   ├── server.mjs                  # Zero-dependency Node.js HTTP + SSE server
│   ├── latex_parser.mjs            # Code-aware & currency-safe LaTeX parser
│   ├── ui.html                     # KaTeX click-to-copy UI
│   ├── app.js                      # Live sync, filters, format switcher, clipboard
│   └── styles.css                  # Light/dark theme-aware styles
└── test/                           # Node.js built-in test runner suite
```

### License

MIT
