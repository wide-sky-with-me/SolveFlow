# 弹窗生命周期、共享图片上传与前后端一致性收敛

日期：2026-12-08。状态：implemented。范围：packages/web-ui、packages/contracts、packages/image-input、apps/exam-web、apps/photo-web。

## 背景

在中心考试网页端「共享材料」弹窗中点击「拍照添加」后于系统文件选择器点取消，会误关整个共享材料弹窗并退回做题页。多模型交叉审查进一步暴露出同类工程隐患：浏览器 `CloseWatcher` 在 `busy` 期间连按两次 `Escape` 会强制关闭原生 `<dialog>` 导致 React 状态失步、框内拖到背景松手误关弹窗、图片上传失败原地改写 `photo.id` 导致逐图绑定丢失、单题拍图与共享材料链路分叉、像素/题数上限多处硬编码，以及部分写接口先检查 `canSolve` 后鉴权。

## 决定

1. **统一模态弹窗关闭守卫与底部槽位**（[dialog.tsx](../../../../packages/web-ui/src/dialog.tsx)）：
   - 仅响应 `event.target === dialog` 的 `cancel` 事件，屏蔽 `<input type="file">` 取消时派发的冒泡 `cancel` 事件（兼顾教师端嵌套弹窗）。
   - 维护模块级打开栈并在 `document` 冒泡阶段拦截未消费的 `Escape`，配合原生 `close` 事件的 `requestAnimationFrame` 重开兜底，避免 `busy` 期间被 `CloseWatcher` 强制关闭导致 React 状态与 DOM 脱节。
   - 背景点击要求 `pointerdown` 与 `click` 均落在弹窗外部区域且 `detail > 0`，避免拖选文本在遮罩松手误关。
   - 将 `closeDisabled` 收敛为 `Dialog` 内部统一守卫（覆盖 `Escape`、`cancel`、背景点击与 `type="button"` 关闭图标），全站忙碌态弹窗统一接入；新增 `footer` 固定底部槽位，取代分散的 `sticky` 负边距写法并统一 `safe-area-inset-bottom`。
2. **统一浏览器图片预处理与幂等上传链路**（[image-draft.ts](../../../../apps/exam-web/src/browser/image-draft.ts)、[shared-materials-dialog.tsx](../../../../apps/exam-web/src/browser/shared-materials-dialog.tsx)、[student.tsx](../../../../apps/exam-web/src/browser/student.tsx)）：
   - 抽取 `prepareExamDraftImages` 统一 `browserImage` 缩放、`.jpg` 封装、10 MiB 校验、取消信号透传与异常 `ObjectURL` 回收。
   - 实体标识 `id` 与上传幂等键 `uploadRequestId` 分离且不可变更新；仅在服务端明确返回 `RequestError` 时轮换 `uploadRequestId`，网络超时或丢响应重试保留原键以复用服务端已验证资产。
   - 共享材料提交发出后冻结草稿（`submitted`），结果未确认时通过「同步并重试」沿用原 `requestId` 重放幂等回执；两处草稿均支持本地 `ImageViewer` 预览与分步进度，移动端区间 `<select>` 保持 `16px` / `44px` 防 iOS 自动缩放。
3. **契约常量单源化与服务端鉴权前置**（[managed-exam.ts](../../../../packages/contracts/src/managed-exam.ts)、[formats.ts](../../../../packages/image-input/src/formats.ts)、[service.ts](../../../../apps/exam-web/src/server/service.ts)）：
   - 导出 `EXAM_SHARED_MATERIAL_MAX_SLOTS`、`EXAM_SOURCE_IMAGE_PIXELS` 与 `MAX_UPLOAD_IMAGE_PIXELS` 消除多文件字面量拷贝。
   - `/submissions` 与 `/shared-materials` 统一先 `auth(c)` 再检查 `canSolve()`，避免未登录请求返回 `503`；两处图片上传路由合并为 `runImageUpload` 共用并发限流与类型校验。

## 放弃的方案

- **仅将 `<input type="file">` 移出 `<Dialog>`**：可临时绕过共享材料误关，但无法保护未来其他内嵌文件输入或会派发冒泡 `cancel` 的子组件，也无法修复嵌套弹窗和 `CloseWatcher` 脱节。
- **在业务弹窗里继续各写 `sticky` 负边距与 `if (!busy)`**：维护分散，每次新增弹窗容易漏禁右上角关闭按钮或触发移动端双滚动。
- **上传失败无条件换新 `x-request-id`**：服务端对已验证资产支持按原键幂等返回，超时换号会重复占用 1 GiB 媒体配额。

## 后果与限制

- 共享材料弹窗的区间快选暂保留原生 `<select>`（已对齐 `16px`/`44px` 与暗色主题），后续如需完全统一视觉可再替换紧凑版 `@solveflow/web-ui/select`。
- 移动端 `390×844` 布局与嵌套弹窗已由无头 Chrome/WebKit 验证；Android 边缘返回手势、iOS Safari 真实 `WKFileUploadPanel` 拍照取消与 Firefox 桌面端仍需真机核验。

## 验证

- 回归与集成测试（[session-and-materials.integration.test.ts](../../../../apps/exam-web/src/server/session-and-materials.integration.test.ts)）：`pnpm build:exam-web && node scripts/test-managed-exams.mjs --image=postgres:17.11-alpine3.23 --suite=session-materials`（4/4 通过，覆盖文件选择取消、拖出遮罩、忙碌态连按 `Escape`、逐图上传失败重试、提交 503 冻结重放、`390×844` 移动端样式、本地预览与教师嵌套弹窗、未登录 401）。
- 弹窗与菜单兼容：`node scripts/test-managed-exams.mjs --image=postgres:17.11-alpine3.23 --suite=allocations`（8/8 通过，Chrome + WebKit）；`pnpm test:photo-web`（首次 36/36 通过；最终复测 35/36 通过，phone 端 `photo.spec.ts:53` 出现 1 次 5s 解题等待超时，双端 `Dialog` 焦点/Esc/删除用例均通过）。
- 静态边界、文档与全量类型检查：`pnpm lint && pnpm typecheck`（退出码 0）。
- 未执行：Android/iOS 真机原生相机与返回手势实测、云端部署验收。
