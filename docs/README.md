# 文档索引

`docs/` 只放**面向使用者与贡献者**的文档；交接记录、实现计划、调试过程属于工作文档，放在 `Temp/`（不进仓库）。

| 文档 | 讲什么 | 什么时候读 |
|---|---|---|
| [聊天应用接入](chat-notifications.md) | 用 UI Automation 读微信 / 飞书会话列表：能读到什么、托盘态为什么读不到正文、两个开关的语义 | 改聊天通知、或排查"为什么没弹卡" |
| [日程与提醒](schedule-reminders.md) | 数据模型、重复规则、单次例外、`.ics` 映射与提醒语义 | 改日程/提醒逻辑之前 |
| [HTTP 回环桥接入](http-bridge.md) | 外部应用通过本地 HTTP 接口推送通知：服务发现（`bridge.json` / `bridge-token.txt`）、Token 持久化与重新生成、字段、UTF-8 的坑、安全限制 | 写脚本接通知、或排查"推不进来/中文变问号/Token 失效" |
| [图标与品牌](icons-and-branding.md) | logo 源文件、各尺寸导出清单、换图流程 | 换图标、打包前 |
| [发版前检查清单](release-checklist.md) | 安装包里为什么不带设置、怎么一键清本机测试数据、发版固定流程 | 每次发版前 |
| [展示图](screenshots.md) | 四态 × 深浅色的完整截图 | 写文档、发版说明 |
| [音乐页版式稿](music-layout.html) | 单文件可交互版式稿，可直接在浏览器里调数值 | 改音乐页版式 |
| [动态岛设计稿](superpowers/specs/2026-10-06-dynamic-island-design.md) | 最早的设计推演：状态机、尺寸、动效 | 想知道"为什么是这四个状态" |

回项目主页：[README](../README.md)
