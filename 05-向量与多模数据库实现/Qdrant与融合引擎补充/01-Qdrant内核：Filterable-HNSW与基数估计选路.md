# 01 Qdrant 内核：Filterable HNSW 与基数估计选路

> [返回向量专题总览](../README.md) · [下一章：关系与OLAP引擎原生向量实现](./02-关系与OLAP引擎原生向量实现（pgvector与Doris・StarRocks・ClickHouse）.md)

---

## 1. 定位与架构坐标

在主流开源向量数据库的技术坐标系中，**Qdrant** 代表了一条特征鲜明的工程路线：**以 Rust 单二进制构建高性能存储与检索内核，将“带复杂元数据过滤的向量检索（Filtered Vector Search）”作为第一公民**。

与前文讨论的两大架构标杆对照，Qdrant 的设计取舍清晰可见：

- 相比 **Milvus**（面向超大规模在线服务的存算分离与多组件微服务集群），Qdrant 将存储引擎、索引构建、查询执行与分布式协调收敛到单一 Rust 节点进程内，无外部消息队列或独立元数据服务依赖，大幅降低部署复杂度与网络序列化开销；
- 相比 **LanceDB / Lance**（面向对象存储与 AI 训练/分析一体化的现代列式文件格式），Qdrant 依然围绕在线低延迟点查与高并发过滤检索优化，其核心壁垒在于 **Segment 级存储抽象**、**Filterable HNSW 建图算法**、**基数估计驱动的动态查询规划器**以及**量化 + `mmap` 内存分层**。

本章沿着数据写入、索引构建、过滤选路、压缩重排与集群多租户五条主线，系统拆解 Qdrant 的内部实现。

---

## 2. Rust 单二进制存储引擎分层

Qdrant 的单机存储引擎借鉴了 LSM-Tree 的“读写分离、后台合并”思想，但在数据结构上完全围绕向量与 JSON Payload 定制。从逻辑容器到物理文件，其层次划分为 **Collection → Shard → Segment → 内部子存储**。

```mermaid
flowchart TD
    C["Collection (逻辑集合 / 统一向量维度与距离度量)"] --> S1["Shard 0 (水平分片)"]
    C --> S2["Shard 1 (水平分片)"]
    S1 --> WAL["WAL (Write-Ahead Log 顺序写盘)"]
    S1 --> SEG_A["Appendable Segment (可追加活跃段 / 无HNSW图)"]
    S1 --> SEG_I1["Immutable Segment A (只读优化段 / 含Filterable HNSW)"]
    S1 --> SEG_I2["Immutable Segment B (只读优化段 / 含Quantization)"]
    SEG_I1 --> VS["Vector Storage (Mem / mmap 原始与量化向量)"]
    SEG_I1 --> PS["Payload Storage (JSON元数据与倒排索引)"]
    SEG_I1 --> ID["ID Tracker (外部ID到内部密集Offset映射)"]
    OPT["Optimizer 后台优化器"] -. "Proxy写时复制 / 合并 / 建图 / 物理回收软删" .-> SEG_A
    OPT -. "平滑替换旧段" .-> SEG_I1
```

### 2.1 Collection、Shard 与 Segment 自治单元

- **Collection** 是顶层逻辑命名空间，定义了向量维度、距离度量（Cosine、Dot、Euclid、Manhattan）、命名多向量（Named Vectors）以及全局优化器与量化配置。
- **Shard** 是水平切分与副本复制的基本单位。每个 Shard 独立持有自己的写前日志（WAL）和一组 Segment。
- **Segment** 是引擎内部最小的自治数据库单元。每个 Segment 内部完整封装了五类组件：
  1. **Vector Storage**：存储浮点向量（内存数组或 `mmap` 文件映射）及可选的量化编码；
  2. **Payload Storage**：存储与每个 Point 关联的 JSON 属性；
  3. **Vector Index**：只读段上构建的 Filterable HNSW 图索引；
  4. **Payload Index**：面向标量字段（`keyword`、`integer`、`float`、`bool`、`geo`、`datetime`、`text`）的倒排或范围索引；
  5. **ID Tracker**：将用户传入的外部 Point ID（`u64` 或 UUID）双向映射为段内连续密集的内部偏移量（Internal Offset `u32`），从而让向量数组访问与位图标记具备极高的缓存局部性。

### 2.2 Appendable 与 Immutable Segment 的分工

HNSW 图索引在原地高频增删时面临严重的锁竞争与图拓扑退化问题。为此，Qdrant 将段划分为两类角色：

- **Appendable Segment（可追加段）**：承接所有实时写入（Upsert）与更新。由于数据量受控（低于 `indexing_threshold` 阈值），这类段通常**不构建 HNSW 图**，查询时直接执行 SIMD 加速的顺序扫描（Plain Scan），避免高频小写入反复触发图结构修改。
- **Immutable Segment（不可变优化段）**：当活跃段体积超过配置阈值后，被冻结为不可变段，仅允许查询与标记删除（通过段内软删位图屏蔽，不改写原文件）。因为数据布局稳定，后台线程可安全地为其构建静态 Filterable HNSW 图和量化压缩编码。

在并发与延迟权衡上，Collection 的 `default_segment_number` 决定了每个 Shard 目标维护的段数量：段数越少（例如接近单段），全局 HNSW 图越集中，单次查询只需遍历一张大图、吞吐更高；段数适度增加（如接近物理核数），单段更小、构建速度更快，且单个请求可在多核上并行检索各个段以压低尾延迟。

### 2.3 WAL 与 Optimizer 的无停机协同

所有变更请求先顺序追加写入 Shard 级 **WAL**，确保节点异常退出后可按序号重放恢复内存状态；随后写入内存活跃段。后台 **Optimizer** 持续监控各段状态，承担三项核心职责：

1. **Indexing（索引构建）**：将体积达标的段转为不可变段并异步构建 HNSW 与量化结构；
2. **Merge & Compaction（合并压实）**：将多个碎片小段合并为更大的优化段，减少查询扇出；
3. **Vacuum（垃圾回收）**：在合并重写期间物理剔除软删位图标记的失效 Point，回收磁盘与图节点空间。

为避免后台建图或合并阻塞前台读写，Qdrant 引入了 **Segment Proxy** 机制：当某个段进入优化流程时，原段被只读代理包裹继续提供查询服务；期间落到该段的删除或更新被拦截并暂存到独立的写时复制（Copy-on-Write）增量缓存中，待新段构建完毕后原子回放增量并切换指针，实现全程无停机。

---

## 3. Filterable HNSW：破解过滤场景下的图断链难题

生产级向量检索极少是“裸向量 Top-K”，绝大多数请求都携带租户、权限、时间窗或类目条件（例如 `tenant_id = 42 AND status = 'published'`）。在普通 HNSW 索引上叠加标量过滤，存在两个经典失效模式：

- **Post-filtering（后过滤）召回塌缩**：先用 HNSW 召回全局 Top-$K$，再过滤元数据。当过滤条件选择率较低（如仅 1% 的数据满足条件）时，初始候选集中几乎没有合规节点，最终返回结果远少于 $K$ 甚至为空。
- **Naive Pre-filtering（朴素图内跳过）连通性断裂**：在 HNSW 贪心搜索每一步仅允许访问满足过滤条件的邻居。数学上，HNSW 依赖小世界图的跨层长边与底层密集短边维持全局连通性；一旦按低选择率条件屏蔽掉 95% 以上的节点，原本连通的导航图会被“打穿”成大量互不相连的孤岛，搜索指针迅速陷入局部死胡同，召回率断崖式下跌。

### 3.1 建图期补充 Payload 感知边（`payload_m`）

Qdrant 提出的 **Filterable HNSW** 从索引结构本身修复图连通性。其核心洞察在于：**如果在建图阶段已经知道哪些字段会被高频过滤（即用户创建了 Payload Index），就可以在构建全局 HNSW 图的同时，为每个 Payload 索引值对应的子集额外补建局部连通边**。

具体建图过程分为两个阶段：

1. **构建基础全局图**：按照标准 HNSW 参数 `m`（每层最大连接度）与 `ef_construct`，在全量向量上建立跨层导航图，保证无过滤或高选择率查询的检索效率；
2. **按 Payload 子集补建额外连接边**：遍历已建索引的 Payload 字段，将满足同一属性值（或数值范围分桶）的点提取为逻辑子集；仅在该子集内部再次运行小规模 HNSW 连边过程，为节点补充最多 `payload_m` 条额外邻边（默认等于 `m`），并合并存储进同一张 HNSW 邻接表中。

```mermaid
flowchart LR
    subgraph Global["标准 HNSW (遇低选择率过滤断链)"]
        direction LR
        A1["Point A (tag=tech)"] --- B1["Point B (tag=news) 屏蔽"]
        B1 --- C1["Point C (tag=tech)"]
        C1 --- D1["Point D (tag=sport) 屏蔽"]
        D1 --- E1["Point E (tag=tech)"]
    end

    subgraph Filterable["Filterable HNSW (建图期补充 payload_m 边)"]
        direction LR
        A2["Point A (tag=tech)"] -. "原有全局边" .- B2["Point B (tag=news) 屏蔽"]
        A2 == "payload_m 子图直连边" ==> C2["Point C (tag=tech)"]
        C2 == "payload_m 子图直连边" ==> E2["Point E (tag=tech)"]
    end
```

在查询阶段，当遍历遇到 `tag = 'tech'` 过滤时，搜索引擎直接沿着 `payload_m` 补充的同类直连边跳跃，绕过被屏蔽的异类节点，在严格满足过滤条件的子空间中依然保持近似 $O(\log N_{\text{sub}})$ 的小世界导航能力。

### 3.2 多租户特化配置：`m = 0` 与 `payload_m > 0`

在典型的 SaaS 多租户知识库中，几乎不存在跨租户的全局向量检索，所有查询都强制携带 `tenant_id = X`。如果按默认参数同时维护全局边与子图边，不仅浪费构图 CPU 与内存，还会在节点邻接表中混入大量无效的跨租户边。

Qdrant 对此提供了一种极简而优雅的内核开关：将全局连接度设为 `m = 0`，同时将 `payload_m = 16`（并给 `tenant_id` 建立标记 `is_tenant: true` 的 Payload 索引）。此时：

- 引擎彻底跳过全量跨租户建图，内存与构建耗时显著下降；
- 每个租户在物理上共享同一个 Collection 与 Segment 文件（避免为上万个租户建上万个 Collection 导致的元数据与文件句柄爆炸），在图拓扑上却拥有彼此完全隔离的独立 HNSW 子图；
- 当把 `is_tenant: true` 标志附加到 Payload 索引后，Qdrant 在磁盘存储布局上还会将同一租户的向量块尽量物理聚簇存放，大幅减少 `mmap` 随机 I/O 时的缺页次数。

下例展示了多租户隔离模式下关闭全局连边、仅构建租户级 Filterable HNSW 子图的典型配置：

```json
// 1. 创建集合：禁用全局图 (m=0)，由 payload_m 负责按租户构图
PUT /collections/knowledge_base
{
  "vectors": {
    "size": 1536,
    "distance": "Cosine",
    "on_disk": true
  },
  "hnsw_config": {
    "m": 0,
    "payload_m": 16,
    "ef_construct": 128
  }
}

// 2. 在写入数据前声明 tenant_id 索引并开启租户物理聚簇
PUT /collections/knowledge_base/index
{
  "field_name": "tenant_id",
  "field_schema": {
    "type": "keyword",
    "is_tenant": true
  }
}
```

工程上强烈建议**在批量写入数据之前先创建 Payload Index**。原因在于 Filterable HNSW 的子图补边是在不可变段建图阶段一并完成的；如果在全量入库并建完普通 HNSW 后再补建 Payload 索引，Optimizer 不得不触发存量段的整段重建，才能将 `payload_m` 边织入邻接表。

### 3.3 复杂多条件组合与 ACORN 级遍历增强

单个 Payload 字段的等值过滤可以通过建图期补边完美解决，但遇到跨多字段的任意布尔组合（例如 `category = 'A' AND price BETWEEN 100 AND 200 AND region != 'US'`）时，不可能提前为所有组合笛卡尔积预建子图边。

对此，Qdrant 在检索遍历层结合了两项机制：

1. **动态候选扩展与两跳探索**：当某个节点的直接一跳邻居绝大多数不满足复合过滤条件时，搜索器不会立刻丢弃该路径，而是借鉴 **ACORN**（Agnostic Co-optimized Retrieval over Navigable graphs）思路，允许受控地跨越不合规的中介节点检查其二跳邻居，用极小的额外距离计算代价重新桥接起稀疏子图；
2. **前置基数评估兜底**：当复合条件极其苛刻、估计命中点数落到极低区间时，根本不走图遍历，而是由下一节的查询规划器直接切换至精确扫描。

---

## 4. 基数估计驱动的动态查询规划器

没有任何一种索引策略在全选择率区间（$0.01\% \sim 100\%$）都是最优的：过滤后只剩 500 条向量时，遍历 HNSW 图的随机指针跳转开销反而高于直接 SIMD 暴力扫描；而过滤后剩 500 万条向量时，暴力扫描不可接受。

Qdrant 的查询执行引擎并非全局一刀切，而是**在每个 Segment 内部独立运行查询规划器（Query Planner）**，以 **基数估计（Cardinality Estimation）** 为核心输入实时选路。

### 4.1 基于 Payload 索引的基数区间估算

在向量距离计算开始之前，规划器首先将过滤 AST（抽象语法树，包含 `must`、`should`、`must_not` 布尔节点）下推到当前段的 Payload 索引，计算出满足过滤条件的估计点数三元组：

$$\text{Cardinality} = \langle C_{\min},\; C_{\exp},\; C_{\max} \rangle$$

- 对于单字段精确等值或范围条件，倒排列表长度或有序索引区间直接给出精确基数（$C_{\min} = C_{\exp} = C_{\max}$）；
- 对于多条件交集（`must`），采用独立性假设估算期望值 $C_{\exp} \approx N \cdot \prod_i \frac{C_i}{N}$，同时以严格集合边界约束下界 $C_{\min}$ 与上界 $C_{\max}$；
- 对于并集（`should`）与取反（`must_not`），同理递推计算区间边界。

同时，Payload 索引还会标记出**高选择性主子句（Primary Clauses）**——即最能快速缩小候选集、且具备直接迭代 Point ID 能力的索引条件。对于数值与时间范围查询（`integer`、`float`、`datetime`），段内有序索引通过二分定位区间起止偏移量，即可在 $O(\log N)$ 时间内获得区间内精确点数而无需扫描明细。

### 4.2 三条执行路径的动态切换

拿到估计基数后，规划器结合段内配置参数 `full_scan_threshold`（按向量字节容量或折算点数计，默认约 `10,000 KB`）与段是否已构建 HNSW 索引，自动在三条执行路径间决策：

```mermaid
flowchart TD
    Q["进入 Segment 的过滤向量查询"] --> HAS{"段内是否存在有效 HNSW 索引?"}
    HAS -- "否 (Appendable活跃段)" --> P1["路径1: Plain Full Scan\n按过滤条件顺序直扫全段"]
    HAS -- "是 (Immutable优化段)" --> EST["查询 Payload Index\n计算基数区间 (min, exp, max)"]
    EST --> CMP1{"C_max 或 C_exp 小于 full_scan_threshold ?"}
    CMP1 -- "是 (极低基数 / 极高选择率)" --> P2["路径2: Payload-Guided Exact Scan\n从主子句倒排列表拉取候选ID\n直接精确计算向量距离 (100%召回)"]
    CMP1 -- "否 (中高基数)" --> CMP2{"过滤条件是否包含已建索引字段且满足子图条件?"}
    CMP2 -- "是" --> P3["路径3: Filterable HNSW Search\n利用 payload_m 子图边与图内过滤遍历"]
    CMP2 -- "否 (无索引复杂条件 / 高命中率)" --> P4["标准 HNSW + 运行时节点过滤\n(必要时启用动态两跳/ACORN回退)"]
    P1 --> MERGE["收集各段 Local Top-K 并归并全局 Top-K"]
    P2 --> MERGE
    P3 --> MERGE
    P4 --> MERGE
```

不同过滤选择率区间下的路径代价与行为对照如下：

| 估计命中比例 / 基数区间 | 选定执行路径 | 访问模式与 I/O 特征 | 召回与延迟特征 |
| --- | --- | --- | --- |
| **极低基数**（低于 `full_scan_threshold`，如数千条以内） | **Payload-Guided Exact Scan** | 从主子句倒排拉取匹配 ID 列表，顺序/聚集批量计算距离 | **100% 精确召回**；避免图遍历随机指针开销，延迟极稳 |
| **中低选择率**（超出直扫阈值，如 0.5% ~ 30%） | **Filterable HNSW** | 沿 `payload_m` 预建子图边直接跳跃导航（复杂组合辅以两跳扩展） | 避免图断链与召回塌缩，维持亚对数级遍历步数 |
| **高命中率**（如 > 50% 或无过滤） | **Standard HNSW + 运行时跳过** | 沿全局 HNSW 主边快速贪心收敛，顺手跳过少量不合规节点 | 无需依赖子图边，延迟与纯向量检索基本一致 |

这套按段独立选路的机制具备显著的工程优势：

1. **零召回死角**：极严过滤自动退化为 Payload 倒排引导的精确扫描，不仅延迟低至亚毫秒，而且保证 **100% 精确召回**；
2. **适应数据倾斜**：即便同一个 Collection 中不同分片、不同段的数据分布极度不均（例如新段只有几千条匹配、老段有数百万条匹配），每个段都能自主选择最合适的执行算子；
3. **无外部统计滞后**：基数直接从段内实时 Payload 索引元数据读取，随写入与删除即时更新，不依赖周期性 `ANALYZE` 统计任务。

---

## 5. 量化压缩、`mmap` 磁盘映射与 Oversampling + Rescore

高维向量的内存成本是生产部署的首要瓶颈。以 1 亿条 1536 维 `float32` 向量为例，仅原始向量就需约 $10^8 \times 1536 \times 4\text{ B} \approx 614\text{ GB}$ 内存，加上 HNSW 图邻接表后总内存逼近 TB 级。Qdrant 将**三种量化压缩算法**、**操作系统 `mmap` 冷热分层**以及**查询期 Oversampling + Rescore 重排**组合成了一套高性价比的内存-磁盘协同架构。

### 5.1 三种内置量化方案对比

| 量化方式 | 核心原理 | 典型压缩比 | 内存/计算特性 | 适用场景 |
| --- | --- | --- | --- | --- |
| **Scalar Quantization (SQ, INT8)** | 统计各维分布（按 `quantile` 如 `0.99` 裁剪异常离群值），将 `float32` 线性映射到 1 字节 `uint8` / `int8` | **4×** | 精度损失极小；SIMD 整数指令集加速距离计算，吞吐常高于原始浮点 | 绝大多数通用在线检索的首选基线，兼顾召回与速度 |
| **Product Quantization (PQ)** | 将高维向量切分为若干子向量，每段通过聚类训练码本并用 1 字节中心 ID 替代 | **4× ~ 64×**（支持 `x4`/`x8`/`x16`/`x32`/`x64`） | 压缩率高，但建索引需训练码本（构图慢），且查找表随机访存增加延迟 | 超大规模数据、内存极度受限且可接受较长建库时间的场景 |
| **Binary Quantization (BQ, 1-bit)** | 按阈值（通常以 0 或均值切分）将每个维度压缩为 1 bit（正为 1、负为 0） | **32×**（每 32 维压成 1 个 `u32`） | 距离退化为位异或与 `POPCNT` 汉明距离统计，单核吞吐提升可达数量级；依赖高维（如 $\ge 1024$ 维）且分布对称的嵌入模型 | 高维大模型 Embedding 的极致内存压缩与超高 QPS 检索 |

### 5.2 `mmap` 分层与 `always_ram` 协同布局

在实际部署中，Qdrant 并不要求原始全精度向量和量化向量同时常驻物理内存。典型生产配置如下：

- **原始 `float32` 向量与 Payload 设为 `on_disk: true`**：底层通过操作系统 `mmap` 映射到虚拟地址空间，平时不占用宝贵物理 RAM，仅由 OS Page Cache 按热度和随机读按需加载；
- **量化向量（SQ 或 BQ）设为 `always_ram: true`**：由于压缩了 4× 至 32×，全部量化编码连同 HNSW 导航图紧凑地常驻物理内存。

### 5.3 Oversampling + Rescore 精度恢复闭环

量化压缩不可避免会带来距离排序的近似误差（尤其在 Binary Quantization 32× 压缩下）。Qdrant 通过两阶段查询管道将召回率拉回接近全精度水平：

1. **一阶段粗排（Oversampling）**：客户端请求 `limit = K` 并配置 `oversampling = 2.0`（BQ 场景常设 `2.0 ~ 4.0`）。引擎完全在内存中的 HNSW 图与量化向量上高速遍历，放大召回池至 $K_{\text{cand}} = \lceil K \times \text{oversampling} \rceil$ 个候选点，零磁盘随机读；
2. **二阶段精排（Rescore）**：开启 `rescore: true` 后，引擎仅针对这几十到几百个候选 Internal Offset，通过 `mmap` 精确读取其磁盘上的原始 `float32` 向量，重新计算精确距离并截断返回最终 Top-$K$。

在 NVMe SSD 上，仅对几十个候选点做少量随机读的 I/O 延迟通常低于 1~2 ms，却能用不到原本 1/10 的物理内存成本，换取 95%~99% 的全精度召回率。

以 **1,000 万条 1536 维 `float32` 向量**为例，对比三种常见内存配置（仅计向量主体，不含 Payload 与图邻接表约 1.5~3 GB）：

| 存储与量化模式 | 向量常驻内存估算 | 磁盘占用估算 | 典型查询配置 |
| --- | --- | --- | --- |
| **全精度常驻内存**（无量化，`on_disk: false`） | $\approx 61.4\text{ GB}$ | $\approx 61.4\text{ GB}$ | 直接遍历精确距离，无重排 |
| **Scalar INT8 (`always_ram: true`) + 原始向量 `mmap`** | $\approx 15.4\text{ GB}$ | $\approx 76.8\text{ GB}$ | `oversampling: 1.5 ~ 2.0`, `rescore: true` |
| **Binary 1-bit (`always_ram: true`) + 原始向量 `mmap`** | $\approx 1.92\text{ GB}$ | $\approx 63.3\text{ GB}$ | `oversampling: 3.0 ~ 4.0`, `rescore: true` |

对应的查询参数可以直接在每次请求时按精度需求动态覆写，而无需重建索引：

```json
POST /collections/knowledge_base/points/query
{
  "query": [0.012, -0.045, "..."],
  "limit": 10,
  "params": {
    "hnsw_ef": 128,
    "quantization": {
      "ignore": false,
      "rescore": true,
      "oversampling": 3.0
    }
  }
}
```

---

## 6. 分布式控制面与自定义 Shard Key 多租户架构

当单机容量或吞吐见顶时，Qdrant 通过无中心依赖的对等节点集群横向扩展，其分布式设计将**控制面强一致**与**数据面高可用**清晰解耦。

### 6.1 Raft 共识与数据面复制解耦

- **控制面（Raft Consensus）**：集群中所有节点组成 Raft 共识组，**仅用于同步集群元数据与拓扑变更**——包括 Collection 创建/删除、Shard 分布与迁出状态、Peer 成员增减、自定义 Shard Key 路由表以及快照指令。将大体积向量写入排除在 Raft 日志之外，彻底避免了共识层成为写吞吐瓶颈。
- **数据面（Shard Replica Set）**：每个逻辑 Shard 可配置多个副本（`replication_factor`）分布在不同物理节点上。写入请求到达任意协调节点（Coordinator）后，根据路由转发给对应 Shard 的所有活跃副本；支持可调写一致性级别（如 `write_consistency_factor` 与 `ordering: weak / medium / strong`）。当某个副本短暂离线重连时，无需全量拷贝，直接基于各自 Shard WAL 的操作序号执行增量日志回放（Partial Snapshot / WAL Delta Transfer）快速追平。

### 6.2 Custom Shard Key 与分层多租户隔离

前文提到在单 Shard 内可用 `m = 0` + `payload_m` + `is_tenant: true` 承载海量小租户，但如果遇到“99% 的长尾小租户 + 1% 的头部超大租户”并存的典型分布，单靠共享分片仍会出现热点噪声（Noisy Neighbor）与局部容量瓶颈。

Qdrant 通过 **Custom Shard Key（自定义分片键）** 将逻辑多租户与物理分片调度打通：

- **显式路由创建**：建表时指定 `sharding_method: "custom"`，随后动态创建命名分片键（如 `shared_pool` 与 `enterprise_tenant_a`），并可为不同分片键单独配置分片数与副本数；
- **读写精准直达**：写入与查询只需在请求体附带 `shard_key`，协调节点直接查询本地缓存的 Raft 路由表，将请求**仅发往目标分片**，避免全集群 Scatter-Gather 广播，大幅降低尾延迟与集群 CPU 消耗；
- **分层晋升（Tiered Multitenancy）**：新接入的小租户默认落入共享分片键（利用 `is_tenant: true` 索引逻辑隔离）；当某个租户体量增长为企业级大客户时，为其创建专属 `shard_key` 并通过集群分片重平衡工具将其数据隔离至独立物理节点，实现从共享池到专属资源的平滑演进，且应用层查询接口保持一致。

---

## 7. 小结

Qdrant 的核心竞争力并非孤立地优化某一个 ANN 算法，而是围绕**“过滤检索优先”**与**“单二进制高效资源利用”**形成了一套自洽的内核闭环：

1. **存储层**：Appendable / Immutable Segment 隔离读写冲突，WAL 保障持久性，Optimizer + Proxy 实现无停机压实建图；
2. **索引层**：Filterable HNSW 通过 `payload_m` 在建图期预埋子图连通边，彻底扭转低选择率过滤导致的图断链问题；
3. **执行层**：按 Segment 实时做基数估计，自动在精确直扫、Payload 引导扫描与 Filterable HNSW 之间无缝切路；
4. **成本层**：SQ / PQ / BQ 量化常驻内存 + 原始向量 `mmap` 落盘 + Oversampling/Rescore 重排，突破高维向量内存墙；
5. **集群层**：Raft 轻量协调拓扑，Custom Shard Key 与 `is_tenant` 联手实现低开销、可分层的海量多租户隔离。

---

## 参考资料

- [Qdrant Documentation: Storage & Segments Architecture](https://qdrant.tech/documentation/concepts/storage/)
- [Qdrant Documentation: Filtering & Payload Indexing](https://qdrant.tech/documentation/concepts/filtering/)
- [Qdrant Article: A Complete Guide to Filtering in Vector Search](https://qdrant.tech/articles/vector-search-filtering/)
- [Qdrant Documentation: Quantization (Scalar, Product, Binary)](https://qdrant.tech/documentation/guides/quantization/)
- [Qdrant Documentation: Distributed Deployment & Consensus](https://qdrant.tech/documentation/guides/distributed_deployment/)
- [Qdrant Documentation: Multitenancy & Custom Sharding](https://qdrant.tech/documentation/guides/multiple-partitions/)
