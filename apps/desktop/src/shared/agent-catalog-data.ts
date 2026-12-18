import type { AgentCatalogEntry } from "@desktop-pet/core";

export const BUILTIN_AGENT_CATALOG_CHECKED_AT = Date.UTC(2026, 11, 18, 0, 0, 0);

export const BUILTIN_AGENT_CATALOG_RAW = [
  {
    id: "deepseek-harness",
    name: "DeepSeek Harness",
    summary: "带终端、文件操作与插件能力的开发 Agent，可接入灵坞同步观察会话进度。",
    source: { label: "DeepSeek Harness 项目仓库", url: "https://github.com/deepseek-ai/deepseek-harness" },
    checkedAt: BUILTIN_AGENT_CATALOG_CHECKED_AT,
    platforms: ["macos", "windows", "linux"],
    capabilities: [
      { id: "coding", label: "开发与代码" },
      { id: "terminal", label: "终端与命令" },
      { id: "file-edit", label: "文件修改" },
      { id: "plugins", label: "插件扩展" },
    ],
    dataPolicy: {
      kind: "provider-dependent",
      note: "任务数据去向由 DeepSeek Harness 配置的模型服务决定，不能据此保证离线",
    },
    cost: {
      kind: "unknown",
      note: "取决于所选模型服务、套餐与用量",
    },
    limitations: ["当前灵坞接入只读观察会话；Lumi 不能代为提交、确认或取消任务"],
  },
  {
    id: "codex",
    name: "Codex",
    summary: "面向代码库的开发 Agent，可在终端或桌面环境协作完成修改与验证。",
    source: { label: "OpenAI Codex 官方文档", url: "https://developers.openai.com/codex/" },
    checkedAt: BUILTIN_AGENT_CATALOG_CHECKED_AT,
    platforms: ["macos", "windows", "linux"],
    capabilities: [
      { id: "coding", label: "开发与代码" },
      { id: "terminal", label: "终端与命令" },
      { id: "file-edit", label: "文件修改" },
    ],
    dataPolicy: {
      kind: "provider-dependent",
      note: "取决于登录方案或配置的 API 提供商；能读取本地会话日志不等于离线推理",
    },
    cost: {
      kind: "unknown",
      note: "取决于套餐、额度与 API 定价",
    },
    limitations: [
      "当前灵坞只读观察 Codex 会话日志；不能通过 Lumi 启动、控制或派发任务",
      "读取本机会话日志不代表任务在本地完成推理",
    ],
  },
  {
    id: "open-vetta",
    name: "open-vetta",
    summary: "带插件与工作区能力的桌面开发 Agent，可由 Agent 侧安装桥接插件同步状态。",
    source: { label: "open-vetta 项目仓库", url: "https://github.com/openvetta/open-vetta" },
    checkedAt: BUILTIN_AGENT_CATALOG_CHECKED_AT,
    platforms: ["macos", "windows", "linux"],
    capabilities: [
      { id: "coding", label: "开发与代码" },
      { id: "terminal", label: "终端与命令" },
      { id: "file-edit", label: "文件修改" },
      { id: "plugins", label: "插件扩展" },
    ],
    dataPolicy: {
      kind: "provider-dependent",
      note: "取决于 open-vetta 内配置的模型与网络服务",
    },
    cost: {
      kind: "unknown",
      note: "取决于模型服务与套餐",
    },
    limitations: ["灵坞只提供连接插件安装提示词；任务需由你在 open-vetta 内发起"],
  },
  {
    id: "claude-code",
    name: "Claude Code",
    summary: "在终端和代码库中工作的开发 Agent，支持理解项目、修改文件与执行命令。",
    source: {
      label: "Claude Code 官方文档",
      url: "https://code.claude.com/docs/en/overview",
    },
    checkedAt: BUILTIN_AGENT_CATALOG_CHECKED_AT,
    platforms: ["macos", "windows", "linux"],
    capabilities: [
      { id: "coding", label: "开发与代码" },
      { id: "terminal", label: "终端与命令" },
      { id: "file-edit", label: "文件修改" },
    ],
    dataPolicy: {
      kind: "provider-dependent",
      note: "取决于 Anthropic 账户或配置的云服务，不能据此保证本地处理",
    },
    cost: {
      kind: "unknown",
      note: "取决于订阅方案或 API 用量",
    },
    limitations: ["当前尚无灵坞接入插件，Lumi 无法同步其进度或读取会话摘要"],
  },
  {
    id: "gemini-cli",
    name: "Gemini CLI",
    summary: "Google 提供的开源终端开发 Agent，可读取代码库、编辑文件并运行命令。",
    source: { label: "Gemini CLI 项目仓库", url: "https://github.com/google-gemini/gemini-cli" },
    checkedAt: BUILTIN_AGENT_CATALOG_CHECKED_AT,
    platforms: ["macos", "windows", "linux"],
    capabilities: [
      { id: "coding", label: "开发与代码" },
      { id: "terminal", label: "终端与命令" },
      { id: "file-edit", label: "文件修改" },
    ],
    dataPolicy: {
      kind: "provider-dependent",
      note: "取决于登录方式、模型与 Google 服务条款；免费与付费方案的数据规则可能不同",
    },
    cost: {
      kind: "unknown",
      note: "取决于当前账户资格、Code Assist 许可或托管服务定价",
    },
    limitations: [
      "可用资格与计价方式可能随账户或产品方案变化，提交前需核对",
      "当前尚无灵坞接入插件，Lumi 无法同步其进度或读取会话摘要",
    ],
  },
] satisfies readonly AgentCatalogEntry[];
