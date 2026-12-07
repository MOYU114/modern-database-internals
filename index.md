---
layout: home

hero:
  name: "现代数据库与分布式存储实现"
  text: "从单机内核、查询优化到 OLAP 与向量多模架构"
  tagline: "基于公开论文、官方文档与主流开源系统源码设计，系统拆解存储引擎、分布式共识、查询执行与 CBO 优化器、列式分析、向量检索与外围数据管道。"
  actions:
    - theme: brand
      text: "开始阅读（第 1 章）"
      link: "/01-存储内核与物理布局/01-存储系统全景与设计权衡"
    - theme: alt
      text: "查询引擎与优化器"
      link: "/03-查询引擎与查询优化/README"
    - theme: alt
      text: "完整目录总览"
      link: "/README"

features:
  - title: "存储内核与物理布局"
    details: "从 WAL 组提交、二进制帧半写截断、双引擎崩溃恢复到行存/列存、B+Tree、LSM-Tree、Compaction 与 InnoDB 实战。"
    link: "/01-存储内核与物理布局/01-存储系统全景与设计权衡"
    linkText: "进入第一部分"
  - title: "分布式事务与一致性"
    details: "结合字段级数值与时序图走查 MVCC ReadView、Next-Key Lock、Write Skew、Range 分裂、Raft 共识与 Percolator 跨分片提交。"
    link: "/02-分布式系统与控制面/01-事务与并发控制（MVCC与分布式提交）"
    linkText: "进入第二部分"
  - title: "查询执行引擎与 CBO 优化器"
    details: "对标现代分析引擎内核，系统拆解 Volcano、SIMD 向量化、LLVM JIT 编译、Morsel-Driven 调度、Hash Join、Cascades Memo 与基数估计。"
    link: "/03-查询引擎与查询优化/README"
    linkText: "进入第三部分"
  - title: "现代 OLAP 与 ClickHouse 深度解析"
    details: "从 OLTP/OLAP 架构分水岭切入，深入解剖 ClickHouse MergeTree 物理布局、Analyzer 优化、PREWHERE 延迟物化与 Processor Pipeline。"
    link: "/04-OLAP现代架构与ClickHouse/ClickHouse深度解析/01-ClickHouse架构概览"
    linkText: "进入第四部分"
  - title: "向量与多模数据库双标杆"
    details: "以 Milvus（云原生流批分离）与 LanceDB/Lance（无 RowGroup 列式文件湖）为主线，辅以 Qdrant、pgvector 及 OLAP 原生向量解析。"
    link: "/05-向量与多模数据库实现/README"
    linkText: "进入第五部分"
  - title: "主流产品对比与数据管道"
    details: "全景剖析 MySQL、PostgreSQL、ClickHouse、Doris、StarRocks 与 HugeGraph，并打通可观测调优、Kafka、S3、Lucene 与 CDC/Outbox 闭环。"
    link: "/07-主流产品架构与横向对比/README"
    linkText: "进入第七部分"
---
