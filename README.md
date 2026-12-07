# 现代数据库与分布式存储实现

> **从单机内核、分布式共识、查询优化到 OLAP 与向量多模架构**
>
> 本书基于公开论文、官方文档与主流开源系统实现（MySQL InnoDB、PostgreSQL、RocksDB、DuckDB、ClickHouse、Apache Doris、StarRocks、Milvus、LanceDB、Qdrant、Apache HugeGraph、Apache Kafka、Lucene/Elasticsearch 等），系统拆解：**单机存储引擎内核 → 分布式事务与一致性 → 查询执行引擎与 CBO 优化器 → 现代 OLAP 架构 → 向量与多模数据库实现 → 可靠性与性能调优 → 主流产品架构对比 → 外围数据管道与读模型**。

---

## 目录与阅读路线

### 第一部分：存储内核与物理布局
- [01-存储系统全景与设计权衡](./01-存储内核与物理布局/01-存储系统全景与设计权衡.md) — 四个观察视角、统一系统地图、OLTP/OLAP/KV 分化与核心权衡
- [02-存储引擎内核（行存列存、B+Tree 与 LSM-Tree）](./01-存储内核与物理布局/02-存储引擎内核（行存列存、B+Tree与LSM-Tree）.md) — 行存列存布局、B+Tree 与 LSM-Tree 物理结构、压缩编码
- [03-索引设计与裁剪机制](./01-存储内核与物理布局/03-索引设计与裁剪机制.md) — 主/二级索引、稀疏索引、Bloom Filter/Bitmap 与跳表
- [04-写入路径、WAL、崩溃恢复与 Compaction](./01-存储内核与物理布局/04-写入路径、WAL、崩溃恢复与Compaction.md) — 持久性边界、组提交、WAL 二进制帧、双引擎恢复与 Compaction 算账
- [05-读取路径、缓存与 IO 优化](./01-存储内核与物理布局/05-读取路径、缓存与IO优化.md) — 点查/范围/扫描/聚合、缓存路径、Data Skipping 与 PREWHERE
- [06-实战专题：MySQL InnoDB 索引与查询优化](<./01-存储内核与物理布局/06-实战专题：MySQL InnoDB索引与查询优化.md>) — 聚簇索引、联合索引、回表、覆盖索引、ICP 与执行计划

### 第二部分：分布式系统与控制面
- [01-事务与并发控制（MVCC 与分布式提交）](./02-分布式系统与控制面/01-事务与并发控制（MVCC与分布式提交）.md)
- [02-分布式数据库架构设计（分片、复制与一致性）](./02-分布式系统与控制面/02-分布式数据库架构设计（分片、复制与一致性）.md)

### 第三部分：查询引擎与查询优化（Execution & CBO）
- [模块总览：一条 SQL 的优化与执行全周期](./03-查询引擎与查询优化/README.md)
- [01-列式文件格式、编码与内存标准（Parquet、ORC 与 Arrow）](./03-查询引擎与查询优化/01-列式文件格式、编码与内存标准（Parquet、ORC与Arrow）.md) — PAX、轻量编码与压缩态求值、Dremel 嵌套层级与 Arrow 零拷贝
- [02-查询执行模型、物化、推拉架构与并行基础](./03-查询引擎与查询优化/02-查询执行模型、物化、推拉架构与并行基础.md) — 火山/全量物化/向量化、Pull vs Push、延迟物化与共享扫描
- [03-单核硬件加速：SIMD 向量化与查询编译（LLVM JIT）](./03-查询引擎与查询优化/03-单核硬件加速：SIMD向量化与查询编译（LLVM-JIT）.md) — AVX2/AVX-512 垂直水平 SIMD、无分支周期算账与 HyPer/LLVM JIT
- [04-多核并行调度与资源协调（Morsel-Driven 与 NUMA）](./03-查询引擎与查询优化/04-多核并行调度与资源协调（Morsel-Driven与NUMA）.md) — Pipeline Breaker、Morsel 动态窃取、NUMA 亲和与弹性并发度
- [05-核心物理算子与通信：Hash Join、聚合与 Shuffle](./03-查询引擎与查询优化/05-核心物理算子与通信：Hash-Join、聚合与Shuffle.md) — Radix/非分区 Hash Join、Runtime Filter、Spill、Arrow Flight 与 WCOJ
- [06-查询优化器内核：逻辑重写、RBO 与 Cascades CBO](./03-查询引擎与查询优化/06-查询优化器内核：逻辑重写、RBO与Cascades-CBO.md) — 谓词下推、子查询去关联、System R、Cascades Memo 与 DPhyp
- [07-基数估计、代价模型与自适应执行（AQE）](./03-查询引擎与查询优化/07-基数估计、代价模型与自适应执行（AQE）.md) — 等深直方图、MCV/HLL、独立性假设陷阱与自适应执行 AQE

### 第四部分：现代 OLAP 架构与 ClickHouse 深度解析
- [01-OLTP 与 OLAP 架构取舍](./04-OLAP现代架构与ClickHouse/01-OLTP与OLAP架构取舍.md)
- [02-ClickHouse 架构概览](./04-OLAP现代架构与ClickHouse/02-ClickHouse架构概览.md)
- [03-ClickHouse MergeTree 存储与表引擎](./04-OLAP现代架构与ClickHouse/03-MergeTree存储与表引擎.md)
- [04-ClickHouse 写入路径、Part 合并与生命周期](./04-OLAP现代架构与ClickHouse/04-写入路径、Part合并与生命周期.md)
- [05-ClickHouse 查询加速、索引与向量化执行](./04-OLAP现代架构与ClickHouse/05-查询加速、索引与向量化执行.md)

### 第五部分：向量与多模数据库实现（Milvus + LanceDB 双标杆）
- [模块总览与四层学习路线](./05-向量与多模数据库实现/README.md)
- **基础与原理**：[01-底层实现](./05-向量与多模数据库实现/01-向量数据库底层实现.md) · [02-索引与混合检索](./05-向量与多模数据库实现/02-索引加速与混合检索执行.md) · [03-产品架构与选型](./05-向量与多模数据库实现/03-向量数据库产品架构与选型.md) · [04-LanceDB 快速导读](./05-向量与多模数据库实现/04-LanceDB与Lance列式格式初探.md)
- **Milvus 深度解析**：[01-系统架构与存算分离](./05-向量与多模数据库实现/Milvus深度解析/01-Milvus系统架构与存算分离.md) · [02-写入链路与Segment](./05-向量与多模数据库实现/Milvus深度解析/02-写入链路、WAL与Segment生命周期.md) · [03-Knowhere与过滤检索](./05-向量与多模数据库实现/Milvus深度解析/03-Knowhere引擎、索引构建与过滤检索.md) · [04-分布式查询与多租户](./05-向量与多模数据库实现/Milvus深度解析/04-分布式查询执行、一致性与多租户治理.md)
- **LanceDB 与 Lance 深度解析**：[01-无RowGroup物理布局](./05-向量与多模数据库实现/LanceDB深度解析/01-Lance文件格式与无RowGroup物理布局.md) · [02-Fragment与Manifest](./05-向量与多模数据库实现/LanceDB深度解析/02-表层机制：Fragment、Manifest与动态更新.md) · [03-磁盘索引流水线](./05-向量与多模数据库实现/LanceDB深度解析/03-磁盘向量索引流水线：IVF-PQ、IVF-RQ与HNSW.md) · [04-多模态执行与AI生态](./05-向量与多模数据库实现/LanceDB深度解析/04-多模态查询执行、混合检索与AI生态集成.md)
- **Qdrant 与关系/OLAP 融合引擎**：[01-Qdrant Filterable HNSW](./05-向量与多模数据库实现/Qdrant与融合引擎补充/01-Qdrant内核：Filterable-HNSW与基数估计选路.md) · [02-pgvector与Doris・StarRocks・ClickHouse](./05-向量与多模数据库实现/Qdrant与融合引擎补充/02-关系与OLAP引擎原生向量实现（pgvector与Doris・StarRocks・ClickHouse）.md)

### 第六部分：治理、安全与可观测性
- [01-可靠性、可观测性与性能诊断](./06-治理安全与可观测性/01-可靠性可观测性与性能诊断.md)
- [02-系统可靠性与运行实践](./06-治理安全与可观测性/02-系统可靠性与运行实践.md)
- [03-数据库性能分析与调优方法论](./06-治理安全与可观测性/03-数据库性能分析与调优方法论.md)

### 第七部分：主流产品架构与横向对比
- [模块总览](./07-主流产品架构与横向对比/README.md)
- **跨产品横向对比**：
  - [01-关系型与 OLAP 数据库架构横向对比](./07-主流产品架构与横向对比/横向对比/01-关系型与OLAP数据库架构横向对比.md) — MySQL / PostgreSQL / ClickHouse / Apache Doris / StarRocks
  - [02-主流向量数据库架构横向对比](./07-主流产品架构与横向对比/横向对比/02-主流向量数据库架构横向对比.md) — Milvus / LanceDB / Qdrant / pgvector / OLAP 原生向量
- **单产品全景架构解析**：[MySQL](./07-主流产品架构与横向对比/产品架构/MySQL/架构解析.md) · [PostgreSQL](./07-主流产品架构与横向对比/产品架构/PostgreSQL/架构解析.md) · [ClickHouse](./07-主流产品架构与横向对比/产品架构/ClickHouse/架构解析.md) · [Apache Doris](./07-主流产品架构与横向对比/产品架构/Apache-Doris/架构解析.md) · [StarRocks](./07-主流产品架构与横向对比/产品架构/StarRocks/架构解析.md) · [Apache HugeGraph](./07-主流产品架构与横向对比/产品架构/Apache-HugeGraph/架构解析.md)

### 第八部分：外围数据管道与读模型
- [00-全链路概览](./08-外围数据管道与读模型/00-全链路概览.md)
- [01-消息系统与事件驱动](./08-外围数据管道与读模型/01-消息系统与事件驱动.md)
- [02-对象存储与存储桶](./08-外围数据管道与读模型/02-对象存储与存储桶.md)
- [03-搜索引擎与读模型](./08-外围数据管道与读模型/03-搜索引擎与读模型.md)
- [04-异步一致性与数据同步](./08-外围数据管道与读模型/04-异步一致性与数据同步.md)
- 应用接入参考：`08-外围数据管道与读模型/应用接入参考/`（网关、缓存、微服务、SQL/NoSQL 接入）

### 附录
- [数据库术语表](./appendices/数据库术语表.md)
