# 媒体指纹 Chrome 插件 3a

插件默认在未授权状态。通过工具栏弹窗为当前站点授权，或在设置按地址授权单独的媒体源。弹窗和设置都可撤回授权。Chrome 的域名匹配不区分端口，插件另外按完整源（协议、主机、端口）检查访问范围。配置只保存在本机。页面结果和 URL 摘要仅在浏览器会话中存放，原网址、Cookie、查询参数和索引候选详情均不进本机消息。

在已授权页面找到普通媒体后，插件请求 `HEAD`，再读取不超过 256 KiB 的开头字节，用 Web Crypto 生成 SHA-256。本机只接收大小和片头摘要。`疑似已收录（只依据大小和开头）` 对应归档成品候选。前缀命中的来源别名显示 `疑似见过此来源（只依据大小和开头）`，旧条目的未知角色另有提示。`浅查未命中` 表示这一次浅查没有候选。

工具栏可跳过成品命中提示、提示、或显示 `暂未开启更深核验`。每个站点可覆盖默认设置。HLS/DASH、媒体片段、受保护视频只提示状态。blob 视频可显示同帧唯一来源候选，多个候选时显示无法确认。跨帧记录不作为该视频的来源。图片尺寸至少 96×64；`srcset` 选择同一集合中最大 `w` 或 `x` 档。网络观察采用只读 WebRequest，图片资源可辅助区分，主动浅查仍要求普通媒体元素。

请求采用无 Cookie、无 Referer、手动重定向模式。计量记录插件发起的请求和 Fetch 流实际交给插件的响应体字节。错误响应在读取正文之前被丢弃时，浏览器网络栈仍可能已收到部分字节，回环服务端另存已写出的正文量。限制为每项最多两次媒体请求、同时两项，单页最多 12 项，每分钟最多 24 项。同文档内结果通过会话状态去重，切换文档、撤权和确认受保护时会停止旧工作。

## 构建和检查

从仓库根目录执行。需要 Node.js 22+、TypeScript 7.0.2 和 BCA 2.6.0。Chrome 最低版本为 121。插件随源码保存现有协议类型快照，构建直接检查这些类型。

```sh
MFP_RUN=$(mktemp -d /tmp/mfp3a.XXXXXXXX)
node mfp-extension/tools/build.mjs --check
node mfp-extension/tools/build.mjs --output "$MFP_RUN/unpacked"
node mfp-extension/budget.mjs
MFP_UNPACKED="$MFP_RUN/unpacked" node --test mfp-extension/tests/*.test.mjs
```

## 临时加载与合成验收

在独立的空白 Chrome 配置打开 `chrome://extensions`，开启开发者模式并加载 `$MFP_RUN/unpacked`。当前仓库没有本机宿主。浅查需要宿主时显示「本机宿主或服务未连接」，无法取得索引候选或隔离资格。

以下检查需要 FFmpeg（含 libvpx）和支持 `Extensions.loadUnpacked` / `Extensions.triggerAction` 的 Chrome。检查使用新建的临时配置、纯合成页面和回环端口。

```sh
node mfp-extension/tools/accept-chrome.mjs --unpacked "$MFP_RUN/unpacked" --output "$MFP_RUN/browser"
```

实现引用 [Chrome Native Messaging](https://developer.chrome.com/docs/extensions/develop/concepts/native-messaging)、[Chrome 权限](https://developer.chrome.com/docs/extensions/reference/api/permissions)、[Chrome WebRequest](https://developer.chrome.com/docs/extensions/reference/api/webRequest) 和 [DevTools Extensions](https://chromedevtools.github.io/devtools-protocol/tot/Extensions/)。

## 小型普通 Blob 视频的来源证据

在同一个获准文档和帧内，WebRequest 观察普通视频的完整 200 响应，仅接受明确的类型、大小、无压缩和单一 SHA-256 Content-Digest。播放中的普通 Blob 可通过有界本机 Range 读取进行比较。每文档至多四个对象，每个最多 32 KiB。插件不会为该比较重请求媒体服务器。UI 提供随机会话资源 ID，并区分内容吻合与候选。内容吻合依赖响应声明的摘要，表示类型、大小和 SHA-256 一致，无法区分未观察到的同字节副本，也不能证明网页 JavaScript 调用链。流清单与未提供匹配证据的资源只显示候选 ID。切换文档、撤权和受保护状态会使相关证据退出显示。

[Content-Digest 标准](https://www.rfc-editor.org/rfc/rfc9530.html) · [Blob URL 与 Range](https://developer.mozilla.org/en-US/docs/Web/URI/Reference/Schemes/blob)
