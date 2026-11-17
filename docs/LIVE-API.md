# 阮阮直播对话接口 v1

Windows 负责弹幕、调度、语音与角色演出，Linux 负责共享人格、观众记忆和回复。PC 不携带人格提示词、模型密钥或审查实现。

## 地址配置示例

- 对话：`POST http://SERVER_PRIVATE_IP:8768/v1/chat`
- 播放反馈：`POST http://SERVER_PRIVATE_IP:8768/v1/live/feedback`
- 健康检查：`GET http://SERVER_PRIVATE_IP:8768/health`，不调用模型。
- 将 SERVER_PRIVATE_IP 替换为自己的私网地址；Windows 需要能够访问。实际监听地址由部署配置决定。
- 对话与反馈使用 `Authorization: Bearer <直播接入令牌>`，不把令牌放进 URL。

Windows 可从进程环境变量 RUANRUAN_AGENT_TOKEN 读取令牌；如使用本地凭据文件，由部署者选择自己的私有目录。不要提交令牌文件或映射盘上的运行数据。

## 一、文字请求与返回

**只有 `message` 必填。** 默认 `trigger=chat`、`stream=false`。当前 PC 固定使用非流式 JSON。

```json
{"message":"你好"}
```

完整观众请求：

```json
{
  "message": "我来了",
  "user_id": "9876543210123456789",
  "nickname": "小明😊",
  "room_id": "直播间ID",
  "message_id": "本条弹幕ID",
  "trigger": "chat",
  "stream": false
}
```

| 字段 | 类型 | 作用 |
|---|---|---|
| message | string，必填，1～4000字 | 弹幕或主动话题请求 |
| user_id | string，可选 | 稳定观众ID；昵称、IP不作为身份 |
| nickname | string，可选 | 称呼，允许中文与emoji；人物台词不输出emoji |
| room_id | string，可选 | 直播间范围；缺失为default |
| message_id | string，可选 | 同一客户端与房间中的幂等键 |
| trigger | string，可选 | chat或idle，默认chat |
| stream | boolean，可选 | 默认false；true才返回SSE |

所有ID按字符串传输，避免大整数精度丢失。未提供 `user_id` 时正常回复，但不认作某位熟客，也不建立个人记忆。额外兼容 `platform`（默认douyin）、`session_id` 和 `origin=test`；普通PC请求不需要这些字段。

响应示例：

```json
{
  "request_id": "Linux生成的本轮UUID",
  "message_id": "本条弹幕ID",
  "text": "小明，你来啦。科三考得怎么样了？",
  "expression": "neutral",
  "should_reply": true,
  "segments": [{"index":0,"text":"小明，你来啦。科三考得怎么样了？","expression":"neutral"}],
  "persona_version": "V2",
  "timing": {"generation_ms":1234,"queue_ms":0,"context_ms":2,"first_sentence_ms":1100,"total_ms":1236}
}
```

`text` 是实际台词，不含内部思考。PC只读 `text` 也兼容。`request_id` 用于准确关联播放反馈，其他补充字段可忽略；`generation_ms` 是本次生成与可选审核的总耗时，不包括PC合成、播放。新增可选字段 `queue_ms`、`context_ms`、`first_sentence_ms`、`total_ms` 分别表示服务端排队、上下文准备、开始生成至完整首句、服务端总耗时，旧客户端可忽略。

不发言时返回 `{"should_reply":false,"request_id":"本轮UUID"}`。格式错误返回400，凭据缺失/错误返回401，普通接入访问后台返回403，生成失败返回503；服务不自动重试生成。同一 `message_id` 与相同输入会复用原结果，取消、失败和重启中断的任务不会重新生成。

## 二、空闲时主动聊天

```json
{
  "message":"请结合当前直播状态决定是否主动说一句话；无需发言时返回should_reply=false。",
  "room_id":"直播间ID",
  "trigger":"idle",
  "stream":false
}
```

PC检测空闲，Linux决定是否有话想说。idle不创建观众，不写入个人记忆。默认服务端最小间隔60秒，可由管理员配置；重复触发、暂停中或微信正在处理前台任务时可直接返回不发言，不调用模型。

Linux没有定时轮询模型。PC的空闲功能默认关闭，需要在「弹幕互动」页启用HTTP回复、自动调度和空闲发言。新弹幕取消尚未完成的idle请求，连接断开时Linux也会取消生成。已实际播放完成的主动话题进入公开上下文，便于接续并减少重复。

## 三、播放反馈

```json
{
  "schema_version":1,
  "type":"playback_status",
  "request_id":"原响应中的Linux本轮UUID",
  "session_id":"Windows运行会话ID",
  "event_id":"douyin:房间ID:弹幕ID",
  "message_id":"本条弹幕ID",
  "user_id":"观众ID",
  "room_id":"直播间ID",
  "trigger":"chat",
  "performance_id":"Windows台词编号",
  "state":"completed"
}
```

状态可为 `synthesizing / ready / playing / completed / interrupted / failed`。**只有completed表示已经完整说出口。** JSON模式不传句子序号，一次反馈对应整段；未来逐句播放时可加 `index`。

优先使用返回的 `request_id` 关联。旧客户端可用 `message_id + room_id` 关联普通弹幕。idle没有弹幕ID，必须回传响应中的 `request_id`；PC本地生成的event_id和performance_id没有提前交给Linux，不能单独用于关联。未匹配的回执返回 `{"ok":true,"matched":false}`，不猜测最近一轮。

成功回执：`{"ok":true,"matched":true,"request_id":"UUID"}`。没有反馈的候选保留为未确认，人物不能声称自己已说过。反馈失败不触发重播。

## 四、共享人格、观众记忆与后台权限

- 每轮读取当前生效的同一份人格文件；当前为V2，后续修改会在下一轮生效，不在直播项目复制另一份人格。
- 观众记忆按接入客户端、平台、稳定user_id和房间隔离。昵称改动仍能接续；同名的不同ID不会认作同一人。没有跨平台自动绑定。
- 带来源的最近交流与个人事实参与生成。事实采用现有SQLite记忆存储，按当前问题本地检索，提供少量相关项与最近项；首版不增加embedding调用或常驻向量服务。
- 事实提取附带在同一次生成的内部记录中，只有原话确实出现在本轮消息中才入库。更正与遗忘沿用事实版本和遗忘标记，不把模型猜测写成事实。
- 直播固定为杂货店当班，不读取生活心跳、活动、轮休日程、天气或数值缓存。只共用人物性格与固定背景；直播状态由本地框架管理。直播记忆不写回微信私人关系库。
- `origin=test`、测试房间和 `test-user` 不写正式观众记忆，测试流量也不进入之后的公开上下文。

后台配置位于Linux私有 `~/.ruanruan-live/config.json`，凭据位于同目录 `credentials.json`。后台管理员令牌与PC令牌分开，管理员令牌不分发到Windows。普通请求中的system、model等字段不能改变后台配置。

管理员接口使用管理员Bearer令牌：

| 方法/路径 | 作用 |
|---|---|
| GET /v1/admin/config | 查看直播配置，不返回模型API密钥 |
| PUT /v1/admin/config | 更新policy、logic、generation、review等，下一轮生效 |
| GET /v1/admin/viewers/用户ID?room_id=房间ID | 查看管理员人物卡 |
| PUT /v1/admin/viewers/用户ID | 更新人物卡：room_id、preferredName、notes、instructions |
| DELETE /v1/admin/viewers/用户ID | 请求体包含room_id；遗忘个人事实并排除旧交流，清除人物卡 |

人物卡可选 `client_id`、`platform`，省略时使用首个接入与douyin。`instructions` 是管理员对这个人的相处规则，放入服务器提示词；`notes` 是后台备注，不冒充实际发生过的共同经历。遗忘后原始运维记录仍保存在私有归档中，不再作为该观众的聊天上下文。

## 五、速度与审查选择

直播独立设置生成模型、审查模型和回复逻辑，不改微信配置。当前部署沿用已配置供应方，GPT-6 Luna生成、推理关闭（reasoningEffort=none）、审查off、Fast关闭。普通弹幕优先一句15～45字，需要时补一句，总台词上限120字。修改审查模式为single/full后，默认审查目标是GPT-6 Sol medium；也可单独选择其他已配置模型。

| review.mode | 模型调用 | 行为 |
|---|---|---|
| off | 通常1次 | 生成+本地格式检查，优先速度 |
| single | 通常2次 | 独立事实核对，明确事实矛盾未解决则不播；缺记录和关系称呼不退稿 |
| full | 通常2次，需要修稿时4次 | 只为明确事实矛盾修稿与复审，保留生成的语气及关系态度 |

生成与审查各自支持 `transport=api`（Responses或Chat Completions）和 `transport=codex`（现有本地Codex运行时、临时会话、无执行工具）。`logic=live/chat/concise` 选择直播接话、普通聊天或更短回复。model、provider、wire、reasoningEffort等由后台指定，PC无需传入。

服务使用一条串行生成队列，不为每位观众建立常驻进程，连接复用；没有请求时不调用模型。后续若接入SSE，可在完整第一句产生后开始合成。**PC当前仍等待整段JSON，再合成语音；不声称已经实现端到端实时播报。** 真实模型与语音延迟留给用户实际验收，本轮验证使用离线模型替身。

## 六、可选SSE样例

仅在请求明确 `stream=true` 时使用。服务输出完整台词句，内部事实记录和推理不向PC转发。

```text
event: start
data: {"type":"start","request_id":"UUID","persona_version":"V2"}

event: status
data: {"type":"status","request_id":"UUID","status":"generating"}

event: sentence
data: {"type":"sentence","request_id":"UUID","index":0,"text":"小明，你来啦。","expression":"neutral"}

event: sentence
data: {"type":"sentence","request_id":"UUID","index":1,"text":"科三考得怎么样了？","expression":"neutral"}

event: done
data: {"type":"done","request_id":"UUID","text":"小明，你来啦。科三考得怎么样了？","should_reply":true}

```

quiet时没有sentence，done中 `should_reply=false`。失败时发送 `event:error`，data为 `{"type":"error","request_id":"UUID","error":"原因"}`，随后结束连接。用request_id+index去重，不按文本去重；已经播放的句子不因断线重播。独立审核开启时，sentence只在审核通过后发送。

## 七、部署与维护

Node.js要求沿用项目版本，先安装依赖并构建：

```sh
npm ci
npm run build:live
node scripts/live-api-setup.mjs --source /HOME/OF/DEPLOY_USER/.wechat-codex-desktop/app --host SERVER_PRIVATE_IP --port 8768 --client windows-live --client-token-file /PRIVATE/PATH/agent-token.local.txt
```

setup生成独立凭据，保留已有凭据和设置；终端不输出令牌。正式路径不同时，修改systemd模板中的项目、来源和数据路径。启用服务：

```sh
install -m 600 systemd/ruanruan-live-api.service ~/.config/systemd/user/ruanruan-live-api.service
systemctl --user daemon-reload
systemctl --user enable --now ruanruan-live-api.service
```

查看状态：`systemctl --user status ruanruan-live-api.service`。日志：`journalctl --user -u ruanruan-live-api.service`，默认只输出启动信息，不打印聊天与凭据。停止服务不会停止微信：`systemctl --user disable --now ruanruan-live-api.service`。

持久资料是 `~/.ruanruan-live/` 的配置、凭据、live.sqlite3与memory目录。备份SQLite应使用SQLite备份接口，或停止本服务后复制整个目录，避免遗漏WAL。服务异常由systemd恢复，重启后的未完成任务标为interrupted，不自动重播。

Windows重启直播工作台后加载启动脚本中的接入令牌，在「弹幕互动」页切换HTTP回复并保存；确认回复与实际播放反馈后，再按需要启用自动调度和空闲发言。

## 2026-11-11 直播状态与延迟调整

- 直播任务不读取心跳：杂货店当班为当前场景事实，轮休、睡眠、模拟活动及缓存天气不进入直播提示词。性格设定仍读取当前生效版本，不复制第二份人物。
- 默认生成切换为 `gpt-6-luna`、`reasoningEffort=low`；审查继续关闭，每轮通常一次模型调用。
- 本地最小调度间隔改为1秒，同观众10秒冷却保持原设置。当前弹幕语音已收到 playing 回执后，可提前生成一条下一回复；仍由同一演出队列等待上一条 completed 后依次播放。插件互动、手动台词及尚未开始播放的语音期间不预取；空闲话题也不预取。
- 弹幕面板显示排队、回复请求、语音合成和收到至开口耗时。回复请求耗时包含网络与服务端排队；鼠标悬停可查看服务端细项。
- JSON、SSE、播放回执及原有主要API保持兼容；当前PC仍按整段JSON合成音频。

本地代码生效需停止直播画面后运行 `Z:\直播\重启本地框架.cmd`，重新打开弹幕互动页。服务器端调整部署后即生效，不要求重新开启生活心跳。

### 后续调整：关闭直播推理（2026-11-11）

当前部署的直播生成已从 `low` 改为 `none`，模型保持 `gpt-6-luna`。配置按请求读取，无需重启服务器或本地框架。两次真实JSON接口测试分别为5.71秒、1.75秒（含HTTP、不含语音合成），均正常回复；样本显示延迟仍有波动，不能保证关闭推理后每条都更快。直播继续不读取心跳。未创建持久Codex测试会话，归档0。
