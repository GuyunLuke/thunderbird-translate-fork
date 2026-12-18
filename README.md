# ![Thunderbird Translate icon](/src/assets/icon-32.png) Thunderbird Translate Fork

一键翻译邮件正文（HTML 或纯文本）的 Thunderbird 扩展，翻译结果以横幅显示在邮件顶部。

本项目是 [sully-vian/thunderbird-translate](https://github.com/sully-vian/thunderbird-translate) 的 fork，在保留原版功能（Gemini 翻译引擎）的基础上增加了多 provider 支持、模型自动回退、本地翻译缓存与更完善的配置能力。

## 功能特性（相对原版）

- **多种 API 提供商**：Google Gemini / DeepSeek / 任意 OpenAI 兼容端点（OpenAI、Ollama、LM Studio、中转站等）
- **模型自动探测**：填写 API 密钥后自动拉取 provider 的模型列表（`GET /models`）填充下拉菜单，无需手动输入
- **密钥与模型按 provider 隔离**：每个 provider 独立保存自己的 API 密钥与所选模型，切换 provider 不会串用
- **三级模型自动回退**：主模型遇到 503 / 429 / 404 / 500 / 超时 / 网络错误时，立刻按顺序切换到备用模型 1、备用模型 2，并在横幅中播报切换进度（401 / 403 等密钥错误不会触发回退）
- **本地翻译缓存（LRU，上限 200 条）**：同一封邮件（按 `Message-ID` + 目标语言区分）再次翻译直接秒出，不重复调用 API；打开已翻译过的邮件可自动显示缓存译文（可关闭）；横幅提供「↻ 重新翻译」强制忽略缓存并覆盖缓存
- **防串台**：翻译邮件 A 期间切换到邮件 B，A 的译文不会贴到 B 上（仍会写入缓存，供回到 A 时秒出）
- **安全的正文提取**：优先读取 Thunderbird 已渲染的邮件正文可见文本（自动跳过 `display:none` 等隐藏内容）；兜底使用无脚本执行、无外部请求的 `DOMParser` 提取，后台不再创建 iframe、不再调用 `doc.write()`；去重仅针对长度 ≥ 25 字符的长行（营销模板重复段落/页脚），保留 `Yes`、`$0.00`、`Thanks,` 等合法重复短行
- **DeepSeek 专用模式**：锁定官方端点 `https://api.deepseek.com`，自动关闭思考模式（`thinking: disabled`）以获得快速响应
- **Gemini 适配**：仅支持 Gemini 3 / 4 系列（默认 `gemini-3.5-flash-lite`，2.x 已移除：模型列表与回退链会自动过滤 `gemini-2.*`，旧设置自动回退到默认模型）。使用原生 `systemInstruction`，API 密钥通过 `x-goog-api-key` 请求头发送而非拼在 URL 中，模型列表过滤掉 embedding / imagen 等非生成模型；统一用 `thinkingLevel: "minimal"` 关闭思考（`thinkingBudget` 已弃用，接口不支持时自动去掉该字段重试）
- **优化后的系统提示词**：自然语言目标语言名 + `<email_content>` 边界标签 + 6 条翻译规则（禁止总结/回复/加 Markdown 外壳、保留段落与 `>` 引用、保护 URL/代码/单号/专有名词、防提示词注入）
- **便捷的设置入口**：主工具栏按钮、邮件工具栏翻译按钮的下拉菜单（「重新翻译（忽略缓存）」「打开设置」）、首次安装自动打开设置页
- **分层持久化**：Provider、主模型 / 备用模型、目标语言、自动显示缓存开关修改即生效；API 密钥与 Base URL 仅在「保存并测试」验证成功后写入，避免误贴错误密钥覆盖原本可用的密钥
- **翻译目标语言**：自动（跟随界面语言，原版行为）或固定为中文 / English / Français
- **界面语言切换**：中文（默认）/ English / Français

## 设置

在设置页完成配置（可从主工具栏按钮、邮件工具栏翻译按钮的右键菜单、邮件横幅，或附加组件管理器中打开）：

1. **API Provider**：Google Gemini / DeepSeek / OpenAI-compatible 三选一
2. **API 密钥**：当前 provider 专属密钥，输入后自动探测模型列表
3. **主模型 / 备用模型 1 / 备用模型 2**：从探测到的模型中选择；备用模型可选「无（不回退）」
4. **Base URL**（仅 OpenAI-compatible 模式）：自定义端点，如 `https://api.openai.com/v1`、`http://localhost:11434/v1`（Ollama）
5. **翻译目标语言**：自动 / 中文 / English / Français
6. **翻译缓存**：开关「打开已翻译过的邮件时自动显示缓存译文」、查看缓存条数、一键清空缓存
7. 点击 **保存并测试** 验证密钥/端点是否可用；只有测试成功才会保存 API 密钥与 Base URL（其余选项修改即生效）

API 密钥获取：Google Gemini 可在 [https://aistudio.google.com/apikey](https://aistudio.google.com/apikey) 免费申请；DeepSeek 在 [https://platform.deepseek.com/api_keys](https://platform.deepseek.com/api_keys) 申请。

## 使用

在邮件工具栏点击翻译按钮，翻译横幅会出现在邮件顶部。横幅包含：

- 状态栏：当前使用的模型 / 「已缓存 · 模型名」/ 回退进度
- 「↻ 重新翻译」：忽略缓存重新请求（仅非加载状态显示）
- 「打开设置」
- 「× 关闭」

## 隐私 / 数据发送

- 发送内容：仅邮件正文的可见纯文本（HTML 会先提取为纯文本）发送给你配置的翻译服务商
- 不发送：账号密码、邮箱凭据、邮件头、收件人、主题、附件及任何邮箱元数据
- API 密钥：保存在扩展本地存储（`browser.storage.local`），仅用于向配置的 provider 验证请求
- 翻译缓存：保存在扩展本地存储（`browser.storage.local`，最多 200 条），可在设置页一键清空
- 建议：请勿翻译敏感或机密内容

## 构建与测试

```bash
# 安装依赖
npm install

# 类型检查
npx tsc --noEmit

# 自动化测试（mock WebExtension API 与 fetch，运行真实源码）
npm test

# 开发构建（不压缩）
npm run build:dev

# 生产构建（压缩）
npm run build:prod

# 打包为 .xpi
npm run build:xpi
```

调试：构建后在 Thunderbird 中通过"加载临时附加组件"加载 `dist/manifest.json`，或直接安装打包好的 `.xpi`。

## 许可证

本项目使用 [MPL-2.0](LICENSE)（Mozilla Public License 2.0），与原仓库 [sully-vian/thunderbird-translate](https://github.com/sully-vian/thunderbird-translate) 一致。根据 MPL-2.0 要求，本 fork 保留原始版权声明与许可文本，修改记录可通过 git 历史追溯。

## 致谢

- 原项目：[sully-vian/thunderbird-translate](https://github.com/sully-vian/thunderbird-translate)
- 图标：[Bootstrap Icons - Translate](https://icons.getbootstrap.com/icons/translate/)
