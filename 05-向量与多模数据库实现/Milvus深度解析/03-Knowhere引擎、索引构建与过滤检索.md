# 03 Knowhere 引擎、索引构建与过滤检索

> [返回向量专题总览](../README.md) · [上一章：写入链路、WAL与Segment生命周期](./02-写入链路、WAL与Segment生命周期.md) · [下一章：分布式查询执行、一致性与多租户治理](./04-分布式查询执行、一致性与多租户治理.md)

如果说 Go 语言编写的控制面与分布式通道是 Milvus 的“骨架与神经系统”，那么由 C++ 构建的 **`SegCore`** 与 **`Knowhere`** 就是直接决定检索 QPS、P99 延迟与内存密度的“心脏与肌肉”。高维向量相似度计算属于典型的计算密集型与内存带宽密集型负载，任何多余的 GC 停顿、虚函数调用或跨层数据拷贝都会在百万级距离比对中被急剧放大。

本章深入 Milvus 单段执行内核：首先厘清 Go 调度层、C++ `SegCore` 与 `Knowhere` 的职责边界，并分析 SIMD（AVX2 / AVX-512 / ARM NEON）向量化加速原理；随后横向梳理 HNSW、IVF 系列（含 RaBitQ）、SCANN、DiskANN 与 GPU CAGRA 的算法特征与异步索引构建流程；最后重点拆解 **Bitset 预过滤**机制、低选择率场景下的 **Iterative Filtering**，以及原生 BM25 + 稠密向量的**多路混合检索**实现。

---

## 1. SegCore 与 Knowhere 的引擎分工

Milvus 在计算节点（`QueryNode` 与负责建索引的 `DataNode`）上采用了经典的 **“Go 控制编排 + CGO 粗粒度跨界 + C++ 向量化内核”** 混合架构：

```mermaid
flowchart TD
    GO["Go 调度层 (QueryNode / DataNode)\nRPC 接收 / 任务池调度 / Segment 元数据管理"]
    CGO["CGO 批量接口层\n单次 Segment 级调用以摊薄跨语言开销"]

    subgraph CPP["C++ 单段执行引擎 (SegCore)"]
        PLAN["查询计划解析器 (PlanNode)\n解析标量表达式与向量算子"]
        SCALAR["标量过滤引擎\n倒排索引 / Bitmap / Tantivy / SIMD 扫描"]
        BITSET["BitsetView 组装器\n合并 MVCC 可见性 + Tombstone + 标量过滤结果"]
        SEG["Segment 内存与 mmap 管理器\nChunked Columnar + 索引句柄"]
    end

    subgraph KH["Knowhere 向量执行引擎 (C++)"]
        DISPATCH["统一索引接口与异构路由\nCPU / GPU 执行分发"]
        LIBS["底层算法后端\nFaiss / Hnswlib / DiskANN / ScaNN / NVIDIA cuVS"]
        SIMD["硬件加速内核\nAVX-512 / AVX2 / SSE4.2 / ARM NEON / CUDA"]
    end

    GO --> CGO
    CGO --> PLAN
    PLAN --> SCALAR
    SCALAR --> BITSET
    PLAN --> SEG
    BITSET -->|"传递位图掩码"| DISPATCH
    SEG -->|"读取向量/索引句柄"| DISPATCH
    DISPATCH --> LIBS
    LIBS --> SIMD
```

### 1.1 SegCore：面向 Segment 的关系与执行引擎

`SegCore` 是内嵌于 Milvus 内部的 C++ 单段存储与查询执行引擎，其职责对应传统 OLAP 数据库的单分区执行器：

- **段级数据与生命周期管理**：管理 Growing Segment 的分块列存（Chunked Columnar）与 Sealed Segment 的内存/mmap 映射、索引句柄加载与释放。
- **表达式编译与标量执行**：解析客户端传入的过滤表达式（如 `category == "tech" AND publish_ts >= 1700000000 AND json_contains(tags, "ai")`），利用标量倒排索引（Inverted Index）、Bitmap 索引、Tantivy 全文索引或向量化列扫描产出命中位图。
- **MVCC 与逻辑删除裁剪**：根据本次查询携带的 `ReadTs`（查询时间戳）与段的 Deltalog / L0 删除集，构造逻辑可见性位图，确保已删除行与未提交/未来版本绝不泄露给上层。
- **过滤策略选路**：根据表达式选择率估计、索引类型与用户提示（`hints`），决定采用标准 Bitset 预过滤、暴力回退，还是启用 Iterative Filtering。

### 1.2 Knowhere：独立解耦的向量索引抽象层

`Knowhere`（开源仓库 `zilliztech/knowhere`）是 Milvus 的底层向量计算库。它不感知分布式拓扑、Schema 或事务，只专注做好一件事：**对向量集合执行极致的建索引（Build）、序列化与近邻检索（Search / RangeSearch / Iterator）**。

- **多后端统一封装**：屏蔽 Faiss、Hnswlib、DiskANN、Google ScaNN 与 NVIDIA RAFT/cuVS 等第三方库迥异的 API、内存布局与线程模型。
- **原生 Bitset 深度植入**：许多开源 ANN 库原生不支持软删除与属性过滤。Knowhere 对底层算法进行了源码级改造，将 `BitsetView` 直接透传至图遍历（HNSW/DiskANN）与倒排表扫描（IVF/SCANN）的最内层循环，在不破坏索引结构的前提下实现零拷贝掩码过滤。
- **异构计算抽象**：屏蔽 CPU 多线程线程池（Folly/OpenMP）与 GPU CUDA Stream 调度差异，甚至支持“GPU 构建 CAGRA 图 -> 转换为 CPU HNSW/图索引加载查询”的混合异构流水线。

---

## 2. SIMD 距离计算优化与运行时指令集分发

对于 $D$ 维浮点向量（如 $D = 768$ 或 $1536$），计算两条向量 $\mathbf{x}, \mathbf{y}$ 之间的欧氏距离平方 $L_2^2(\mathbf{x}, \mathbf{y}) = \sum_{i=1}^{D} (x_i - y_i)^2$ 或内积 $\text{IP}(\mathbf{x}, \mathbf{y}) = \sum_{i=1}^{D} x_i y_i$，若采用普通标量循环，每次迭代只能处理 1 个 `float32`。

Knowhere 针对主流 CPU 架构手写了多套 SIMD（Single Instruction, Multiple Data）内联汇编与 Intrinsics 距离核函数：

| 指令集架构 | 寄存器位宽 | 单指令并发 `float32` 数 | 单指令并发 `int8` / 二值位 | 典型适用硬件平台 |
| --- | --- | --- | --- | --- |
| **SSE4.2** | 128-bit | 4 | 16 / 128 bit | 老旧 x86_64 兼容基线 |
| **AVX2 + FMA** | 256-bit | 8 | 32 / 256 bit | 主流 Intel/AMD 云服务器 |
| **AVX-512** | 512-bit | 16 | 64 / 512 bit | Intel Sapphire/Emerald Rapids、AMD Zen 4/5（含 `VPOPCNTDQ` 极速汉明/二值距离） |
| **ARM NEON / SVE** | 128-bit (NEON) | 4 | 16 / 128 bit | AWS Graviton、Ampere Altra、Apple Silicon |

**关键工程实现细节**：
1. **编译多版本 + 运行时自动探测（Dynamic Dispatch）**：云原生镜像必须兼容不同代际的宿主机 CPU。Knowhere 在编译期为距离算子同时生成 SSE4.2、AVX2、AVX-512（x86）或 NEON（ARM）目标代码；进程启动时通过 `CPUID` 指令探测宿主机真实硬件特性（对应配置 `knowhere.simdType: auto`），将函数指针动态绑定至当前 CPU 支持的最宽指令集。
2. **循环展开与软件预取（Prefetch）**：在高维向量扫描与量化查表（如 PQ / RaBitQ FastScan 的 `VPSHUFB` 4-bit 寄存器查表）中，配合 4 路累加器打破 FMA 指令数据依赖链，并在图遍历访问下一跳邻接节点前显式发出 `_mm_prefetch` 指令，隐藏主存随机访问（DRAM Latency）开销。

---

## 3. 主流索引家族、量化压缩与异步索引构建

没有一种向量索引能在**召回率、延迟、内存占用与构建耗时**四个维度上同时占优。Knowhere 提供了覆盖全内存、高压缩量化、磁盘原生与 GPU 加速的完整索引谱系：

| 索引类型 | 核心数据结构 | 内存占用（相对原始 FP32） | 构建耗时 | 检索延迟与召回特征 | 典型适用场景 |
| --- | --- | --- | --- | --- | --- |
| **`FLAT`** | 原始数组暴力扫描 | $1.0\times$ | 极低（零构建） | 100% 精确召回；延迟随数据量线性增长 | 小数据集（数万级）或 Growing Segment |
| **`HNSW`** | 多层可导航小世界图 | $1.4\times \sim 2.0\times$ | 高（图构建计算密集） | 极低延迟（个位数 ms）、极高召回（95%–99%+） | 预算充足、追求极致 QPS 与低延迟的核心在线检索 |
| **`HNSW_SQ` / `HNSW_PQ` / `HNSW_PRQ`** | HNSW 图 + 标量/乘积量化 | $0.3\times \sim 0.6\times$ | 高 | 牺牲少量精度换取内存减半以上，可配合原始向量 Refine 重排 | 内存敏感但仍希望保留 HNSW 低延迟特性的中大规模业务 |
| **`IVF_FLAT`** | K-Means 聚类倒排表 | $\approx 1.0\times$ | 中等 | 吞吐高、构建快；调大 `nprobe` 可平滑换取高召回 | 频繁重建索引、对构建耗时敏感的高吞吐离线/在线场景 |
| **`IVF_SQ8` / `IVF_PQ`** | 倒排聚类 + 8-bit 标量 / 乘积量化 | $0.1\times \sim 0.3\times$ | 中等 | 极高压缩比；PQ 存在明显精度损失，通常需开启重排 | 内存高度受限的海量向量检索 |
| **`IVF_RABITQ`** | 倒排聚类 + **RaBitQ 旋转二值量化** + FastScan | $0.05\times \sim 0.15\times$ | 中等 | 相比传统 PQ/BQ 具备严格理论误差界，结合 SIMD FastScan 实现极高压缩比与高召回 | 超大规模、对内存成本极度敏感且要求高召回的新一代量化检索 |
| **`SCANN`** | 聚类 + **各向异性量化（AVQ）** + 重排 | $0.25\times \sim 1.1\times$ | 中等 | 针对内积（MIPS）优化方向误差，高召回区间吞吐表现优异 | 推荐系统、语义匹配等内积（IP/Cosine）主导的高并发检索 |
| **`DISKANN`** | 单层 **Vamana 稀疏图（SSD）** + 内存 PQ 码本 | RAM 仅需 $0.1\times \sim 0.2\times$（主要存本地 NVMe） | 较高 | 依靠 NVMe 高 IOPS 异步并行读盘，十亿级数据下保持毫秒至十毫秒级延迟 | 十亿级（Billion-scale）海量向量库，大幅压降云上内存成本 |
| **`GPU_CAGRA`** | NVIDIA cuVS GPU 原生并行图索引 | 显存驻留（或转 CPU 内存） | **极快**（比 CPU HNSW 快数倍至数十倍） | GPU 批量查询吞吐极高；支持 **GPU 构图 + CPU 检索** 混合模式 | 超大批次查询（Batch Search）或对海量向量极速建索引有硬性要求的场景 |

### 3.1 新一代量化算法：RaBitQ、SCANN 与二次重排（Refine）

传统乘积量化（PQ）虽然能将 768 维 `float32` 向量压缩 16–32 倍，但其距离估计缺乏严格的理论误差上界，在数据分布倾斜或高维余弦空间中容易出现严重的召回坍塌。Knowhere 在近期版本中重点引入并工程化了两类前沿量化方案：

1. **RaBitQ（`IVF_RABITQ`）的随机正交旋转与无偏估计**：
   RaBitQ 首先对中心化后的残差向量施加随机正交变换，使能量均匀分散到各个坐标轴，再将每个维度压缩为极紧凑的 1-bit（或低 bit）量化码，并保留极少量的标量缩放因子。查询阶段利用对称/非对称内积估计公式，不仅给出严格可证明的误差上界，还能直接映射为 CPU 的 **AVX-512 `VPOPCNTDQ` / 4-bit FastScan** 指令实现超高吞吐扫描。
2. **SCANN 的各向异性量化（Anisotropic Vector Quantization）**：
   对于内积检索（MIPS），真实近邻向量往往与查询向量高度共线，因此**平行于数据向量方向的量化误差对 Top-K 排名的破坏远大于垂直方向误差**。SCANN 在训练量化码本时显式提高平行误差分量的惩罚权重，使相同比特预算下的高召回吞吐大幅领先传统均匀量化。
3. **两阶段量化检索 + 原始向量重排（Refine）**：
   为了兼顾“极低内存占用”与“98%+ 高召回”，Knowhere 对 `HNSW_SQ`/`HNSW_PQ`/`IVF_RABITQ`/`SCANN` 等压缩索引均支持可配置的 **Refine（重排）机制**：第一阶段在量化空间内快速粗召回 `refine_k × topK` 个候选 ID；第二阶段从内存或 `mmap` 映射的更高精度向量（如 `FP16`/`BF16`/`FP32`）中取出这批极少数候选计算精确距离并重新排序，在几乎不增加延迟的前提下将召回损失收敛到 1% 以内。

### 3.2 异步索引构建流水线

在 Milvus 中，索引构建完全与在线写入解耦，以 Sealed Segment 为粒度异步执行：

1. **任务派发**：一旦某段完成 Flush 且行数超过最小建索引阈值，`MixCoord`（原 `DataCoord`）向负载较低的 `DataNode`（早期版本为独立 `IndexNode`）下发 `CreateIndex` 任务，携带对象存储中的 Binlog/Parquet 路径与索引参数。
2. **无状态构建**：`DataNode` 拉取对应向量列到临时工作空间，调用 `Knowhere::Build()` 执行聚类/构图与量化压缩；完成后将生成的索引文件切块写回对象存储，并向 `MixCoord` 上报索引元数据与文件清单。
3. **无感热替换（Handoff）**：`MixCoord` 通知正在服务该段的 `QueryNode` 拉取新生成的索引文件。`QueryNode` 在内存中完成索引加载后，原子切换段执行指针，从此该段的查询从暴力扫描无缝切换为索引加速检索。

---

## 4. Bitset 预过滤与低选择率下的 Iterative Filtering

真实业务几乎从不做“纯向量检索”，而总是伴随丰富的结构化过滤条件，例如：`tenant_id == "acme" AND status == "published" AND price < 500`。如何将标量过滤与 ANN 索引结合，是向量数据库查询优化器最核心的难题。

### 4.1 标准 Bitset 预过滤与标量索引加速

Milvus 默认采用深度融合于索引遍历内部的 **Bitset 预过滤（Pre-filtering via BitsetView）**，而非简陋的“先搜 Top-K 再扔掉不满足条件的后过滤（Post-filtering）”：

1. **标量索引加速位图构造**：为了避免每次过滤都扫描整段原始标量列，`SegCore` 支持按字段特征构建多种轻量级标量索引来加速 `BitsetView` 生成：
   - **`INVERTED`（倒排索引，基于 Tantivy）**：适用于高基数数值、字符串精确匹配、前缀匹配与范围查询，直接输出有序 RowID 集合转位图；
   - **`BITMAP`（位图索引）**：适用于低基数枚举列（如性别、状态码、标签数组 `Array`），查询阶段可直接对多个条件位图做硬件级按位 `AND`/`OR`/`NOT` 运算；
   - **`STL_SORT` / `TRIE`**：分别面向高基数有序数值范围检索与字符串前缀检索；
   - **JSON 路径倒排索引**：针对动态 Schema 与嵌套 JSON 字段建立局部路径索引，避免高频反序列化整条 JSON 文档。
2. **合并 Tombstone 与 MVCC 位图**：标量求值位图与当前段的软删除 Tombstone 及 MVCC 时间戳可见性掩码按位合并，产出最终的紧凑 `BitsetView`（1 位代表段内 1 行，例如 100 万行仅占约 125KB，可轻松常驻 CPU L2 Cache）。
3. **植入遍历循环**：Knowhere 在执行 HNSW 图游走或 IVF 桶扫描时，将 `BitsetView` 传入距离计算器：
   - 对于 **IVF**：扫描倒排桶时，若某向量在 Bitset 中被标记为过滤掉，直接跳过其高维浮点距离计算，节省大量 CPU 周期。
   - 对于 **HNSW**：图遍历依然可以借道被过滤节点的邻接边维持图连通性（Graph Connectivity），但只把 Bitset 标记为有效的节点计算精确距离并推入候选优先队列。

### 4.2 预过滤的失效边界与 Iterative Filtering

当过滤条件出现两种极端情况时，标准 Bitset 预过滤会面临严峻挑战：

1. **极低选择率（如命中率 $< 1\%$）**：在 HNSW 图中，99% 以上的邻居都被 Bitset 屏蔽，图游走极易陷入局部孤岛导致召回率骤降（或被迫耗费巨大 `ef` 深度遍历整张图）；若段内有效行数极少（例如仅剩几百行），Milvus 优化器会自动触发 **Brute-Force Fallback**，直接绕过图索引对剩余有效行做 SIMD 暴力扫描，既保证 100% 召回又极快。
2. **昂贵标量谓词与高选择率/大 TopK 冲突**：当过滤条件包含复杂的 JSON 路径匹配、长文本 `LIKE` 正则表达式，且段内行数达数百万时，若在向量搜索前对全段每一行都做一次昂贵的标量求值来构造 Bitset，标量计算本身耗时可能高达数百毫秒，远超向量搜索耗时。

为此，Milvus 2.5/2.6 引入了 **Iterative Filtering（迭代过滤，可通过检索参数 `hints: "iterative_filter"` 启用，底层依托 Knowhere 的状态化 Search Iterator）**：

```mermaid
flowchart LR
    Q["带复杂/低选择率过滤的检索请求"] --> PLAN{"SegCore 过滤选路策略"}
    PLAN -->|"常规标量条件\n(有标量索引/中等选择率)"| PRE["标准 Bitset 预过滤\n先建全段 BitsetView -> ANN 掩码搜索"]
    PLAN -->|"极低选择率且可快速定位\n(有效行数极少)"| BF["Brute-Force 回退\n直接对 Bitset 命中行 SIMD 精确扫描"]
    PLAN -->|"复杂昂贵谓词\n或指定 iterative_filter"| IT["Iterative Filtering 循环"]

    subgraph LOOP["Iterative Filtering 迭代执行"]
        NEXT["Knowhere SearchIterator\n按距离由近及远拉取下一批候选向量"] --> EVAL["对当前小批候选行\n实时求值复杂标量谓词"]
        EVAL --> CHECK{"已收集有效结果数 >= TopK ?"}
        CHECK -->|"否 (继续迭代)"| NEXT
        CHECK -->|"是"| DONE["返回 Top-K 局部结果"]
    end

    IT --> NEXT
```

**Iterative Filtering 的核心优势**：
- **按需延迟求值（Lazy Predicate Evaluation）**：不再预先扫描整段数百万行去跑昂贵的 JSON/正则解析，而是借助 Knowhere 迭代器按向量距离由近及远分批产出候选（如每次取 128/256 条），仅对这些真正近邻的候选行实时求值过滤条件，凑够 `TopK` 立即终止，将标量求值开销从 $O(N)$ 降至 $O(K / \text{selectivity})$。
- **避免图连通性撕裂**：在迭代探索阶段，HNSW/IVF 保持完整的图结构与聚类路径推进，不会因过早剪枝陷入局部极小值，同时配合 PyMilvus 的 `search_iterator()` 接口还可无内存爆炸地翻页遍历超大规模结果集。

---

## 5. 多路混合检索：Dense + Sparse / BM25 与重排融合

在 RAG（检索增强生成）与企业级搜索场景中，单一稠密向量（Dense Embedding）擅长捕捉语义泛化，却天然不擅长精确匹配错误码、专有名词、型号编号与罕见术语；而传统词法检索（BM25 / Sparse Vector）恰好与之互补。

### 5.1 稀疏向量与原生 BM25 全文检索（Milvus 2.5 / 2.6）

Milvus 自 2.4 引入稀疏向量类型 `SPARSE_FLOAT_VECTOR` 与倒排稀疏索引（`SPARSE_INVERTED_INDEX` / `SPARSE_WAND`），并在 **Milvus 2.5 与 2.6** 中进一步将**原生全文检索（Full-Text Search / BM25）**深度集成进内核：

- **内置分词器（Analyzer）与多语言支持**：底层集成高性能文本处理框架（如 Tantivy 分词管线），支持标准分词、词干提取、停用词过滤，并在 2.6 中强化了中文（如 `jieba`）、日语、阿拉伯语等多语言自定义 Analyzer 能力。
- **声明式 Function 自动转换**：在 Collection Schema 中定义原始 `VARCHAR` 文本字段与目标 `SPARSE_FLOAT_VECTOR` 字段，并绑定内置的 `FunctionType.BM25` 函数。写入原文时，Milvus 自动分词、统计全局/段内词频（TF/IDF 与平均文档长度）并生成 BM25 稀疏向量；查询时用户直接传入自然语言文本字符串，无需维护独立的外部搜索引擎与双写同步链路。

### 5.2 多路并行召回与 Reranker 融合算法

通过 `hybrid_search` 接口，单次请求可针对同一 Collection 中的多个向量列（如 `dense_vector`、`sparse_bm25` 甚至多模态 `image_vector`）并发执行独立的 ANN 检索与标量过滤，随后通过内置融合重排器（Reranker）消除不同度量空间（Cosine、L2、BM25 无界得分）之间的量纲鸿沟：

1. **RRF 倒数排名融合（`RRFRanker`）**：
   忽略原始分数绝对值，仅依据文档 $d$ 在第 $i$ 路检索结果中的排名位次 $r_i(d)$ 进行非参数平滑融合：
   $$\text{Score}_{\text{RRF}}(d) = \sum_{i=1}^{M} \frac{1}{k + r_i(d)}$$
   其中平滑常数 $k$ 默认取 $60$。`RRFRanker` 无需人工调参，对 BM25（分值可从 0 到几十）与 Cosine（分值在 $[-1, 1]$）等异构分数极其稳健，是多路混合检索的默认首选。

2. **加权分数融合（`WeightedRanker`）**：
   先对每路检索的原始距离/得分通过特定归一化函数（例如将 L2 映射为 $1 - \frac{2}{\pi}\arctan(d)$，将 IP 通过 Sigmoid 映射至 $[0, 1]$）统一压缩到 $[0, 1]$ 区间，再按业务指定权重 $w_i$ 加权求和：
   $$\text{Score}_{\text{Weighted}}(d) = \sum_{i=1}^{M} w_i \cdot \text{Norm}_i(s_i(d))$$
   适合业务对某一路召回具有明确先验偏好的场景（例如商品精确 SKU 搜索中赋予 BM25 权重 `0.7`、语义向量权重 `0.3`）。

### 5.3 原生 BM25 混合检索与 Iterative Filtering 接口实践

以下标准 PyMilvus 片段直观展示了如何在同一张 Collection 中声明内置 BM25 函数、执行 Dense + Sparse 多路混合检索并配合 `RRFRanker` 融合，以及在复杂过滤下透传 `iterative_filter` 提示：

```python
from pymilvus import (
    MilvusClient, DataType, Function, FunctionType,
    AnnSearchRequest, RRFRanker
)

client = MilvusClient(uri="http://localhost:19530")
schema = client.create_schema(auto_id=True)
schema.add_field("id", DataType.INT64, is_primary=True)
schema.add_field("text", DataType.VARCHAR, max_length=4096, enable_analyzer=True)
schema.add_field("dense_vec", DataType.FLOAT_VECTOR, dim=768)
schema.add_field("sparse_bm25", DataType.SPARSE_FLOAT_VECTOR)
schema.add_field("meta", DataType.JSON)

# 声明内置 BM25 转换函数：写入 text 时自动生成稀疏向量，查询时直接输入自然语言
schema.add_function(Function(
    name="bm25_fn",
    function_type=FunctionType.BM25,
    input_field_names=["text"],
    output_field_names=["sparse_bm25"],
))

# 路 1：稠密语义检索（对复杂 JSON 谓词启用 iterative_filter 延迟求值）
req_dense = AnnSearchRequest(
    data=[query_embedding],
    anns_field="dense_vec",
    param={"metric_type": "COSINE", "params": {"ef": 128}, "hints": "iterative_filter"},
    expr='meta["category"] == "database" and meta["score"] > 0.8',
    limit=20,
)

# 路 2：原生 BM25 词法检索（直接传入文本查询串）
req_bm25 = AnnSearchRequest(
    data=["Milvus Knowhere RaBitQ quantization"],
    anns_field="sparse_bm25",
    param={"metric_type": "BM25"},
    limit=20,
)

results = client.hybrid_search(
    collection_name="tech_docs",
    reqs=[req_dense, req_bm25],
    ranker=RRFRanker(k=60),
    limit=10,
    output_fields=["text", "meta"],
)
```

---

## 6. 小结

Milvus 的单段查询性能并非单一算法的胜利，而是软硬件全栈协同优化的结果：
- **架构边界上**，Go 层专注分布式并发控制，C++ `SegCore` + `Knowhere` 专注零拷贝内存访问与底层算子；
- **硬件与算法上**，动态 SIMD 分发、RaBitQ/SCANN 高倍量化、DiskANN 磁盘图索引与 GPU CAGRA 构图覆盖了从极致低延迟到十亿级低成本的全场景需求；
- **执行策略上**，Bitset 深度植入与 Iterative Filtering 解决了“标量过滤 + 向量检索”的经典两难，而原生 BM25 + 多路 `hybrid_search` 则使单个系统即可完整承载现代 RAG 与多模检索链路。

当单段检索极致优化之后，分布式系统还必须回答：如何将成百上千个 Segment 跨越数十台机器高效组织起来，实现全局准确的 Top-K 归并、可调的数据一致性保证，以及复杂生产环境下的多租户隔离与故障容错？这正是下一章的核心主题。

---

## 参考资料

1. Milvus Official Documentation — *Knowhere: The Core Vector Execution Engine*. https://milvus.io/docs/knowhere.md
2. Knowhere Open-Source Repository (`zilliztech/knowhere`). https://github.com/zilliztech/knowhere
3. Milvus Official Documentation — *Bitset Mechanism & Iterative Filtering*. https://milvus.io/docs/bitset.md
4. Milvus Official Documentation — *Full Text Search & Hybrid Search (BM25 / RRF / WeightedRanker)*. https://milvus.io/docs/full-text-search.md
5. Milvus Official Documentation — *In-Memory, On-Disk (DiskANN) & GPU (CAGRA) Vector Indexes*. https://milvus.io/docs/index-explained.md
6. Jianyang Gao & Cheng Long, *"RaBitQ: Quantizing High-Dimensional Vectors with a Theoretical Error Bound for Approximate Nearest Neighbor Search"*, ACM SIGMOD 2024. https://dl.acm.org/doi/10.1145/3654970
