# 考试工作台的加载和缓存边界

日期：2026-12-13。状态：implemented。适用于中心考试的浏览器构建和公开静态资源。

## 背景

登录、教师和学生共用一个入口文件，未登录也要解析监控、作答与公式排版。构建已生成压缩文件，应用读取的却始终是原文。上游代理可再压缩，回环直连仍需传输原文。

## 决定

[构建](../../../../apps/exam-web/build.mjs)采用 [esbuild ESM 拆分](https://esbuild.github.io/api/#splitting)，按入口元数据引用脚本和样式，HTML 只预取静态依赖。[工作台](../../../../apps/exam-web/src/browser/main.tsx)用 [React lazy](https://react.dev/reference/react/lazy) 在确认身份后加载对应视图，失败保留手动重载入口。公式组件按内容加载，等待或失败时 React 显示转义文本。模块拆分不承担鉴权。依赖升级或导入写法变化可能影响静态分析，浏览器回归检查登录页脚本解压后体积。

[服务](../../../../apps/exam-web/src/server/service.ts)仅在公开白名单路径选择构建时的 br 或 gzip 文件，沿用现有客户端的编码质量解析。缺少副本回退原文，读取错误仍交给错误处理器。哈希文件和带版本的解码器可长期复用，入口禁止存储，无哈希资源重新验证。协议见 [HTTP Cache-Control](https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Headers/Cache-Control)。

在考试浏览器构建中，esbuild 对 `import { z } from 'zod'` 保留了整个命名空间。仅在浏览器入口和共享契约的构建输入中改为 `import * as z from 'zod'`，让构建器能按属性移除未引用的代码。保留同一包的公开导出和默认错误语言。见 [Zod 命名空间讨论](https://github.com/colinhacks/zod/issues/6050)及 [esbuild 静态分析](https://esbuild.github.io/api/#tree-shaking)。原生与服务端构建保持原样。

## 放弃的方案

直接改动共享契约的源文件会影响其他发布包。保留单文件会使每个角色支付全部下载成本。预加载全部分块也会抵消收益。

## 后果与限制

当前方案在第一次展示公式时多一次请求，发布时须保留前一版本的分块。私有 API、题图和会话沿用原授权与缓存边界。

## 验证

[回归](../../../../apps/exam-web/src/server/session-and-materials.integration.test.ts)检验编码、失败恢复与身份请求次数。
