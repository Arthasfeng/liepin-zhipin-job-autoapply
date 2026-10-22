# NetLog + 网络抓包工具 & 猎聘上报通道(风控反编译线索)

## 工具

### 1) Chrome NetLog（浏览器级，连空闲请求也记）
- 在 `engine/chrome.js` 启动参数里默认开启：`--log-net-log=logs/netlog/netlog-<profile>-<时间>.netlog --net-log-capture-mode=Default`
- 每次 Chrome 启动一个新文件，只保留最近 12 个。
- 开关：`AUTO_APPLY_NETLOG=0` 关闭；`AUTO_APPLY_NETLOG_MODE=IncludeSensitive` 抓 header(含 cookie，慎用)。
- **重要**：NetLog 是启动期参数，**运行中的 Chrome 无法后加**；且猎聘登录态是"会话级 cookie"，**重启 Chrome 会掉登录**（需重扫码）。所以挂 NetLog 要在"本来就要重登"时做。

### 2) tools/netlog_extract.js — 解析 .netlog 成请求时间线
```
node tools/netlog_extract.js <file.netlog> [--full] [--all]
```
- 输出：时间 | 状态码 | 方法 | URL | 重定向链(⇢)；自动标 ⛔ 命中 safe.liepin/captcha/intercept/passport/security；统计 liepin 域请求间隔(中位/最大/最小)。
- 兼容"正在写入、未闭合"的实时文件；正确映射 `constants.logEventTypes`(名->id) 与状态码(HTTP2 `:status` / `HTTP/1.1`)。

### 3) tools/net_capture.js — 独立 CDP 实时抓包(带请求体)
```
node tools/net_capture.js [port] [seconds] [可选:加载URL]
```
- 只读观察器(自开 websocket，不改页面、不碰生产引擎)；记录每请求 方法/URL/状态/type/mime/**POST 请求体** -> `logs/net/net-<port>-<ts>.jsonl`。
- 第 4 参传 URL 时会先 `Page.navigate` 再抓(便于针对性抓某页完整加载)。
- 空闲页面(无请求)会 0 字节，属正常；要在"有动作时"(登录/跑任务/翻页)抓才有数据。

## 猎聘实例上报通道(2026-10-22 用一次性无痕 Chrome 抓首页实测)

| 通道 | 作用 | 关键字段(反编译抓手) |
|---|---|---|
| `POST statistic.liepin.com/statisticPlatform/standardTLog.json` | **行为日志**(页面/点击事件) | `sessionId`(如 1792631533506.14)、`uuid`、`pageMd5`、`eventSeq`、`spm.page`、`spm.elem`、`url/refer`、`resolution`、`businessId` |
| `POST apmplus.volces.com/monitor_web/collect?did=&sid=` | 火山 APM 埋点 | `aid:460715`、`user_id`、`view_id`、`pid`、`network_type`(实测报 4g)、`sample_rate`、`ev_type:pageview/batch` |
| `POST api-c.liepin.com/api/com.liepin.searchfront4c.pc-search-job` | **搜索 API**(真实检索) | body: `mainSearchPcConditionForm{city,dq,currentPage,pageSize:40,key,...}` + `passThroughForm{scene,ckId,...}` |
| `POST api-c.liepin.com/api/com.liepin.searchfront4c.pc-search-job-cond-init` | 搜索条件初始化 | `selectedDqCode=410` |
| `POST api-wanda.liepin.com/api/com.liepin.cbp.baizhong.op.v2-show-4pc / v2-log-4pc` | 广告曝光/点击 | `opCode=lp_c_...` |
| `GET api-dok.liepin.com/api/com.liepin.bd.p.v4.get-all-dq` | 地区码表 | `part=part_1,country,province` |
| `GET concat.lietou-static.com/fe-lib-pc/v6/security/1.0.0/security.min.js` | **前端风控 SDK** | 逆向对象 |
| `POST api-c.liepin.com/api/com.liepin.pupa.get-pc-login-scan-config` | 登录扫码配置 | — |

### 反编译方向
- 实例指纹很可能由 `sessionId / uuid / pageMd5 / ckId / apmplus user_id+view_id` 的组合构成 → **重建全新 profile** 会换掉这些，可作"换池子"实验变量。
- 点击/浏览节奏经 `spm.elem` + `eventSeq` + apmplus `pageview` 上报 → 高频/规律点击会在这里留痕。
- 搜索走 `pc-search-job` POST(可观测到 `pageSize:40`、页码、ckId)，必要时机器人可直接复刻该 API(比 DOM 翻页更省"撞墙")。

## 待办
- 猎聘A(9222) 重启挂 NetLog 后已掉登录，需在 9222 窗口重新扫码登录。
- 建议：跑真实任务时并行 `node tools/net_capture.js 9224 600`，把"投递动作 + 被拦前几秒的上报"一起录下来，再和 netlog 时间线对照。
