/**
 * 影子评分（Shadow Mode）
 *
 * 当前阶段只做一件事：**给每个扫到的岗位打分并记录**，绝不改变投递行为。
 * 目的：攒一周真实分布，再决定闸门阈值（现在缺 must 数据，任何阈值都是拍脑袋）。
 *
 * 三个硬要求（照 job-fit-scoring 技能）：
 *   1. 旁路：任何异常都不许冒泡到投递主流程
 *   2. 可下钻：记录里带命中/缺口与各维度分，事后能复查为什么是这个分
 *   3. 一次到位：同时记下 60/65/70/75 四档的通过与否，事后不必重算
 */
'use strict';

var fs = require('fs');
var path = require('path');
var INSTANCE = require('../config/instance');
var rules = require('./rules');

var DIR = path.join(INSTANCE.DATA_DIR, 'shadow');
var FILE = path.join(DIR, 'observations.ndjson');

var _profile = null;
function getProfile() {
  if (_profile) return _profile;
  try { _profile = JSON.parse(fs.readFileSync(path.join(__dirname, 'profile.json'), 'utf8')); }
  catch (e) { _profile = null; }
  return _profile;
}

function ensureDir() { try { fs.mkdirSync(DIR, { recursive: true }); } catch (e) {} }

/**
 * 记录一次观测。绝不抛错。
 * @param {object} ctx {platform, account, keyword, status, reason, info:{title,company,area,salary}, jd:{...}}
 * @returns {object|null} 打分结果（供调用方打印），失败返回 null
 */
function observe(ctx) {
  try {
    var p = getProfile();
    if (!p) return null;

    ctx = ctx || {};
    var info = ctx.info || {};
    var jd = ctx.jd || {};

    // 卡片上的结构化字段比从正文猜的更准，优先用卡片
    var title = info.title || jd.title || '';
    if (!title) return null;

    var job = {
      title: title,
      company: info.company || jd.company || '',
      city: info.area || jd.city || jd.district || '',
      salary: info.salary || jd.salary || '',
      must: jd.must || [],
      nice: jd.nice || [],
      description: jd.description || '',
    };

    var r = rules.scoreJob(p, job);

    var rec = {
      ts: new Date().toISOString(),
      platform: ctx.platform || '',
      account: ctx.account || '',
      keyword: ctx.keyword || '',
      status: ctx.status || '',
      reason: ctx.reason || '',
      title: rules.cleanTitle(job.title) || job.title,
      company: job.company,
      city: job.city,
      salary: job.salary,
      must_count: job.must.length,
      has_must: job.must.length > 0,
      score: r.total,
      verdict: r.verdict,
      dims: r.dims || {},
      gates: (r.gates || []).map(function (g) { return g.id + ':' + g.status; }),
      strengths: r.strengths || [],
      gaps: r.gaps || [],
      // 四档预存，一周后直接看不用重算
      pass_at: {
        t60: r.total >= 60,
        t65: r.total >= 65,
        t70: r.total >= 70,
        t75: r.total >= 75,
      },
    };

    ensureDir();
    fs.appendFileSync(FILE, JSON.stringify(rec) + '\n');
    return rec;
  } catch (e) {
    return null;
  }
}

function all() {
  try {
    if (!fs.existsSync(FILE)) return [];
    return fs.readFileSync(FILE, 'utf8').split('\n').filter(Boolean).map(function (l) {
      try { return JSON.parse(l); } catch (err) { return null; }
    }).filter(Boolean);
  } catch (e) { return []; }
}

module.exports = { observe: observe, all: all, FILE: FILE, DIR: DIR };
