# 上游来源与本机用途

| 组件 | 一期识别与用途 | 核对依据 |
| --- | --- | --- |
| Olaf | v3.4.0，独立 CLI 及私有 LMDB。源码 AGPLv3。传统构建使用 Zig/C、LMDB（OpenLDAP Public License）、PFFFT（BSD）和 c-algorithms（ISC），FFmpeg 外部解码。上游有 US7627477 B2、US6990453 和其他可能专利的地域与使用提示。 | [发布](https://github.com/JorenSix/Olaf/releases/tag/v3.4.0)、[许可](https://github.com/JorenSix/Olaf/blob/v3.4.0/LICENSE)、[上游说明](https://github.com/JorenSix/Olaf/tree/v3.4.0) |
| Panako | 固定提交 09afa5f 的 2.1，上游 AGPLv3，独立 Java CLI。桌面依赖 Java、FFmpeg、LMDBJava 0.9.4、TarsosDSP JVM/core 2.5、JGaborator 0.7/Gaborator，构建还列出 Gson 2.15.0、Reflections 0.10.2 与 SLF4J 2.0.20。上游同样提示上述专利可能影响部分策略。用 PANAKO 策略本机测量变速和变调。 | [上游说明](https://github.com/JorenSix/Panako)、[固定源码与构建依赖](https://github.com/JorenSix/Panako/tree/09afa5fab0383c0cbb2c84b84411c37def0a7e58) |
| SSCD 源码 | Meta 的研究实现，MIT，核对 9590266。独立 TorchScript 推理使用 PyTorch 和本地预处理，无需安装 SSCD 训练源码。 | [MIT 源码许可](https://github.com/facebookresearch/sscd-copy-detection/blob/95902662f2217a5f4aa45f2a3fc70a01dfd3b66a/LICENSE)、[使用说明](https://github.com/facebookresearch/sscd-copy-detection/blob/main/README.md) |
| SSCD 权重 | 官方 DISC mixup ResNet50，512 维，具体 artifact 为 `sscd_disc_mixup.torchscript.pt`。官方明确提供原始权重供他人复现实验并说明独立推理与本地评测用法。权重链接和仓库未列出独立权重条款或发布方校验，MIT 许可文本的对象是软件及相应文档。只在批准的 Mac 上进行本机推理评测，其他场景等条款确认。 | [官方权重说明与评测](https://github.com/facebookresearch/sscd-copy-detection/blob/main/README.md#pretrained-models)、[官方 artifact](https://dl.fbaipublicfiles.com/sscd-copy-detection/sscd_disc_mixup.torchscript.pt) |
| PDQ | ThreatExchange 原版 C++，上游 BSD。通过 `pdqhash` 0.2.10 的 MIT bindings 使用。256 位哈希及原版质量值。 | [PDQ 文档](https://github.com/meta/ThreatExchange/tree/main/pdq)、[BSD 许可](https://github.com/meta/ThreatExchange/blob/main/LICENSE)、[bindings 及许可](https://github.com/faustomorales/pdqhash-python)、[PyPI 发布件](https://pypi.org/project/pdqhash/0.2.10/) |
| FAISS | Meta 上游 MIT；`faiss-cpu` 来自社区 wheel 构建。图片与视频全用同一库。 | [FAISS MIT 许可](https://github.com/facebookresearch/faiss/blob/main/LICENSE)、[wheel 源](https://github.com/faiss-wheels/faiss-wheels) |
| GPU 后端 | Mac 用 PyTorch MPS。FEVM 的 AMD Radeon 8060S 是 gfx1151，走同权重的 PyTorch HIP/ROCm 路径。AMD 的支持矩阵与实际 Ubuntu Core 26 实例分别核对。该实例设备节点权限不足，待硬件实测。 | [AMD 硬件表](https://rocm.docs.amd.com/en/latest/reference/gpu-specs.html)、[AMD 兼容矩阵](https://rocm.docs.amd.com/en/latest/compatibility/compatibility-matrix.html) |

第三方程序、源码、权重和生成文件均独立于此模块存放。此处的本机验证不判断专利适用地域、期限或生产许可。版本与实际下载校验见运行环境说明。

Panako 的 TarsosDSP 使用 GPLv3。JGaborator 与 Gaborator 的开源条款为 AGPLv3，Gaborator 同时提供商业许可。LMDBJava 使用 Apache 2.0，嵌入的 LMDB 另用 OpenLDAP Public License。对应程序和依赖都由上游独立获取。 [TarsosDSP](https://github.com/JorenSix/TarsosDSP/blob/master/LICENSE)、[JGaborator](https://github.com/JorenSix/JGaborator/blob/master/license.txt)、[Gaborator](https://gaborator.com/#license)、[LMDBJava](https://github.com/lmdbjava/lmdbjava#license)
