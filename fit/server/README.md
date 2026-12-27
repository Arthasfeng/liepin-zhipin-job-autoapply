# 服务端（源圈职场经济 / job-board）JD 扩展说明

部署位置：NAS `100.80.70.15`（DS918）`/volume2/web/job-board/`，端口 3390，
公网入口 `https://data.organicomm.com`（ECS 反代 → Tailscale → NAS）。

## 改动内容

原设计只接收投递统计事件（`/api/upload`，字段白名单后进 `data/events.json`）。
现在多一条支路：`event_type === 'jd'` 的记录**不进** events.json，改为：

```
POST /api/upload {client, events:[{event_type:'jd', jd:{...}}]}
        ↓
  data/jd/jd.jsonl         append-only（同 data/risk/*.jsonl 的做法）
        ↓ 5 秒节流
  data/jd/import.py        JSONL → SQLite（增量，按 meta.jd_offset 续读）
        ↓
  data/jd/jd.sqlite        jobs 表（WAL 模式）
```

为什么另存：`events.json` 已经 30MB 级且每次上报整体重写；JD 带要求数组，混进去会拖垮聚合。

## API

| 方法 | 路径 | 说明 |
|---|---|---|
| POST | `/api/upload` | 采集上报（免认证）。回执 `{ok, received, risk, jd}` |
| GET | `/api/jd?limit&offset&q` | JD 明细（需登录）。优先读 SQLite，无库回退 JSONL |
| GET | `/api/jd/stats` | 按城市/平台/关键词聚合 |
| GET | `/api/jd/export?format=csv\|json&q=` | 导出，CSV 列：title,company,city,salary,must,url,platform,last_seen |

## 表结构（jobs）

```sql
uid TEXT PRIMARY KEY, jd_hash, title, company, company_stage, industry, company_size,
city, district, salary, salary_min REAL, salary_max REAL,
must TEXT(JSON), nice TEXT(JSON), tags TEXT(JSON),
url, platform, account, keyword, source, client,
seen INTEGER, revisions INTEGER, first_seen, last_seen,
applied INTEGER, applied_at, server_ts
```

索引：city / title / platform / last_seen。

## 幂等与增量

- `uid` 主键 UPSERT：`seen`、`revisions` 取较大值；`first_seen` 保留最早；`last_seen` 取较晚
- `must/nice/tags` 为空时不用空值覆盖旧内容（`CASE WHEN excluded.must IN ('','[]')`）
- 导入器按字节 offset 续读，文件变小时自动全量重扫
- 重建：`python3 data/jd/import.py --full`

## 部署/回滚

- `fit/server/patch-server.js`：一次性补丁，**幂等**（已打过会跳过），每处替换带断言，改不中不写文件
- 自动备份为 `server.js.bak-jd-<ts>`
- 回滚：把备份覆盖回 `server.js`，重启

## 运维坑（实测）

| 现象 | 原因 | 处理 |
|---|---|---|
| 补丁后回执仍无 `jd` 字段 | 旧进程还在跑，`ps`（非 root）看不到 | `sudo ps aux \| grep server.js` 拿真实 PID |
| `database is locked` | 导入器独占锁时查询 | import.py 开 WAL + busy_timeout=10000；查询加 `-cmd '.timeout 8000'` |
| `server.log: Permission denied` | 原日志文件 root 所有 | 改写到 `data/server.log`（DS918 可写） |
| 服务挂了没人拉起 | **crond 未运行**（`ps \| grep [c]rond` 为 0），keepalive.sh 虽在 `/etc/crontab` 但不会执行 | 需 `sudo synoservice --restart crond`，或改用其他守护 |
| scp 失败 | 群晖禁用 | 用 `~/stacks/nas-exec/bin/nas_exec.sh -p <本地> <远端>`（base64 管道） |

## 客户端对接

`jobboard-collector.recordJD(acct, keyword, jd)`：

1. 先 `fit/jd-store.add()` 落本地 NDJSON（断网不丢）
2. 再 `record({event_type:'jd', jd})` 走既有缓冲上报
3. 服务端按 `event_type` 分流，回执 `jd` 计数供客户端核对
