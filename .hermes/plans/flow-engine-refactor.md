# 流程控制引擎重构实施计划

## 目标
将扁平脚本改造为三层流程引擎：原子操作层 → 卡片处理层 → 全局管理层

## 文件变更
- 核心: `platforms/liepin.js` — 重写 sendResume + 加入 FlowEngine 基类
- 核心: `index.js` — 重写主循环 + 实时状态输出 + 完成报告
- 新增: `config/defaults.js` — 集中管理所有配置参数 (timeouts/retries/delays)
- 保留: `engine/chrome.js` — 不修改
- 保留: `config/accounts.js` — 不修改

---

## 任务1: 创建 config/defaults.js

集中管理所有可配参数，不再散落在代码中。

```javascript
module.exports = {
  actions: {
    scrollToLoad:  { timeout: 8000, retries: 1, delay: 1000 },
    batchStatus:   { timeout: 3000, retries: 1, delay: 500 },
    hoverChat:     { timeout: 8000, retries: 3, delay: 1500 },
    clickChat:     { timeout: 8000, retries: 2, delay: 1000 },
    waitDrawer:    { timeout: 6000, retries: 2, delay: 800 },
    findFajianli:  { timeout: 5000, retries: 3, delay: 1000 },
    clickConfirm:  { timeout: 5000, retries: 3, delay: 1000 },
    typeGreeting:  { timeout: 4000, retries: 1, delay: 500 },
    sendGreeting:  { timeout: 4000, retries: 1, delay: 500 },
    closeDrawer:   { timeout: 3000, retries: 2, delay: 500 },
    goToPage:      { timeout: 8000, retries: 2, delay: 2000 },
  },
  antiFraud: {
    minCardGap: 2000,           // 卡之间最小间隔
    consecutiveSlowdown: 3,     // 连续失败N次后降速
    slowedDelay: 6000,          // 降速后的间隔
    pauseThreshold: 10,         // 连续失败N次后暂停
    pauseDuration: 60000,       // 暂停时长
  },
  limits: {
    restartEveryCards: 15,      // 每处理N张卡刷新页面
    maxRunMinutes: 30,          // 总运行时间上限
  }
};
```

## 任务2: 给 LiepinFlow 加入 FlowEngine 混入

在 liepin.js 顶部加入通用工具方法：

```javascript
class LiepinFlow {
  constructor(engine, account) {
    this.engine = engine;
    this.acct = account;
    this.config = require('../config/defaults');
    this.stats = { success:0, fail_chat:0, fail_resume:0, fail_confirm:0, skip_chatted:0, skip_processed:0 };
    this._processed = new Set();
    this._consecutiveFail = 0;
  }

  // 带超时的 sleep
  async sleep(ms) { await this.engine.sleep(ms); }

  // 超时包装器
  async withTimeout(promise, ms, label) {
    var timer = new Promise(r => setTimeout(() => r({ timeout: true }), ms));
    var result = await Promise.race([promise, timer]);
    if (result && result.timeout) return { err: 'timeout', msg: label+'超时('+ms+'ms)' };
    return result;
  }

  // 重试包装器
  async withRetry(fn, cfg) {
    for (var i = 0; i < cfg.retries; i++) {
      var r = await fn();
      if (r && !r.err) return r;
      if (i < cfg.retries - 1) await this.sleep(cfg.delay);
    }
    return { err: 'retry_exhausted', msg: cfg.label + '重试' + cfg.retries + '次失败' };
  }
```

## 任务3: 重写 sendResume() — 正确的时序

**核心变更**: 发简历 → 打招呼(弹窗不阻塞) → 找确定并点击 → 验证

```javascript
async sendResume(greeting) {
  // 0. 历史检测
  if (await this._hasChatHistory()) {
    return { status: 'skip', reason: '已投递过' };
  }

  // 1. 找"发简历"按钮并点击
  var fajianli = await this.withRetry(
    () => this._clickFajianli(),
    { retries: 3, delay: 1000, label: '发简历' }
  );
  if (fajianli.err) {
    return { status: 'fail', reason: '无发简历按钮' };
  }

  // 2. 填打招呼语并发送 (此时确认弹窗可能已经打开，但不阻塞输入)
  var greetResult = await this._typeAndSendGreeting(greeting);
  
  // 3. 找确认弹窗的"确定"按钮并点击
  await this.sleep(500);
  var confirm = await this.withRetry(
    () => this._clickConfirmBtn(),
    { retries: 3, delay: 1000, label: '确定弹窗' }
  );
  if (confirm.err) {
    this.stats.fail_confirm++;
    return { status: 'partial', reason: '招呼已发但确认未点' };
  }

  // 4. 验证: 确认按钮是否消失
  await this.sleep(500);
  var stillHasConfirm = await this.engine.evaluate(
    '!!document.querySelector(".ant-im-modal-wrap.ant-im-modal-confirm-centered")'
  );
  if (stillHasConfirm) {
    // 还在→再试一次
    await this._clickConfirmBtn().catch(()=>{});
  }

  return { status: 'success' };
}

async _clickFajianli() {
  return await this.engine.evaluate(
    '(function(){var el=document.querySelector("#im-c-entry");var root=(el&&el.contentDocument)||document;'+
    'var btns=root.querySelectorAll("button,a.ant-btn,[role=button],span");'+
    'for(var i=0;i<btns.length;i++){var t=(btns[i].textContent||"").trim();'+
    'if(t.indexOf("发简历")>=0){btns[i].click();return "ok";}}return null})()'
  );
}

async _clickConfirmBtn() {
  return await this.engine.evaluate(
    '(function(){var w=document.querySelector("div.ant-im-modal-wrap.ant-im-modal-confirm-centered");'+
    'if(!w)return null;'+
    'var b=w.querySelector("button.ant-im-btn.ant-im-btn-primary");'+
    'if(!b)return null;'+
    'b.click();return "ok";})()'
  );
}
```

## 任务4: 重写 applyOne() — 包装每个步骤

```javascript
async applyOne(cardIndex, greeting) {
  var cfg = this.config.actions;

  // 状态输出
  process.stdout.write('[#'+cardIndex+'] ');

  // 1. 打开聊天
  var chat = await this.withRetry(async () => {
    await this.hoverCard(cardIndex);
    return await this.clickChat();
  }, cfg.clickChat);
  if (!chat) { this.stats.fail_chat++; return { status:'fail', reason:'聊一聊'; }

  // 2. 等抽屉
  await this.withRetry(() => this.waitDrawerReady(), cfg.waitDrawer);

  // 3. 发简历+确认
  var send = await this.sendResume(greeting);

  // 4. 关抽屉
  await this.withRetry(() => this.closeDrawer(), cfg.closeDrawer);

  // 5. 统计
  this._updateStats(send);
  return send;
}
```

## 任务5: 重写 index.js — 主循环 + 实时状态 + 结束报告

```javascript
async _runPages() {
  var self = this;
  var page = 1;
  var lastPageReached = false;
  var startTime = Date.now();
  var stats = { success:0, fail:0, skip:0 };

  while (this.running && !lastPageReached) {
    log('['+this.acct.name+'] '+kw+' 第'+page+'页 | '+this.flow.stats.success+'成功');
    
    await this.flow.scrollToLoad();
    
    var statuses = await this.flow.getCardStatuses();
    var n = statuses.length;
    if (n === 0) { log('无卡片，切换关键词'); break; }

    for (var i = 0; i < n && this.running; i++) {
      if (statuses[i] === 'skip') { stats.skip++; continue; }

      var r = await this.flow.applyOne(i, greeting);
      
      if (r.status === 'success') { 
        stats.success++;
        this._consecutiveFail = 0;
      } else {
        stats.fail++;
        this._consecutiveFail++;
        // 渐进降速
        if (this._consecutiveFail >= 3) {
          var delay = this._consecutiveFail >= 5 ? 6000 : 3000;
          log('⚠ 连续'+this._consecutiveFail+'次失败，延时'+delay+'ms');
          await sleep(delay);
        }
      }
      
      // 每15卡刷新
      if (i > 0 && i % 15 === 0) await this._restartChrome();
    }

    // 翻页
    page++;
  }

  // 结束报告
  log('');
  log('═══════════════════════════════');
  log(' 📊 完成报告: '+kw);
  log(' ═══════════════════════════════');
  log(' 成功投递: ✅ '+this.flow.stats.success);
  log(' 无聊一聊: ❌ '+this.flow.stats.fail_chat);
  log(' 无发简历: ❌ '+this.flow.stats.fail_resume);
  log(' 无确认弹窗: ❌ '+this.flow.stats.fail_confirm);
  log(' 已聊过: ⏭ '+this.flow.stats.skip_chatted);
  log(' 总耗时: '+Math.round((Date.now()-startTime)/1000)+'秒');
  log('═══════════════════════════════');
}
```

## 任务6: 修复 confirm 弹窗选择器（已验证）

从用户 DevTools 得到的精确选择器：
```javascript
// 弹窗容器
div.ant-im-modal-wrap.ant-im-modal-confirm-centered.ant-im-modal-centered

// 确定按钮  
button.ant-im-btn.ant-im-btn-primary

// 按钮文字（含空格!）
"确 定"
```

## 实施顺序

1. 创建 config/defaults.js
2. 在 liepin.js 顶部加入 FlowEngine 工具方法
3. 重写 sendResume() — 打招呼先于确认
4. 重写 applyOne() — 包装各步骤
5. 重写 index.js 主循环 — 实时输出 + 结束报告
6. 测试验证
