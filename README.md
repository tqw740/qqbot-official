# qqbot-official

基于 Cortico 的独立 **QQ 官方机器人（QQ 开放平台 API v2）** 服务，不需要 NapCat / OneBot，也不需要公网域名或 Webhook，直接通过官方 WebSocket 网关长连接运行。

## 核心特性

- **原生 QQ 官方 API v2 接入（单聊 + 群聊）**：
  - WebSocket 网关长连接（自动鉴权、心跳保活、断线 Resume / 退避重连、事件去重）；
  - 单步 `qq_send`：支持拟人化短句连发（1～3 条）、按字数动态模拟打字节奏、引用回复、群内 `@` 成员、多模态看图、表情包库存自动感知与纯表情包回复、本地上传（<= 4.5MB 直传 / > 4.5MB 自动 4 步分片上传，**无需公网图床**）；
  - 入站语音自动读取官方 `asr_refer_text` 转写文本，支持卡片消息（`ark_data`）、引用原文（`msg_elements`）与戳一戳（`nudge`）。
- **群聊内存上下文缓冲（不落盘、不喂全量给大模型）**：
  - 未开群全量权限时：通过「引用消息 + `@机器人`」获取上下文；
  - 群主开启「获取群内全部消息」时：平时普通群消息**仅暂存在内存环形缓冲中**（默认最近 **25 条 / 30 分钟**，WebUI 可热调 0～100 条），**不写硬盘、不调大模型**；当被 `@`、刚发完言的**追聊粘性窗口**（默认 90 秒，最多连续 2 次防刷屏）或被喊名字/外号时才把近期语境与最近最多 3 张非 GIF 图交给模型，并支持群友称呼备注（`memberAliases` / `qq_set_alias`）解决官方 API 缺昵称问题。
- **AI 被动回复 + 脚本主动推送分离**：
  - 默认 `aiProactive: false`：AI 只能在收到用户消息后 60 分钟内被动回复，不会无故在群里冒泡；
  - 内置轻量鉴权 HTTP 接口（默认 `127.0.0.1:17789`），供定时脚本 / cron / Spring Boot 后端直接发送主动消息（**完全绕过 AI 大模型，零 Token 消耗**）。
- **内置联网搜索（WebSearch）**：默认挂载 Cortico 内置网页搜索模块（默认 `DeepSeek Search`，也可在 WebUI 切换 `Brave Search`），国内服务器直连可用，支持在 WebUI 面板填写密钥与一键测试。
- **精简干净**：移除了 OneBot、QQ 空间（QZone）和 TTS 语音合成；内置**损友吐槽型**默认人设（`CONSTITUTION.md`）、默认低延迟思考档位（`low`）、长期熟人记忆（`PARTNER.md`）、`cortico-provider-coo` 多模型供应商与 WebUI 管理面板。

---

## 一、QQ 开放平台准备

1. 前往 [QQ 开放平台](https://q.qq.com/) 登录并创建机器人。
2. 在机器人管理页 → **开发基础设置**：
   - 获取 **`AppID`** 和 **`AppSecret`**；
   - **事件订阅与回调地址** 选择 **WebSocket**；
   - **服务器 IP 白名单** 添加你的服务器公网 IPv4。
3. 在最新版手机 QQ 中添加机器人好友，或由群主将机器人拉进群聊。
4. （可选）在群成员列表中点击机器人头像 → 右上角设置：
   - 开启 **「机器人主动在群聊内发言」**：用于脚本主动推送消息；
   - 开启 **「获取群内全部消息」**：用于被 `@` 时自动附带内存里的最近 25 条群聊上下文（不开则仅依赖引用回复与 `@` 消息本身）。

---

## 二、快速部署（Docker，适配 2 核 2G 服务器）

```bash
git clone https://github.com/tqw740/qqbot-official.git
cd qqbot-official
cp .env.example .env
# 编辑 .env，填入 QQ_APP_ID / QQ_APP_SECRET / QQ_PUSH_TOKEN / DEEPSEEK_API_KEY
docker compose up -d --build
docker compose logs -f
```

### 访问 WebUI 管理面板

默认 WebUI 仅绑定在服务器本机 `127.0.0.1:17788`，推荐通过 SSH 端口转发安全访问：

```bash
ssh -L 17788:127.0.0.1:17788 root@你的服务器IP
```

随后在本地浏览器打开 `http://127.0.0.1:17788/`，可在线调整：
- 群/私聊 OpenID 白名单、群聊追聊粘性窗口、机器人外号轻唤醒、群友称呼备注（`OpenID=称呼`）；
- 群聊内存上下文条数（0～100）、时间窗（1～180 分钟）、最多带图数；
- 联网搜索（`WebSearch`）：默认 `DeepSeek`，填入 DeepSeek API Key 点「测试」即可让机器人联网搜索；
- 模型 API Key、人设提示词（`CONSTITUTION.md`、`worlds.qq.envPrompt`）；
- 查看/一键清空群聊内存上下文缓冲。

### 本地开发运行

```bash
pnpm install
pnpm run build
pnpm start
```

---

## 三、自动脚本主动推送 HTTP API

在 `.env` 中配置 `QQ_PUSH_TOKEN` 后，服务会自动监听 `http://127.0.0.1:17789`（仅接受携带 `Authorization: Bearer <token>` 或 `X-Push-Token: <token>` 的请求）。

### 1. 查询已发现的群 / 私聊 OpenID

```bash
curl -s http://127.0.0.1:17789/targets \
  -H "Authorization: Bearer 你的QQ_PUSH_TOKEN"
```

### 2. 主动发送群聊 / 私聊消息（不经过大模型）

```bash
curl -X POST http://127.0.0.1:17789/push \
  -H "Authorization: Bearer 你的QQ_PUSH_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
    "to": "group:你的group_openid",
    "text": "早上好，博客刚发布了新动态！"
  }'
```

支持的可选字段：
- `to`：`"group:<group_openid>"` 或 `"private:<user_openid>"`（也支持拆分为 `targetType` + `targetId`）
- `text`：消息文本
- `markdown`：`true` 时以 Markdown 格式（`msg_type=2`）发送，默认 `false`
- `imageUrl` / `imageBase64` + `imageName`：可选附带图片（自动上传后发送富媒体消息）
- `recordHistory`：默认 `false`（不写入 AI 对话历史）；设为 `true` 可让 AI 事后知道脚本发过这条消息

### 3. 检查健康状态

```bash
curl -s http://127.0.0.1:17789/health \
  -H "Authorization: Bearer 你的QQ_PUSH_TOKEN"
```
