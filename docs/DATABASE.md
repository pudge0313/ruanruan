# 数据库结构与空库部署

**简体中文** | [English](DATABASE.en.md)

V1.2.0 发布数据库的建表、迁移与初始化源码，不发布任何 SQLite/SQLCipher 数据文件，包括预先创建的空数据库文件。新部署使用自己的私有运行目录，由各模块首次使用时自动建表。这样，结构与源码版本一致，也不会带入开发实例的聊天或人物状态。

## 两类数据库

- **微信客户端源库：** 由官方客户端登录后自行创建。本项目仅按经确认的账号目录只读访问，不提供、不创建、不迁移微信账号库，也不分发数据库密钥。
- **阮阮应用库：** 保存本部署的身份、消息、记忆、生活和交付状态。结构在对应源码模块中维护，运行数据留在部署者本机。

默认应用目录为 $HOME/.wechat-codex-desktop/app，队列目录由 bridge.json 的 queueDirectory 指定。直播使用独立的 RUANRUAN_LIVE_DATA 目录。

## 结构与初始化入口

| 本机数据 | 用途 | 建表与初始化源码 |
| --- | --- | --- |
| bridge/channel.sqlite3 | 入站、出站、UI 租约、暂停、发送状态与媒体请求 | [desktop/store.ts](../src/desktop/store.ts) |
| bridge/rooms.sqlite3 | 群公开消息、参与状态和上下文 | [desktop/room-context.ts](../src/desktop/room-context.ts) |
| app/identities.sqlite3 | 真实平台身份及名称映射 | [identity.ts](../src/identity.ts) |
| app/conversations/*.sqlite3 | 各会话原始消息、来源和线程已读进度 | [conversation.ts](../src/conversation.ts) |
| 各记忆范围内的 memory-facts.sqlite3 | 原子事实、来源、有效时间、更正链和遗忘墓碑 | [memory-fact-store.ts](../src/memory-fact-store.ts)、[memory-context.ts](../src/memory-context.ts) |
| 各范围的 memory-events.sqlite3 | 带版本的事件、来源和跨事件摘要 | [memory-events.ts](../src/memory-events.ts) |
| 各范围的 consolidation-retries.sqlite3 | 整理失败条目的有限重试 | [consolidation-retry.ts](../src/consolidation-retry.ts) |
| 各范围的 continuity.sqlite3 / consolidation.sqlite3 | 短期连续状态、整理与回填进度 | [continuity.ts](../src/continuity.ts)、[consolidation.ts](../src/consolidation.ts) |
| 各范围的 semantic-*.sqlite3 | 文档、FTS5、编码配置、向量和查询缓存 | [semantic-memory.ts](../src/semantic-memory.ts) |
| app/character-life/life.sqlite3 | 活动、生活事件、计划、梦境和决策记录 | [character-life.ts](../src/character-life.ts) |
| app/character-life/metrics.sqlite3 | 心情、体力、财务及按人关系结算 | [character-metrics.ts](../src/character-metrics.ts) |
| app/proactive.sqlite3 | 主动联系配额、偏好、尝试与交付记录 | [proactive.ts](../src/proactive.ts) |
| 直播目录/live.sqlite3 | 观众对话、去重、请求与播放反馈 | [live/store.ts](../src/live/store.ts) |

路径由部署配置和真实身份决定，不应在安装包中预置生产 peer ID、群 ID 或假冒账号。向量表与编码配置绑定；不能通过复制一个空文件或只匹配维度来代替初始化。

## 全新安装

1. 按 [部署说明](DEPLOYMENT.md) 安装依赖、编译并创建私有数据目录。
2. 从示例生成配置，填写自己的绝对路径。bridge.enabled 保持 false，contacts 为空，不填入他人的账号信息。
3. 通过模块初始化建立本地表结构。部分表按首次实际使用延迟创建；未启用的功能没有对应文件属于正常情况。
4. 由本人登录官方微信并核对身份，执行 prepare 建立自己的绑定和收件水位，最后才启用收发。
5. 真实消息到来后才积累聊天、关系、事实和向量；没有素材或 Embedding 配置时可以先完成文字部署。

“空库”意味着没有导入任何已有运行记录。表结构版本、必要元数据，以及源码设定的角色初始生活数值可以在初始化时创建；这些不是开发者的真实聊天、账号资料或运行账本。后台 Embedding 从本部署的合法来源生成，不下载别人的向量库。

## 已有实例升级

先备份自己的运行目录，再更新源码、依赖和构建产物。保留会话、身份、群范围、收件水位、未确认交付和遗忘墓碑。不要用空库覆盖现有数据，不删除数据库来处理版本问题，也不要把首次激活当作普通重启。

升级以附表扩展旧事实，保留原始来源和遗忘标记。记忆强度随时间衰减，新证据可以强化。跨天改期与取消沿用同一事件，原事件变化时相关摘要失效。后续交流在空闲时整理成事件，升级无需重跑全部聊天。[记忆生命周期](MEMORY-LIFECYCLE.md)

## 发布范围

Git 中保留建表源码、配置示例、迁移代码和使用合成数据的测试；不提交数据库、WAL/SHM、私有配置、令牌、聊天/日志导出、运行备份和私有素材。首页的三张聊天截图仅用于展示，初始化不会读取这些图片。

忽略规则不能阻止强制添加文件；发布前仍应检查实际提交清单。运行数据应位于源码目录之外。

