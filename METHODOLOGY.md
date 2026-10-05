# SPA 自动化项目 — 技术方案方法论总结

> 来源：猎聘自动化项目全历程（WorkBuddy 21个版本 + Hermes 20+轮迭代）
> 总耗时：两个项目合计约 200+ 小时试错，最终稳定版本只用了不到 1/10 的时间
> 核心教训：**90% 的试错是方案错误，不是代码错误**

---

## 一、根因分析：为什么总是走弯路

### 1.1 最常见的错误模式

```
错误模式 A：先写代码，再调试
  → 对页面结构不了解 → 选择器写错 → 修选择器 → 其他代码受影响 → 修更多 → 失控

错误模式 B：凭经验猜测页面结构
  → "分页应该用 .pagination" → 实际是 ant-pagination-item → 找不到 → 加各种 fallback → 混乱

错误模式 C：在一个问题上反复试参数
  → mouseMoved 不触发 hover → 改坐标 → 改等待时间 → 改步数 → 全失败 → 换方案 → 又失败

错误模式 D：修代码不修根因
  → ️[聊天未打开] → 以为是 hover 问题 → 改 mouseMoved 方式 → 继续失败 → 
  → 实际根因：按钮是"继续聊"不是"聊一聊"→ 1 行代码修复
```

### 1.2 所有走错的路

| # | 错误做法 | 后果 | 正确做法 |
|---|---------|------|---------|
| 1 | 先写代码再调试 | 20+轮迭代才能稳定 | 先通读页面再写一行代码 |
| 2 | 用 `__reactFiber$` 读内部状态 | 破坏事件系统，所有 CDP mouseMoved 失效 | 零 Fiber 原则 |
| 3 | 用 JS dispatchEvent(mouseenter) 替代 CDP | `isTrusted=false` 被 React 过滤 | CDP mouseMoved + JS 双通道 |
| 4 | 反复改 hover 坐标（right-5/8/10/30） | 全部失败，浪费 10+ 轮 | 诊断 elementFromPoint 验证坐标 |
| 5 | URL 导航翻页（`&curPage=N`） | 结果重排，永远看不到新页 | DOM 点击页码 |
| 6 | 每 15 卡 location.reload() | 结果重排，翻页失效 | 不刷新（短时间不会退化） |
| 7 | `location.reload()` 改成 `location.href` | 本质还是刷新 | 两者都不是 SPA 方案 |
| 8 | 暴力清除 mask/overlay | 误触已有 drawer，308 次退化 | 不碰 mask |
| 9 | 批量替换代码（Python 脚本） | 数据污染+语法错误 | 手动 patch |
| 10 | `document.querySelectorAll('button')` 搜主文档 | scoping 错误，找不到 iframe 内按钮 | scoped 到 `#im-c-entry` |
| 11 | 用 `t==="确定"` 精确匹配按钮文字 | 按钮文字是"确 定"（含空格），匹配不上 | 用 `includes()` + 诊断验证 |
| 12 | 在 iframe 内搜确认弹窗 | 确认弹窗在主文档（React Portal） | 搜主文档 `.ant-im-modal-wrap` |
| 13 | 打招呼→发简历→确认（串行） | 确认弹窗不阻塞，招呼先发了但简历没发 | 发简历→打招呼→确认（WorkBuddy 时序） |
| 14 | 重写已工作的代码 | v8(269成功)→v21(0成功) | 只修补，不重写 |
| 15 | 用轮询替代简单 sleep | 5s→10s→失效 | `sleep(2000)` 简单可靠 |

---

## 二、正确的技术方案流程

### 2.1 阶段一：通读页面代码（0 行代码阶段）

**前提：一张页面都没完整看过前，不要写任何自动化代码。**

```
步骤 1: 打开浏览器 DevTools → Elements 面板
步骤 2: 通读整个页面的 DOM 结构（不只看局部）
   ├── 搜索列表页：卡片容器是什么 class？链接是什么 tag？
   ├── 聊一聊按钮：在 DOM 中吗？hover 后才出现？什么选择器能匹配？
   ├── 抽屉/弹窗：iframe 还是同文档？class 名是什么？
   └── 分页组件：SPA 还是 URL？页码元素是什么 tag？

步骤 3: 执行一次完整的人工操作，观察 DOM 变化
   ① hover 卡片 → DOM 增加了什么元素？（截图/记录）
   ② 点击聊一聊 → 抽屉出现，iframe 加载 → URL 变了没？
   ③ 点击发简历 → 弹窗出现？按钮文字精确是什么？
   ④ 点击确定 → 弹窗消失 → 聊天输入框可用？
   ⑤ 填打招呼 → 发送 → 发生了什么？
   ⑥ 关闭抽屉 → DOM 恢复了没？
   ⑦ 翻页 → 页码点击后 URL 变了没？卡片内容变了没？

步骤 4: 记录每个关键元素的 CSS 选择器
   卡片容器 → 聊一聊按钮 → 抽屉 iframe → 发简历按钮 → 确认弹窗 → 输入框 → 发送按钮 → 页码
```

### 2.2 阶段二：诊断验证（技术方案的证伪阶段）

**目标：在写任何实际代码前，验证方案可行。**

```
对于每个关键操作，做一个最小验证：

例 1 — hover 是否能触发按钮？
  在 Console 执行:
  document.querySelector('[class*="job-card-pc-container"]').dispatchEvent(
    new MouseEvent('mouseenter', {bubbles:true})
  );
  setTimeout(() => console.log(document.querySelector('.chat-btn-box')), 1000);

例 2 — CDP mouseMoved 是否能触发？
  通过 CDP 连上页面 → Input.dispatchMouseEvent → 查 elementFromPoint
  → 如不触发 → 放弃 CDP mouseMoved → 换 JS dispatchEvent

例 3 — 确认弹窗在哪里？
  点"发简历"后 → Console 执行：
  document.querySelectorAll('button').forEach(b => console.log(b.textContent.trim()));
  → 看到"确定"按钮了吗？在哪个 iframe 里？

例 4 — 分页怎么工作？
  Console 执行翻页 → 观察 URL 变化 → 观察 DOM 变化 → 记录选择器

每个验证通过后，才能纳入技术方案。验证不通过 → 换方案 / 请求人工帮助。
```

### 2.3 阶段三：什么时候必须请求人工

**不要花超过 30 分钟在同一个问题上。**

| 场景 | 说明 | 动作 |
|------|------|------|
| CDP 事件无效 | mouseMoved/dispatchEvent 都试过，hover 不触发 | 请求人工：在 Console 手动测试 |
| 选择器不确定 | 元素在 DOM 中但搜不到 | 请求人工：`$0` 拿到精确路径 |
| iframe 跨域 | `contentDocument` 被拦截 | 请求人工：打开 iframe 独立查看 |
| 页面变化 | 之前能用现在不能用 | 请求人工：确认页面是否改版 |
| 登录/权限 | cookie 失效、验证码、扫码 | 请求人工：重新登录 |

**请求人工的正确方式：**
```javascript
// 错误：说"帮我看看这个元素"
// 正确：说"请在 Console 执行这个代码，告诉我输出"
// 正确：说"请打开 DevTools，选中这个按钮，告诉我 $0 的内容"
```

### 2.4 阶段四：设计方案

**一个完整的技术方案应该包含：**

```markdown
1. 数据流图（页面步骤 → 自动化操作 → 预期结果）
2. 每个步骤的选择器（精确到 tag.class）
3. 每个步骤的超时/重试策略
4. 异常处理（每个步骤可能的失败原因）
5. 验证方式（如何确认一步执行成功）
```

**方案示例（正确）：**

```
步骤: hover卡片
  选择器: [class*="job-card-pc-container"]
  动作: dispatchEvent(mouseenter) + CDP mouseMoved
  等待: 400ms
  验证: 检查 .chat-btn-box 是否存在
  失败处理: 跳过此卡片（不重试）
  人工帮助点: 如果双通道都失败 → 请求人工在 Console 测试

步骤: 点聊一聊
  选择器: .chat-btn-box button
  动作: JS click
  等待: 2000ms (等抽屉渲染)
  验证: 检查 #im-c-entry 是否存在且宽度>100
  失败处理: 关闭抽屉重试一次
```

### 2.5 阶段五：增量实施 + 单变量测试

**每改一个参数，验证一次，不做批量修改。**

```
好：改 hover 坐标 → 跑一次测试 → 看结果
坏：改 hover 坐标 + 改等待时间 + 改 click 方式 → 跑一次 → 不知道哪个生效

好：每次只改一个文件的一个函数
坏：同时改 index.js + liepin.js + config/defaults.js
```

---

## 三、为 Boss直聘 自动化做准备

### 3.1 先通读页面

在动手前，需要你在 Chrome 上完成以下诊断：

```
1. 打开 boss直聘 搜索列表页（已登录状态）
2. DevTools → Elements → 记录以下信息：
   
   a) 卡片容器：class 名是什么？示例：<div class="job-card-wrapper">
   
   b) 聊一聊/立即沟通 按钮：是否在 DOM 中？hover 后才出现？
      文字是什么（"聊一聊"/"立即沟通"/"投递简历"）？
      按钮 tag 和 class 是什么？
   
   c) 点击后的弹窗/抽屉：是否在 iframe 内？
      iframe 的 id 或 class 是什么？
      弹窗内容在同一个 document 中吗？
   
   d) 发简历/投递 按钮：文字和 class 是什么？
      点击后是否有确认弹窗？按钮文字是什么？
   
   e) 分页：页码元素是什么 tag 和 class？
      URL 是否变化？SPA 还是整页刷新？
```

### 3.2 架构复用

猎聘的这套引擎可以直接用于 Boss直聘：

```
engine/chrome.js → 完全复用（CDP 连接、mouseMove、evaluate）
config/defaults.js → 复用（timeout/retry 配置）
index.js → 复用（Runner、状态输出、报告）
platforms/boss.js → 新建（Boss直聘专用选择器和流程）
```

只要在 `platforms/boss.js` 中实现：
- `hoverCard()` — Boss直聘的卡片 hover 方式
- `clickChat()` — 找到并点击沟通按钮
- `sendResume()` — 投递简历 + 确认 + 打招呼
- `getPageInfo()` + `goToPage()` — 分页

### 3.3 预期难点

| 问题 | 猎聘经验 | Boss直聘预判 |
|------|---------|-------------|
| hover触发 | CDP可能失效，需要双通道 | 同样可能需要双通道 |
| iframe内操作 | `#im-c-entry` 内的搜索 | Boss可能用不同 iframe id |
| 确认弹窗 | 主文档 React Portal | 可能也是 Portal |
| 分页 | Ant Design 组件 | 可能用不同 UI 库 |
| 反爬 | 未遇到明显反爬 | Boss直聘可能更严格（验证码等） |

---

## 四、结论：一句话方法论

> **先通读页面代码 → 诊断验证每个操作 → 确认方案可行 → 再写代码。每个步骤单变量测试。30分钟搞不定的问题，直接请求人工帮助。**

这个方法论避免了：
- 90% 的"修选择器→测试→失败→再修"循环
- 100% 的"重写已工作代码"退化
- 80% 的"猜参数→试→再猜"浪费
