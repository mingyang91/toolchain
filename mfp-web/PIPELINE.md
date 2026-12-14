# 078 网页跟随画面与只读协议

仅说明当前实现，不含运行实例数据。Chrome 按需启动专用 Native Messaging 子进程，通过标准输入输出收发长度前缀 JSON，进程内以匿名 UnixStream 对连接只读引擎。没有常驻进程、公开监听或生产接口。

## 能力与入口

- host::run 核对注册来源、用户目录、只读配置和索引状态。检查模式仅给 readonly、complete、cursor、files、pending、backend、eligible。store::Engine::new 只以 ReadOnlyDatabase 打开已关库副本，核表、计数、完整性和库代。禁止初始化、修复、写入、文件操作命令、字节浅查和通用查询。
- web::native 和 Web 的请求校验与 result 投影是网页边界。host::companion 连接内部引擎。input::decode、extract::Inference::run、compare::compare 负责解码、提取、冻结的强判定。Engine::search 按独立内容检索，核对候选原件并处理歧义，compare::hint 仅提取附加时序，review::signals 在强结果截断前汇总。Engine::review 和 files::recheck 负责当代重验。内部结果不可原样交给扩展。
- content 的 playedVideo 只取授权前台的实际播放帧，playbackWindow 按首帧时刻和相对时间打包静音画面。worker 只送一窗，分片传输不代表多窗。图像入口只收现有 IMG。score 的 History 在扩展内累计，页面不接触候选和凭据。

## 字段

| 操作 | 请求 | 结果 |
| --- | --- | --- |
| 通用 | v、id、op、timeout_ms | v、id、ok，成功为 result，失败为 error、clear |
| hello | 无附加字段 | ready、protocol、max_frame |
| begin | job、windows、meter。单窗含 track、origin_ms、valid、bytes、time_base。meter 含 bytes、requests，均须为零 | job |
| chunk | job、window、seq、data，顺序发送内存编码 | job |
| finish | job | status、identity、revision、received、meter、visual_windows、unavailable_windows、audio_unavailable_windows、meta、hits、signals、competition、truncated |
| cancel、revoke | 取消带 job，撤权无附加字段 | 按操作返回 job、cancelled、clear |
| check | ticket、revision | valid、b、a、relation、revision、low。low 需同库同件、登记凭据、完整字节、发布状态、尺寸时长及码率等均符合才返回 original_bytes、avg_bps、duration_ms |
| preview | ticket、revision、side、frame，仅库侧已授帧 | ms、jpeg，限扩展界面临时显示 |

visual_windows 的 track、range、status、samples、usable、coverage 决定能计入的实际时间。hits 至多十项，包含临时 b、state、relation、accepted、pdq、sscd、routes、segments、ambiguity、ambiguous、still、coverage_q、gaps、gaps_r、frames、right 等。仅通过、原件就绪、无歧义且有预览帧的强匹配可带 ticket。网页只发静音，保留的声音兼容字段不产生音频证据。

competition 是当前窗内有可用时序线索的不同内容数，按内容去重后再截断。signals 按 support 降序至多十二项，truncated 标明是否截断。每项仅 key、span、direction、rate、offset、support、ambiguous、unverified。时间拟合为参考时刻等于倍率乘查询时刻再加偏移。每内容仅保留一组对齐。候选存在不意味着被接受，弱信号无票，不授预览或替换资格。

## 作用域和失效

同次连接生成随机盐。revision 对库和游标作会话投影，key 对内容和库代作会话投影，b 是临时文件别名。跨连接不能用别名关联。外票保留内部票、库代、文件、关系、帧限制，验证时还需内部所有者、有效期、登记状态和文件复核。连接失效、取消、撤权、库代变化、来源或文档变化均不能沿用相应凭据。插件断线清弱组和预览，只有同一文档同一资源的强标签可短时恢复，不构成新授权。此包只挂载一份锁定快照，不支持在线换库。

## 全合成的逐步对照

以下为虚构的协议形状，用于离线测试。它们不是一次实测的录包。尖括号内容全部由测试进程在内存中替换。数字占位替换成数值，内容占位不得从生产、个人账号或已有回执复制。例中结果只列本步关心的字段，实际应保留完整回包。用独立测试库和一次性本机进程，禁止向当前只读宿主发建库命令。

1. 用 FFmpeg 的 lavfi 输入 `testsrc2=size=384x216:rate=24:duration=12`，叠加 `drawbox=x=22:y=40:w=70:h=44:color=orange:t=fill`，无声，libx264，yuv420p，生成一段只含测试图的参考视频。由独立测试建库流程只收这一件，关库，准备只读副本及测试来源绑定。初次不配回执。让测试播放器从开头正常播放 6 秒，用 playedVideo 和 playbackWindow 取得合成体。也可单测协议，直接取同一合成视频前 6 秒的无声封装。为单测弱证据，另从同一合成视频取约 1.1 秒连续动态画面，只经协议送入。侧栏主动拒绝短于 3 秒的画面，不要为短窗改产品。若合成图过于重复，可增加移动图案，检查实际支持点及歧义。弱窗不保证必有候选，固定分支用下述虚构回包做断言。
2. 每条消息是一个 JSON 对象。自行操作 stdio 时在 UTF-8 字节前放四字节本机小端长度，含前缀不超过 524288 字节。Chrome Native Messaging 由浏览器处理前缀。连接只握手一次，依 id 配对，所有新请求都换 id。

```json
{"v":2,"id":"<HELLO_ID>","op":"hello","timeout_ms":6000}
{"v":2,"id":"<HELLO_ID>","ok":true,"result":{"ready":true,"protocol":2,"max_frame":524288}}
```

3. 每个片段分别 begin、chunk、finish，先弱窗再强窗。每次新 job。下例取合成体首帧时间为零，valid 末端填实际时长毫秒。bytes 填整个内存体的字节数，最多 16 MiB。meter 仅表示插件额外网络读取，保持全零。单条 chunk 是至多 262144 个原始字节的标准 Base64，seq 从 0 连续递增，按回包确认后再发下一条。所有片加起来必须与声明字节数完全一致。

```json
{"v":2,"id":"<BEGIN_ID>","op":"begin","job":"<JOB>","windows":[{"origin_ms":0,"track":"video","time_base":[1,1000],"valid":[0,"<MS>"],"bytes":"<N>"}],"meter":{"bytes":0,"requests":0}}
{"v":2,"id":"<BEGIN_ID>","ok":true,"result":{"job":"<JOB>"}}
{"v":2,"id":"<CHUNK_ID>","op":"chunk","job":"<JOB>","window":0,"seq":0,"data":"<BASE64_SYNTHETIC_CHUNK>"}
{"v":2,"id":"<CHUNK_ID>","ok":true,"result":{"job":"<JOB>"}}
{"v":2,"id":"<FINISH_ID>","op":"finish","job":"<JOB>","timeout_ms":58000}
```

4. 弱窗示意。下方时刻只是虚构对齐示例。检查竞争数大于等于返回的不同候选数，不能由 signals 推出 accepted，未通过行不得含 ticket。共同开头测试可用一组同开头后半不同的独立合成参考，竞争数超过十二时应截断而不下调总数。

```json
{"v":2,"id":"<FINISH_ID>","ok":true,"result":{"status":"insufficient","identity":"unknown","revision":"<REV>","received":"<N>","meter":{"bytes":0,"requests":0},"visual_windows":[{"window":0,"track":"video","range":[0,1100],"status":"comparable","samples":3,"usable":3,"coverage":[[0,1100]]}],"competition":1,"truncated":false,"signals":[{"key":"<KEY>","span":[0,500],"direction":0,"rate":1.0,"offset":0,"support":2,"ambiguous":false,"unverified":false}],"hits":[{"b":"<B>","state":"ready","accepted":false,"segments":[]}]}}
```

5. 用另一 job 送足够长的合成体。强窗示例为无歧义片段，frames 是查询与参考的时间对，实际不可自行指定命中时刻。以返回的同连接 ticket 和 revision 重验，核对 b、relation、valid 及 revision 后才能使用 preview。UI 应在每次预览前重新 check。

```json
{"v":2,"id":"<STRONG_FINISH_ID>","ok":true,"result":{"status":"matched","identity":"unknown","revision":"<REV>","received":"<N>","meter":{"bytes":0,"requests":0},"visual_windows":[{"window":0,"track":"video","range":[0,6000],"status":"comparable","samples":12,"usable":12,"coverage":[[0,6000]]}],"competition":1,"truncated":false,"signals":[{"key":"<KEY>","span":[0,5500],"direction":0,"rate":1.0,"offset":0,"support":12,"ambiguous":false,"unverified":false}],"hits":[{"b":"<B>","state":"ready","relation":"partial","accepted":true,"ambiguity":null,"ambiguous":[],"still":null,"segments":[{"q":[0,5500],"r":[0,5500],"scale":1.0,"orientation":0,"votes":12,"joint":false}],"frames":[[2000,2000]],"ticket":"<TICKET>"}]}}
{"v":2,"id":"<CHECK_ID>","op":"check","ticket":"<TICKET>","revision":"<REV>"}
{"v":2,"id":"<CHECK_ID>","ok":true,"result":{"valid":true,"a":null,"b":"<B>","relation":"partial","revision":"<REV>","low":null}}
{"v":2,"id":"<PREVIEW_ID>","op":"preview","ticket":"<TICKET>","revision":"<REV>","side":"b","frame":0}
{"v":2,"id":"<PREVIEW_ID>","ok":true,"result":{"ms":2000,"jpeg":"<BASE64_JPEG_OF_SYNTHETIC_FRAME>"}}
```

6. 低码率只测独立测试库的可信回执分支。使用合成参考的同库同件、登记凭据、上传完成、原字节一致、尺寸、编码、时长和字节总数经独立测试流程核实的回执，且总平均码率低于每秒两百万比特。缺一项即 low 为空。核算值为字节数乘 8000 除以时长毫秒向下取整。没有可信测试回执时只做虚构回包测试，不伪造发布记录。回执阳性也不能单独触发替换提醒。

```json
{"v":2,"id":"<CHECK_LOW_ID>","ok":true,"result":{"valid":true,"a":null,"b":"<B>","relation":"partial","revision":"<REV>","low":{"original_bytes":true,"avg_bps":"<TEST_AVG_BPS>","duration_ms":"<TEST_DURATION_MS>"}}}
```

7. 每个失效分支独立开新会话获得测试票。持有当前票但传错库代返回 stale。新连接先握手再带旧票 check 或 preview 返回 expired。只读登记件在独立测试样本中人为缺失时应为 unverified 且不能有票。错误包 clear 为真，客户端清理票与弱证据。revoke 后丢弃整个会话。不得把错误清理或重新握手当成成功识别。

```json
{"v":2,"id":"<STALE_ID>","op":"check","ticket":"<TICKET>","revision":"<WRONG_REV>"}
{"v":2,"id":"<STALE_ID>","ok":false,"error":"stale","clear":true}
{"v":2,"id":"<EXPIRED_ID>","op":"preview","ticket":"<PREVIOUS_TICKET>","revision":"<PREVIOUS_REV>","side":"b","frame":0}
{"v":2,"id":"<EXPIRED_ID>","ok":false,"error":"expired","clear":true}
{"v":2,"id":"<END_ID>","op":"revoke"}
{"v":2,"id":"<END_ID>","ok":true,"result":{"clear":true}}
```
