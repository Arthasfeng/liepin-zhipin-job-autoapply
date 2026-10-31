#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
JD JSONL → SQLite 导入器（源圈职场经济 · 数据扩展）

设计：
  - 增量导入：用 meta.jd_offset 记住已消费的字节位置，只读新增行
  - 幂等：uid 为主键，UPSERT；seen/revisions 取较大值，first_seen 保留最早
  - 文件被截断/重建时（offset > 文件大小）自动回退全量重扫
  - 任何解析失败只跳过该行，不中断整批

用法：python3 import.py [--full]
"""
import json
import os
import sqlite3
import sys

BASE = os.path.dirname(os.path.abspath(__file__))
SRC = os.path.join(BASE, 'jd.jsonl')
DB = os.path.join(BASE, 'jd.sqlite')

SCHEMA = """
CREATE TABLE IF NOT EXISTS jobs (
  uid TEXT PRIMARY KEY,
  jd_hash TEXT,
  title TEXT, company TEXT, company_stage TEXT, industry TEXT, company_size TEXT,
  city TEXT, district TEXT,
  salary TEXT, salary_min REAL, salary_max REAL,
  must TEXT, nice TEXT, tags TEXT,
  url TEXT, platform TEXT, account TEXT, keyword TEXT, source TEXT, client TEXT,
  seen INTEGER DEFAULT 1, revisions INTEGER DEFAULT 1,
  first_seen TEXT, last_seen TEXT,
  applied INTEGER DEFAULT 0, applied_at TEXT,
  server_ts TEXT
);
CREATE INDEX IF NOT EXISTS idx_jobs_city ON jobs(city);
CREATE INDEX IF NOT EXISTS idx_jobs_title ON jobs(title);
CREATE INDEX IF NOT EXISTS idx_jobs_platform ON jobs(platform);
CREATE INDEX IF NOT EXISTS idx_jobs_last_seen ON jobs(last_seen);
CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT);
"""

UPSERT = """
INSERT INTO jobs (uid, jd_hash, title, company, company_stage, industry, company_size,
                  city, district, salary, salary_min, salary_max, must, nice, tags,
                  url, platform, account, keyword, source, client,
                  seen, revisions, first_seen, last_seen, applied, applied_at, server_ts)
VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
ON CONFLICT(uid) DO UPDATE SET
  jd_hash      = COALESCE(NULLIF(excluded.jd_hash,''), jobs.jd_hash),
  title        = COALESCE(NULLIF(excluded.title,''), jobs.title),
  company      = COALESCE(NULLIF(excluded.company,''), jobs.company),
  company_stage= COALESCE(NULLIF(excluded.company_stage,''), jobs.company_stage),
  industry     = COALESCE(NULLIF(excluded.industry,''), jobs.industry),
  company_size = COALESCE(NULLIF(excluded.company_size,''), jobs.company_size),
  city         = COALESCE(NULLIF(excluded.city,''), jobs.city),
  district     = COALESCE(NULLIF(excluded.district,''), jobs.district),
  salary       = COALESCE(NULLIF(excluded.salary,''), jobs.salary),
  salary_min   = COALESCE(excluded.salary_min, jobs.salary_min),
  salary_max   = COALESCE(excluded.salary_max, jobs.salary_max),
  must         = CASE WHEN excluded.must IN ('', '[]') THEN jobs.must ELSE excluded.must END,
  nice         = CASE WHEN excluded.nice IN ('', '[]') THEN jobs.nice ELSE excluded.nice END,
  tags         = CASE WHEN excluded.tags IN ('', '[]') THEN jobs.tags ELSE excluded.tags END,
  url          = COALESCE(NULLIF(excluded.url,''), jobs.url),
  platform     = COALESCE(NULLIF(excluded.platform,''), jobs.platform),
  account      = COALESCE(NULLIF(excluded.account,''), jobs.account),
  keyword      = COALESCE(NULLIF(excluded.keyword,''), jobs.keyword),
  source       = COALESCE(NULLIF(excluded.source,''), jobs.source),
  client       = COALESCE(NULLIF(excluded.client,''), jobs.client),
  seen         = MAX(COALESCE(jobs.seen,1), COALESCE(excluded.seen,1)),
  revisions    = MAX(COALESCE(jobs.revisions,1), COALESCE(excluded.revisions,1)),
  first_seen   = CASE WHEN jobs.first_seen IS NULL OR jobs.first_seen = ''
                      THEN excluded.first_seen ELSE jobs.first_seen END,
  last_seen    = CASE WHEN COALESCE(excluded.last_seen,'') > COALESCE(jobs.last_seen,'')
                      THEN excluded.last_seen ELSE jobs.last_seen END,
  applied      = MAX(COALESCE(jobs.applied,0), COALESCE(excluded.applied,0)),
  applied_at   = COALESCE(excluded.applied_at, jobs.applied_at)
"""


def jdumps(v):
    if isinstance(v, (list, dict)):
        return json.dumps(v, ensure_ascii=False)
    return '' if v is None else str(v)


def main():
    full = '--full' in sys.argv
    if not os.path.exists(SRC):
        print('没有 jd.jsonl，跳过')
        return 0

    con = sqlite3.connect(DB, timeout=30)
    # WAL + busy_timeout：服务端查询（sqlite3 -json）与导入并发时不互锁
    try:
        con.execute("PRAGMA journal_mode=WAL")
        con.execute("PRAGMA busy_timeout=10000")
    except Exception:
        pass
    con.executescript(SCHEMA)
    cur = con.cursor()

    offset = 0
    if not full:
        row = cur.execute("SELECT v FROM meta WHERE k='jd_offset'").fetchone()
        if row:
            try:
                offset = int(row[0])
            except ValueError:
                offset = 0

    size = os.path.getsize(SRC)
    if offset > size:            # 文件被重建，重扫
        offset = 0

    added = updated = bad = 0
    with open(SRC, 'rb') as f:
        f.seek(offset)
        for raw in f:
            if not raw.endswith(b'\n'):
                continue          # 半行，等下次
            offset += len(raw)
            try:
                rec = json.loads(raw.decode('utf-8', 'ignore'))
            except Exception:
                bad += 1
                continue
            if not rec.get('uid'):
                bad += 1
                continue
            cur.execute(UPSERT, (
                rec.get('uid'), rec.get('jd_hash', ''),
                rec.get('title', ''), rec.get('company', ''), rec.get('company_stage', ''),
                rec.get('industry', ''), rec.get('company_size', ''),
                rec.get('city', ''), rec.get('district', ''),
                rec.get('salary', ''), rec.get('salary_min'), rec.get('salary_max'),
                jdumps(rec.get('must')), jdumps(rec.get('nice')), jdumps(rec.get('tags')),
                rec.get('url', ''), rec.get('platform', ''), rec.get('account', ''),
                rec.get('keyword', ''), rec.get('source', ''), rec.get('client', ''),
                rec.get('seen', 1), rec.get('revisions', 1),
                rec.get('first_seen', ''), rec.get('last_seen', ''),
                1 if rec.get('applied') else 0, rec.get('applied_at'),
                rec.get('ts', ''),
            ))
            if cur.rowcount and cur.lastrowid:
                added += 1

    cur.execute("INSERT INTO meta(k,v) VALUES('jd_offset',?) "
                "ON CONFLICT(k) DO UPDATE SET v=excluded.v", (str(offset),))
    con.commit()
    total = cur.execute("SELECT COUNT(*) FROM jobs").fetchone()[0]
    con.close()
    print('导入完成: 处理 %d 条, 库内共 %d 条, 坏行 %d' % (added, total, bad))
    return 0


if __name__ == '__main__':
    sys.exit(main())
