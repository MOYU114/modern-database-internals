# 02 关系与 OLAP 引擎原生向量实现：pgvector 与 Doris・StarRocks・ClickHouse

> [返回向量专题总览](../README.md) · [上一章：Qdrant内核](./01-Qdrant内核：Filterable-HNSW与基数估计选路.md)

---

## 1. 为什么业务倾向在既有数据库原地做向量检索

在检索增强生成（RAG）、多模态分析与推荐召回落地时，引入独立向量数据库并非唯一答案。大量工程实践反而倾向于**在已有的关系数据库（OLTP）或分析型引擎（OLAP）内部原生挂载向量索引**，背后的系统收益非常直接：

1. **消除 CDC 与双写一致性链路**：独立向量库往往要求维护“主库 → CDC / 消息队列 → Embedding 管道 → 向量库”的异步同步链路。一旦出现延迟、丢消息或回滚，就会出现“业务库已删或已改权限，但向量库仍召回旧文档”的数据漂移问题。原地存储彻底免除了跨系统同步运维成本。
2. **统一的 ACID 事务与 MVCC 可见性**：关系库的行级事务、外键约束、多版本快照隔离（MVCC）以及 OLAP 引擎的主键更新（Merge-on-Write / Delete Vector）可以原封不动地覆盖向量列，保证语义召回与业务状态的强一致。
3. **复用行级权限（ACL）与复杂 SQL 表达力**：真实查询往往交织着多表 `JOIN`、行级安全策略（RLS）、分组聚合（`GROUP BY`）、窗口函数与全文关键词过滤。在原生引擎内，向量距离只是普通表达式，一条 SQL 即可完成“多表关联 → 权限过滤 → 语义 Top-K → 聚合统计”的端到端执行。

当然，将高维 ANN 索引塞进原本为标量页表或列式块设计的存储引擎，必然面临**存储布局错配、MVCC/删除过滤冲突、后台合并放大与内存墙**等深层挑战。本章依次解剖 PostgreSQL（pgvector 0.8+）、Apache Doris、StarRocks 与 ClickHouse 四类代表性原生实现的内核解法。

---

## 2. PostgreSQL + pgvector 0.8+：堆表、MVCC 与迭代索引扫描

**pgvector** 通过 PostgreSQL 的自定义数据类型与 Access Method（索引访问方法）扩展接口，将向量列与 HNSW / IVFFlat 索引完整纳入 PostgreSQL 原生内核体系。

### 2.1 与堆表、WAL 和 MVCC 的深度集成

与独立向量库采用紧凑数组加软删位图不同，pgvector 的底层完全遵循 PostgreSQL 的经典存储契约：

- **堆表与 `ctid` 定位**：原始向量作为普通列存放在表对应的 8 KB Heap Page 中（超长向量自动进入 TOAST 切片表）；HNSW 或 IVFFlat 索引页中保存向量（或量化表示）及指向堆表物理槽位的行指针 `ctid`。
- **原生 WAL 与流复制**：索引构建与增量插入均走 PostgreSQL 标准 Generic WAL（或索引专用 WAL 记录），天然继承崩溃恢复、点时间恢复（PITR）与主从物理流复制能力，无需任何额外高可用组件。
- **MVCC 与 `VACUUM` 约束**：PostgreSQL 的二级索引**不存储事务可见性信息（`xmin` / `xmax`）**。因此，pgvector 索引返回候选 `ctid` 后，执行器必须回表检查堆元组（或借助 Visibility Map）确认该行对当前事务快照是否可见。高频更新或删除会产生大量死元组（Dead Tuples），只有等待 `VACUUM` 清理索引项并修补图邻接表后才能真正回收空间；在大规模构建 HNSW 索引时，还必须合理调高 `maintenance_work_mem`（使整个图结构能留在内存中完成构建，避免图溢出到磁盘引发数量级的建图退化）并启用 `max_parallel_maintenance_workers` 并行建图。

### 2.2 索引结构与 `halfvec` / `bit` 量化压缩

pgvector 提供两类原生 ANN 索引，并围绕内存占用引入了多档数据类型：

- **HNSW 索引**：将多层近邻图序列化存储在标准的 8 KB 索引页中，借助 Shared Buffers 缓存热图节点；支持在线增量写入，无需预先训练聚类中心，但构图内存与建索引耗时较高。
- **IVFFlat 索引**：通过 $k$-means 将向量划分为 `lists` 个倒排桶，查询时仅探查最近的 `ivfflat.probes` 个桶；构建快、体积小，但对数据分布漂移敏感，需在数据落盘后建索引。
- **标量半精度与二值量化**：
  - `vector`（`float32`，索引上限 2,000 维）；
  - `halfvec`（`float16`，体积直接减半，HNSW/IVFFlat 索引维度上限提升至 **4,000 维**）；
  - `bit`（1-bit 二值位串，支持 Hamming 与 Jaccard 距离，维度上限高达 **64,000 维**）。
  生产中常利用 PostgreSQL **表达式索引**实现零冗余的粗排 + 精排流水线：原始列保留 `vector(1536)`，在其上对 `binary_quantize(embedding)::bit(1536)` 或 `embedding::halfvec(1536)` 建立 HNSW 索引，子查询先通过量化索引高速召回 Top-100，外层再按原始浮点列 `ORDER BY embedding <=> $1 LIMIT 10` 完成精确重排。

### 2.3 pgvector 0.8+ 核心突破：Iterative Index Scans 与代价切换

在 pgvector 0.8 之前，带 `WHERE` 过滤的向量查询长期受困于 **Overfiltering（过度过滤）** 问题。由于 PostgreSQL 习惯先让 ANN 索引吐出固定批次的候选行（受 `hnsw.ef_search` 或 `ivfflat.probes` 上限限制），再由上层执行器做 MVCC 可见性判断和 `WHERE` 谓词过滤，一旦过滤选择率较低（如 2%）或表内存在大量并发更新造成的不可见版本，首轮取出的 40 条候选行可能全部被筛掉，导致最终返回结果远远少于 `LIMIT 10`。

**pgvector 0.8.0** 从执行器与优化器两个层面系统性解决了这一痛点：

1. **Iterative Index Scans（迭代索引扫描）**：当过滤与 MVCC 校验剔除过多候选行、尚未凑满上层 `LIMIT` 时，索引访问方法不再提前终止，而是自动保留搜索状态并循环向图的更深外圈（HNSW）或更多邻近聚类桶（IVFFlat）继续拉取下一批候选，直至满足 `LIMIT` 或触发安全上限。支持两档有序性模式：
   - `strict_order`：在迭代扩展过程中严格维护精确距离单调递增序；
   - `relaxed_order`：允许跨批次结果存在轻微距离逆序，换取极高的扫描吞吐与过滤召回率（可配合外层子查询按精确距离二次排序恢复严格序）。
2. **资源护栏参数**：为防止匹配 0 行的极端过滤条件把整张图扫穿，pgvector 0.8 引入了三组核心上限：
   - `hnsw.max_scan_tuples`（默认 `20000`）：限制迭代阶段最多访问的图元组数；
   - `hnsw.scan_mem_multiplier`（默认 `2`）：以 `work_mem` 的倍数上限控制已访问集合（Visited Set）内存占用；
   - `ivfflat.max_probes`：限制 IVFFlat 迭代最多探查的聚类列表数。
3. **优化器代价模型改进**：pgvector 0.8 同步校准了向 PostgreSQL 查询规划器上报的 ANN 扫描代价估计。当 `WHERE` 条件上存在高选择性 B-Tree 索引（例如精确命中单个小租户的几百行数据）时，规划器不再固执地强行选择全表级 HNSW 索引扫描，而是主动切换为“B-Tree 索引拉取小集合 → 顺序计算精确距离并排序”，兼顾 100% 召回与最低 I/O 开销。

```mermaid
flowchart TD
    Q["SQL: WHERE tenant_id = 7 ORDER BY vec <=> q LIMIT 10"] --> PLAN{"PostgreSQL 0.8+ 代价优化器"}
    PLAN -- "高选择性 B-Tree 代价更低" --> BT["B-Tree 索引直取候选行\n精确计算距离并 Top-K 排序"]
    PLAN -- "选用 HNSW 索引扫描" --> INIT["HNSW 首轮遍历 (ef_search)\n弹出批次候选 ctid"]
    INIT --> MVCC["回表检查 Heap MVCC 可见性\n并评估 WHERE 过滤条件"]
    MVCC --> CHECK{"已收集有效行数 >= LIMIT ?"}
    CHECK -- "是" --> DONE["返回结果 (relaxed_order 时可外层重排)"]
    CHECK -- "否" --> GUARD{"已扫元组数 >= max_scan_tuples\n或 Visited 内存触顶?"}
    GUARD -- "是" --> DONE
    GUARD -- "否 (开启 iterative_scan)" --> EXPAND["保留图搜索上下文\n向外圈继续扩展拉取下一批 ctid"]
    EXPAND --> MVCC
```

下面是一段结合 `halfvec` 表达式索引、迭代扫描与原始精度重排的典型 PostgreSQL SQL 模式：

```sql
-- 原始列保留 float32，仅在半精度表达式上建 HNSW 索引以省一半内存
CREATE INDEX idx_docs_emb_half ON documents
USING hnsw ((embedding::halfvec(1536)) halfvec_cosine_ops)
WITH (m = 16, ef_construction = 128);

-- 会话级开启松弛有序迭代扫描与安全上限
SET hnsw.iterative_scan = 'relaxed_order';
SET hnsw.max_scan_tuples = 20000;
SET hnsw.scan_mem_multiplier = 2;

-- 内层按 halfvec 迭代召回合规候选，外层用原始 float32 精确重排
WITH candidates AS (
    SELECT id, content, embedding
    FROM documents
    WHERE tenant_id = 7 AND status = 'published'
    ORDER BY (embedding::halfvec(1536)) <=> $1::halfvec(1536)
    LIMIT 50
)
SELECT id, content, embedding <=> $1 AS exact_dist
FROM candidates
ORDER BY exact_dist ASC
LIMIT 10;
```

---

## 3. Apache Doris 与 StarRocks：列式 Segment 级原生向量索引

在分析型数据库（MPP OLAP）阵营中，**Apache Doris** 与 **StarRocks** 拥有高度相似的列式存储内核（Tablet 分桶 → Rowset / Segment 列式文件 → Page 列块）。两者均选择了**将向量索引作为二级索引，按 1:1 粒度直接挂载在不可变列式 Segment 文件上**的架构范式。

```mermaid
flowchart TD
    SQL["带标量过滤与Top-K的向量SQL"] --> FE["Frontend (查询规划与分区/分桶裁剪)"]
    FE --> BE1["Backend / Compute Node (Tablet A)"]
    FE --> BE2["Backend / Compute Node (Tablet B)"]
    BE1 --> SEG["Columnar Segment (列式数据段)"]
    SEG --> ZP["ZoneMap / 倒排索引 / Bitmap 索引\n评估 WHERE 标量与全文谓词"]
    SEG --> DEL["Delete Bitmap / Delete Vector\n屏蔽更新与软删除行"]
    ZP --> MASK["合并生成有效候选 RoaringBitmap"]
    DEL --> MASK
    MASK --> ANN["Segment 级 ANN 索引 (HNSW / IVF-PQ)\nPre-filter 约束遍历返回 Local Top-K"]
    ANN --> MERGE["Distributed Top-N 归并全局 Top-K"]
    BE2 --> MERGE
```

### 3.1 Apache Doris：Faiss 向量索引、倒排索引与 MoW Delete Bitmap 协同

从 4.x（及 3.x 演进主线）开始，Apache Doris 在 `ARRAY<FLOAT> NOT NULL` 列上原生集成基于 **Faiss** 优化的 ANN 索引，涵盖 **HNSW**、**IVF** 与面向十亿级低内存场景的 **IVF-on-Disk**，并支持 `flat`、标量量化 `sq8` / `sq4` 与乘积量化 `pq`。其架构精髓在于与 Doris 原生列存基础设施的深度耦合：

- **Segment 级生命周期一致**：ANN 索引随数据导入刷盘（MemTable Flush）或后台 Compaction 生成新 Segment 时同步构建，并与该 Segment 的行号空间（`RowID` $0 \dots N-1$）一一对应，彻底免除跨系统 ID 映射维护。
- **倒排索引与 Pre-filtering 位图联动**：Doris 同一张表可同时建立 CLucene 全文/标量倒排索引与 ANN 向量索引。执行混合查询时，Segment 扫描器先利用 ZoneMap 与倒排索引将 `WHERE` 标量及全文条件高速求交，产出精确的合法 `RowID` **RoaringBitmap**；随后将该位图下推至 Faiss ANN 引擎作为前置过滤掩码（Pre-filter），在图遍历或聚类桶检索中直接约束有效空间，避免 Post-filter 的召回塌缩。
- **Unique Key（Merge-on-Write）删除一致性**：对于允许实时更新与删除的 Unique Key 模型，Doris 在写入期即维护段级 **Delete Bitmap**。向量检索执行前，引擎直接将 Delete Bitmap 与标量过滤位图做差集运算，使任何已被更新覆盖或软删的历史向量瞬间对 ANN 遍历不可见，在无需立刻重建 HNSW 图的前提下保障事务一致性；直至后台 Compaction 物理剔除死行并重铸紧凑索引。

### 3.2 StarRocks：HNSW / IVF-PQ 权衡与段级缓存策略

StarRocks（自 3.4 起支持共享无状态/存算一体节点上的原生向量索引）同样在 Segment 层落地了 `USING VECTOR` 索引，聚焦 **HNSW** 与 **IVF-PQ** 两大路线，并在工程调优上突出存储、缓存与精排的分层权衡：

- **压缩比与精排分工**：
  - **HNSW** 索引体积接近原始数据量级（压缩比约 `1:0.8`），内存占用偏高但无需额外重排即可直接输出精准排序与最低查询延迟；当前采用全索引文件加载缓存策略；
  - **IVF-PQ** 借助乘积量化可将索引体积压缩至原始向量的约 `1:0.15`，内存友好且支持按比例配置索引块缓存（在内存占用与磁盘读取延迟间平滑调节）；由于 PQ 编码为有损粗排，查询阶段可按需结合原始向量列执行二阶段精排（Fine-ranking）以补足精度。
- **原生过滤与分布式汇总**：在每个 Segment 内部，向量索引同样复用列存的 ZoneMap 范围裁剪、Bitmap 过滤与主键模型的 Delete Vector（屏蔽删除行），各节点并行产出 Local Top-K 后，由协调节点通过 Distributed Top-N 算子完成全局归并与最终输出。

### 3.3 Doris 与 StarRocks 向量 DDL 及内核特性对照

两者均通过标准 SQL 建表声明向量索引，下例展示 Apache Doris 同一张表同时挂载倒排索引与 HNSW ANN 索引的典型写法：

```sql
CREATE TABLE knowledge_chunks (
    id BIGINT NOT NULL,
    tenant_id INT NOT NULL,
    content STRING,
    embedding ARRAY<FLOAT> NOT NULL,
    INDEX idx_tenant (tenant_id) USING INVERTED,
    INDEX idx_content (content) USING INVERTED PROPERTIES("parser" = "unicode"),
    INDEX idx_emb (embedding) USING ANN PROPERTIES(
        "index_type" = "hnsw",
        "metric_type" = "inner_product",
        "dim" = "1536",
        "quantizer" = "sq8"
    )
) ENGINE=OLAP
UNIQUE KEY(id)
DISTRIBUTED BY HASH(id) BUCKETS 16
PROPERTIES("enable_unique_key_merge_on_write" = "true");

-- 倒排索引 + Delete Bitmap 前置裁剪 + Faiss HNSW 近似 Top-K
SELECT id, content, inner_product_approximate(embedding, [0.01, -0.02, ...]) AS score
FROM knowledge_chunks
WHERE tenant_id = 42 AND content MATCH_ANY 'distributed storage'
ORDER BY score DESC
LIMIT 10;
```

| 对比维度 | Apache Doris（4.x / 3.x） | StarRocks（3.4+） |
| --- | --- | --- |
| **挂载粒度** | Columnar Segment 级（1:1 绑定 RowID） | Columnar Segment 级（1:1 绑定 RowID） |
| **核心索引算法** | 基于 Faiss 的 HNSW、IVF、IVF-on-Disk | HNSW、IVF-PQ |
| **内置量化能力** | `flat`、`sq8`、`sq4`、`pq` | IVF-PQ 乘积量化（压缩比约 `1:0.15`）、HNSW（约 `1:0.8`） |
| **标量/全文协同** | CLucene 倒排索引 + ZoneMap 产出 RoaringBitmap 前置过滤 | ZoneMap + Bitmap 索引协同过滤 |
| **更新/删除一致性** | Unique Key MoW Delete Bitmap 实时掩码屏蔽 | Primary Key Delete Vector 实时掩码屏蔽 |
| **内存与缓存策略** | 支持 IVF-on-Disk 突破内存墙，HNSW 支持量化瘦身 | IVF-PQ 支持按比例控制索引块缓存，HNSW 采用全文件缓存 |

---

## 4. ClickHouse MergeTree：USearch HNSW 与 QBit 位平面转置

ClickHouse 的存储内核是极度追求顺序吞吐的 **MergeTree** 引擎家族，其数据按主键排序组织为不可变的 **DataPart**，每个 Part 内部以 8,192 行为一个 **Granule（颗粒）** 建立稀疏主索引和跳数索引（Data Skipping Index）。要在这种强顺序扫描引擎上落地向量检索，ClickHouse 走出了一条独具特色的双轨路线：**基于 USearch 的 `vector_similarity` 跳数索引**，以及颠覆传统存储形态的 **`QBit` 位平面转置数据类型**。

### 4.1 DataPart 级 `vector_similarity` 跳数索引与 `GRANULARITY` 陷阱

ClickHouse 通过二级跳数索引语法 `TYPE vector_similarity('hnsw', ...)` 集成开源高性能库 **USearch**（支持 `f32`、`f16`、`bf16`、`i8`、`b1` 等量化存储与 `L2Distance` / `cosineDistance` 度量）。理解其内核实现必须抓住三个关键细节：

1. **为何 `GRANULARITY` 必须设为极大值（默认 `100,000,000`）**：普通的 `minmax` 或 `bloom_filter` 跳数索引按每 1~4 个 Granule 生成一个微型汇总块；但如果按每个 Granule（8,192 行）各建一张独立 HNSW 图，一个千万行 DataPart 会碎片化出上千张小图，查询时逐图遍历将使复杂度彻底退化为线性扫描。因此，ClickHouse 将 `vector_similarity` 的默认 `GRANULARITY` 设为 `100,000,000`，实质上保证**每个 DataPart 仅构建一张覆盖全 Part 的完整 HNSW 大图**，通过索引先定位候选行所属的少量 Granule，再跳过其余无关颗粒的磁盘读取。
2. **`vector_search_filter_strategy` 裁剪权衡**：面对 `WHERE` 标量过滤 + `ORDER BY distance LIMIT K` 的混合查询，ClickHouse 提供 `post`、`pre` 与默认的 `auto` 策略：
   - **Post-filtering**：先查 USearch HNSW 返回近似 Top-N（可配扩大系数），再回读对应 Granule 过滤 `WHERE` 条件；优点是极快，但强过滤下易召回不足；
   - **Pre-filtering**：先借主键稀疏索引和其它跳数索引裁剪出符合条件的少量 Granule 或行掩码，若剩余规模足够小则直接精确扫描，避免图召回空洞。
3. **后台 Merge 重建与内存墙代价**：MergeTree 的核心机制是持续将写入生成的小 Part 在后台 Merge 成大 Part。由于 HNSW 图无法直接线性拼接，**每次 Part Merge 都必须重新构建新 Part 的 USearch HNSW 索引**，不仅消耗可观的后台 CPU，且多张常驻内存的大图在海量数据下极易触及节点内存瓶颈。

### 4.2 QBit 数据类型：按位平面转置突破 HNSW 内存墙

针对超大规模向量在 MergeTree 中面临的“HNSW 建图慢、Merge 重建贵、内存放不下、提前量化不可逆”四大顽疾，ClickHouse 推出了全新的原生列存类型 **`QBit(element_type, dimension)`**。

其核心数据结构思想非常巧妙——**位平面转置（Bit-Plane Transposition）**：

- 传统列存将单条向量的所有维度连续存储（`Float32` 每个元素占 32 bit），读取时哪怕只需要粗略精度也不得不把整整 32 bit 全部从磁盘拉入内存；
- **`QBit` 将一个块内所有向量的比特位按重要性由高到低拆分为 32 个独立的位平面列（底层映射为 `Tuple` 包裹的多个 `FixedString` 子列）**：第 1 个子列存所有向量所有维度的符号位，第 2~9 个子列存指数位，后续子列依次存尾数的高位到低位。

```mermaid
flowchart LR
    subgraph RowLayout["传统 Array(Float32) 布局"]
        V1["Vector 1: [dim0_32b, dim1_32b, ...]"]
        V2["Vector 2: [dim0_32b, dim1_32b, ...]"]
    end

    subgraph QBitLayout["ClickHouse QBit 位平面转置布局"]
        P1["Bit Plane 1 (符号位列: 必读)"]
        P2["Bit Plane 2..9 (指数位列: 粗排读取)"]
        P3["Bit Plane 10..16 (高尾数列: 中精度按需读)"]
        P4["Bit Plane 17..32 (低尾数列: 仅精排或跳过)"]
    end

    RowLayout -- "写入期位转置" --> QBitLayout
    QBitLayout -- "L2DistanceTransposed(vec, q, p)\n查询期动态指定精度位数 p" --> RES["零图索引开销 / 无Merge重建放大\n极低I/O宽带完成大规模粗排+精排"]
```

这种纯列式原生的位切片设计带来了三项独特收益：

1. **查询期动态精度调节**：查询时调用转置距离函数 `L2DistanceTransposed(vec, query, precision)`（或 `cosineDistanceTransposed`），动态传入读取位数 `precision`（例如粗排只读前 8~12 位平面，减少 60%~75% 的磁盘 I/O 与内存带宽），完全无需在入库前做不可逆的有损降精度；
2. **零 HNSW 内存驻留与零 Merge 重建开销**：`QBit` 本身就是普通的列数据文件，不维护任何庞大的常驻内存邻接图，Part Merge 只需像普通列一样高速顺序归并字节流；
3. **天然契合冷数据与全量分析扫描**：结合 ClickHouse 的多线程 SIMD 向量化执行与主键/时间分区裁剪，在十亿级低频或宽范围分析型向量检索中展现出极佳的性价比。

### 4.3 两种路线的 DDL 与查询对比

```sql
-- 路线 A：DataPart 级 USearch HNSW 跳数索引（注意极大 GRANULARITY 避免颗粒碎片图）
CREATE TABLE docs_hnsw (
    id UInt64,
    category LowCardinality(String),
    vec Array(Float32),
    INDEX idx_vec vec TYPE vector_similarity('hnsw', 'cosineDistance', 1536, 'bf16', 16, 128)
        GRANULARITY 100000000
) ENGINE = MergeTree()
ORDER BY (category, id);

SELECT id, cosineDistance(vec, [...]) AS dist
FROM docs_hnsw
WHERE category = 'database'
ORDER BY dist ASC
LIMIT 10
SETTINGS vector_search_filter_strategy = 'auto';

-- 路线 B：QBit 位平面转置列（零图索引，查询期按需指定读取位数粗排 + 精排）
CREATE TABLE docs_qbit (
    id UInt64,
    category LowCardinality(String),
    vec QBit(Float32, 1536)
) ENGINE = MergeTree()
ORDER BY (category, id);

-- 内层仅读取前 12 位平面做低 I/O 粗排，外层用全 32 位精确重排
SELECT id, L2DistanceTransposed(vec, [...], 32) AS exact_dist
FROM (
    SELECT id, vec
    FROM docs_qbit
    WHERE category = 'database'
    ORDER BY L2DistanceTransposed(vec, [...], 12) ASC
    LIMIT 100
)
ORDER BY exact_dist ASC
LIMIT 10;
```

工程选型上，在 ClickHouse 内部这两条路线呈明显互补关系：当数据量可装入节点内存、写入频次适中且追求几十毫秒级在线点查时，优先使用 USearch `vector_similarity`；当面临高频实时写入（Part Merge 极其频繁）或十亿级冷热分层分析扫描、内存预算无法承载全量 HNSW 图时，`QBit` 彻底绕开了 Merge 重建 CPU 尖刺与图内存墙，更加稳健。

---

## 5. 系统边界：留在关系/OLAP 原生库，还是拆出专用向量引擎？

在实际架构决策中，并不存在放之四海而皆准的“最强引擎”，关键在于识别业务负载是否跨越了融合引擎的能力边界。

### 5.1 融合引擎 vs 专用向量引擎核心边界对照

| 评估维度 | 留在关系库 (`pgvector 0.8+`) | 留在 OLAP 引擎 (`Doris` / `StarRocks` / `ClickHouse`) | 拆出专用向量引擎 (`Qdrant` / `Milvus` / `LanceDB`) |
| --- | --- | --- | --- |
| **典型向量规模** | 百万至数千万级（单机/主从内存与磁盘可控） | 数千万至十亿级（依托 MPP 分布式水平扩展） | 数千万至百亿级（专用索引集群或对象存储原生分层） |
| **核心优势场景** | 强 ACID 事务、行级权限 RLS、高频业务表 `JOIN`、中小规模在线 RAG | 大规模标量过滤 + 全文检索 + SQL 聚合/BI 报表 + 多模态分析一体化 | 超高并发低延迟在线召回（数千~数万 QPS、严格 P99 SLA）、海量多租户隔离、稀疏+稠密+多向量高级混合检索 |
| **过滤检索机制** | Iterative Index Scans + 代价切换（B-Tree/ANN） | Segment 级倒排/ZoneMap/Delete Bitmap Pre-filter 或 Granule 裁剪 | Filterable HNSW (`payload_m`) + 基数估计选路（Qdrant）；SegCore Bitset（Milvus）；磁盘 IVF-RQ（LanceDB） |
| **写更新与运维边界** | 高频更新会带来堆表膨胀与 `VACUUM` 压力；超大 HNSW 易挤占事务 Shared Buffers | 面向批量/微批导入设计，不适合超高频单条随机 Point Update；Merge/Compaction 建图耗 CPU | 围绕向量写入、量化重排、冷热 `mmap`/对象存储分层与独立扩缩容专项优化，但不擅长复杂关系 `JOIN` 与多行 ACID 事务 |

### 5.2 架构选型决策路径

```mermaid
flowchart TD
    START["业务需要引入向量检索能力"] --> Q1{"数据规模是否小于数千万\n且强依赖主库 ACID 事务 / RLS / 复杂 JOIN?"}
    Q1 -- "是" --> PG["优先留在 PostgreSQL + pgvector 0.8+\n开启 iterative_scan 与 halfvec/bit 表达式索引"]
    Q1 -- "否" --> Q2{"核心负载是否包含大规模 SQL 分析 / 聚合 /\n全文+标量混合检索，且 QPS 为中低并发?"}
    Q2 -- "是" --> OLAP["优先留在原生 OLAP 引擎\nDoris/StarRocks (强倒排+MoW过滤)\nClickHouse (超大日志/时序+QBit动态精度)"]
    Q2 -- "否" --> Q3{"是否面临高并发严格 P99 延迟、\n强过滤多租户隔离、百亿级扩展或 AI 湖仓训练?"}
    Q3 -- "高并发强过滤 / 轻量单二进制多租户" --> QD["独立部署 Qdrant\nFilterable HNSW + 基数估计 + Custom Shard Key"]
    Q3 -- "超大规模在线服务 / 存算分离弹性扩缩" --> MV["独立部署 Milvus\n分布式读写分离 + Knowhere 硬件加速"]
    Q3 -- "对象存储低成本 / AI 训练与检索一体" --> LB["采用 LanceDB / Lance\n无Row Group列式湖仓 + 磁盘 IVF-RQ"]
```

---

## 6. 小结

现代数据库生态的演进已经打破了“向量检索必须独立建库”的早期惯性：

- **pgvector 0.8+** 借助 Iterative Index Scans、优化器代价校准与 `halfvec` / `bit` 量化，把 PostgreSQL 的单库向量边界稳步推向了生产级混合检索领域；
- **Apache Doris 与 StarRocks** 将 Faiss HNSW / IVF-PQ 深度织入列式 Segment 生命周期，凭借倒排索引与 Delete Bitmap 原生联动，让“分析 + 全文 + 向量”在统一 MPP 引擎内一气呵成；
- **ClickHouse** 则在 MergeTree 上同时给出“Part 级 USearch HNSW”与“无图位转置 `QBit`”两条互补解法，精准切中了高吞吐写入与超大冷热分层分析的痛点。

理解这些原生引擎在**页/段组织、删除可见性、过滤裁剪与后台合并**上的工程取舍，再与 Qdrant、Milvus、LanceDB 等专用内核相互参照，才能在复杂系统中划出清晰、稳健的架构边界。

---

## 参考资料

- [pgvector GitHub Repository & v0.8.0 Release Notes](https://github.com/pgvector/pgvector)
- [PostgreSQL News: pgvector 0.8.0 Released (Iterative Index Scans & Cost Estimation)](https://www.postgresql.org/about/news/pgvector-080-released-2952/)
- [Apache Doris Documentation: ANN Index & Vector Search](https://doris.apache.org/docs/4.x/ai/vector-search/overview)
- [StarRocks Documentation: Vector Index (HNSW & IVF-PQ)](https://docs.starrocks.io/docs/table_design/indexes/vector_index/)
- [ClickHouse Documentation: Vector Similarity Indexes (USearch HNSW)](https://clickhouse.com/docs/engines/table-engines/mergetree-family/annindexes)
- [ClickHouse Documentation: QBit Data Type & Transposed Distance Functions](https://clickhouse.com/docs/sql-reference/data-types/qbit)
