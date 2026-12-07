# 04 向量与多模数据库实现

> 本模块从 **OLAP 与现代存储引擎视角**系统讲解主流开源向量数据库的实现方法。全章采用 **“通用底层原理 → Milvus 云原生分布式标杆 → LanceDB/Lance 现代列式湖仓标杆 → Qdrant 与关系/OLAP 原生融合引擎”** 四层递进结构，覆盖从单机 SIMD 与文件格式到分布式存算分离的完整工程闭环。
>
> [返回全书总目录](../README.md) · [主流向量数据库横向对比](../06-主流产品架构与横向对比/横向对比/02-主流向量数据库架构横向对比.md)

---

## 第一层：通用原理与架构基础

| 章节 | 主题 | 核心问题 |
| --- | --- | --- |
| [01-向量数据库底层实现](./01-向量数据库底层实现.md) | 架构与引擎基石 | ANN 怎样与 WAL、Growing/Sealed Segment、Tombstone、Compaction、分片与副本组成完整数据库？ |
| [02-索引加速与混合检索执行](./02-索引加速与混合检索执行.md) | 索引与过滤执行 | 二级索引、倒排索引与向量索引如何协同减少扫描？Pre/Post/Filtered ANN 与混合召回怎样选路？ |
| [03-向量数据库产品架构与选型](./03-向量数据库产品架构与选型.md) | 架构边界与选型 | 专用分布式向量库与 OLAP 原生向量能力的边界何在？ |
| [04-LanceDB 与 Lance 列式格式初探](./04-LanceDB与Lance列式格式初探.md) | 列式湖仓快速导读 | 为什么现代 AI 湖仓需要无 Row Group 的 Lance 格式与磁盘向量索引？ |

---

## 第二层：标杆一 —— Milvus 深度解析（云原生分布式存算分离）

以 Go 控制面 + C++ SegCore/Knowhere 为主线，系统拆解大规模云原生向量数据库的存算分离架构、流式写入与多租户治理：

1. [01-Milvus 系统架构与存算分离](./Milvus深度解析/01-Milvus系统架构与存算分离.md) — 四层架构、MixCoord 收敛、Milvus 2.6 StreamingNode 与 Woodpecker 原生 WAL
2. [02-写入链路、WAL 与 Segment 生命周期](./Milvus深度解析/02-写入链路、WAL与Segment生命周期.md) — TSO/TimeTick 全局水位、Growing → Sealed Segment、Binlog/Deltalog/Statslog 与三类 Compaction
3. [03-Knowhere 引擎、索引构建与过滤检索](./Milvus深度解析/03-Knowhere引擎、索引构建与过滤检索.md) — SegCore/Knowhere 分工、SIMD 动态分发、索引族（HNSW/IVF-RaBitQ/SCANN/DiskANN/CAGRA）、Bitset 预过滤、Iterative Filtering 与 BM25 混合检索
4. [04-分布式查询执行、一致性与多租户治理](./Milvus深度解析/04-分布式查询执行、一致性与多租户治理.md) — 两阶段 Scatter-Gather Top-K、GuaranteeTs 四级可调一致性、Partition Key、Resource Groups 与典型故障分析

---

## 第三层：标杆二 —— LanceDB 与 Lance 深度解析（现代列式湖仓格式）

以 Rust + Apache Arrow / DataFusion 为主线，深入文件二进制布局、对象存储并发提交与磁盘优先向量索引流水线：

1. [01-Lance 文件格式与无 Row Group 物理布局](./LanceDB深度解析/01-Lance文件格式与无RowGroup物理布局.md) — Parquet 随机读放大根因、Lance v2 独立列页与 40B Trailer、MiniBlock vs FullZip、64-bit Row Address 与零拷贝加列
2. [02-表层机制：Fragment、Manifest 与动态更新](./LanceDB深度解析/02-表层机制：Fragment、Manifest与动态更新.md) — 目录结构、Naming Scheme v2 $O(1)$ Time Travel、对象存储 OCC 并发提交、自适应 Deletion Vector、`merge_insert` 与 `compact_files`
3. [03-磁盘向量索引流水线：IVF-PQ、IVF-RQ 与 HNSW](./LanceDB深度解析/03-磁盘向量索引流水线：IVF-PQ、IVF-RQ与HNSW.md) — 三阶段可组合索引、RaBitQ 旋转量化与理论误差界、重过滤首选 IVF 的根因、Prefilter vs Postfilter 与 `refine_factor` 重排
4. [04-多模态查询执行、混合检索与 AI 生态集成](./LanceDB深度解析/04-多模态查询执行、混合检索与AI生态集成.md) — Arrow/DataFusion 物理算子树、Lance 原生倒排 BM25 与混合重排、多模态 Blob 懒加载及 PyTorch/Ray/DuckDB 零拷贝集成

---

## 第四层：生态补充 —— Qdrant 与关系/OLAP 原生融合引擎

补齐单机 Rust 过滤图索引典范以及“在既有关系库/OLAP 原地扩展向量检索”的架构边界：

1. [01-Qdrant 内核：Filterable HNSW 与基数估计选路](./Qdrant与融合引擎补充/01-Qdrant内核：Filterable-HNSW与基数估计选路.md) — Rust 单二进制段引擎、Segment Proxy CoW、建图期 `payload_m` 补边与多租户 `m=0`、基数估计三路规划器与量化 + `mmap`
2. [02-关系与 OLAP 引擎原生向量实现：pgvector 与 Doris・StarRocks・ClickHouse](./Qdrant与融合引擎补充/02-关系与OLAP引擎原生向量实现（pgvector与Doris・StarRocks・ClickHouse）.md) — pgvector 0.8+ Iterative Index Scans 与 MVCC、Doris/StarRocks Segment 级 ANN + Delete Bitmap、ClickHouse USearch HNSW 与 QBit 位平面转置
