# fit/ — 适配度评分模块（v2）

离线、确定性、不投递。当前阶段：**P0 画像 + P1 离线评分**。

## 文件

| 文件 | 作用 |
|---|---|
| `profile.json` | 结构化画像（唯一事实源）。技能别名表是评分的关键，新增技能时同时补别名 |
| `rules.js` | 硬门禁 + 五维加权评分，纯代码，无模型依赖 |
| `rank.js` | CLI：`node fit/rank.js [jobs.json] [--json]` |
| `test-rules.js` | 回归测试：`node fit/test-rules.js`（21 条断言） |
| `fixtures/jobs.sample.json` | 合成测试样本（非真实岗位） |
| `out/` | 生成的 shortlist（gitignore） |

## 评分结构

```
硬门禁（任一 FAIL 即出局，不评分）
  行业排除词 / 学历 / 年龄(FLAG) / 语言(FLAG)
  城市不再是硬门禁，改为偏好分档计分（异地不淘汰，但封顶"可以投递"）
  薪资是「期望」不是门槛：低于期望按差距阶梯扣分（最多 45），并禁止「强烈推荐」——一刀切封顶会让 90k 的好岗位和 20k 的垃圾同分
      ↓
技能 28%      must 清单逐条匹配技能别名表，按技能权重加权
经验 22%      年限比较 + 行业相关性加成
岗位族 15%    标题优先匹配目标族（描述提及不夺权）；职级下沉 ×0.55
职业方向 20%  目标职级命中 + 职级上升 + 成长关键词 − 消耗项
城市 10%      偏好分档：上海100 > 杭州95 > 苏州85 > 江浙沪其他70 > 全国其他50
环境 5%       公司阶段 + 团队规模
      ↓
阈值 75/60/45/30 → 强烈推荐 / 可以投递 / 需斟酌 / 大概率跳过 / 跳过
```

## 设计决策（含实测依据）

1. **不用 Laya/Jev 做评分**。实测（2026-10-28）：Laya multilingual 322M 对"整段 JD →
   五维评分"的任务零区分度——前端岗被判 same 0.86、career_fit 反而高于客服总监；
   换成"证据压成一句话"仍全部判 most/clear；换英文同样不行。结论：322M 模型做不了
   多事实集合推理，**事实层必须由代码算**。
2. **不调 LLM 打分**（现阶段）。规则分是 baseline，可复现、零成本。
   后续 LLM 只用于**灰区复核**（35–75 分区间）和生成文案，且只在 shadow 验证通过后接入。
3. **别名表决定效果**。中文岗位写法千变万化（客服/客诉/呼叫中心/服务运营），
   纯关键词会漏；`profile.skills[].aliases` 是刻意维护的映射层，比换模型有效得多。
4. **标题优先判定岗位族**。否则描述里一句"与服务团队协同"就能把运营岗误判成客服族
   （已由测试锁定）。

## JD 采集（P1.5）

投递途中顺道采集真实岗位，作为标注集的原料。链路**先本地后上报**，断网不丢：

```
页面/DOM ─┬─> fit/jd-extract.js  (文本 → 结构化: must/nice/薪资/城市)
          └─> fit/jd-store.js    (NDJSON 本地仓, 按 uid 去重)
                    │
                    ├─> jobboard-collector.recordJD()  → 走既有上报通道 (event_type=jd)
                    └─> fit/ingest.js --export         → fit/rank.js 直接评分
```

| 命令 | 作用 |
|---|---|
| `node fit/ingest.js --text jd.txt --platform liepin` | 单条 JD 文本入库（扩展/人工粘贴） |
| `node fit/ingest.js --file jobs.json` | 批量导入结构化岗位 |
| `node fit/ingest.js --stats` | 看本地仓概况（总数/平台/城市） |
| `node fit/ingest.js --export out.json` | 导出给评分器 |
| `npm run fit:test` | 跑全部测试（规则 30 条 + 采集 19 条） |

去重口径：`uid = platform|company|title|city`；内容变化（薪资/要求）算 revision，不新增记录。

## 影子模式（当前阶段）

默认**不设闸门**，只给每个扫到的岗位打分并记录，一周后按真实分布定阈值。

| 命令 | 作用 |
|---|---|
| `npm run fit:shadow` | 最近 7 天日报（分布 / 各档保留量 / 抓取质量 / 最高分） |
| `node fit/shadow-report.js --days 1` | 只看今天 |
| `node fit/shadow-report.js --all` | 全部历史 |

数据落在 `~/.yuanquan-v2/shadow/observations.ndjson`。每条记录含：分数、结论、各维度分、
门禁状态、命中与缺口、`must_count`（抓取质量）、以及 60/65/70/75 四档是否通过（事后不用重算）。

挂钩点：`index.js` 三处投递循环（Boss 主循环 / Boss 推荐流 / 猎聘关键词流），
在 `applyOne` 返回后调用 `fit/shadow.observe()`。**只读不写行为**，异常一律吞掉。

## 下一步

- **P1.5 标注校准**：人工给 30 个真实岗位标 A/B/C，跑 `rank.js` 看排序一致性。
  一致性 < 0.7 就调别名表与权重，不进入下一步。
- **P2 招呼语模板引擎**：按分数档位选模板 + 变量填充，先不接 LLM。
- **P3 LLM 灰区复核**：35–75 分才调用，输出理由与优缺点；必须带 grounding 校验
  （只能引用 profile 里存在的事实）。
- **P4 闸门接入投递**：分数 ≥ 阈值才投，先 shadow 一周。
- **P5 outcome 追踪**：CSV + UI 勾选，回流校准权重。
- **P6 简历定制 PDF**：Electron printToPDF，最后做（平台检测风险）。

## 隔离说明

`config/instance.js` 按工作区路径判定实例：本目录（`auto-apply-v2`）自动使用
`~/.yuanquan-v2`、端口 9322+、`/tmp/auto-apply-v2-*`。生产版与 Mini 不受影响。
