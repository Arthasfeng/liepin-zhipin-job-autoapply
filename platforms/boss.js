/**
 * Boss直聘自动化流程
 *
 * 结构: 卡片列表 → 点击卡片 → 右侧详情面板显示"立即沟通"
 * 流程: 点击卡片选中 → 点"立即沟通" → 对话框点"留在此页"
 *
 * 诊断确认: a.op-btn-chat 在 div.job-detail-container 内，不在卡片内
 */

class BossFlow {
  constructor(engine, account) {
    this.engine = engine;
    this.acct = account || {};
    this.config = require('../config/defaults');
    this.stats = { success:0, fail_chat:0, fail_dialog:0, skip_chatted:0 };
    this._processedIds = new Set();
    this._consecutiveFail = 0;
  }

  async sleep(ms) { await this.engine.sleep(ms); }

  async getCards() {
    return (await this.engine.evaluate('document.querySelectorAll("div.job-card-wrap").length')) || 0;
  }

  /** 点击卡片选中，触发详情面板更新 */
  async clickCard(cardIndex) {
    return await this.engine.evaluate(
      '(function(i){var cards=document.querySelectorAll("div.job-card-wrap");'+
      'if(i>=cards.length)return false;'+
      'var link=cards[i].querySelector("a.job-name");'+
      'if(!link)return false;'+
      'link.click();return true})('+cardIndex+')'
    );
  }

  /** 检测"立即沟通"按钮状态 */
  async getChatBtnStatus() {
    var info = await this.engine.evaluate(
      '(function(){var btn=document.querySelector("a.op-btn-chat");'+
      'if(!btn)return "no-btn";'+
      'if(btn.classList.contains("is-disabled"))return "disabled";'+
      'return "enabled"})()'
    );
    return info;
  }

  /** 关闭任意弹窗（温馨提示、广告等） */
  async closePopups() {
    await this.engine.evaluate(
      '(function(){var all=document.querySelectorAll("div[class*=dialog],div[class*=modal],div[class*=popup]");'+
      'for(var i=0;i<all.length;i++){'+
      'var rc=all[i].getBoundingClientRect();if(rc.width<100)continue;'+
      'var btn=all[i].querySelector("button,a");'+
      'if(btn&&btn.offsetWidth>5){btn.click();return true}}'+
      'return false})()'
    );
    await this.sleep(300);
  }

  /** 点击指定卡片的"立即沟通"按钮 */
  async clickChat() {
    return await this.engine.evaluate(
      '(function(){var btn=document.querySelector("a.op-btn-chat");'+
      'if(!btn||btn.classList.contains("is-disabled"))return false;'+
      'btn.click();return true})()'
    );
  }

  /** 等对话框出现并处理（"留在此页" / "不匹配" / "温馨提示"等） */
  async handleDialog() {
    for (var w = 0; w < 10; w++) {
      var info = await this.engine.evaluate(
        '(function(){'+
        // 1: 正常沟通对话框 → 点"留在此页"
        'var dlg=document.querySelector("div.greet-boss-dialog");'+
        'if(dlg){var btn=dlg.querySelector("a.default-btn.cancel-btn");if(btn){btn.click();return "ok"}}'+
        // 2: 弹窗分类 —— 2026-10-20 修正
        //    原先"温馨提示"一律当"150上限" → 验证码弹窗被误记为"已达150次"(Boss验证码长期漏记的根因)
        'var all=document.querySelectorAll("div[class*=dialog],div[class*=modal],div[class*=popup]");'+
        'for(var i=0;i<all.length;i++){'+
        'var t=(all[i].textContent||"");'+
        // 2a: 验证码/安全验证/账号异常 → captcha (必须优先, 绝不能当上限)
        'if(/验证码|安全验证|滑块|人机验证|行为验证|账号异常|存在异常|访问异常|操作异常|认证|实名/.test(t)){'+
        'var b1=all[i].querySelector("button,a");if(b1&&b1.getBoundingClientRect().width>5){return "captcha"}}'+
        // 2b: 真正的每日沟通上限
        'if((t.indexOf("每天")>=0&&t.indexOf("沟通")>=0)||(t.indexOf("今日")>=0&&t.indexOf("沟通")>=0)||t.indexOf("次数已达上限")>=0||t.indexOf("上限")>=0){'+
        'var b2=all[i].querySelector("button,a");if(b2&&b2.getBoundingClientRect().width>5){b2.click();return "limit"}}'+
        // 2c: 其它温馨提示/无法沟通 → 关掉, 不算上限
        'if(t.indexOf("温馨提示")>=0||t.indexOf("无法进行")>=0||t.indexOf("无法沟通")>=0){'+
        'var b3=all[i].querySelector("button,a");if(b3&&b3.getBoundingClientRect().width>5){b3.click();return "dismiss"}}}'+
        // 3: "不匹配"弹窗 → 点确认/关闭
        'for(var i=0;i<all.length;i++){'+
        'var t=(all[i].textContent||"");'+
        'if(t.indexOf("不匹配")>=0||t.indexOf("更换职位")>=0||t.indexOf("经验")>=0){'+
        'var btn=all[i].querySelector("button,a,[role=button]");'+
        'if(btn&&btn.getBoundingClientRect().width>20){btn.click();return "dismiss"}}'+
        '}'+
        'return false})()'
      );
      if (info === 'ok') { await this.sleep(500); return 'ok'; }
      if (info === 'limit') { await this.sleep(500); return 'limit'; }
      if (info === 'captcha') { await this.sleep(300); return 'captcha'; }
      if (info === 'dismiss') { await this.sleep(500); return true; }
      await this.sleep(500);
    }
    return false;
  }

  /** 滚动加载更多 */
  async scrollToLoad() {
    var before = await this.getCards();
    await this.engine.evaluate('window.scrollTo({top:document.body.scrollHeight,behavior:"smooth"})');
    await this.sleep(1500);
    var after = await this.getCards();
    if (after <= before) {
      await this.sleep(1000);
      await this.engine.evaluate('window.scrollTo({top:document.body.scrollHeight,behavior:"smooth"})');
      await this.sleep(1500);
      after = await this.getCards();
    }
    return after;
  }

  /** 批量检测卡片状态 + 岗位关键词筛选 (黑名单优先, 白名单兜底) */
  async getCardStatuses() {
    var filters = this.acct.keywords?.jobTitle || [];
    var blacklist = (this.config.jobFilter && this.config.jobFilter.blacklist) || [];
    var filtersJS = JSON.stringify(filters);
    var blacklistJS = JSON.stringify(blacklist);
    var statuses = await this.engine.evaluate(
      '(function(){var filters='+filtersJS+';var blacklist='+blacklistJS+';'+
      'var cards=document.querySelectorAll("div.job-card-wrap");'+
      'var result=[];'+
      'for(var i=0;i<cards.length;i++){'+
      'var link=cards[i].querySelector("a.job-name");'+
      'if(!link){result.push("unknown");continue;}'+
      'var title=link.textContent.trim();'+
      'if(blacklist.length>0){var bad=false;for(var b=0;b<blacklist.length;b++){if(title.indexOf(blacklist[b])>=0){bad=true;break;}}if(bad){result.push("skip_blacklist");continue;}}'+
      'if(filters.length>0){var match=false;for(var f=0;f<filters.length;f++){if(title.indexOf(filters[f])>=0){match=true;break;}}if(!match){result.push("skip_title");continue;}}'+
      'result.push("new");}'+
      'return result})()'
    );
    if (!statuses || !Array.isArray(statuses)) {
      var diag = await this.engine.evaluate('document.querySelectorAll("div.job-card-wrap").length');
      console.log('  [Boss] getCardStatuses 诊断: cards='+diag+', filters='+filtersJS+', returned='+typeof statuses);
      return [];
    }
    return statuses;
  }

  /** 切换到求职期望标签 */
  async switchExpectTag(tagText) {
    var clicked = await this.engine.evaluate(
      '(function(t){var tags=document.querySelectorAll("a.expect-item");'+
      'for(var i=0;i<tags.length;i++){'+
      'if(tags[i].textContent.trim()===t){tags[i].click();return true}}'+
      'return false})("'+tagText+'")'
    );
    if (clicked) await this.sleep(2000);
    return clicked;
  }

  /** 获取期望标签列表 */
  async getExpectTags() {
    var tags = await this.engine.evaluate(
      '(function(){var r=[];document.querySelectorAll("a.expect-item").forEach(function(t){r.push(t.textContent.trim())});return JSON.stringify(r)})()'
    );
    return JSON.parse(tags || '[]');
  }

  /** 单个卡片投递流程 */
  async applyOne(cardIndex, greeting) {
    try {
      // 每次进入立即清空：否则任何早退分支都会把上一张卡片的 JD 记到这张头上
      this.lastJD = null;
      // 0: 获取职位链接做去重
      var jobKey = await this.engine.evaluate(
        '(function(i){var cards=document.querySelectorAll("div.job-card-wrap");'+
        'if(i>=cards.length)return null;'+
        'var link=cards[i].querySelector("a.job-name");'+
        'return link?link.href:null})('+cardIndex+')'
      );
      if (jobKey && this._processedIds.has(jobKey)) {
        this.stats.skip_chatted++;
        return { status:'skip', reason:'已处理过' };
      }
      if (jobKey) this._processedIds.add(jobKey);

      // 0b: 采集当前卡片结构化信息 (看板数据源; 失败不阻塞投递)
      var cardInfo = null;
      try { cardInfo = await this.getCardInfo(cardIndex); } catch (e) { cardInfo = null; }

      // 1: 点击卡片选中（触发详情面板）
      var cardOk = await this.clickCard(cardIndex);
      if (!cardOk) return { status:'fail', reason:'卡片不可点击' };
      await this.sleep(800);

      // 0c: 采集 JD 全文（旁路 — 抓不到就跳过，绝不影响投递）
      try { this.lastJD = await this.getDetailJD(cardInfo); } catch (e) { this.lastJD = null; }

      // 2: 检查"立即沟通"按钮状态
      var btnStatus = await this.getChatBtnStatus();
      if (btnStatus === 'no-btn') return { status:'fail', reason:'无沟通按钮' };
      if (btnStatus === 'disabled') return { status:'skip', reason:'已沟通过' };

      // 3: 点击"立即沟通"
      var chatOk = await this.clickChat();
      if (!chatOk) { this.stats.fail_chat++; return { status:'fail', reason:'沟通按钮不可用' }; }
      await this.sleep(500);

      // 4: 处理对话框→点"留在此页"
      var dialogResult = await this.handleDialog();
      if (dialogResult === 'captcha') {
        this.stats.fail_dialog++;
        // 2026-10-20: 验证码弹窗 ≠ 150上限, 单独上报, 让风控层按 L2 处理
        return { status:'paused', reason:'CAPTCHA:打招呼弹验证码', captcha:true };
      }
      if (dialogResult === 'limit') {
        this.stats.fail_dialog++;
        return { status:'paused', reason:'每日沟通上限(已达150次)' };
      }
      if (!dialogResult) { this.stats.fail_dialog++; return { status:'fail', reason:'对话框未处理' }; }

      this.stats.success++;
      this._consecutiveFail = 0;
      return { status:'success', jobKey: jobKey, info: cardInfo };
    } catch (e) {
      return { status:'fail', reason:e.message };
    }
  }

  /**
   * 采集详情面板的 JD 全文（点击卡片后面板才渲染）
   * 返回 fit/jd-extract 解析后的结构化对象；抓不到返回 null。
   * 选择器按可能性排序，实测哪个有效后可以只保留一个。
   */
  async getDetailJD(cardInfo) {
    try {
      var raw = await this.engine.evaluate(
        '(function(){var sels=[".job-detail-container",".job-detail",' +
        '"[class*=\'job-detail\']",".detail-content",".job-detail-box",".job-sec"];' +
        'for(var i=0;i<sels.length;i++){var el=document.querySelector(sels[i]);' +
        'if(!el)continue;var t=(el.innerText||"").trim();if(t.length>100)return t}' +
        'return ""})()'
      );
      if (!raw || raw.length < 40) return null;
      var opts = cardInfo ? { title: cardInfo.title, company: cardInfo.company, city: cardInfo.area, salary: cardInfo.salary } : {};
      return require('../fit/jd-extract').parseJD(raw, opts);
    } catch (e) { return null; }
  }

  /** 采集卡片结构化信息 (职位名/公司/薪资) — 供看板数据上报 */
  async getCardInfo(cardIndex) {
    try {
      var info = await this.engine.evaluate(
        '(function(i){var cards=document.querySelectorAll("div.job-card-wrap");'+
        'if(i>=cards.length)return null;'+
        'var c=cards[i];'+
        'function tx(sel){var el=c.querySelector(sel);return el?(el.textContent||"").trim():"";}'+
        'return JSON.stringify({title:tx("a.job-name"),company:tx(".company-name")||tx(".info-company")||tx(".company-text"),salary:tx(".salary")||tx(".job-salary"),area:tx(".job-area")||tx(".info-area")||""})})('+cardIndex+')'
      );
      return info ? JSON.parse(info) : null;
    } catch(e) { return null; }
  }
}

module.exports = BossFlow;
