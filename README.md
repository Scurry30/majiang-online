# majiang-online

四人麻将联机对战服务。**规则无关**：服务端不认识「赖子」「花牌」这些概念，具体玩法由注册表里的引擎提供。

当前已接入：路桥麻将（`majiang-taizhou`）、温岭麻将（`majiang-wenling`）。

## 它替谁干活

引擎原本是「1 个真人 + 3 个 AI」的单机结构，四个座位都在本地跑。联机版把引擎搬到服务端：

- 引擎只在服务端运行，**客户端不打包任何规则代码**，按 F12 拿不到全场手牌；
- 每个座位收到的是一份裁剪过的视图，别人的手牌只给张数；
- 客户端的每次点击变成一条 `answer`，服务端用它推动引擎继续走。

## 能做什么

- 建房 / 房号加入 / 链接邀请，四人开局，多余的人自动观战（手牌全盲）；
- 规则、局数、超时档位是房间属性，房主定；超时到点 AI 代打并留痕（牌河「自」角标）；
- 进度环、3 秒预告、首巡加时：让人知道「别人在等什么、自己还剩多久」；
- 每局牌谱落库，房间内看战绩，点开任一局可逐帧回放（只回放你自己的视角）；
- 恢复码认领身份，换设备战绩跟过来。

## 目录
| 文件 | 职责 |
|:--|:--|
| `server.js` | 静态托管 + Socket.IO + uid↔socket 映射 + 多标签互踢 + 定时维护 |
| `lib/rulesets.js` | 规则注册表与视图裁剪——**联机层唯一的规则耦合点** |
| `lib/net-policy.js` | 把引擎的 policy 钩子翻成网络问答 |
| `lib/game-host.js` | 一局的生命周期：跑引擎、按座广播、带超时的 ask、托管兜底、牌谱导出 |
| `lib/room.js` | 房间状态机：座位、准备、多局循环、观战、房主转移、落库、战绩与回放 |
| `lib/identity.js` | 恢复码生成与校验、昵称规范化 |
| `lib/store.js` | `node:sqlite` 落库：身份、牌谱、房间内战绩 |

## 依赖引擎

服务端要能 `require('majiang-taizhou')` 或 `majiang-wenling`。两种方式：

1. 工作区里已有这两个包，`rulesets.js` 会先尝试包名，失败后回退到同级目录；
2. 单独 clone 时，把它们放在与 `majiang-online` 同级的目录下即可。

## 运行

```bash
npm install
npm start                 # 默认 3000 端口
npm start -- --port 8080  # 指定端口
```

本机想自己试四个人，开四个标签并分别指定身份（同一浏览器共用 localStorage，否则会互相踢）：

```
http://localhost:3000/?uid=a
http://localhost:3000/?uid=b
http://localhost:3000/?uid=c
http://localhost:3000/?uid=d
```

真实玩法是同一个 WiFi 下，其他人扫房主发的链接。

静态页面来自 `Majiang/dist`（构建一次即可），默认路径 `../Majiang/dist`，可用 `--dist` 指定。

## 测试

```bash
npm run test:unit   # 身份 / 超时 / 房间，纯逻辑，不起服务
npm run test:net    # socket 集成 + 恢复码防护 + jsdom 真点真渲染
npm run test:all    # 以上 + 30 局模拟
```

| 套件 | 覆盖 |
|:--|:--|
| `dev/identity-check.js` | 恢复码、认领、重名、房间页取码 |
| `dev/timeout-check.js` | 时限可配、超时兜底、不限时档与脱困 |
| `dev/room-check.js` | 入座、观战、四局循环、中途离开转托管、落库回放 |
| `dev/history-check.js` | 首巡加时、进度广播、战绩聚合、回放逐帧裁剪、越权拒绝 |
| `dev/server-check.js` | 真 socket 建房加入、座位视图零手牌泄露、多标签互踢 |
| `dev/claim-check.js` | 房间内认领被拒、连错 5 次锁定、重连不能绕过 |
| `dev/client-check.js` | jsdom 四窗口完整打完一局、战绩页、回放逐帧、进度环与自动角标 |
| `dev/simulate.js` | N 局内存模拟，统计和牌/流局与结算守恒 |

跑 sqlite 相关脚本建议加 `--disable-warning=ExperimentalWarning`，否则每进程会打一行实验性 API 警告；`npm test` 里已经带上。

## 设计文档

- `../Majiang/docs/online-design.md` — 架构、协议、裁剪、超时、分期
- `../Majiang/docs/interaction-spec.md` — 逐元素交互规范

## 已知限制

- 对局状态活在内存里，进程重启即丢（`ask()` 的 Promise 无法序列化）；
- 恢复码当前以明文列存储，供房间页常驻显示；**上公网前必须改回只存哈希、只显示一次**（见 `online-design.md` §11.1）；
- 局域网 + 不注册 = 知道房号就能进，不是防陌生人的系统。
