# V1.1.0 发布验证记录

日期：2026-11-17。验证对象是公开发布副本，不是在线数据库；本次仅同步源码与文档，没有部署新的线上业务逻辑。

## 检查结果

| 检查 | 结果 |
| --- | --- |
| TypeScript 编译 | 通过 |
| TypeScript 全量回归 | 629 项：621 通过，8 未通过 |
| 模型后端配置、人格版本切换、桌面激活脚本测试 | 14 项全部通过 |
| Python 部署、路径、安全、登录恢复、接管、窗口恢复、备份与心跳导出子集 | 80 项全部通过 |
| 全新数据目录初始化 | 通过；消息、事实、连续状态、直播记录为空，向量文档和向量数量均为 0 |
| 发布范围检查 | 排除运行数据库、WAL/SHM、凭据、账号资料和私有运行目录 |
| 人格检查 | V2 核心及 V1/V2 提示词正文与原源码一致；保留版本切换链接 |

这是一份有已知失败项的当前源码快照，不能据此声称全量回归通过或已经完成真实微信与直播验收。测试使用临时目录、合成数据、模型桩或本机模拟端点，没有调用真实聊天模型、发送微信测试消息或创建持久测试会话；归档数量为 0。

## 8 项未通过的回归

| 文件 | 用例与现象 | 后续核对方向 |
| --- | --- | --- |
| [companion-v4.test.ts](../tests/companion-v4.test.ts) | 原生线程续接用例期望每轮出现完整字段说明 | 核对增量上下文策略与测试断言 |
| 同上 | 照片后续问答用例期望重复出现完整素材说明 | 检查结构化素材依据是否仍完整，不能只删掉失败断言 |
| 同上 | 部分事实更正后，召回没有得到预期条目 | 检查旧式笔记、事实迁移、更正来源与召回路径 |
| [growth.test.ts](../tests/growth.test.ts) | 指定时间期望 work，实际为 leisure | 核对固定周排班与旧时间夹具 |
| 同上 | 期望后台推理档位 medium，实际为 low | 测试期望未同步当前后台配置 |
| [media-recognition.test.ts](../tests/media-recognition.test.ts) | 图片归属审稿用例返回 blocked | 核对审稿资料结构、模拟响应与断言 |
| [persona-v3.test.ts](../tests/persona-v3.test.ts) | 旧断言要求召回 ID 不超过 5 条 | 核对现行事实与笔记的分项预算和上下文总量 |
| [social-choice.test.ts](../tests/social-choice.test.ts) | quiet 用例期望 2 次模型调用，实际 1 次 | 测试仍按原先 quiet 也审稿的路径计数 |

以上失败保留在公开源码中，尚未全部核定为测试过时或业务缺陷。本次没有为了使发布检查变绿而改写这些断言；后续按具体来源处理。

## 复现方式

按部署文档在独立数据目录编译后，执行 Node 的单并发测试入口：

    node --test --test-concurrency=1 dist-desktop/tests/*.test.js
    node --test --test-concurrency=1 tests/backend-config.test.mjs tests/persona-version.test.mjs tests/desktop-activate.test.mjs

测试运行目录使用临时 WCB_DATA_DIR、WCB_DESKTOP_DATA 和 RUANRUAN_LIVE_DATA，取消 WCB_CODEX_RUNTIME_SOCKET。这些是程序模拟测试；不要全局强制 WCB_CODEX_EPHEMERAL 改变专门测试“正式会话应持久保存”的用例语义。

Python 子集为 tests/ 下的 desktop-bootstrap、desktop-paths、desktop-security、desktop-login-recovery、desktop-manual-control、desktop-manual-resume、desktop-window-recovery、character-backup、heartbeat-export 各 .test.py 文件。没有把未经执行的其他 Python 用例算作通过。

