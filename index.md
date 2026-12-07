---
layout: home

hero:
  name: "现代数据库与分布式存储实现"
  text: "从单机内核到 OLAP 与向量多模架构"
  tagline: "基于公开论文、官方文档与主流开源系统源码设计，系统拆解存储引擎、分布式共识、列式分析、向量检索与外围数据管道。"
  actions:
    - theme: brand
      text: "开始阅读（第 1 章）"
      link: "/01-存储内核与物理布局/01-存储系统全景与设计权衡"
    - theme: alt
      text: "完整目录总览"
      link: "/README"
    - theme: alt
      text: "GitHub 仓库"
      link: "https://github.com/MOYU114/modern-database-internals"

features:
  - title: "存储内核与物理布局"
    details: "从 WAL 组提交、二进制帧半写截断、双引擎崩溃恢复到行存/列存、B+Tree、LSM-Tree、Compaction 与 InnoDB 实战。"
    link: "/01-存储内核与物理布局/01-存储系统全景与设计权衡"
    linkText: "进入第一部分"
  - title: "分布式事务与一致性"
    details: "结合字段级数值与时序图走查 MVCC ReadView、Next-Key Lock、Write Skew、Range 分裂、Raft 共识与 Percolator 跨分片提交。"
    link: "/02-分布式系统与控制面/01-事务与并发控制（MVCC与分布式提交）"
    linkText: "进入第二部分"
  - title: "现代 OLAP 与向量化执行"
    details: "对比火山模型与 SIMD 列式向量化、Morsel-Driven Pipeline 与延迟物化，并深入拆解 ClickHouse MergeTree 内核。"
    link: "/03-OLAP现代架构主线/01-查询执行引擎（火山模型与向量化）"
    linkText: "进入第三部分"
  - title: "向量与多模数据库双标杆"
    details: "以 Milvus（云原生流批分离）与 LanceDB/Lance（无 RowGroup 列式文件湖）为主线，辅以 Qdrant、pgvector 及 OLAP 原生向量解析。"
    link: "/04-向量与多模数据库实现/README"
    linkText: "进入第四部分"
  - title: "主流开源产品全景架构"
    details: "横向对比并深度剖析 MySQL 8.4、PostgreSQL 18、ClickHouse 25.8、Apache Doris 3.x、StarRocks 与 Apache HugeGraph。"
    link: "/06-主流产品架构与横向对比/README"
    linkText: "进入第六部分"
  - title: "可观测性、调优与数据管道"
    details: "覆盖 SLI/SLO 错误预算、端到端性能排障走查，以及 Kafka、S3 对象存储、Lucene/ES 搜索引擎、Outbox/CDC 异步同步闭环。"
    link: "/07-外围数据管道与读模型/00-全链路概览"
    linkText: "进入第七部分"
---
