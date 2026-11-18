# 阮阮架构与消息流程

**简体中文** | [English](ARCHITECTURE.en.md)

阮阮是运行在 Linux 官方个人微信客户端上的人物聊天系统：只读本地消息数据库收件，经独立审查后通过客户端 GUI 发消息。人物会话、身份、关系、记忆、生活状态和发送凭据保存在本机。部署步骤见 [DEPLOYMENT.md](DEPLOYMENT.md)，运行入口见 [desktop/README.md](../desktop/README.md)。

## 对话主流程

**紫色节点为远程模型请求，蓝色节点为本地程序。** 远程请求按配置选择供应方 API 或 Codex；本地 Codex app-server 负责人物工具编排，不表示模型在本地运行。普通 `@`、邮箱和表情不等于微信原生提及。

```mermaid
flowchart TD
    IN["官方微信接收消息"] --> READ["只读增量读库：身份、来源 ID、持久游标"]
    READ --> GATE{"私聊 / 群参与条件"}
    GATE -->|"当前参与"| BATCH["普通活跃群按 15 秒合并；直接互动沿用 2 秒静默合并"]
    GATE -->|"暂不参与"| ROOM["保存群公开背景；有新消息时定期待机检查"]
    ROOM -.-> GATE
    BATCH --> DIRECT{"本地确认的私聊 / 原生提及 / 引用？"}
    DIRECT -->|"是：省略 M0"| CONTEXT
    DIRECT -->|"否"| M0["远程 M0：5.6 Luna API 接话判断，关闭思考"]
    M0 -->|"需要回复"| CONTEXT["本轮身份、上下文、记忆、生活与媒体资料"]
    M0 -->|"不回复"| QUIET
    M0 -->|"失败；不自动重试"| RETAIN
    CONTEXT --> M1["远程 M1：人物生成"]
    M1 --> SPEAK{"有待发送正文或动作？"}
    SPEAK -->|"否：quiet 本地核验"| QUIET
    SPEAK -->|"是"| FRESH{"同人是否有未纳入的新输入？"}
    FRESH -->|"有"| BATCH
    FRESH -->|"无"| SIMPLE{"双方均为简单寒暄，且无状态或动作更新？"}
    SIMPLE -->|"是：本地核验"| DECIDE
    SIMPLE -->|"否"| M2["远程 M2：专用 API 事实核对"]
    M2 --> REVIEW{"审查结果"}
    REVIEW -->|"需修稿"| M3["远程 M3：修稿"]
    M3 --> M2B["远程 M2：复审"]
    M2B --> CHECK{"通过？"}
    CHECK -->|"否"| RETAIN["保留失败任务，不交付候选"]
    CHECK -->|"是"| DECIDE
    REVIEW -->|"通过"| DECIDE{"仍为当前批次且选择发言？"}
    REVIEW -->|"调用失败"| RETAIN
    DECIDE -->|"否"| QUIET["保持安静或接续新输入"]
    DECIDE -->|"是"| OUT["持久出站队列与发送租约"]
    OUT --> UI["UI 互斥、安全检查、切会话、原生 @、粘贴与本地 OCR 核对"]
    UI --> SEND["通过客户端发送一次"]
    SEND --> RECEIPT{"新增外发记录：目标、正文/附件、原生 @、服务器 ID 匹配？"}
    RECEIPT -->|"是"| DONE["保存 sent 回执与实际交付记录"]
    RECEIPT -->|图片已核对目标且编辑区清空，回执未匹配| PEND["该图单独待核，后续消息继续"]
    RECEIPT -->|其他不确定交付| HOLD["暂停发送，等待核查"]

    classDef remote fill:#f3e8ff,stroke:#7e22ce,color:#3b0764,stroke-width:2px;
    classDef local fill:#eff6ff,stroke:#2563eb,color:#172554;
    classDef held fill:#fff7ed,stroke:#c2410c,color:#7c2d12;
    class M0,M1,M2,M3,M2B remote;
    class IN,READ,GATE,BATCH,DIRECT,ROOM,CONTEXT,SPEAK,FRESH,SIMPLE,REVIEW,CHECK,DECIDE,QUIET,OUT,UI,SEND,RECEIPT,DONE local;
    class RETAIN,HOLD held;
```

- **收件与身份：** 来源 ID 区分每次真实消息发生，不按正文或昵称去重。私聊按联系人隔离，群公开上下文按真实群 ID 保存，关系按人物身份关联。联系人路由同步启用多用户处理；管理员身份绑定不是收件白名单。
- **群参与与合并：** 原生提及、引用阮阮可立即触发。阮阮的群消息由服务器确认送达后进入 5 分钟群级活跃期，窗口内新参与者也能进入接话判断；已参与者继续发言或阮阮再次确认送达时续期，其他旁聊不自行延长窗口。没有后续则按时间回到待机，每 30 分钟检查新增记录。普通活跃群消息按 15 秒固定窗口合并，保留不同人的身份与引用；直接互动和私聊沿用同人 2 秒静默合并。发送回执直接记录已送达的自身群消息，读库的 context-only 标记不阻断激活；重复回执不重新激活过期对话。
- **接话判断 M0：** 当前真实入站消息在五分钟内，且属于私聊或宿主确认的原生提及/引用时，本地放行到 M1；首次互动也适用，不要求此前已经回复。普通文本里的 `@` 不触发此规则。社交暂停、重复告别及上游睡眠门槛仍先执行。其他批次配置 `participation` 后，由 `gpt-5.6-luna` 直接调用 Responses API，`reasoning.effort=none`、关闭 Fast。它只看有长度限制的本轮及最近对话、提及、引用和附件类型，不读取完整人格、长期记忆或使用工具。`should_reply=false` 本地结束；true 才启动 M1，M1 仍可基于完整人物语境选择 quiet。正常互动优先放行，不因缺少记录拒绝接话。接口失败保留任务，不自动重试或调用大模型兜底；API 用量与人物生成分开记录。模型支持关闭思考见 [OpenAI 模型说明](https://developers.openai.com/api/docs/models/gpt-5.6-luna)。
- **审查：** M1决定情绪、关系态度、语气和是否接话；M2核对明确事实矛盾、内部记录来源与拟执行动作。正文退稿必须附候选原句、矛盾事实及可定位的本轮出处；缺记录和普通记忆偏差直接放行，历史不作为每句话的举证门槛。内部数据校正无效时丢弃校正，保留已通过的正文；真实目标和动作核验继续执行。双方均为简短问候、致谢或简单回应，且没有记忆、状态、关系变化、媒体或动作时，本地校验后省略 M2；事实问题后的一句“好”不属于此范围。其他发言仍调用 M2。API 接入的 M2/复审直接请求配置的 Responses 端点，不创建 Codex 线程；保留相同事实、图片和用量记录，Fast 映射为 `priority`。Codex 订阅接入保留临时运行器。确有事实矛盾或本地格式问题时才增加原运行器上的 M3 与复审。生成后及初审后检查同人新输入，过时草稿不继续交付。
- **召回证据：** 预取与生成中临时查询的旧事都保留来源；私聊工具返回的同一批片段随结果传给审稿、修稿和复审。预算按完整来源片段裁剪，不截断 JSON；工具召回单次上限 9,000 字符，整轮证据上限 18,000 字符，重复结果复用。遗忘会清除本轮已收集的旧证据。仅发生召回时增加审稿资料，不新增独立模型调用。
- **具体冲突：** 余气按人物、会话范围和事项分别保存、衰减；旧单项记录兼容读取，不自动并入新事项。持续纠缠需关联本会话已发送的拒绝原话，程序核对来源、先后及明确提及对象，M2 核对是否同一事项。无依据的重度标签及其暂停不落账，修复只作用于关联事项；跨会话只保留不含私人细节的背景余气。
- **交付：** 只有已审查内容进入发送器。原生 `@` 绑定实际成员 ID；特殊符号或截断昵称必须结合真实成员表与输入框核验。图片、视频先确认，再发随图正文或提及。回执表示服务器确认，不表示对方已读。

## 条件分支与后台任务

以下支线仅在触发条件成立时运行，不能按“每轮固定调用”计算费用。

```mermaid
flowchart LR
    INPUT["本轮资料"] -.-> VOICE["语音：优先微信已有转写；否则本地解码音频"]
    VOICE -.-> ASR["远程：可选 ASR"]
    INPUT -.-> MEMORY["本地事实、近期记录与词法检索"]
    MEMORY -.-> EMB["远程：按需查询 embedding"]
    INPUT -.-> IMAGE["本地图片解码与素材匹配"]
    IMAGE -.-> VISION["远程：图片随 M1 / M2 输入"]
    PLAN["选中并审查通过的生图计划；前台已送达"] -.-> GEN["远程：异步生图 API"]
    GEN --> ASSET["本地校验、保存；合适时走常规发送与回执"]
    HISTORY["新增已收发记录且空闲"] -.-> CONSOL["远程：记忆整理"]
    CONSOL --> FACT["本地带来源记忆"]
    FACT -.-> INDEX["远程：后台 embedding 索引"]
    TICK["本地心跳、周排班与状态结算"] -.-> LIFE["远程：满足时机与额度的生活决策"]
    WEATHER["气象 API：所在地天气，每 15 分钟，无模型"] --> TICK
    FAULT["合格的 GUI 故障"] -.-> REC["远程：可选视觉恢复"]
    REC --> HOST["宿主校验动作、身份、租约与回执"]
    FAULT -.-> REPAIR["远程：可选隔离自动修复"]
    REPAIR --> VALIDATE["离线验证；空闲时受控部署"]
    ALERT["安全或运行故障"] --> NOTICE["本地持久记录；可选外部通知适配器"]

    classDef remote fill:#f3e8ff,stroke:#7e22ce,color:#3b0764,stroke-width:2px;
    classDef local fill:#eff6ff,stroke:#2563eb,color:#172554;
    classDef service fill:#ecfdf5,stroke:#059669,color:#064e3b;
    class ASR,EMB,VISION,GEN,CONSOL,INDEX,LIFE,REC,REPAIR remote;
    class INPUT,VOICE,MEMORY,IMAGE,PLAN,ASSET,HISTORY,FACT,TICK,FAULT,HOST,VALIDATE,ALERT,NOTICE local;
    class WEATHER service;
```

| 阶段 | 触发与当前边界 |
| --- | --- |
| 接话判断 M0 | 明确互动省略；其余本地筛选与合并后的批次直接 Responses API，最多一次请求、15 秒超时、最多 128 输出 Token、无工具。未配置 `participation` 时沿用直接生成。 |
| 人物生成 M1 | 需要处理的成熟批次；模型按角色配置。接话判断、检索、生成、审稿与已有的补试共用 90 秒整轮预算，超时取消并保留消息，不自动重跑、不发送迟到结果；界面发送另计。人物任务进程 120 秒时开始终止，最多再给 10 秒退出；连接断开也会取消该任务已启动的模型轮次。管理员工作任务不受此聊天预算限制。 |
| 审稿 M2 / 修稿 M3 | M2/复审在 API 接入下使用独立 HTTP 请求，M3 保留临时运行器，均无执行工具；简单寒暄可本地通过，一次修稿后复审。每次请求预算 25 秒，整条审查流程最多一次暂时性失败补试，补试 15 秒。 |
| 语音 ASR | 已有微信转写优先；否则真实音频本地解码后调用已配置 ASR。按来源、内容及模型缓存；默认请求超时 45 秒。转写仍是可能有误的资料，重要金额、姓名、否定不清时需确认。 |
| 图片理解 | 文件解码、素材匹配在本地；需要语义理解时随生成或审查请求附图，不固定增加独立视觉调用。 |
| 本地素材与生图 | 优先查询已配置素材库。生图计划须被人物选中并经审查，前台回复实际送达后才入后台队列；输出校验后走常规投递。当前没有额外的生成结果 M2 看图复审。 |
| 记忆与 embedding | 事实/近期记录/词法检索不调用模型。需要旧资料且配置、索引可用时才查询 embedding；查询缓存 24 小时，请求超时默认 1 秒、可配置为 200–3000 毫秒，失败回退本地检索。空闲 45 秒且有新记录才考虑记忆整理，两次尝试至少间隔 5 分钟。 |
| 生活心跳 | 清醒时每 15 分钟本地检查，睡眠时每 2 小时判断有没有记得梦境，默认夜间休息窗口为 23:00–08:00；真实已发送对话可短暂唤醒，上午边界恢复日间节奏。生活判定使用 `gpt-6-luna / low / default`；白天模型决策仍至少间隔 45 分钟、最多 24 次，无可执行行动时本地等待。已发送聊天中属于阮阮自己的未来打算可成为时段候选，与普通行动一起评分，乘以固定于本轮的 0.85–1.15 随机系数后选最高项，再核对时间、体力、地点、天气和预算；执行完成才记成经历。梦境单独标明，不成为现实经历或关系事实。睡眠时暂停群聊读取、群级判断和聊天后台整理；私聊同一人 5 分钟内 3 条不同来源消息才合并触发，醒来后跳过夜间群积压。排班及状态结算仍是本地逻辑，心跳日志只展示管理员的关系数值。 |
| 所在地天气 | 原生活心跳服务清醒时每 15 分钟、睡眠时随两小时心跳按需请求 [Open-Meteo](https://open-meteo.com/en/docs)，默认杭州城市参考点，可配置迁居后的城市与坐标。提供气温、体感、降水、风及后续六个小时预报；这是气象模式资料，不是室内实测。聊天只读取共享磁盘缓存，不联网等待；更新失败标为旧资料，超过 90 分钟未知。强雨雪、雷雨、强阵风或极端体感暂停可选户外闲逛，不重排工作。天气不自动增减心情。 |
| 视觉恢复 | 配置启用且故障类型允许时，使用 `gpt-6.1-sol / high / default`，每次交付或恢复最多 4 次、每次 120 秒。模型只给判断与受限坐标；宿主仍核对身份、正文和租约，点击发送后只查回执。 |
| 隔离自动修复 | 配置启用且存在明确故障时，独立临时 Codex 会话在隔离副本修复，默认 `gpt-6.1-sol / high / default`，模型任务限时 15 分钟。相同故障失败、未改动或取消后，相关代码和关键诊断条件不变就不再启动模型；代码改变或补齐有效诊断资料后才可重试，仍至少间隔 5 分钟。聊天内容、截图像素变化和时间流逝不算新条件，空错误不入队。候选须通过验证、基线核对和空闲部署检查；并非所有故障都能自动修复。 |
| OCR / 恢复 / 备份 / 通知投递 | RapidOCR + ONNX Runtime、本地进程监督、退避、游标恢复、回执核对和 SQLite 快照不调用远程模型。进入人物生成后的一次短期请求，可将已过期的完整界面检查与生成并行；请求合并，待发回复优先，30 秒内检查复用，人工接管时不执行。发送时仍核对目标及按钮，过期或异常仍完整检查。外部通知适配器是否可达由单独投递结果确认。 |

角色示例配置位于 [character-models.example.json](../character-models.example.json)：

| 角色 | model | reasoningEffort | serviceTier |
| --- | --- | --- | --- |
| participation（接话判断，API） | `gpt-5.6-luna` | `none` | `default` |
| generation | `gpt-6-luna` | `none` | `fast` |
| review | `gpt-6-luna` | `none` | `fast` |
| repair（正文修稿） | `gpt-6-luna` | `none` | `fast` |

后台生活、记忆、ASR、embedding、生图和自动修代码使用各自配置；不应把所有远程请求归到同一凭据或账单。用量以实际供应方返回的 token、缓存 token 和原始 usage 为准，缺失用量标记未知，没有价格时不推算费用。

模拟生活账本按北京时间本地结算：月薪默认 6000 元，每月 15 日到账；房租、水电与储蓄月初结算。每天餐饮默认 45 元，在 08:00、13:00、20:00 分别扣 9、18、18 元；生活购买完成后按确认金额扣一次，意向不扣款。`character-life/metrics-config.json` 可配置金额及 `salaryDay`（1–28），`finance.nextSalaryDate` 给出下一次实际发薪日。预留开支包括该日前的日常费用、月初房租水电与自动储蓄以及应急金，预留本身不扣余额。工资沿用按月唯一的账本标识，调整发薪日不会重复发放已经入账的当月工资；历史记录保留。

发送器把搜索会话、展开原生 @ 候选及选中后回到输入框的连续动作分批执行，共用原有 UI 锁与发送租约。普通 @ 选择从 8 次桌面控制调用合并为 2 批；差分截图、候选成员唯一性、正文及服务器回执仍逐项核验。批内到期或某步失败立即停止，不重放整批。审稿只压缩输出格式说明，保留完整事实和独立审查。

后台仍一次只启动一个重任务；准入检查覆盖生成、待发送队列、界面发送和回执阶段，已运行的任务继续完成。旧任务按文件更新时间跳过，避免为了等资源反复读取历史状态。沿用现有内存与 Swap 配置，不增加常驻工作进程。心跳导出同时提供 Markdown 和 HTML；HTML 将每项数值、增减和原因放在同一格内，并为事件说明保留较宽空间。

## 运行边界

微信源目录只读挂载，读库容器不联网；OCR 独立运行，日常 GUI 识别没有远程 OCR API。发送使用官方可见客户端、共享 UI 锁和持久租约。网页交互接管持有同一锁，最后一个交互连接退出后释放；接管中已经在途的任务仍需查看状态，不能保证自动补发。

进程异常由 systemd 与本地退避恢复。游标、队列和回执用于避免漏读、重复交付及崩溃后盲目重发；这不保证每个中断点都能无人干预恢复。账号核验、掉线与不确定发送保持暂停，需人工核对现场。工程防重复不能量化或保证微信账号不受风控。

备份使用 SQLite backup API 生成各库一致快照并校验清单；它不是跨全部数据库同一事务。恢复演练只写新临时目录，不覆盖在线状态。人物提示词、凭据、真实聊天、素材与备份应按部署边界管理，不把私有运行数据提交到仓库。

## 代码入口

| 范围 | 入口 |
| --- | --- |
| 读库、媒体、GUI 与恢复 | [database_operator.py](../desktop/database_operator.py)、[rpc.py](../desktop/db-worker/rpc.py)、[transport_recovery.py](../desktop/transport_recovery.py) |
| 持久收发与群参与 | [store.ts](../src/desktop/store.ts)、[channel.ts](../src/desktop/channel.ts)、[room-context.ts](../src/desktop/room-context.ts) |
| 合并、生成与审查 | [message-queue.ts](../src/message-queue.ts)、[main.ts](../src/main.ts)、[character-review.ts](../src/character-review.ts)、[character-models.ts](../src/character-models.ts) |
| 记忆与媒体 | [memory.ts](../src/memory.ts)、[semantic-memory.ts](../src/semantic-memory.ts)、[asr.ts](../src/media/asr.ts)、[generated-images.ts](../src/generated-images.ts) |
| 后台与人工接管 | [consolidation.ts](../src/consolidation.ts)、[life-scheduler.ts](../src/life-scheduler.ts)、[manual_control.py](../desktop/manual_control.py)、[selkies_manual_control.py](../desktop/selkies_manual_control.py) |

## 数据库与版本范围

V1.2.0 沿用 SQLite、FTS5 和 sqlite-vec。前台按范围取候选并复核来源版本。后台更新事件版本、跨事件摘要和索引。[数据库结构](DATABASE.md) · [记忆生命周期](MEMORY-LIFECYCLE.md)
