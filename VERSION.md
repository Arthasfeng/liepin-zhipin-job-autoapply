# Hermes 自动投递 — 稳定版本记录 (2026-06-17)

## 版本状态：稳定 ✅

已验证：37+ 成功投递，翻页正常工作，3个关键词均通过

## 核心架构

```
三层引擎:
  原子操作层 — 每个操作独立超时+重试
  卡片处理层 — hover→聊天→发简历→确认→打招呼→关闭
  全局管理层 — 分页→关键词轮转→状态输出→结束报告
```

## 关键参数

| 参数 | 值 | 来源 |
|------|-----|------|
| 卡片选择器 | `[class*="job-card-pc-container"]` (优先) / `a[data-nick]`+父级上溯 | WorkBuddy |
| hover方式 | JS dispatchEvent(mouseenter+mouover) + CDP mouseMoved 双通道 | WorkBuddy+自研 |
| hover坐标 | 卡片容器 right-30, center-y | WorkBuddy v8 |
| hover等待 | 400ms | 优化 |
| 聊一聊搜索 | `.chat-btn-box` 优先 → 全页面 button 兜底 | WorkBuddy |
| 继续聊处理 | 检测到后 ⏭ 跳过，不点不失败 | 自研 |
| 发简历按钮 | `#im-c-entry` iframe 内 `.action-resume` / 文字匹配 | WorkBuddy |
| 确认弹窗 | `div.ant-im-modal-wrap.ant-im-modal-confirm-centered` | 用户 DevTools |
| 确定按钮 | `button.ant-im-btn.ant-im-btn-primary` (文字"确 定"含空格) | 用户 DevTools |
| 文本填充 | `Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set` | WorkBuddy |
| 发送方式 | "发送"按钮 / Enter fallback | WorkBuddy |
| 分页检测 | `li.ant-pagination-item` class 识别页码 | 诊断 |
| 翻页方式 | DOM点击 `li.ant-pagination-item a` (非 URL 导航) | 自研 |
| 防风控 | 连续失败3次降速，10次暂停60s | 自研 |
| Chrome刷新 | 不刷新（避免结果重排） | WorkBuddy |
| 每卡间隔 | 2秒 min | 自研 |

## 文件清单

- `index.js` — 主入口 + Runner + 状态输出 + 健康值守（3/5/15分钟时钟）
- `platforms/liepin.js` — 猎聘流程（hover→发简历→确认→打招呼，680行）
- `platforms/boss.js` — Boss直聘流程（点击卡片→立即沟通→留在此页，185行）
- `config/defaults.js` — 集中配置（timeouts/retries/antifraud）
- `config/accounts.js` — 账号配置（多账号、profileDir、关键词）
- `engine/chrome.js` — Chrome CDP 引擎（含 --disable-session-crashed-bubble）
- `tray/main.js` — Electron 托盘程序（262行，待完善）

## 完成功能

- ✅ 猎聘：hover→聊一聊→发简历→确认弹窗→打招呼→发送
- ✅ Boss直聘：点击卡片→立即沟通→留在此页（自动发送招呼）
- ✅ 岗位关键词筛选（jobTitle: ["总经理","负责人","总监"]）
- ✅ 无限滚动加载（scrollToLoad, Boss直聘）
- ✅ 分页翻页（goToPage, 猎聘）
- ✅ 三种搜索模式循环（关键词→求职期望→推荐）
- ✅ 10次空滚动自动切模式
- ✅ 健康时钟：3分钟结果超时→切模式, 15分钟程序超时→冻结
- ✅ 连续失败→渐进降速→暂停
- ✅ 并行多账号架构（测试时单账号）
- ✅ 实时状态输出 + 关键词完成报告

## 已知限制

1. hover 仍偶发失败（~10%卡片） → ❌[聊天未打开]
2. "发简历"按钮在 iframe 内偶尔找不到 → ❌[无发简历按钮]
3. 分页检测不准确（依赖 Ant Design class，可能随版本变化）
4. Boss直聘框架空壳，未开发 selectors

## 测试指令

```bash
cd ~/hermes-zhou/auto-apply && node index.js --now
```
