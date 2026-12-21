# 腾讯云轻量服务器的在线题图存储

适用于已将 COS 目录授权给轻量服务器的中心考试部署。同机进程共享该目录的读写权。当前入口见[腾讯云入口](managed-exam-http-trial.md#当前腾讯云入口)，考试 API 检查登录和题图归属。

## 接入

1. 在轻量云控制台选择与服务器同地域的桶，授权专用目录。在其中划出题图前缀，与历史备份分开。例如桶内授权目录为 `solveflow/data`，题图前缀可用 `solveflow/data/exam-media`。
2. 在该前缀下创建空对象 `.solveflow-storage-v1`，设置自定义元数据 `x-cos-meta-solveflow-store: exam-media-v1`。从应用容器执行 HTTPS HEAD，核对 200 和元数据。从实例外匿名 GET 同一标记应返回 403；同时用合成文件实测实例内的写入、读回和删除。
3. 在两个入口各自的私有配置中替换 `storage`。下例中的桶名须换成实际值。API、worker 和 events 使用同一前缀，容器可通过 HTTPS 访问 COS。

```json
{"type":"lighthouse-cos","region":"ap-shanghai","bucket":"example-1234567890","prefix":"solveflow/data/exam-media"}
```

服务直接访问该前缀。服务器挂载目录可以用于查看文件；仅挂载不会改变应用的存储配置。启动报 `LIGHTHOUSE_COS_PREFIX_UNAVAILABLE` 时，逐项核对实例授权、地域、完整前缀和标记元数据。

## 迁移与回退

1. 从数据库列出 ready 对象及其长度和 SHA-256，按原键从旧存储复制，逐个从 COS 读回比对。使用隔离数据库、合成账号和真实 COS 验证上传、重复请求、三种尺寸及跨学生拒绝。
2. 备份数据库，暂停两个入口的写入并排空工作进程。根据数据库补齐复制期间的增删，再检查对象清单。切换四个应用容器。用 `docker compose --profile tools config --images` 核对维护镜像，并在完整配置中确认 `migrate` 和 `bootstrap` 均指向支持 COS 的版本。记录镜像、Compose 覆盖和旧配置。
3. 核对两个外部入口、业务数据摘要和生产容器对历史题图的读取。后续部署沿用当前发布覆盖，备份时同时覆盖数据库和 COS 题图。
4. 回退前再次停写，将数据库当前引用的新增或变更对象从 COS 同步回旧存储并校验，核对删除状态，再恢复旧配置。完成人工复核前保留旧卷。实测数据及回执位置见[生产验收](../postmortem/2026-12-01-lighthouse-cos-media.md)。
