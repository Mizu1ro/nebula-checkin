# 数据星云签到系统 V1.0.0

> 归档版本 **V1.0.0**（2026-12-14）｜ 对应归档目录 `归档/V1.0.0/` ｜ 代码版本锚点：`app/src/config.js` → `APP_VERSION='V1.0.0'`、`app/package.json` → `"version":"1.0.0"` ｜ 校验：`curl http://localhost:3000/api/version`

依据系统设计文档 `系统设计/设计文档.md` v0.02 实现，视觉与交互对齐 `ui设计/`（大屏启动页 + 手机端三步操作效果图）。单机版：Node.js + SQLite + 后端 SVG 生成纪念卡 + WebSocket 大屏联动。运维操作见 `系统设计/维护文档.md`。

## 一、启动

```bash
cd app
npm install                          # 首次
npm start                            # 启动
```

启动后：
- 大屏：`http://localhost:3000/screen`（或根路径 `/`）
- 手机签到：`http://localhost:3000/m`
- 健康检查：`http://localhost:3000/api/health`

> **二维码是真实可扫的**（由后端 `/api/qrcode` 动态生成，指向签到页 `/m`），**默认自动取本机内网 IP，不会是 localhost / 127.0.0.1**：
> - **默认（推荐）**：直接 `npm start`，服务启动时会自动探测本机内网 IPv4（排除虚拟网卡/回环/APIPA），打印在启动日志的「本机内网IP / 二维码指向」两行。二维码即指向该内网 IP，如 `http://172.22.32.208:3000/m`，手机同网段扫码即可签到。
> - **核对地址**：访问 `GET /api/qrcode/target` 可查看二维码实际指向及来源（`LAN_IP` 或 `PUBLIC_BASE_URL`）。
> - **手动覆盖**：若自动选错网卡（多网卡机器），设 `PUBLIC_BASE_URL=http://<内网IP>:3000` 强制指定：
>   ```bash
>   PUBLIC_BASE_URL=http://192.168.1.10:3000 npm start     # Linux/macOS
>   ```
>   Windows PowerShell：
>   ```powershell
>   $env:PUBLIC_BASE_URL="http://192.168.1.10:3000"; npm start
>   ```
> - 探测不到内网 IP 时才回退到请求 Host（此时才可能是 localhost）。

## 二、技术栈与依赖

| 项 | 选型 | 说明 |
|---|---|---|
| 运行时 | Node.js 18+（实测 v22） | 使用内置 `node:sqlite`，需加 `--experimental-sqlite` 启动参数（已在 npm start 中配置） |
| Web | express | 静态托管 + API |
| 实时 | ws | 大屏 WebSocket 推送 |
| 图片 | @resvg/resvg-js | SVG → PNG，毫秒级 |
| 二维码 | qrcode | 后端动态生成真实可扫二维码，指向 `/m` |
| 数据库 | SQLite 单文件 | `data/checkin.db`，零外部服务 |
| **字体** | **思源黑体 Noto Sans SC VF** | `fonts/NotoSansSC-VF.ttf`，SIL OFL 1.1 免费商用，随项目打包 |

## 三、跨平台部署（CentOS / Ubuntu）

**字体已随项目打包**（`fonts/NotoSansSC-VF.ttf`），不依赖系统字体，因此：
- 无需在部署机安装中文字体；
- 不会产生微软雅黑等商业字体的版权问题；
- Windows / CentOS / Ubuntu 生成的纪念卡完全一致。

部署步骤：
1. 安装 Node.js 22（**≥ 22.5**，用到内置 `node:sqlite`；Node 18/20 会报 `Cannot find module 'node:sqlite'`）；
2. 拷贝整个 `app/` 目录到服务器（跨平台必须重新 `npm ci`，不要拷 `node_modules`）；
3. `cd app && npm ci --omit=dev && npm start`；
4. 防火墙放行 3000 端口（或改为 80/443）；
5. 手机与大屏同网段，扫码访问大屏二维码即可。

> 完整的 Windows / CentOS 部署步骤（Node 安装、systemd 与 Windows 服务常驻、防火墙、nginx 反代、验收与排错）见 `系统设计/部署文档.md`。
> 若需后台常驻，可用 `pm2 start src/server.js -- --no-warnings --experimental-sqlite`，或用 systemd 配置服务（单元文件见部署文档 §3.6）。

## 四、核心业务规则

- **姓名唯一**（`uk_name`）：重复签到返回首次记录 `duplicate=true`，不覆盖、不重生成图片、不推送大屏。
- **序号/编号**：按首次签到顺序递增，编号 `WD-<年>-<4位序号>`。
- **图片落库**：后端生成 PNG 存 `public/cards/<cardNo>.png`，回写路径与状态；生成失败自动重试 3 次，耗尽后记录失败日志并支持人工补生成（见第六节）；无分享功能，仅留存/保存。
- **大屏联动**：运行期走 WebSocket 主动推送（不轮询）；`latest/count/baseline` 仅用于首屏加载与断线重连拉基线。

## 五、API

| 方法 | 路径 | 说明 |
|---|---|---|
| POST | `/api/checkin` | 提交签到 `{name}`（现场只采集姓名，role/avatar 不接收） |
| GET | `/api/checkin/latest?n=4` | 最新签到（基线） |
| GET | `/api/checkin/count` | 签到人数（基线） |
| GET | `/api/screen/baseline` | 大屏初始化全部嘉宾 |
| GET | `/api/card/:cardNo/image` | 纪念卡图片（生成中 202 / 耗尽 410） |
| GET | `/api/admin/card/failures` | 人工：列出失败卡片与失败日志 |
| POST | `/api/admin/card/retry` | 人工：补生成指定卡 `{cardNo}` |
| GET | `/api/admin/status` | 运维核对：人数 / 卡片文件数 / 失败卡与日志条数 |
| POST | `/api/admin/reset` | 清空数据库 `{confirm:"CLEAR", cards?:true}` |
| POST | `/api/admin/cards/clear` | 清空电子纪念卡 `{confirm:"CLEAR"}` |
| WS | `/ws/screen` | 大屏实时推送（`new_guest` / `card_fixed` / `reset` / `cards_cleared`） |

## 五之二、清空数据库 / 电子纪念卡（重开一场）

现场需要重来一遍（彩排完正式开场、或换个活动名）时用，无需手动删库删文件。

```bash
# 0) 现状核对（人数 / 卡片文件数 / 失败卡与日志）
curl http://localhost:3000/api/admin/status

# 1) 清空数据库（同时清掉纪念卡图片与失败日志，最常用）
curl -X POST http://localhost:3000/api/admin/reset \
  -H "Content-Type: application/json" -d '{"confirm":"CLEAR","cards":true}'
# → { ok:true, removedGuests:42, removedCardFiles:42, count:0 }
# 序号归零：下一位签到重新从 WD-2026-0001 开始；已开的大屏会收到 WS reset 自动归零，无需刷新

# 2) 只清空电子纪念卡（保留签到记录，卡片按需重新生成）
curl -X POST http://localhost:3000/api/admin/cards/clear \
  -H "Content-Type: application/json" -d '{"confirm":"CLEAR"}'
# → { ok:true, resetRecords:42, removedCardFiles:42, count:42 }
```

要点：

| 项 | 说明 |
|---|---|
| 二次确认 | 必须带 `confirm:"CLEAR"`，否则 400（防误触发） |
| 建议加令牌 | 设置环境变量 `ADMIN_TOKEN=xxx` 启动后，请求还需带 `x-admin-token: xxx`；现场人多建议开启 |
| 大屏联动 | 清库后 WS 推送 `reset`，大屏计数/光点/榜单/纪念卡即时归零，不用按 F5 |
| 卡片再生 | 清卡片后记录仍在，嘉宾再次提交同名（或直接访问 `/api/card/<cardNo>/image`）会自动重新生成 |
| 不可恢复 | 两个接口均物理删除，**没有回收站**，清前用 `/api/admin/status` 确认一眼 |

## 六、纪念卡生成失败处理（方案A：自动重试 + 人工兜底）

纪念卡图片生成与签到主流程**解耦**：即使渲染失败，签到信息仍正常落库、嘉宾正常签到，绝不阻塞现场。失败后按以下机制处理：

| 环节 | 行为 |
|---|---|
| 自动重试 | 后端 worker 每 1.5s 扫描失败卡片，最多尝试 **3 次**（首次 + 2 次重试）；中途成功即自愈，前端自动轮询显示，嘉宾无感 |
| 重试耗尽 | 3 次仍失败 → 卡片置 `status=3`，明确返回 HTTP 410，手机端显示"稍后查看/联系工作人员"，不再无限"生成中" |
| 失败日志 | 耗尽后追加一条 JSON 到 **`data/card-failures.log`**（含卡号、姓名、尝试次数、错误原因、处理建议），供人工后续排查 |
| 人工补生成 | 修复根因（字体/磁盘/权限）后，调用人工接口立即补生成，成功后向大屏推送 `card_fixed` 刷新 |

**状态说明**：`card_image_status` — 0 未生成 / 1 成功 / 2 失败重试中 / 3 重试耗尽待人工。

**人工处理接口**：

```bash
# 1) 查看所有失败卡片 + 失败日志
curl http://localhost:3000/api/admin/card/failures
# 返回 { ok:true, cards:[...], log:[...] }

# 2) 补生成指定卡片（cardNo 来自失败日志）
curl -X POST http://localhost:3000/api/admin/card/retry \
  -H "Content-Type: application/json" -d '{"cardNo":"WD-2026-0001"}'
# 成功 { ok:true, imagePath:"/cards/WD-2026-0001.png" }；失败 { ok:false, error:"..." }（不返回 5xx）
```

> 现场若某嘉宾纪念卡一直"生成中"或显示"暂时无法生成"，用接口 1 查卡号，排除故障后用接口 2 补生成即可，无需重启服务。

## 七、测试

三套测试脚本均按真实 HTTP 请求验证（故障注入仅测试用，默认关闭，不污染生产逻辑）：

```bash
# 终端1：启动干净服务
npm start

# 终端2：端到端（正常 N1~N12 + 异常 E1~E9）→ 25/25
node test/e2e.test.js

# 压测（用户确认并发规模 20，需干净库）→ 9/9
node test/stress.test.js

# 失败重试链路（自拉起服务端口3001+独立数据目录，测完自清，无需先启动服务）→ 8/8
node test/retry.test.js
```

- `e2e.test.js`：需求确认的正常/异常用例；二维码用 cv2 实际解码校验指向内网 IP。
- `stress.test.js`：20 并发签到，测吞吐/P50/P95、编号连续唯一、WS 推送完整、内存稳定。
- `retry.test.js`：故障注入验证「签到落库→3次耗尽→写日志→人工补生成成功→worker 自动自愈」全链路。
- 故障注入钩子（默认关闭）：`CARD_FAIL_NAMES="姓名"` 令指定姓名始终失败；`CARD_FAIL_FIRST_N=2` 令前 2 次失败后自动成功。

**实测结果（2026-12-14，20 并发）**：端到端 25/25、压测 9/9、重试链路 8/8 全通过。压测 P50≈4.7s、P95≈8.6s（20 人同一瞬间签到的最严苛场景；因同步 resvg 渲染在单进程串行，属预期，现场零散签到远低于此），内存 RSS 63→107MB 无泄漏。

## 八、目录结构

```
app/
├── fonts/NotoSansSC-VF.ttf    # 思源黑体（免费商用，随项目打包）
├── public/
│   ├── screen.html            # 大屏展示端（星云鼎 + 纪念卡 + 榜单）
│   ├── mobile.html            # 手机签到 H5（填名 → 汇入 → 纪念卡）
│   ├── logo.png               # 原始 Logo（鼎形来源）
│   ├── ding.png               # 金色鼎形（由 Logo 抠出 alpha + 金色渐变）
│   ├── ding-mask.png          # 鼎形遮罩（大屏粒子采样用，与大屏/手机/纪念卡同源）
│   └── cards/                 # 纪念卡 PNG（运行时生成）
├── src/
│   ├── server.js              # 服务入口：路由 + WS
│   ├── config.js              # 活动常量 + 路径 + 字体配置
│   ├── db.js                  # SQLite 数据层
│   ├── service.js             # 签到服务：幂等/事务/广播
│   └── card.js                # SVG 模板 + resvg 生成 PNG
├── data/
│   ├── checkin.db             # SQLite 数据库（运行时生成）
│   └── card-failures.log      # 纪念卡失败日志（重试耗尽后追加）
├── test/
│   ├── e2e.test.js            # 端到端测试（正常+异常）
│   ├── stress.test.js         # 20 并发压测
│   └── retry.test.js          # 失败重试链路测试
└── package.json
```
