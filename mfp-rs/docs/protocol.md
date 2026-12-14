# mfp 2 · 本机协议 2

## 1 启动
在空的私有临时目录内操作。ROOT 是已物化输入目录，STATE 是另一个 0700 目录，MODEL 是已批准的本机模型，EXT 为 32 位 a-p 扩展 ID。路径使用绝对路径。下文的 <ARCHIVE_DIR> 和 <INBOX_DIR> 由本机调用方替换为两个独立目录，示例中的媒体、来源和身份全部为占位值。
```sh
mfp init "$STATE" "$ROOT" "$MODEL" "$EXT" metal
mfp serve "$STATE"
# 另一个终端
echo '{"v":2,"id":"1","op":"status"}' | mfp call "$STATE"
mfp register "$STATE" "$EMPTY_NATIVE_MESSAGING_HOSTS"
```
init 最后一个参数也可用 cpu。serve 独占，stdout 一行 {"ready":true} 后可查，启动错误退出非零。call 每行一个请求和一个响应，直到 EOF。服务未运行时按需启动。register 仅写指定隔离目录的 org.local.mfp.json 与 STATE 内宿主副本，Chrome 传入 chrome-extension://EXT/。可直接用 STATE/mfp chrome-extension://EXT/ 测。原生双向为 4 字节 LE 长度 + UTF8 JSON，含前缀最多 524288 字节。首条必须 hello。断开、撤权、超时、任何错误立即撤图，忽略已取消的迟到结果。所有 id 为非空短字符串，连接内唯一。可加 timeout_ms，默认 120000。以下省略通用外壳时仍需 v,id,op。成功 {"v":2,"id":"1","ok":true,"result":{...}}，失败 {"v":2,"id":"1","ok":false,"error":"conflict","clear":true}。超大输入可直接断开。

## 2 本机专用
```json
{"v":2,"id":"1","op":"put","tx":"t1","file":"A","expect":null,"rel":"a.mp4","class":"local","eligible":true,"materialized":true,"source":{"provider":"site","kind":"video","scope":"domainHash","key":"objectHash","size":700,"coverage":[{"source":[6000,18000],"product":[0,12000]}]}}
{"v":2,"id":"2","op":"batch","items":[{"tx":"t2","file":"B","expect":null,"rel":"b.jpg","materialized":true}]}
{"v":2,"id":"3","op":"query","rel":"clip.mp4","materialized":true,"audio":false}
{"v":2,"id":"4","op":"events","after":0}
{"v":2,"id":"5","op":"resume"}
{"v":2,"id":"6","op":"withdraw","tx":"t3","file":"A","expect":"STATE_TOKEN"}
{"v":2,"id":"7","op":"status"}
```
put 全量替换。expect 首次 null，后续传上一 token。tx 重放同回执，换载荷或错误 expect 报 conflict。rel 仅根下普通文件，../ 或 URL 拒绝。class 默认 unknown，可用 local/photos/cloud/live。eligible 默认 false，仅明确可恢复的本机件为 true。put 和 query 只有 materialized 显式 true 才读文件，put 可附 sha256 校验。source 可省，四字段做身份，scope/key 由调用方先匿名化。coverage 为来源和成品原轴半开毫秒区间对数组，未知省略。source 可加 digest 同下。put 回 {file,token,content,reused,state,cursor}，content 为 sha256 或 null。state pending/ready/unmaterialized/withdrawn。批次按项提交，回 {items:[回执...]}，失败可重放。可给 put 加 defer:true 暂不回查。resume 补回查。status 回 {files,contents,pending,...}，events 回 {events:[{cursor,utc_ms,file,state,...}]}，按最后 cursor 续读。

## 3 浏览器原生入口仅供本地审阅

以下约束适用于 RC7 之后的隔离开发版和第 15 节的新版。RC7 封存件仅作历史对照，仍允许旧版查询和取样。新版本一律使用独立空库，不复用 RC7 的旧边。登记和启动命令不变。浏览器只允许以下六种审阅操作及第 14 节的两种本机预检操作，通用字段为 v、id、op、timeout_ms。首条必须是 hello。groups 和 members 可选 after、revision。原生 check 必须传 revision 及 ticket 或 binding 之一。原生 preview 必须传 ticket、side、frame、revision。revoke 只清理当前连接。其他操作、路径、额外字段均拒绝。网页取样、来源查找、导入和修改不能通过原生口发起。浏览器端只收审阅用信息，原始路径、来源与摘要仍由本机侧重验取得。

```json
{"v":2,"id":"h","op":"hello"}
{"v":2,"id":"g","op":"groups","after":0}
{"v":2,"id":"m","op":"members","after":0}
{"v":2,"id":"p","op":"preview","ticket":"T","side":"b","frame":0}
{"v":2,"id":"r","op":"check","ticket":"T"}
{"v":2,"id":"z","op":"revoke"}
```

hello 回 {ready:true,max_frame:524288}。握手后若用原生口发送下列本机请求，返回如 {"v":2,"id":"s","ok":false,"error":"denied","clear":true}。不会建立暂存任务或访问索引。

### 3.1 本机专用查询及片段测试

用 mfp call STATE 顺序传入 JSONL。可取消未完成上传。要在 finish 执行中取消，使用同一用户的 STATE/socket，首字节 0 表示本机，逐帧读写 4 字节 LE 长度和 JSON，以 id 匹配异步响应。浏览器宿主使用首字节 1，不能选择本机模式。见 app/tests/stream.mjs。

```json
{"v":2,"id":"s","op":"lookup","source":{"provider":"site","kind":"video","scope":"domainHash","key":"objectHash"}}
{"v":2,"id":"d","op":"lookup","size":12,"digest":{"alg":"sha256","whole":true,"hex":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"}}
{"v":2,"id":"b","op":"begin","job":"J","windows":[{"track":"av","origin_ms":6000,"valid":[0,5000],"time_base":[1,1000],"bytes":3}],"meter":{"requests":1,"bytes":3,"playing":"360p","selected":"720p"}}
{"v":2,"id":"c","op":"chunk","job":"J","window":0,"seq":0,"data":"YWJj"}
{"v":2,"id":"f","op":"finish","job":"J"}
{"v":2,"id":"x","op":"cancel","job":"J"}
```
lookup 还可给 size + head + 可选 tail，均为 min(262144,size) 字节 SHA256 小写 hex。digest.alg 可为 sha256/sha1/md5，whole 仅明确全件才 true。回 {hits:[{file,evidence:[source|head|ends|whole|source_whole],coverage,meta}]}。来源与字节证据各自独立。

begin 接收 1–8 个自包含编码文件（如 MP4 含 init、WebM、JPEG、AAC，最多四窗各两轨），合计最多 128 MiB。track=av/video/audio/image。time_base 固定毫秒 [1,1000]，origin_ms 为首个解码时间在候选原轴的位置，valid 为扣去前滚后相对首时间的有效半开区间，图片 [0,0]。meter.requests/bytes 为输入分块统计，playing/selected 可省。chunk 按 window 各自从 seq 0 连续标准 base64，每块原始最多 360 KiB。begin/chunk 回 {job}。finish 回深查结果，meter 原样并另报 received（解码前实际媒体字节数）。缺块、错序、非法范围失败。上例 abc 特意验证 decode 失败，正例用真实媒体替换 bytes 和 data。本机 socket 可在 finish 期间发 cancel。revoke 使本连接授权失效。原生发 put/query/任意路径均拒绝。

## 4 深查与审阅
query 和 finish 回 {identity,hits:[...]}，identity=same 仅直接整件，其余 unknown。hits 按视觉优先。groups 回 {groups:[...],next}，after 初始 0，next=null 结束，每组仅一条直接边，禁止传递。单条结构示例
```json
{"a":"A","b":"B","relation":"contained","identity":"unknown","segments":[{"q":[0,12000],"r":[6000,18000],"scale":1.0,"orientation":0}],"audio":[],"ticket":"T","frames":[[3000,9000],[6000,12000],[9000,15000]],"eligible":false,"left":{"size":100,"width":640,"height":360},"right":{"size":200,"width":1280,"height":720}}
```
a 为候选（外部 null），b 为库内 file。q=a 原轴，r=b 原轴，scale=dr/dq，orientation 为 a 向 b 顺时针 0..3 个直角，4..7 先水平镜像。relation=bytes/full/jpeg/contained/contains/partial/screenshot/audio_only/unknown/live，contained 表示 a 在 b 内，contains 反之。抽窗最多 partial。仅音频或无可比画面 identity 必为 unknown，音频定位只读 audio 数组 q,r,scale,votes。meta/left/right 可有 size,width,height,codec,fps,duration_ms,bitrate，缺失或 null 为未知。eligible 只代表本机字节复核优先资格，不能直接处置。

ticket 为不透明临时凭据，可为空。frames 是可选帧对的毫秒坐标。preview 仅接收从 0 起的 frame 序号及 side=a/b，外部命中只给 b，回 {jpeg:标准base64,ms}。check 用于确认及每次导出前重验，回 {valid:true,a,b,eligible,relation}。越界、错侧、失效、权限撤回均失败且 clear=true。插件保存人工决定及决定 ID，媒体侧执行前再 check。服务不移动文件。

## 5 增补 2.1（v 仍为 2）

init 的 ROOT 也接受 JSON 字符串 {"archive":"<ARCHIVE_DIR>","inbox":{"dir":"<INBOX_DIR>","query_only":true}}。put/query 传 root 键名，单目录默认 default。sources 数组与 source 可并用，每条独立返回到 lookup hits[].sources（仅匹配来源的 coverage,size,evidence），不混用成品 size。groups 回 revision，翻页传 revision，过期报 stale。groups[].binding={library,a,b,ta,tb,relation,proof} 为稳定直接边及双方状态标记，check 可在同代用 binding 代替 ticket 重验，回新 ticket。另有 components 数组，按完整边连通分组，成员含 file,token,state，绝无传递凭据。大组可用 op=members 加 after 和 revision 单独分页，回 members 数组，每人带 component。hits/groups 的 score 为 0–1 视觉匹配分或音频候选分，pdq 为最小汉明距离，sscd 为最高余弦，无证据为 null。sampled 指抽窗，gaps 为未解释的候选有效区间。音频 evidence 在 audio[].route,votes，整件字节事实 bytes 为布尔。

每来源可给 head,tail（规则同上），digest 与 digests 数组可并用。events 含 library,cursor,utc_ms,tx,phase。check 本机额外回 files 两侧归属、状态和 blocked。query/finish 的 hits 含前五候选（不足如实），accepted 为视觉接受，status 取 matched/no_match/no_visual/insufficient，另有每路 routes 和 coverage_q,coverage_r。

## 6 首包细节
本机 check 可加 revision，原生 check 和 preview 必须加 revision。check 返回 library、revision、segments 和 manual.a/manual.b 的 allowed、reason。eligible 仅整件字节自动优先，手工另查 manual。无画面返回 no_visual，identity 和 relation 都 unknown，accepted=false；audio[].accepted 仅单对音频证据。可比画面下仅音频命中为 audio_only。候选原序按视觉接受、分数、文件号排序，一条内容的副本见 files，最多十条内容。put 返回提交时回执，默认先回查再响应，取最新状态请读 events/status。原生 ticket 限连接，断线后用 binding 重验。

## 7 第二包
status.ready 表示服务已启动，关系完整度使用 status/groups/members 的 complete 和 pending。同代翻页回传 revision。pending 非零禁用自动和人工资格。check.manual 仅对可重验的整件直接关系逐侧给资格，partial、截图、包含、live 和仅音频全部只读。events 可带 library，跨库和越界报错，cursor 是本页最后一项（空页为 after），high_water 为本次快照最新事件号，has_more 表示尚有下一页。batch 最多 512 项，按序逐项处理，items 内含 tx、file、ok 与回执或 state=failed、error，逾期未尝试为 unattempted。已登记失败的 tx 保留载荷摘要，原样重试且条件恢复可成功，同一失败仅一条事件，修改载荷须换 tx。

## 8 第三包
新 STATE。查询以直接视觉接受优先，分数相同时按实际覆盖和整件证据排序，音频候选另列。多窗位置按各段直接支持及跨窗一致性消歧，同等支持的冲突区间保留在 ambiguous，不授予预览。只在查询临时补充 PDQ，持久时序仍为 2 fps，回查复用对应特征。原件变化可返回 unverified。inspect 仅本机，输入 file，回 record、facts、current、revision。窗口音频不可解码时给 unavailable_windows，缺块仍报错。若要以真实首尾字节合成全件摘要，用 begin 的 range_size（原件长度）代替 windows，并按 window 0、1 传入头、尾各 min(262144,range_size) 字节，finish 得 lookup 结构和 received、meter。仅两范围覆盖全件且交叠字节一致才计算整件 SHA-256。请求 ID 仍由客户端分配。单张抽样图片只判局部视觉证据。

## 9 第四包（仅工作区增补，不改第三包）

协议版本仍为 2。status 新增 model_busy。模型锁不可用时 model_busy=true 且 model_loaded 和 metal_bytes 均为 null，不能据此推定模型已加载或分配为零。空闲可读时 model_busy=false，后两项分别为布尔和字节数。query 新增 search_us，非缓存提取的 meta.timing_us 给出 decode、describe、inference 和 audio 微秒，推理含排队和首次加载，均为墙钟时间。

短窗各自不足 1500 ms 时，只有在至少三窗、至少四个互不重复的原轴锚点、有效总时长不低于 1500 ms、方向和线性时间对应一致且无画面反证时才能给联合定位。分段另有 joint=true，每段只允许在本窗内。不同偏移同等支持时返回 insufficient 和 ambiguous 中的候选段示例，不能将它们视作已命中、可预览或可操作。只有存在已接受的视觉关系才回 matched。此项只影响窗口查询，不改变持久化抽样率。请用新 STATE 与旧包隔离。

## 10 第五包（协议 2，新库必需）

- init 回 device，对已有私有 STATE 执行 `mfp diagnose STATE` 可直接检查设备，无需服务或网络。status 也含 device。请求 Metal 而进程不可见该设备时返回 requested=metal、available=false、backend=null、error=metal_unavailable。实际需要新推理时明确报错，不代用 CPU。available 只是设备可见，不保证模型已加载。
- origin_ms 为有符号整数。图片的原点和有效区间均为零。视频、音频有效范围为片内非负毫秒 [lo,hi)，lo < hi ≤ 120000。加原点后两端必须在 [0,86400000] 且不溢出。例如 origin_ms=-500、valid=[500,5500] 只授权原轴 [0,5000)，valid=[499,5500] 报 range。前滚帧不投票和取图。若已识别的轨道在有效窗内无可解画面，归入 unavailable_windows，无可比画面仍为 no_visual。
- jpeg_reconstruction=true 指重建完整 JPEG 的 SHA-256 与另一侧整件相等。relation=jpeg 时 bytes=false，eligible=false，两侧 manual.allowed=false。图像看似相同而没有整件重建证明时不能报 jpeg。字节相同仍按 bytes 及原件政策独立核验。
- 每个候选仅凭其直接证据接受。当短窗在一件中有多个冲突偏移，另一件只靠相同窗、相同方向及不更多的票数时，另一件也保留 ambiguous 候选段、ambiguity=shared_windows，撤销已定位段和取图凭据。独立明确的长段不受该检查影响。静止画面若不能唯一定位，返回 partial 和 still={q:[[起,止]],r:[[起,止],...],alignment:"undetermined"}，不给虚构时间对应和预览。可在两侧找到同一静止区间及前后不同的定位锚点时，segments 中 hold 是支持时长的区间，不计重复票。裁剪是空间属性，完整覆盖短轴、长轴仍有缺口可判 contained 或 contains，空间裁剪不可据此变成 whole。
- 使用新空 STATE。索引结构变更为 pdq1-sscd9f26-i8-224-audiofp047-v5，旧目录报 rebuild。

## 11 第六包

仍用协议 2，在新 STATE 上构建 pdq1-sscd9f26-i8-224-audiofp047-v6。对多窗中的同一幅静止画面，still.q 逐窗列出实际有支持的原轴区间，still.r 列出参考画面持续区间。alignment=undetermined，两组区间没有一一对应关系。此类候选为 partial，identity=unknown，segments 与 frames 为空，无 ticket、无处置资格。画面不足以支持这种证据时可为 insufficient，无可比画面为 no_visual。查询的 meta.samples 来自最后一个有画面的解码窗，不能作为合计票数。

仅当一个较短的完整文件从固定画面中间切入或切出，在长文件内存在唯一相符静止区间，且转折点及动态一侧所有取样满足相同偏移和方向，才允许用单侧视觉证据定位该剪辑。至少三个独立动态点，不能据此判整件。hold 均以当前 q 侧为坐标。时钟差和定位精度受 2 fps 采样限制。多窗没有传输的空隙永不计入。

## 12 第七包，协议 2

RC7 对照的特征版本为 pdq1-sscd9f26-i8-224-audiofp047-v7。原有窗口合法性、meter、received 和 coverage_q 含义不变。对带 windows 的 finish 增加 result.visual_windows，按输入次序列出 track 为 video、av、image 的窗，编号 window 为请求 windows 数组的零基索引。纯音轨没有这一行。range 为 valid 加 origin_ms 后的原轴半开毫秒区间。samples 是有效区间内去重后的 2 fps 代表帧数，usable 为其中达到画面质量门槛的数量，coverage 仅列可比代表帧支持区间的并集，保留间隙。不计解码前滚或临时精核帧。单张图片使用 [0,0]。所有数值只说明取样可比性，不能当作关系证明。

- status=comparable 有可比画面，不能据此认定整窗可比或已命中。
- status=low_texture 已有解码帧但全都不可比，如黑场。此窗不进 unavailable_windows。
- status=unavailable 有效区间无解码画面，即使 av 音轨可用也把此窗的编号加入 unavailable_windows。无法解码的损坏输入仍可报 decode。unavailable_windows 也保留原先解不出的纯音轨窗号。
- 所有窗无可比画面时 result.status=no_visual，identity=unknown。混合窗的 no_match 仅指可比部分未命中。非唯一静止支持仅列 still，relation=partial、accepted=false、identity=unknown、segments 和 frames 为空，没有 ticket。等支持位置只列 ambiguous，relation=unknown、accepted=false，无唯一定位和取图。仅有这些证据时 result.status=insufficient。直接边、check 和处置资格遵守相同限制。

以下为示意字段。混合时第一窗已解码但低纹理，第二窗未取到视频帧，第三窗可比。
```json
{"status":"no_match","unavailable_windows":[1],"visual_windows":[{"window":0,"track":"video","range":[0,500],"status":"low_texture","samples":1,"usable":0,"coverage":[]},{"window":1,"track":"av","range":[1000,1001],"status":"unavailable","samples":0,"usable":0,"coverage":[]},{"window":2,"track":"video","range":[2000,2500],"status":"comparable","samples":1,"usable":1,"coverage":[[2000,2500]]}]}
```

meta.timing_us.overlap 是推理与读取、描述符提取重叠时间的估计，单位微秒，分项不宜直接相加。

补充轨道字段，finish 的 audio_unavailable_windows 只列声明为 audio 或 av 且在有效范围内未解出音频样本的输入窗号。音频禁用时为空。音轨是否得到可用指纹另看 routes.audio。纯音轨不列入 visual_windows。普通图片对视频的截图时间仅写在视频侧，若多个分离位置支持相当，同样只列 ambiguous、不授权唯一预览。

全件摘要一致时，若两侧音频指纹及时间完全一致，audio 中 exact_fingerprint=true，votes 是较长一路实际相等的条目数，prominence=null 表示未另作多偏移投票。仍要求至少 8 项且时长至少 2 秒。显式关闭音频时 audio 为空。同字节事实不替代视觉可比要求或文件权限检查。

同一读取视图中，多个活跃登记的设备和 inode 相同时，相关实物的手工资格为 false、reason=shared_file。与第三份独立副本配对时，这个实物仍受限，整条边的 eligible=false。独立侧仍须满足自身文件策略及当前直接关系。第三个 ID 引起的独立性变化也会改变 binding，旧凭据即使不带 revision 也要重新获取。硬链接的 nlink 检查继续生效，撤回别名后取当代新凭据再核实。

## 13 隔离开发版的缺口检查

CPU3 对照使用 pdq1-sscd9f26-i8-224-audiofp047-v7-gap-dev。新版另建空库，详见第 15 节。两轴分别审查代表帧，画面不可比、时戳缺采或明确相矛盾的区间从双方的映射里扣除。查询临时精核可以检出额外的低纹理段。gaps 和 gaps_r 表示未覆盖区间，不保证两次采样之间的逐帧结论。自动处置仍仅允许独立的字节副本，手工资格不因 partial 放行。预览仅在指定样本时戳实际解出时返回，不能用下一帧替代。空间裁剪候选按同一方向和裁剪区域核验对应邻帧，弱全局相似度不会盖过邻帧的直接几何证据。

遇到停顿时，短片和长片必须各有唯一的对应静止区间，并且已有动态片段定位。除完整静止证据外，每个存在的动态侧都要分别有至少三个时间互异的锚点和一致的时差，转折及动态时差须可用同一时钟解释。拒绝跨过低质量、冲突或缺帧区间。该补充仅用于较短的非抽窗片段，不授予整件或隔离资格。

## 14 隔离开发版的本地预检和代次

本机先在 init 的 ROOT 映射中声明只读待查目录，例如 {"library":"<ARCHIVE_DIR>","inbox":{"dir":"<INBOX_DIR>","query_only":true}}。只能在用户已选择并看过单件质量、确认已物化后，用 mfp call STATE 执行 offer。可附完整 sha256，缺省时在领取时计算。链接、占位文件、未知物化、越界和普通入库根一律拒绝。不会入库，不写事件。原有本机 query 仍可用。

浏览器显式点选后发送 offers，只列本机已授权且仍有效的项目。items 为空时提示先用本机提供待查件。用户另行选择项目后，同一连接发送 preflight，必须带本次列出的 ref 和 revision。无上传、路径、缩略图、操作资格、凭据或入库。库内 b 是文件 ID。hits 保留查询顺序、实际接受、各路证据、原轴区间和缺口，eligible 恒为 false，不返回 frames、ticket、binding、manual、files、来源或摘要。无可比画面的 identity 和 relation 均 unknown，音频单列。浏览器不保存清单和结果，离开或出错立即清除。

每个引用最多领取一次，最多同时保留 32 件。expires_ms 为 UTC Unix 毫秒，寿命最长 900000 毫秒。服务在有有效引用时保持可用，模型仍按原空闲策略回收。失效后不复用，重启清除全部引用。timeout_ms 缺省 120000，上限 3600000，preflight 实际不得超过剩余授权时长。客户端应发送不超过 expires_ms 减去当前毫秒数的值，过期不发请求。参数越权报 denied，无效或非本连接列出的引用报 expired，代次不符报 stale，超时报 timeout。核对失败须重新选择和授权。

下列为结构示例，令牌和时刻为占位。成功的 preflight 示例对应空库。初始 hello 见第 3 节。

```json
{"v":2,"id":"o","op":"offer","root":"inbox","rel":"checked/a.jpg","materialized":true,"reviewed":true}
{"v":2,"id":"o","ok":true,"result":{"ref":"X","label":"a.jpg","size":1234,"expires_ms":1900000000000}}
{"v":2,"id":"l","op":"offers"}
{"v":2,"id":"l","ok":true,"result":{"library":"L","revision":"L-0","items":[{"ref":"X","label":"a.jpg","size":1234,"expires_ms":1900000000000}]}}
{"v":2,"id":"p","op":"preflight","ref":"X","revision":"L-0","timeout_ms":30000}
{"v":2,"id":"p","ok":true,"result":{"library":"L","revision":"L-0","identity":"unknown","status":"no_match","hits":[]}}
{"v":2,"id":"again","op":"preflight","ref":"X","revision":"L-0"}
{"v":2,"id":"again","ok":false,"error":"expired","clear":true}
{"v":2,"id":"bad","op":"preflight","rel":"a.jpg","ref":"X","revision":"L-0"}
{"v":2,"id":"bad","ok":false,"error":"denied","clear":true}
```

直接证明 proof 及所有票据绑定库实例和持久事件游标。代次改变时，必须从新 groups 读取新 binding 和 revision，再发 check 取得新票。撤回别名使资格恢复也不会让旧凭据复活。本机省略 revision 仍核对内部代次。重启后内存票失效，同库同代的当前 binding 仍可用于重新核验。拒绝混用 binding 和 ticket。

```json
{"v":2,"id":"ck","op":"check","ticket":"T","revision":"L-5"}
{"v":2,"id":"pv","op":"preview","ticket":"T","revision":"L-5","side":"b","frame":0}
```

## 15 第八版试验目录与读回

协议仍为 2，status.schema 为 pdq1-sscd9f26-i8-224-audiofp047-v8-local-rows-checked-bands-pts。新建独立空 STATE。旧目录、原交叉包、中间试验库均不原地升级。第 3、13、14 节的限制继续有效。浏览器仍只可执行六项审阅及 offers、preflight。所有本机分窗与来源核对仍限本机。

文件、内容、直接边和目录进度在同一事务中提交，发布后新请求读取新快照。既有读取可完成当次视图。跨代续页或重验须重新获取当前组和凭据。同代持久绑定不依赖内存票。模型、预检引用和预览票不跨进程重启。启动读回检查目录关联与必需块存在性，发现损坏会拒绝就绪。特征和局部描述符按需读取，摘要错误报 integrity 并撤图。诊断遇到错误不得解释为未命中。

时间轴保留实采 PTS。每个 500 ms 采样点若落在两个实际解码帧之间，必须有上一帧的时长支持到采样点、下一帧在一个帧周期内到达、两侧代表帧均可比，才不把采样迟到视为断流。该延迟不会生成新票、预览帧或投票点，整件判据不变。无帧、低纹理和明确视觉冲突仍单列。

纯图片对先用紧凑特征、双向 PDQ、SSCD 及局部 ORB 原始位分段投影筛选几何候选。关键点不足保留精核，投影本身不作为接受证据。字节相同和可逆 JPEG 路径独立保留。图片筛选仍检查全部活跃内容，按需读取大块。查询最多返回十个有序候选。暂未引入近似向量数据库或子线性查询保证。公开合成测试见 [构建说明](build.md)。历史验收记录保留在私有归档。
