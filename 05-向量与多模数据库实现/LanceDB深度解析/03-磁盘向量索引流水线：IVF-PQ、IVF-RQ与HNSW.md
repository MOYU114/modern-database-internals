# 03 磁盘向量索引流水线：IVF-PQ、IVF-RQ 与 HNSW

> [返回向量专题总览](../README.md) · [上一章：表层机制：Fragment、Manifest与动态更新](./02-表层机制：Fragment、Manifest与动态更新.md) · [下一章：多模态查询执行、混合检索与AI生态集成](./04-多模态查询执行、混合检索与AI生态集成.md)

---

## 1. 磁盘优先的可组合向量索引架构

传统全内存向量检索引擎（如纯内存 HNSW）在十亿级高维向量场景下存在两个难以回避的成本瓶颈：一是原始 `Float32` 向量与图邻接表需常驻昂贵的 DRAM，单机容量迅速见顶；二是节点重启或弹性扩缩容时，从持久化存储重新加载完整索引图耗时漫长。

依托底层 Lance v2 格式的**按页列裁剪**与**低放大随机点查**能力，LanceDB 选择了**磁盘与对象存储原生（Disk-Native / Object-Store-Native）**路线，并将向量索引抽象为一套清晰的三阶段**可组合流水线（Composable Index Pipeline）**：

1. **阶段一：粗粒度分区与导航（Partitioning / Graph Stage）**
   - 通过 **IVF（Inverted File，倒排聚类分区）** 将向量空间划分为 $P$ 个 Voronoi 聚类单元（由 K-Means 质心定义）。查询时仅探测距离查询向量最近的 `nprobes` 个分区，从而把需要从磁盘或对象存储拉取的索引数据量直接缩小至全量的 $\text{nprobes} / P$。
   - 在追求低延迟的无过滤/弱过滤场景中，还可在每个 IVF 分区内部进一步叠加 **HNSW（Hierarchical Navigable Small World）** 子图，避免分区内部线性扫表。
2. **阶段二：向量量化压缩（Quantization Stage）**
   - 对落在每个分区内的向量执行有损压缩，把 32 位浮点数编码为极紧凑的短码（PQ 乘积量化码、RQ/RaBitQ 随机旋转低比特码或 SQ 标量量化码），使热点分区与压缩索引可轻松驻留内存或 SSD 缓存，并利用 CPU SIMD 指令高速估算近似距离。
3. **阶段三：按需精排重算（Refine Stage，可选）**
   - 量化距离不可避免地存在近似误差。检索阶段可按 `refine_factor` 放大候选池规模，再借助 Lance v2 的 `row_address` 精准回表拉取原始 `Float32` 向量，完成精确距离重算并输出最终 Top-K。

更重要的是，LanceDB 的索引存储采用与主表一致的 `.lance` 物理格式并纳入 Manifest 版本管理：当数据集有新增 Fragment 尚未合入索引时，执行引擎会自动对“**已建索引的旧 Fragment（走 ANN 索引）**”与“**未建索引的增量 Fragment（走并行 SIMD Flat Scan）**”分别求 Top-K 再归并，确保任意时刻的查询都具备**强一致、不丢最新写入**的完整语义。

---

## 2. 四类主力索引深度拆解

基于“分区/图结构 + 量化方式”的组合矩阵，LanceDB 官方主力支持四类向量索引：`IVF_PQ`、`IVF_RQ`、`IVF_HNSW_SQ` 与 `IVF_HNSW_FLAT`。

### 2.1 `IVF_PQ`：经典高压缩乘积量化索引

**结构原理**：
- **IVF 分区**：利用 K-Means 将原始向量空间划分为 `num_partitions` 个分区（常见经验值为 $\sqrt{N}$ 或使每分区容纳数千至数万条向量），并计算每条向量相对所属质心的**残差向量（Residual Vector）**。对残差做量化能大幅收窄数值分布范围、降低量化误差。
- **Product Quantization（乘积量化）**：将 $D$ 维残差向量均匀切分为 $M$ 个（`num_sub_vectors`）互不重叠的 $D/M$ 维子向量；在每个子空间独立训练拥有 $2^b$ 个质心的子码本（通常 `num_bits = 8`，即 256 个质心，可用 1 字节编码）。
- **压缩比**：单条 $D$ 维 `Float32` 向量原占 $4D$ 字节，经 PQ 编码后仅占 $M$ 字节（当 $D=1536, M=96, b=8$ 时，由 6,144 字节压缩至 **96 字节**，压缩比达 **$1/64$**）。
- **查表加速（ADC，Asymmetric Distance Computation）**：查询时对目标查询向量不量化，而是预先计算查询子向量到各子码本的 $M \times 256$ 距离查找表（LUT）；扫描分区内每条 PQ 码只需做 $M$ 次查表累加（可由 AVX2/AVX-512/NEON `pshufb` / `vtbl` 向量指令并行完成）。

**核心局限**：
- 码本训练（$M$ 组独立 K-Means）在超大数据集上构造成本较高；
- PQ 的距离估计缺乏严格的理论误差上界，且受数据分布偏斜影响较大，若不配合较大的 `refine_factor` 往往难以独自突破 95%+ 高召回。

### 2.2 `IVF_RQ`（RaBitQ）：具备理论误差界的旋转低比特量化

为了弥补 PQ 训练昂贵、距离估计有偏且重排依赖重的缺陷，LanceDB 引入了基于 **RaBitQ（Randomized Binary Quantization）** 理论的新一代量化索引 **`IVF_RQ`**。

**核心数学机制**：
1. **随机正交旋转（Random Orthogonal Rotation）**：真实大模型 Embedding 的不同维度往往存在方差严重不均和极值离群特征（Outlier Dimensions），直接做二值或低比特量化会丢失大量几何方向信息。RaBitQ 在量化前对所有数据向量（残差）和查询向量施加同一个**随机正交矩阵 $R$**（满足 $R^T R = I$）。正交变换严格保持欧氏距离与内积不变，却能将能量均匀扩散到所有 $D$ 个维度，使各维分布高度趋近各向同性。
2. **超立方体量化与多比特扩展（`num_bits`）**：
   - 1-bit 基础版：将归一化后的旋转向量吸附到随机旋转超立方体的顶点 $\{-1/\sqrt{D}, +1/\sqrt{D}\}^D$ 上，每维仅需 1 bit（压缩比 **$1/32$**），并额外存储少量标量修正因子（如向量模长与投影内积因子）。
   - 多比特扩展版：LanceDB 的 `IVF_RQ` 支持可调位宽 `num_bits`（如 1-bit、3-bit、4-bit 等），在极限压缩与更高保真度之间平滑权衡。
3. **无偏距离估计与理论误差界**：
   - 与启发式的 PQ 不同，RaBitQ 构造了**数学上严格无偏的距离估计器**，并证明了其估计误差满足渐近最优的概率上界 $O(1/\sqrt{D})$（维度 $D$ 越高，集中效应越强，相对误差反而越小）。
   - 具体而言，对于经随机正交旋转并归一化到单位球面上的数据残差向量 $\bar{o}$ 与查询残差向量 $\bar{q}$，1-bit RaBitQ 将 $\bar{o}$ 映射为最近的超立方体顶点 $\bar{x} \in \{-1/\sqrt{D}, +1/\sqrt{D}\}^D$。利用正交分解，真实内积 $\langle \bar{o}, \bar{q} \rangle$ 的无偏估计量可写为：
     $$\widehat{\langle \bar{o}, \bar{q} \rangle} = \frac{\langle \bar{x}, \bar{q} \rangle}{\langle \bar{x}, \bar{o} \rangle}$$
     其中分母 $\langle \bar{x}, \bar{o} \rangle$ 仅依赖数据向量自身，建索引时预先算好并作为轻量标量随压缩码存储；分子 $\langle \bar{x}, \bar{q} \rangle$ 则通过查询向量量化后的位运算内积高速求得。随机旋转保证了误差项在高维空间中满足亚高斯集中不等式，从而给出严格的误差上界，避免了 PQ 中常见的系统性距离偏移。
4. **极致位运算加速与免重排高召回**：
   - 距离计算退化为纯位运算（`XOR`、`AND`、`POPCNT`）与打包 SIMD 累加，计算吞吐远高于浮点扫描；
   - 得益于极低估计方差，`IVF_RQ` 在多比特模式下往往无需昂贵的 `refine_factor` 全精度回读即可直接达到 95%～98% 级高召回，且索引构建无需耗时训练复杂子空间 K-Means 码本，建索速度显著快于 `IVF_PQ`。

### 2.3 `IVF_HNSW_SQ` 与 `IVF_HNSW_FLAT`

对于更看重极致尾延迟、且元数据过滤较轻的在线检索负载，LanceDB 在 IVF 分区内部嵌入了 HNSW 多层导航小世界图：

- **`IVF_HNSW_SQ`**：分区内构建 HNSW 图，并将节点向量通过 **Scalar Quantization（SQ8）** 从 `Float32` 线性量化为 `uint8`（单维 1 字节，体积约为原始向量的 $1/4$ 加上图邻接边表）。相比全局单一大 HNSW 图，按 IVF 切分为多个局部分区子图后，查询只需按需从磁盘加载命中的 `nprobes` 个局部子图，极大降低了内存常驻压力与冷启动时间。在**无过滤或弱过滤**负载下，它是延迟与召回综合表现最优的索引选择。
- **`IVF_HNSW_FLAT`**：分区内构建 HNSW 图并保留原始未压缩 `Float32` 向量（无量化损失）。索引体积大于原始数据（原始向量 + 图边开销），主要面向内存充裕、追求无损极限召回的嵌入式或中小规模高频查询场景。

### 2.4 四类索引综合权衡矩阵

| 索引类型 | 分区/图结构 | 量化方式 | 相对原始向量体积 | 建索开销 | 核心优势与适用边界 |
| --- | --- | --- | --- | --- | --- |
| **`IVF_PQ`** | IVF 倒排 | 乘积量化（PQ） | 约 $1/16 \sim 1/64$ | 高（需训练多子码本） | 内存/磁盘占用极低，**强过滤负载稳健**，配合 `refine_factor` 精度可控 |
| **`IVF_RQ`** | IVF 倒排 | RaBitQ 旋转量化 | 1-bit 约 $1/32$（多 bit 可调） | 低（仅旋转+标量统计） | **具备理论误差上界**、建索极快、位运算 SIMD 提速显著，强过滤与大规模高维首选 |
| **`IVF_HNSW_SQ`** | IVF + 分区内 HNSW | 8-bit 标量量化（SQ） | 约 $1/4$ + 图边表 | 中高（构图） | **无过滤/弱过滤下 QPS 与低延迟表现最佳**；强过滤下尾延迟易抖动 |
| **`IVF_HNSW_FLAT`** | IVF + 分区内 HNSW | 无（Flat `f32`） | $1\times$ + 图边表 | 中高（构图） | 零量化精度损失，适合内存充足的嵌入式高精度检索 |

---

## 3. 强过滤之谜：为何重过滤负载首选 IVF_PQ / IVF_RQ 而非 HNSW？

在实际生产检索中，纯粹的“全库 Top-K”并不常见，绝大多数业务查询都带有严格的元数据条件，例如多租户隔离（`tenant_id = 'org_42'`）、时间窗口（`created_at >= '2026-01-01'`）或权限标签（`acl_group IN (...)`）。LanceDB 官方文档明确指出：**在高选择性/强过滤（Highly Selective Filtering，即仅保留极少数合规行）负载下，应优先选用 `IVF_PQ` 或 `IVF_RQ`，而非 `IVF_HNSW_SQ` / `IVF_HNSW_FLAT`**。

其底层算法与系统根因在于**图遍历连通性退化**与**线性 SIMD 扫描的稳定性差异**：

1. **HNSW 在强过滤下的“死胡同”与随机访存放大**：
   - 当过滤条件仅保留全库 1% 甚至 0.1% 的有效行时，HNSW 图中 99% 的邻居节点都处于“被掩码屏蔽”状态。
   - 遍历器为了维持连通性，仍必须沿着无效节点做大量随机指针跳转（Random Pointer Chasing）才能抵达稀疏分布的有效节点；如果某个 IVF 分区内有效节点过少，图搜索会迅速陷入局部死胡同，被迫不断扩大 `ef_search` 甚至跨更多 IVF 分区重试。
   - 结果是：CPU 缓存命中率雪崩、内存/磁盘随机读放大、**P99 尾延迟出现剧烈抖动**。
2. **IVF 线性量化扫描（PQ / RQ）在强过滤下的确定性优势**：
   - 在 `IVF_PQ` 或 `IVF_RQ` 中，每个分区内部的压缩码按连续紧凑数组排布，并携带对应的 `row_address` 数组。
   - 预过滤阶段产生的有效行号集合（Roaring Bitmap / HashSet）可以直接与分区内的行号做高速位掩码交集。
   - 引擎**直接跳过被过滤掉的条目的距离计算**，仅对通过过滤的紧凑压缩码顺序执行连续内存 SIMD 距离计算，完全不存在图断链或死胡同问题；更极端地，如果过滤后剩余的总有效行数已经非常少（例如仅剩数千行），执行器甚至可以直接绕过 IVF 分区，转为对有效行集执行精确向量扫描，保证极低且高度可预测的尾延迟。

---

## 4. Prefiltering vs Postfiltering 与 `refine_factor` 重排流水线

### 4.1 Prefiltering（默认）与 Postfiltering 执行路径对比

当用户提交一条带标量谓词的向量检索（例如 `.where("category = 'electronics' AND price < 500").limit(20)`）时，过滤与 ANN 检索的执行顺序存在两条截然不同的路径：

- **Prefiltering（预过滤，LanceDB 默认策略）**：
  1. 先利用列上的**标量二级索引**（BTree 索引适合高基数/范围谓词，Bitmap 索引适合低基数等值谓词）或列裁剪扫描，求得所有满足 `WHERE` 谓词的有效 `row_address` 集合（同时剔除 Deletion Vector 中的已删行）。
  2. 将该有效地址集合作为允许列表（Allow-List）传入向量索引，ANN 检索仅从有效集合中挑选 Top-K。
  - **核心保障**：只要全库存在至少 $K$ 条满足条件的数据，就**严格保证返回满 $K$ 条且 100% 符合过滤条件**，绝不会因过滤严苛导致结果集被掏空。
- **Postfiltering（后过滤，显式设置 `prefilter=False` 启用）**：
  1. 先忽略 `WHERE` 谓词，直接在向量索引上检索出 Top-$K'$（例如 $K' = K \times \text{refine\_factor}$）个全局近邻。
  2. 回表读取过滤列，丢弃不满足 `WHERE` 条件的记录。
  - **适用场景与风险**：仅适用于“过滤条件非常宽松（例如匹配 80% 以上数据）”或“过滤谓词极为复杂且无标量索引”的场景。一旦选择率较低（如仅 1% 命中），后过滤极易将全部候选过滤殆尽，导致返回不足 $K$ 条甚至 0 条结果。

### 4.2 `refine_factor`：借力 Lance 低放大随机读挽回量化精度

量化索引（特别是 `IVF_PQ` 和 1-bit `IVF_RQ`）通过极致压缩大幅降低了索引扫描的内存与 I/O 开销，但也带来了不可避免的近似排序误差——真正排第 1 的向量，在量化距离下可能排在第 15 位。

LanceDB 通过查询参数 **`refine_factor`**（例如设为 `10` 或 `20`）打通了“**粗排压缩索引**”与“**底层 Lance v2 低放大随机读**”的闭环：

1. **粗排扩召回**：向量索引按量化近似距离选出 $K_{\text{cand}} = \text{limit} \times \text{refine\_factor}$ 个候选 `row_address`（例如 `limit=20, refine_factor=10` 则取 200 个候选）。
2. **批量零放大回读原始向量**：引擎将这 200 个 `row_address` 交给底层 Lance v2 读取器。由于原始 `embedding` 列采用 **FullZip 定长布局**，每条向量通过算术偏移一次直达（$\le 1$ 次 I/O，无整页解压放大），仅拉取 $200 \times 6\text{ KB} \approx 1.2\text{ MB}$ 原始 `Float32` 数据。
3. **全精度重排与回表负载**：在内存中用 SIMD 对 200 条原始向量计算精确 L2 / Cosine / Dot 距离并重排，截断出最终精确 Top-20，最后再按需回表读取正文与多模态元数据列。

### 4.3 距离度量与硬件 SIMD 向量化加速

在不同索引与重排阶段，Lance 的 Rust 内核（`lance-linalg`）针对主流 CPU 指令集（x86 AVX2 / AVX-512 与 ARM NEON）深度定制了距离计算微内核：

- **距离度量规约**：支持欧氏距离（`L2`）、余弦距离（`Cosine`，即 $1 - \frac{\langle u, v \rangle}{\|u\|\|v\|}$）与内积（`Dot`）。对于已做 L2 单位归一化的 Embedding，余弦距离与平方欧氏距离满足单调等价关系 $\|u - v\|_2^2 = 2 - 2\langle u, v \rangle$，建索引前归一化可直接省去查询期反复开方与除法开销。
- **量化路径 SIMD 差异**：
  - `IVF_PQ` 粗排将查询子码本距离表装入寄存器，利用 `pshufb`（AVX2）或 `vqtbl1q_u8`（NEON）单指令并行完成多条候选向量的 4-bit / 8-bit 查表累加（类似 FastScan 内存转置排布）；
  - `IVF_RQ` 粗排将查询向量按位平面（Bit-Plane）拆分，对连续压缩码直接执行 `AND` + 硬件 `POPCNT`（如 AVX-512 `VPOPCNTDQ`）与移位累加，无需随机查表，寄存器压力更低；
  - `refine_factor` 精排与增量 `KNNFlatExec` 扫描则采用多路循环展开的 FMA（Fused Multiply-Add）指令流计算 `Float32` / `Float16` 精确距离，将单核内存带宽压榨至硬件上限。

```mermaid
flowchart LR
    Q["查询请求\n(query_vec + WHERE + limit=K)"] --> Mode{"过滤模式选择"}

    Mode -->|"Prefilter (默认)"| Scalar["标量索引 / 扫描\n(BTree / Bitmap - DeletionVector)"]
    Scalar --> Allow["有效 Row Address 位图"]
    Allow --> IVF["Stage 1: IVF 质心探测\n(选取最近 nprobes 个分区)"]

    Mode -->|"Postfilter (可选)"| IVF

    IVF --> Quant["Stage 2: 分区内量化粗排\n(IVF_PQ 查表 / IVF_RQ 位运算 / HNSW)"]
    Quant --> Delta["合并未建索引增量 Fragment\n(并行 SIMD Flat Scan)"]
    Delta --> Cand["候选池 Top-(K * refine_factor)\n(仅含 row_address 与近似距离)"]

    Cand --> Refine["Stage 3: Lance v2 FullZip 随机点查\n(1次 I/O 精准回读原始 Float32 向量)"]
    Refine --> Exact["全精度 SIMD 精确重算距离并重排"]
    Exact --> PostCheck{"若为 Postfilter\n在此应用 WHERE"}
    PostCheck --> Take["按最终 Top-K row_address\n回表投影正文/元数据列"]
    Take --> Out["输出 Arrow RecordBatch"]
```

---

## 5. 定量计算实例：1 亿条 1536 维向量的索引存储与内存对比

以规模为 $N = 100{,}000{,}000$（1 亿条）、维度 $D = 1536$ 的主流大模型 `Float32` 稠密向量库为例，定量对比原始数据与各类 LanceDB 索引的存储 footprint 及查询期工作集大小：

- **原始未压缩 `Float32` 向量总体积**：
  $$\text{Size}_{\text{raw}} = 10^8 \times 1536 \times 4\text{ B} = 614.4\text{ GB}$$
  若使用纯内存全局 HNSW（$M=16$，含反向边与多层元数据每节点约需 150～200 B 图边开销），全量常驻内存需求高达 **$630\text{ GB} \sim 650\text{ GB}$**，远超普通单机物理内存。

下表对比相同 1 亿条向量在 LanceDB 四种索引配置下的体积与磁盘/内存工作集（假设 IVF 分区数 `num_partitions = 16,384`，平均每分区约 6,104 条向量，查询时探测 `nprobes = 32`）：

| 索引配置 | 单条向量索引载荷 | 全库索引总体积 | 相对原始体积 | 单次查询探测 32 分区的数据量 |
| --- | --- | --- | --- | --- |
| **原始向量（Flat）** | $6{,}144\text{ B}$ | **614.4 GB** | $100\%$ | 约 1.2 GB（全扫不可行） |
| **`IVF_HNSW_FLAT`** | $6{,}144\text{ B} + \sim 160\text{ B}$ 边表 | **~630 GB** | $\sim 103\%$ | 按分区按需加载子图，仅加载命中的局部节点 |
| **`IVF_HNSW_SQ`（SQ8）** | $1{,}536\text{ B} + \sim 160\text{ B}$ 边表 | **~170 GB** | $\sim 27.6\%$ | 32 个分区总计约 330 MB（仅遍历图内局部节点） |
| **`IVF_PQ`（$M=96, 8\text{-bit}$）** | $96\text{ B} + 8\text{ B}$ (`row_addr`) | **~10.4 GB** | **$\sim 1.7\%$** | 32 分区仅约 **20.3 MB**，全库索引可轻松常驻单机内存 |
| **`IVF_RQ`（1-bit RaBitQ）** | $192\text{ B} + \sim 16\text{ B}$ 修正与地址 | **~20.8 GB** | **$\sim 3.4\%$** | 32 分区约 **40.6 MB**，位运算扫完耗时毫秒级 |
| **`IVF_RQ`（4-bit RaBitQ）** | $768\text{ B} + \sim 16\text{ B}$ 修正与地址 | **~78.4 GB** | **$\sim 12.8\%$** | 32 分区约 **153 MB**，高保真近似距离常免重排 |

**关键工程结论**：
1. 原始 614.4 GB 向量全部留在廉价对象存储（如 S3，月存储成本约 \$14）上的 Lance v2 FullZip 列中，无需进入昂贵的集群 RAM；
2. 仅需 **10 GB～21 GB** 内存（或本地 NVMe 缓存）即可承载全库 1 亿向量的 `IVF_PQ` / 1-bit `IVF_RQ` 索引，实现毫秒级粗排；
3. 若配合 `limit = 20, refine_factor = 10`，重排阶段仅需通过 `row_address` 从底层 Lance 文件随机拉取 $200 \times 6\text{ KB} = 1.2\text{ MB}$ 原始向量即可恢复接近精确扫描的高召回率。

---

## 6. 关键超参数调优与增量索引生命周期

### 6.1 建索与查询超参数权衡参考

| 参数名称 | 作用阶段 | 典型建议范围 | 调大后的系统影响 |
| --- | --- | --- | --- |
| **`num_partitions`** | IVF 建索 | 约 $\sqrt{N}$ 或使每分区容纳 4,096～16,384 条向量 | 单分区变小、扫描更细，但质心数量增多且 K-Means 训练耗时上升 |
| **`num_sub_vectors`** | `IVF_PQ` 建索 | 维度 $D$ 的约数（如 $D=1536$ 取 96 或 128） | 子向量更细粒度、近似误差下降，但索引体积与查表次数线性增加 |
| **`num_bits`** | `IVF_RQ` / `IVF_PQ` | PQ 常用 8；RQ 可选 1 / 3 / 4 bit | 量化精度与免重排召回显著提高，压缩比相应下降 |
| **`nprobes`** | 查询期 | 默认 20，高召回或强过滤场景调至 40～100 | 探测更多相邻 Voronoi 分区、召回率稳步提升，磁盘/缓存读与计算线性增长 |
| **`refine_factor`** | 查询期 | `IVF_PQ` 推荐 10～50；多比特 `IVF_RQ` 可设为 1～5 | 扩大精确重排候选池，显著修复量化排序偏差；增加对应数量的 FullZip 随机点查 |
| **`m` / `ef_construction` / `ef`** | `IVF_HNSW_*` | `m=16~32`, `ef_construction=150~300`, `ef>=limit` | 图连通性更强、召回更高，但建图耗时与图边表占用上升 |

### 6.2 建索与查询实践示例

```python
import lancedb

db = lancedb.connect("./multimodal_store")
table = db.open_table("articles")

# 1. 强过滤或亿级高维场景：构建 IVF_RQ（RaBitQ 旋转量化索引）
table.create_index(
    metric="cosine",
    vector_column_name="embedding",
    index_type="IVF_RQ",
    num_partitions=1024,
    num_bits=4,
)

# 2. 为高频过滤列构建标量 BTree / Bitmap 索引，加速 Prefilter
table.create_scalar_index("tenant_id", index_type="BITMAP")
table.create_scalar_index("created_at", index_type="BTREE")

# 3. 预过滤 + IVF 探测 + 低放大随机读精排
results = (
    table.search(query_embedding)
    .where("tenant_id = 'org_42' AND created_at >= 1735689600", prefilter=True)
    .nprobes(32)
    .refine_factor(10)
    .limit(20)
    .to_arrow()
)
```

### 6.3 增量写入与索引维护机制

由于 Lance 的索引是不可变的并记录其覆盖的 `fragment_bitmap`，表上新增数据后无需立刻阻塞写入或重建整表索引：
- **增量查询兜底**：未被当前索引 `fragment_bitmap` 覆盖的新 Fragment，会在查询计划中自动走并行 SIMD `KNNFlatExec` 精确扫描，并与已建索引的 ANN 分支归并 Top-K。
- **增量索引合并（`table.optimize()`）**：当未建索引的新增行数积累到一定规模（例如超过数万行）导致 Flat Scan 延迟抬头时，调用后台 `optimize` 将新 Fragment 归入既有 IVF 分区并刷新索引元数据，避免全量重跑 K-Means 聚类；只有当数据分布发生剧烈漂移或数据量翻倍级增长时，才需触发全量索引重建以重新划分质心。

---

## 7. 参考资料

1. [LanceDB Vector Indexing Architecture & Index Types (`IVF_PQ`, `IVF_RQ`, `IVF_HNSW_SQ`)](https://lancedb.github.io/lancedb/concepts/index_ivfpq/) — LanceDB 官方索引选型指南与过滤性能对比说明。
2. [RaBitQ: Quantizing High-Dimensional Vectors with a Theoretical Error Bound for Approximate Nearest Neighbor Search (SIGMOD 2024)](https://arxiv.org/abs/2405.12497) — RaBitQ 随机正交旋转、无偏距离估计与渐近误差界原论文。
3. [LanceDB Filtering Guide: Prefiltering & Postfiltering](https://lancedb.github.io/lancedb/sql/) — 预过滤、后过滤语义与标量 BTree/Bitmap 索引协同文档。
4. [Lance Vector Index Implementation (`lance-index` Crate)](https://github.com/lancedb/lance/tree/main/rust/lance-index) — IVF 分区、PQ/RQ 量化与 HNSW 子图 Rust 核心实现。
