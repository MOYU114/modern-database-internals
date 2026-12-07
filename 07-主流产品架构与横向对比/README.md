# 07 主流产品架构与横向对比

> 本模块将单产品架构解剖与跨产品横向对比融为一体，帮助读者在掌握存储内核与分布式原理之后，沿着 **OLTP 关系库、现代 OLAP 引擎、主流向量数据库与分布式图数据库** 四条主线建立清晰的产品技术坐标系。
>
> [返回总目录](../README.md)

---

## 1. 跨产品横向对比

| 主题 | 文档 | 覆盖产品 |
| --- | --- | --- |
| **关系型与 OLAP 架构对比** | [01-关系型与OLAP数据库架构横向对比](./横向对比/01-关系型与OLAP数据库架构横向对比.md) | MySQL 8.4、PostgreSQL 18、ClickHouse 25.8、Apache Doris 3.x、StarRocks |
| **主流向量数据库架构对比** | [02-主流向量数据库架构横向对比](./横向对比/02-主流向量数据库架构横向对比.md) | Milvus、LanceDB（Lance）、Qdrant、pgvector、Apache Doris / StarRocks / ClickHouse |

---

## 2. 单产品全景架构解析

每篇单产品解析围绕**系统定位与适用范围、核心架构、存储布局、读写路径、分布式与高可用、工程取舍、安全治理边界与常见问题**完整展开：

| 产品类别 | 产品 | 全景架构解析与关联深读 |
| --- | --- | --- |
| **关系型数据库（OLTP）** | **MySQL 8.4 LTS** | [MySQL 架构解析](./产品架构/MySQL/架构解析.md) · [InnoDB 索引与查询优化](<../01-存储内核与物理布局/06-实战专题：MySQL InnoDB索引与查询优化.md>) |
| **关系型数据库（OLTP）** | **PostgreSQL 18** | [PostgreSQL 架构解析](./产品架构/PostgreSQL/架构解析.md) · [pgvector 0.8+ 内核解析](../05-向量与多模数据库实现/Qdrant与融合引擎补充/02-关系与OLAP引擎原生向量实现（pgvector与Doris・StarRocks・ClickHouse）.md) |
| **分析型数据库（OLAP）** | **ClickHouse** | [ClickHouse 架构解析](./产品架构/ClickHouse/架构解析.md) · [MergeTree 与内核深度解析（4 篇）](../04-OLAP现代架构与ClickHouse/ClickHouse深度解析/01-ClickHouse架构概览.md) · [USearch HNSW 与 QBit](../05-向量与多模数据库实现/Qdrant与融合引擎补充/02-关系与OLAP引擎原生向量实现（pgvector与Doris・StarRocks・ClickHouse）.md) |
| **分析型数据库（OLAP）** | **Apache Doris 3.x** | [Apache Doris 架构解析](./产品架构/Apache-Doris/架构解析.md) · [Segment 级 ANN 索引解析](../05-向量与多模数据库实现/Qdrant与融合引擎补充/02-关系与OLAP引擎原生向量实现（pgvector与Doris・StarRocks・ClickHouse）.md) |
| **分析型数据库（OLAP）** | **StarRocks** | [StarRocks 架构解析](./产品架构/StarRocks/架构解析.md) · [Segment 级向量索引解析](../05-向量与多模数据库实现/Qdrant与融合引擎补充/02-关系与OLAP引擎原生向量实现（pgvector与Doris・StarRocks・ClickHouse）.md) |
| **向量与多模数据库** | **Milvus / LanceDB / Qdrant** | [Milvus 深度解析（4 篇）](../05-向量与多模数据库实现/Milvus深度解析/01-Milvus系统架构与存算分离.md) · [LanceDB 与 Lance 深度解析（4 篇）](../05-向量与多模数据库实现/LanceDB深度解析/01-Lance文件格式与无RowGroup物理布局.md) · [Qdrant 内核解析](../05-向量与多模数据库实现/Qdrant与融合引擎补充/01-Qdrant内核：Filterable-HNSW与基数估计选路.md) |
| **分布式图数据库** | **Apache HugeGraph** | [Apache HugeGraph 架构解析](./产品架构/Apache-HugeGraph/架构解析.md) |
