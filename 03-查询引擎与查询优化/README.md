# 第三部分：查询引擎与查询优化（Execution & CBO）

> 决定一条 SQL 跑得快不快，底层列式编码与内存布局占三分，**查询执行引擎（如何把算子映射到现代 CPU 缓存、SIMD、多核与分布式网络）**与**查询优化器（如何把声明式 SQL 翻译为低代价物理计划）**共同决定其余七分。
>
> [返回总目录](../README.md)

---

## 一条 SQL 的优化与执行全周期

当客户端向数据库提交一条 SQL 文本，它并不会直接触发磁盘扫描，而是依次穿过前端解析、语义绑定、逻辑重写、代价搜索与底层执行五个核心阶段：

```mermaid
flowchart LR
    SQL["SQL 文本"] --> Parser["Parser (词法/语法解析 AST)"]
    Parser --> Binder["Binder (Catalog/Schema 与类型绑定)"]
    Binder --> RBO["逻辑计划 + RBO 规则重写"]
    RBO --> CBO["CBO 代价搜索 (Memo 与统计信息)"]
    CBO --> Phys["物理执行计划 (Join/Agg/Shuffle 选型)"]
    Phys --> Exec["向量化 / JIT 执行引擎 (Pipeline + SIMD)"]
    Exec --> Storage["列式存储与内存底座 (Parquet/ORC/Arrow)"]
```

为了遵循从数据底座到单核、多核、核心算子再到优化器内核的严谨认知递进，本部分按三个协同层面组织全书 7 篇核心章节：

- **数据与内存底座（第 1 篇）**：解析页内物理布局从 NSM/DSM 向 PAX 的演进、列式轻量编码与压缩态直接求值、Apache Parquet/ORC 物理格式解剖，以及消除跨引擎序列化税的 Apache Arrow 内存零拷贝标准。
- **单核到分布式执行面（第 2～5 篇）**：先厘清 Volcano、全量物化与向量化执行模型、推拉架构、延迟物化及并行执行基础（进程模型、Exchange 与 Shared Scans）；再深入单核硬件极限（AVX2/AVX-512 SIMD 与 LLVM JIT 查询编译）、多核弹性调度（Morsel-Driven 与 NUMA 局部性），最后解剖真正消耗大头算力的 Hash Join、哈希聚合与分布式 Shuffle。
- **优化决策面（第 6～7 篇）**：拆解逻辑等价变换与 RBO、System R 与 Cascades CBO 代价搜索架构，以及直方图/MCV/HyperLogLog 基数估计、误差传播与执行期自适应优化（AQE）。

---

## 章节导航

| 章节 | 核心主题 | 解决的关键工程问题 |
| --- | --- | --- |
| [01-列式文件格式、编码与内存标准（Parquet、ORC与Arrow）](./01-列式文件格式、编码与内存标准（Parquet、ORC与Arrow）.md) | 列式底座与零拷贝内存 | 为什么现代列式格式全都走向 PAX？Dictionary/RLE/Bit-Packing/Delta/FOR 如何支撑压缩态直接求值？Parquet 四层结构、Dremel 嵌套编码与 Arrow C Data Interface 怎样打通存储到执行？ |
| [02-查询执行模型、物化、推拉架构与并行基础](./02-查询执行模型、物化、推拉架构与并行基础.md) | 执行模型与并行基础 | 火山、全量物化与 `DataChunk` 向量化如何权衡调度与 L1d 缓存？Push/Pull/混合驱动有何优劣？延迟物化为何省下 90% 带宽？Process/Thread Pool、`Exchange` 与 Shared Scans 如何支撑并发？ |
| [03-单核硬件加速：SIMD向量化与查询编译（LLVM-JIT）](./03-单核硬件加速：SIMD向量化与查询编译（LLVM-JIT）.md) | 单核微架构极限压榨 | AVX2/AVX-512 垂直与水平 SIMD 如何加速过滤与探测？分支与无分支在不同选择率下的周期边界在哪？Data-Centric LLVM JIT 如何用 `produce()/consume()` 把整条流水线融进寄存器？ |
| [04-多核并行调度与资源协调（Morsel-Driven与NUMA）](./04-多核并行调度与资源协调（Morsel-Driven与NUMA）.md) | 多核扩展与动态负载均衡 | 静态分区为何在倾斜负载下出现“单核满载、多核围观”？Morsel-Driven 动态窃取、Pipeline Breaker 切分与 NUMA 本地优先策略如何在 64～128 核上实现近线性扩展？ |
| [05-核心物理算子与通信：Hash-Join、聚合与Shuffle](./05-核心物理算子与通信：Hash-Join、聚合与Shuffle.md) | 内存算子与分布式通信 | 非分区与 Radix 分区 Hash Join 如何对抗 L3 Cache 与 TLB 未命中？Runtime Filter 怎样跨 Join 下推裁剪？内存超限时如何优雅 Spill，Broadcast / Shuffle / Colocate 如何取舍？ |
| [06-查询优化器内核：逻辑重写、RBO与Cascades-CBO](./06-查询优化器内核：逻辑重写、RBO与Cascades-CBO.md) | 逻辑等价变换与代价搜索 | 谓词下推、列裁剪与相关子查询去关联如何改写查询树？System R 自底向上动态规划与 Cascades 自顶向下 Memo 搜索在剪枝效率、物理属性要求与扩展性上有何本质差异？ |
| [07-基数估计、代价模型与自适应执行（AQE）](./07-基数估计、代价模型与自适应执行（AQE）.md) | 统计误差与运行时纠偏 | 等深直方图、MCV 与 HyperLogLog 如何估算选择率？独立性/均匀性假设与 Join 误差指数放大为何诱发“慢 SQL 悬崖”？执行期 AQE 如何动态切换 Join 策略与合并倾斜分区？ |

---

## 主流开源引擎技术栈速览

在阅读本章具体实现时，可以随时对照主流开源数据库的工程落点：

| 开源引擎 | 列式格式与内存底座 | 执行模型与单核加速 | 多核与分布式调度 | 查询优化器架构 |
| --- | --- | --- | --- | --- |
| **PostgreSQL** | NSM 行存页（8 KB） | 火山拉式迭代 + 表达式 LLVM JIT | Process-per-Worker + Gather/Exchange | System R 风格自底向上 DP + 遗传搜索（GEQO） |
| **DuckDB** | PAX Row Group + 轻量编码 + Arrow 零拷贝 | 纯列式向量化（2048 行 `DataChunk`）+ SIMD | Push-Based Morsel-Driven 固定线程池 | RBO 重写 + DPccp Join 顺序搜索（CBO） |
| **HyPer / Umbra** | 列式压缩块 + 内存紧致布局 | Data-Centric 全查询编译 + 分层 JIT | NUMA-Aware Morsel-Driven 推式流水线 | 基于基数估计的 DPccp 与精确去关联优化 |
| **ClickHouse** | MergeTree 列式 Part + Granule + LZ4/Zstd | 列式块向量化 + 动态 SIMD + 热点表达式 JIT | Processor Pipeline DAG + 固定线程池 | RBO 规则驱动为主 + 统计驱动 Join 重排 |
| **StarRocks / Apache Doris** | PAX 列式 Segment + 字典/BitShuffle 编码 | 列式向量化 + SIMD + 延迟物化 | MPP 之上全链路 Pipeline 协作线程池 | Cascades 风格 Top-Down CBO（Memo + 物理属性） |
| **Velox / Apache DataFusion** | 原生 Parquet/ORC 读取 + Arrow/Vector 内存 | 通用嵌入式列式向量化 + SIMD 内核 | 由上层引擎编排的异步 Pipeline 任务并行 | 独立执行库，对接外部 Cascades / Calcite 优化器 |

---

## 阅读建议与模块衔接

1. **推荐阅读顺序**：严格按 `01 → 02 → 03 → 04 → 05 → 06 → 07` 依次推进，完整复现一条 SQL 从磁盘列式页、内存 Arrow 列块到单核加速、多核调度、分布式算子与 CBO 优化器的全链路：
   - **入门与底座阶段（第 1～2 篇）**：建立对 PAX 列式编码、压缩态求值、Arrow 零拷贝、向量化 `DataChunk`、延迟物化与并行基础的直观量化体感；
   - **硬件与算子攻坚阶段（第 3～5 篇）**：深入 CPU 寄存器与缓存行，吃透无分支 SIMD、LLVM JIT 编译、Morsel-Driven 动态窃取、NUMA 亲和以及 Hash Join / 聚合 / Shuffle 内存账；
   - **优化器内核阶段（第 6～7 篇）**：在充分理解底层执行代价的基础上，彻底掌握 RBO 等价变换、System R / Cascades 搜索框架、基数估计误差传播与 AQE 动态纠偏。
2. **前后章节衔接**：
   - 向下承接[第一部分：存储内核与物理布局](../01-存储内核与物理布局/02-存储引擎内核（行存列存、B+Tree与LSM-Tree）.md)中的行存/列存结构、B+Tree 与 LSM-Tree 磁盘组织；
   - 横向对照[第五部分：Lance 文件格式与无 RowGroup 物理布局](../05-向量与多模数据库实现/LanceDB深度解析/01-Lance文件格式与无RowGroup物理布局.md)，理解面向 AI 多模态随机点查如何突破 Parquet 的 Row Group 边界；
   - 向上直通[第四部分：现代 OLAP 架构与 ClickHouse 深度解析](../04-OLAP现代架构与ClickHouse/01-OLTP与OLAP架构取舍.md)中的超大规模 OLAP 工程实战。

> [返回总目录](../README.md) · [开始阅读第 1 篇：列式文件格式、编码与内存标准](./01-列式文件格式、编码与内存标准（Parquet、ORC与Arrow）.md)
