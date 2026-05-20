# RuleGuard

RuleGuard 是一个简单的 Reddit Devvit moderation app，用来帮助 subreddit moderators 自动发现可能违反基础发帖规则的新帖子。

## MVP 功能

1. 版主配置规则

- `RuleGuard: banned keywords, separated by commas or new lines`
- `RuleGuard: minimum post title length`
- `RuleGuard: require post flair`
- `RuleGuard: warning comment message`

这些配置在 [src/main.tsx](/workspaces/RuleGuard/src/main.tsx) 的 `Devvit.addSettings(...)` 中定义，作用域是 `SettingScope.Installation`，所以每个安装 subreddit 可以单独配置。

2. 新帖子自动检查

当 subreddit 有新帖子提交时，`Devvit.addTrigger({ event: 'PostSubmit', ... })` 会运行：

- 检查标题长度
- 检查标题和 selftext 是否包含 banned keywords
- 检查是否缺少 post flair
- 如果任一规则失败，用 `context.reddit.submitComment(...)` 留 warning comment
- 用 Redis 保存事件记录，便于之后查看或忽略

核心实现位置：

- 触发器入口：`src/main.tsx` 的 `Devvit.addTrigger(...)`
- 规则检查：`evaluatePost(...)`
- warning comment：`buildWarningComment(...)`
- Redis/mod log：`storeFlaggedEvent(...)` 和 `storeAuditEntry(...)`

3. 版主菜单动作

- `RuleGuard: View recent flagged posts`
  - 出现在 subreddit 菜单
  - 从 Redis sorted set 读取最近 10 条 flagged posts
  - 用 Devvit form 展示标题、作者、时间、链接、命中的规则和 warning comment id
- `RuleGuard: Scan this post now`
  - 出现在 post 菜单
  - 版主可以手动扫描当前帖子，方便 demo 或复查旧帖子
  - 手动扫描和自动 trigger 使用同一个 `scanPost(...)` 逻辑
- `RuleGuard: Ignore warning`
  - 出现在 post 菜单
  - 标记当前帖子已忽略，记录操作版主和时间，并从最近 flagged 列表中移除

实现位置都在 [src/main.tsx](/workspaces/RuleGuard/src/main.tsx) 的 `Devvit.addMenuItem(...)`。

## Redis 数据结构

- `ruleguard:flagged-posts`
  - sorted set，score 是事件时间戳，member 是 event id
- `ruleguard:event:{eventId}`
  - 单条 flagged event 的 JSON 内容
- `ruleguard:post-to-event`
  - hash，把 post id 映射到最近一次 RuleGuard event id
- `ruleguard:ignored:{postId}`
  - 被版主忽略的帖子标记，包含 `ignoredAt` 和 `ignoredBy`
- `ruleguard:audit-log`
  - sorted set，保存最近的 RuleGuard 操作记录
- `ruleguard:audit:{auditId}`
  - 单条 audit log 的 JSON 内容

## 本地命令

```bash
npm install
npm run typecheck
npm run dev
```

上传到 Devvit：

```bash
npm run upload
```

## Demo 建议

1. 在 Devvit install settings 中填入 banned keywords，例如 `spam, scam`。
2. 设置 minimum title length，例如 `20`。
3. 打开 require post flair。
4. 提交一个短标题、没有 flair、包含 banned keyword 的测试帖。
5. 确认 RuleGuard 自动评论 warning，并在 subreddit 菜单中查看 recent flagged posts。
6. 在任意帖子菜单里选择 `RuleGuard: Scan this post now`，确认手动扫描可用。
7. 在该 post 的菜单里选择 `RuleGuard: Ignore warning`。
