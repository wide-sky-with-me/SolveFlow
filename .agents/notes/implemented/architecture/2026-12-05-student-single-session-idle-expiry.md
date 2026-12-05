# 学生单会话互斥登录与24小时空闲滑动过期

日期：2026-12-05。状态：implemented。范围：中心考试认证会话、并发登录互斥、24小时空闲续期与强制下线。

## 背景

2026-12-05云端实盘排查暴露两项会话缺陷：

1. **学生账号无并发登录限制**：[登录路由](../../../../apps/exam-web/src/server/service.ts)与[会话创建](../../../../packages/db/src/exam-store.ts)只向`exam_app.auth_sessions`追加记录，不检查是否已有在线会话；实测多名学生存在2至3条并行有效会话。
2. **固定12小时硬过期导致考中掉线**：会话与Cookie均写死创建后12小时到期（`maxAge: 43200`），`authenticate`仅更新`last_seen_at`而不顺延`expires_at`与Cookie寿命，前晚提前登录备考的设备在次日上午考中集中满12小时返回`401`；且缺少永久登录登出审计记录。

## 决定

### 1. 学生账号单会话互斥与一键解锁

- 对仅具`student`角色的账号，[会话创建](../../../../packages/db/src/exam-store.ts)在事务内对`exam_app.users`加`FOR UPDATE`行锁串行化并发登录；若已存在未撤销且未过期的活动会话，返回`409 SESSION_OCCUPIED`拒绝第二设备共登。
- 主动退出调用`logoutSession`立即置`revoked_at=now()`释放名额。
- 新增`forceLogoutUser`与`POST /api/v2/admin/users/:id/logout`（支持管理员、管辖该学生的场次管理员及当前有效负责老师），强制撤销目标学生全部未注销会话并在[实时监控](../../../../apps/exam-web/src/browser/monitor.tsx)、[人员分配](../../../../apps/exam-web/src/browser/sitting-allocations.tsx)及[用户列表](../../../../apps/exam-web/src/browser/management-lists.tsx)提供带确认弹窗的“重置登录”按钮。

### 2. 24小时空闲滑动过期与审计留痕

- 会话初始`expires_at`与Cookie `Max-Age`统一为24小时（`86400`秒）。
- `authenticateSession`在命中5秒写库节流更新`last_seen_at`时同步顺延`expires_at = now() + interval '24 hours'`；HTTP路由封装`auth(c)`在检测到本次续期时同步重发相同属性的`Set-Cookie(..., maxAge: 86400)`，保持浏览器与数据库寿命一致。
- 登录成功、主动退出与强制下线统一写入`exam_app.audit_logs`（`auth.login`、`auth.logout`、`auth.force-logout`）。

## 放弃的方案

- **新登录直接顶掉旧会话（互踢模式）**：密码泄露时他人可在考试中途挤掉在考学生本人。
- **只延长数据库`expires_at`不刷新浏览器Cookie**：浏览器仍会按首次登录的`Max-Age`到期删除Cookie。

## 后果与限制

- 学生误清浏览器数据或换机未点退出时，须由老师或管理员点击“重置登录”解锁。
- 仅完成本地构建与隔离测试，未推送或部署到云端。

## 验证

已通过[综合集成测试](../../../../apps/exam-web/src/server/session-and-materials.integration.test.ts)在隔离PostgreSQL 17实例验证：同学生二次登录返回`409 SESSION_OCCUPIED`、工作人员多端并发登录不受阻、5秒节流后`expires_at`与`Set-Cookie`同步顺延至24小时、满24小时无活动返回`401`、越权老师强制下线返回`404`、负责老师强制下线立即失效旧会话并允许重登，以及三类`auth.*`审计记录落库。
