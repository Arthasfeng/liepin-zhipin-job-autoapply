/**
 * Hermes 自动投递 — 集中配置
 * 所有 timeouts、retries、防风控参数集中管理
 */
const DEFAULTS = {
  // 原子操作配置
  actions: {
    scrollToLoad:  { timeout: 8000, retries: 1, delay: 1000, label: '滚动加载' },
    batchStatus:   { timeout: 3000, retries: 1, delay: 500,  label: '批量检测' },
    hoverChat:     { timeout: 10000, retries: 3, delay: 1500, label: 'hover聊一聊' },
    waitDrawer:    { timeout: 6000, retries: 2, delay: 800,  label: '等抽屉' },
    findFajianli:  { timeout: 5000, retries: 3, delay: 1000, label: '找发简历' },
    clickConfirm:  { timeout: 6000, retries: 3, delay: 1000, label: '点确定' },
    typeGreeting:  { timeout: 4000, retries: 1, delay: 500,  label: '填招呼' },
    sendGreeting:  { timeout: 4000, retries: 1, delay: 500,  label: '发送招呼' },
    closeDrawer:   { timeout: 3000, retries: 2, delay: 500,  label: '关抽屉' },
    goToPage:      { timeout: 8000, retries: 2, delay: 2000, label: '翻页' },
  },

  // 防风控
  antiFraud: {
    minCardGap: 2000,            // 卡间间隔下界
    maxCardGap: 7000,            // 卡间间隔上界 (随机 min~max, 打乱机器节奏)
    dailyApplyCap: 0,            // 每日成功投递上限 (数量梯度实验; 0=不限, 投满当天停)
    // 撞墙后冷却分钟数（2026-10-20）: >0 = 到期自动重试, 让用户的人工解锁能被下一个窗口吃掉
    // 0 = 老式"当天封停"。daily_cap 投满仍走当天封停, 不受此项影响。
    riskCooldownMin: 60,
    longPauseChance: 0.12,       // 概率触发一次长停顿 (拟人: 像停下来看职位)
    longPauseMin: 8000,
    longPauseMax: 20000,
    consecutiveSlowdown: 3,      // 连续失败3次后降速
    slowedDelay: 6000,
    pauseThreshold: 10,          // 连续失败10次后暂停
    pauseDuration: 60000,
  },

  // 全局限制
  limits: {
    restartEveryCards: 15,
    maxRunMinutes: 30,
    exhaustThreshold: 50,              // 连续 N 张"已沟通过"判定投穿 (Boss 推荐流切换阈值)
  },

  // 岗位筛选 (黑名单: 明确无关岗位, 优先于白名单)
  jobFilter: {
    blacklist: ['工程师', '设计师', '烘焙', '质检', 'QC', '专员', '助理', '实习',
                '厨师', '服务员', '保安', '保洁', '司机', '快递', '外卖',
                '店员', '收银', '仓库', '普工', '理货', '搬运', '缝纫', '裁剪'],
  },

  // 通知 (企业微信群机器人)
  notify: {
    wecomWebhook: '',                  // 企业微信群机器人 webhook URL; 留空=关闭。也可用环境变量 WECOM_WEBHOOK
    alertCooldownMs: 30 * 60 * 1000,   // 同类告警冷却时间 (毫秒)
    alertOnLoginFail: true,            // 登录态失效时告警
    alertOnFreeze: true,               // 账号被冻结 (每日上限) 时告警
    alertOnZeroApply: true,            // 单账号整轮 0 投递时告警 (疑似登录失效/异常)
  },

  // 弹窗选择器（来自用户 DevTools 精确路径）
  selectors: {
    confirmModal: 'div.ant-im-modal-wrap.ant-im-modal-confirm-centered.ant-im-modal-centered',
    confirmBtn: 'button.ant-im-btn.ant-im-btn-primary',
  }
};

module.exports = DEFAULTS;
