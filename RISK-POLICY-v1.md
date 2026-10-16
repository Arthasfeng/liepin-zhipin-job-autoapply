# 风控策略 · 分平台修订版（v4 —— 修正"持续盯上"判定 + 指纹降级）

修订（用户 2026-10-12 三点纠正）：
1. 「持续盯上」的唯一标志是「验证码被输入→没过多久又被弹」的往复；信号条数 ≠ 被盯上次数。
2. 指纹暴露不是高优先级——平台是渐进式（能操作→按量/频次→验证码→锁号），不是"有指纹就秒拒"。
3. 引入外部参考（antibot-shield 渐进式模型 / crawlora-antibot / scraperecon / stealth 工具）。

---

## 核心纠正（本轮）

- **之前「10-07 单日 80 次验证码 = 持续盯上」是错的。** 数据证明：10-07 liepin 起了 10 轮、**0 轮收尾**（全被 stall 看门狗 7 分钟无进度 SIGKILL 杀掉、托盘再拉起）。那 80 条信号 = **同一个没被输入的验证码，被反复杀重启后重新探测**，不是 80 次被盯上。
- **信号条数 ≠ 被盯上次数**。「被盯上一次」= 从弹验证码到被输入。判定「验证码是否被输入过」靠 `applied>0`（投递成功 = 过了验证码）。
- **「持续盯上」的正确证据**：liepin 在 10-06/09/11/12 都有「成功投递(applied>0) + 验证码/锁号反复出现」=「通过→又被弹」。
- **指纹不是高优先级开关**：若指纹是秒拒开关，boss 也会被秒拒；实际 boss 一天 240 个几乎 L0，liepin 一天 12~20 个却天天被弹——是渐进式、按量/频次升级。

---

## 猎聘（Liepin）—— 风控看「行为频率」，渐进升级

### 真实证据（applied>0 = 验证码通过过）

| 日期 | 撞验证码/锁号的轮数 | 成功投递轮数(总投递) | 判定 |
|---|---|---|---|
| 10-05 | 2 轮 L2 | 0 | 一次过不去 |
| 10-06 | 8 轮 L2 | 1 轮(12) | **通过→又弹** |
| 10-07 | 10 start / **0 end** | 0 | **同一次验证码没输入 + 客户端被反复杀重启** |
| 10-09 | 7 轮 L2 | 3 轮(20) | **通过→又弹** |
| 10-11 | 4 轮 L4 | 1 轮(10) | 持续 |
| 10-12 | 7 轮 L4 | 1 轮(12) | 持续 |

### 结论
1. 猎聘没有固定数字上限，是**渐进式行为风控**：能操作 → 按操作量/频次累积 → 弹验证码 → 锁号。
2. liepin **确实被「持续盯上」**（通过→又被弹，跨多天），但证据是 applied>0 + 反复，不是信号条数。
3. 10-07 那种「一次过不去 + 客户端被 stall 看门狗反复杀重启」是**撞墙无意义的直接恶果**（无进度→被杀→再撞→再被杀）。本轮「撞墙即停」正好打断这个死循环。

---

## Boss直聘（Zhipin）—— 风控看「数量」，有明确日上限

- 平台明说每天 150；到上限冻结（boss 一天投 240 基本 L0，主约束就是这 150 沟通上限）。
- 应对：检测到「每日沟通上限」→ 当天停，次日激活（已实现）。

---

## 分原因总结（盯着「被冻结/被限制」的原因）

| 平台 | 原因判定 |
|---|---|
| zhipin 沟通上限冻结 | **明确数量上限**（平台明说 150，非撞墙、非异常） |
| liepin 验证码 + 锁号 | **渐进式行为风控**（操作量/频次/单位时间操作量累积升级），指纹是次要信号 |

指纹（`--disable-blink-features=AutomationControlled` 自曝横幅 / CDP 导致 navigator.webdriver=true）**降级为次要线索**：值得去掉，但不是核心。核心要反编译的是「单位时间操作量」的阈值。

---

## 外部参考（本轮引入）

| 项目 | 作用 |
|---|---|
| `vadimshiba/antibot-shield` | 服务端渐进式反爬中间件：score→delay→challenge→ban，阈值全是「单位时间量」（REQUESTS_PER_MINUTE/BURST_WINDOW）——**反编译的框架原型** |
| `Crawlora-org/crawlora-antibot` | 被动识别站点用哪家反爬/WAF + 难易度分层 |
| `DaKheera47/scraperecon` | 4 阶段探测：TLS 指纹 / JS 挑战 / 反爬厂商 / 限流阈值 |
| `ultrafunkamsterdam/undetected-chromedriver`、`berstend/puppeteer-extra-plugin-stealth` | 业界指纹隐藏工具（指纹可隐藏、只是多层之一） |
| `Yang-hua6/boss-` 等 Boss直聘逆向 | boss 真实反爬是 JS 签名 `__zp_stoken__`，非纯指纹 |

---

## 本次代码改动（上一轮已落地并提交 33c49c3）

| 改动 | 说明 |
|---|---|
| `risk/daystop.js` 去自设预算 | 只留「平台拦截 → 当天停投」唯一触发 |
| `index.js` 新增 `_stopForRisk` | 撞 L2/L3/L4 → 立即停本轮撞墙 + 告警 + 当天停投 |
| `index.js` 接线（Boss + 猎聘两个流） | 每页/每轮探针后检查拦截，命中即 `break` |
| `index.js` 保留窗口 | 撞风控也保留 Chrome 窗口 |
| `platforms/boss.js` 文案 | `已达120次` → `已达150次` |

---

## 下一步（按优先级）

| 优先级 | 动作 |
|---|---|
| 1 | **反编译「单位时间操作量」阈值**：liepin 从"正常"到"弹验证码"、从"验证码"到"锁号"各要多少操作量/多快频率。用 rounds 数据（scanned_per_min / applied_per_min / duration）对照 risk 等级曲线。 |
| 2 | 用 crawlora-antibot / scraperecon 摸清 liepin、boss 各用哪家反爬、难易度，决定"该换池子还是调频率" |
| 3 | 去掉 `--disable-blink-features=AutomationControlled` 自曝横幅 + 用 CDP 覆盖 navigator.webdriver（次要但确定收益） |
| 4 | 验证「撞墙即停」上线后，stall 看门狗杀重启的死循环是否消失（round_start/end 是否恢复成对） |

> 待办：rounds.jsonl 里 start/end 长期不成对（10-06 16/11、10-09 24/12、10-11 12/6）——大量轮次被 stall 看门狗杀掉、round_end 未落盘。这既是数据缺口，也是"撞墙导致无进度被杀"的现场证据。

---

## 本轮实证结论（10-13 凌晨，三项一起做）

### ① 反编译「单位时间操作量」阈值 → 数据起点在定性后，改采操作级数据
- boss 扫描 17~21 张/分、投 120 个/轮，几乎全程 L0；liepin 扫描 0~10 张/分却从第一轮（10-05）就弹 L2。
- **业务逻辑视角（用户纠正）**：平台不封账号/设备，风控是"行为验证"——怀疑不像真人就弹验证码，持续撞才升级锁定（截图里是**倒计时**，非永久封）。`euuid` 是"行为怀疑标签"（记忆），不是封禁标记。
- 所以 liepin 是**账号已被行为定性**（数据起点 10-05 时已定性，scan=0 也弹 = 记忆效应），**不能据此推翻"单位时间操作量阈值"假说**——缺的是"定性前"的操作频率数据。
- **已落地**：`recorder.js` 加操作级时间戳环形缓冲，弹信号时快照"信号前 1min/5min 操作密度 + 最近 20 操作间隔"，从下次被定性开始反编译阈值。

### ② 摸清反爬厂商（被动探测）
| 平台 | 反爬栈 |
|---|---|
| boss直聘 | 极验 **GeeTest** 滑块（body 含 `geetest`）+ 自研 JS 签名 `__zp_stoken__`；`server-info: boss-alb`（阿里云 SLB） |
| 猎聘 | **阿里云 WAF**（`acw_tc` cookie）+ **腾讯云验证码**（CSP 引用 `captcha.gtimg.com` / `captcha.myqcloud.com`） |

> 纠正：之前口误「liepin 是 GeeTest、boss 是签名」，实际相反——boss 用 GeeTest，liepin 用腾讯云验证码 + 阿里云 WAF。

### ③ 去指纹（代码已落地）
- 删除 `--disable-blink-features=AutomationControlled`（已失效且自曝横幅）。
- `connect()` 注入 CDP `Page.addScriptToEvaluateOnNewDocument` 覆盖 `navigator.webdriver`。
- 注：这只对**新账号/未被标记的会话**有用，救不了已标记的 liepin 账号。

### 由此得出的下一步（方向调整）
- **账号绑手机号不能换、设备封禁无意义 → 放弃"换账号/换设备"，恢复路径 = 人工解锁（输验证码证明是人）+ 之后降频、模拟真人节奏**。
- **一边人工解锁持续投递、一边用新采集的操作级数据反编译"像不像真人"阈值**（当前主任务）。
- boss 正常（L0，受 150 沟通上限约束）→ 维持，只做「上限即停」。
- 去指纹保留（对未来新账号/新会话有利）。

### 新增采集字段（反编译阈值的数据基础，recorder.js 2026-10-13）
- `risk_signal` 新增：`ops_60s`（信号前 1 分钟操作数）、`ops_300s`（前 5 分钟操作数）、`apply_300s`（前 5 分钟投递数）、`intervals_ms`（最近 20 个操作间隔，JSON 数组）。
- `risk_round_end` 新增：`total_ops`（本轮操作总数 = 卡片处理 + 翻页）。
- 节奏信号 = 间隔分布：机器人固定间隔 vs 真人随机间隔，是"像不像真人"的核心判据。

### 部署情况（2026-10-13 完成）
- **采集端**：`risk/cycle.js`（解锁周期累计投递 + 历史归档）、`index.js` 埋点（投递成功 `cycle.applied` / 被定性 `cycle.blocked`）、`recorder.js` signal 带 `cycle_applied` 字段。→ 已推 Mac Mini（`62eff50`）。
- **服务端**：`server.js` storeRiskEvent 白名单加 `ops_60s/ops_300s/apply_300s/intervals_ms/cycle_applied/cycle_started_at/total_ops`。→ 已 patch + 重启。
- **分析**：`analyze-risk.js`（每天跑，反编译解锁周期投递数/操作密度/速率对比，发现规律发企微）。
- **通知**：企微群机器人 webhook → NAS `~/.wecom-webhook`（已测返回 200）。
- **定时**：NAS `/etc/crontab` 每天 0 点跑 `analyze-risk.js`（注意：群晖 DSM 重建 crontab 可能覆盖，持久方案 = DSM 界面建任务计划）。
- **验证**：08:00 轮次「不撞墙」已生效（liepin scan=0/39，不再扫 263 张）；cycle/ops 字段待下一轮（需人工解锁后投递）开始积累。

---

## 闭环自学习 + 拟人化节奏（2026-10-16）

### 规律发现（首次有量化证据）
猎聘验证码触发 = **操作节奏的机器规律性**，不是投递数量：
- 触发点实测：ops_300s 26-55 次；操作间隔**中位 2602ms，80-85% 落在 ±400ms 内**（高度规律）。
- 根因：`defaults.js` `minCardGap=2000`（固定 2s）+ 处理时间 ≈ 2.6s/操作 → 机器节奏。
- 平台差异：**猎聘=节奏触发**（与投递量无关，投 0/2/7 都触发）；**Boss=数量触发**（cycle_applied=120 才拦）。

### 改动 1：拟人化节奏（客户端）
- `config/defaults.js` `antiFraud` 新增 `maxCardGap/longPauseChance/longPauseMin/longPauseMax`。
- `index.js` 新增 `cardGap(af)`：随机 min~max + 小概率长停顿；两处 `sleep(af.minCardGap)` → `sleep(cardGap(af))`。

### 改动 2：闭环自学习（服务端下发实验 → 客户端拉取 → 上报打标签 → 每晚分析 → 部署新测试点）
- **服务端**：`GET /api/experiment`（无需认证下发）+ `storeRiskEvent` 白名单加 `experiment_id`；`data/experiment.json` 存当前实验。
- **客户端**：`risk/experiment.js`（启动拉取 + 缓存 + `applyTo` 覆盖 antiFraud，失败回退默认）；`recorder.js` emit 带 `experiment_id`。
- **分析/自动实验**：`analyze-risk.js` 增强 —— 按 `experiment_id` 分组算触发率；节奏档位 T1(快)~T5(慢)，≥3 轮判定：触发率≥50% 升档 / ≤20% 降档 / 否则维持 → 写 experiment.json（带 prev/reason）。
- **闭环**：服务端每晚 0 点 → 部署次日「测试点」→ 客户端次日拉取生效 → 数据回流 → 再分析。

### 部署（2026-10-16）
- NAS：`server.js`（就地 patch）+ `analyze-risk.js` + `data/experiment.json`（T1 基线），重启（新 PID 8415）。
- Mac Mini：`index.js` / `config/defaults.js` / `risk/experiment.js` / `risk/recorder.js`。
- 首次实验 `exp-T1-2026-10-16`（gap 2000-7000ms，长停顿 12%）。
