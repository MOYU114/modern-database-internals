# 第三部分：查询引擎与查询优化（Execution & CBO）

> 决定一条 SQL 跑得快不快，底层存储布局只占一半，另一半由**查询优化器（把声明式 SQL 翻译为低代价物理计划）**与**查询执行引擎（将物理计划高效映射到现代 CPU 缓存、SIMD 与多核架构）**共同决定。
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
    Exec --> Storage["存储引擎扫描 (行存/列存/索引裁剪)"]
```

这条链路在工程架构上清晰划分为两大协同平面：

- **优化决策面（第 4～5 篇）**：负责“**选哪条执行路径**”——先通过 RBO 规则完成谓词下推、列裁剪与相关子查询去关联，再依托直方图/MCV/HyperLogLog 基数估计与 System R / Cascades 代价搜索，在指数级 Join 顺序与物理算子组合中选出总代价最低的方案，并借助运行时自适应执行（AQE）在统计信息失真时动态纠偏。
- **硬件执行面（第 1～3 篇）**：负责“**选定计划后如何榨干硬件**”——通过列式 `DataChunk` 向量化、AVX2/AVX-512 无分支 SIMD 过滤、延迟物化、Data-Centric JIT 编译以及 NUMA 感知的 Morsel-Driven 多核调度，把 CPU 周期从虚函数调用、分支误预测与锁竞争中解放出来，高效运行 Hash Join、聚合与分布式 Shuffle。

---

## 章节导航

| 章节 | 核心主题 | 解决的关键工程问题 |
| --- | --- | --- |
| [01-查询执行模型：火山、向量化与延迟物化](./01-查询执行模型：火山、向量化与延迟物化.md) | 执行模型与 CPU 微架构 | 为什么 1 亿行扫描下火山模型会被 3 亿次虚调用拖垮？`DataChunk` 为何适配 L1d Cache？AVX2/AVX-512 无分支 SIMD 过滤何时优于分支预测？延迟物化如何省去 90% 带宽？ |
| [02-查询编译（JIT）与多核并行调度（Morsel-Driven）](./02-查询编译（JIT）与多核并行调度（Morsel-Driven）.md) | 代码生成与多核扩展 | HyPer 如何用 `produce()/consume()` 把整条 Pipeline 融进 CPU 寄存器循环？LLVM JIT 编译延迟如何用混合路线兜底？Morsel-Driven 动态窃取如何消除多核长尾与 NUMA 跨节点瓶颈？ |
| [03-核心物理算子：Hash Join、聚合与分布式 Shuffle](<./03-核心物理算子：Hash Join、聚合与分布式 Shuffle.md>) | 内存算子与分布式数据交换 | 非分区与 Radix 分区 Hash Join 如何对抗缓存未命中？Runtime Filter / Bloom Filter 怎样跨 Join 下推裁剪？内存超限时如何优雅 Spill，分布式 Broadcast / Shuffle / Colocate Join 如何取舍？ |
| [04-查询优化器内核：逻辑重写、RBO 与 Cascades CBO](<./04-查询优化器内核：逻辑重写、RBO 与 Cascades CBO.md>) | 逻辑等价变换与代价搜索 | 谓词下推、列裁剪与相关子查询去关联如何改写查询树？自底向上动态规划（System R）与自顶向下 Memo 搜索（Cascades）在剪枝效率、物理属性要求与扩展性上有何本质差异？ |
| [05-基数估计与代价模型：为什么优化器会选错计划](./05-基数估计与代价模型：为什么优化器会选错计划.md) | 统计信息误差与运行时纠偏 | 等深直方图、MCV 与 HyperLogLog 如何估算选择率？独立性假设、均匀分布假设与 Join 错误指数放大为何导致“慢 SQL 悬崖”？执行期 AQE 如何动态切换 Join 策略与合并小分区？ |

---

## 主流开源引擎技术选型速览

在阅读本章具体实现时，可以随时对照主流开源数据库的工程落点：

| 开源引擎 | 执行模型与编译策略 | 多核/并行调度 | 查询优化器架构 |
| --- | --- | --- | --- |
| **PostgreSQL** | 火山拉式迭代 + 表达式 LLVM JIT | 并行 Worker 进程 + Gather/Exchange | System R 风格自底向上 DP + 遗传搜索（GEQO） |
| **DuckDB** | 纯列式向量化（2048 行 `DataChunk`） | Push-Based Morsel-Driven 固定线程池 | RBO 重写 + DPccp Join 顺序搜索（CBO） |
| **HyPer / Umbra** | Data-Centric 全查询编译 + Flying Start 分层 JIT | NUMA-Aware Morsel-Driven 推式流水线 | 基于基数估计的 DPccp 与精确去关联优化 |
| **ClickHouse** | 列式块向量化 + 动态 SIMD + 热点表达式 JIT | Processor Pipeline DAG + 两级哈希归并 | 偏规则驱动（RBO）为主 + 新版统计驱动 Join 重排 |
| **StarRocks / Apache Doris** | 列式向量化 + SIMD + 延迟物化 | MPP 之上全链路 Pipeline 协作调度 | Cascades 风格 Top-Down CBO（Memo + 物理属性） |
| **Velox / DataFusion** | 通用嵌入式列式向量化执行底座（Arrow/Chunk） | 由上层引擎编排的 Pipeline 任务并行 | 独立执行库，对接外部 Cascades / Calcite 优化器 |

---

## 阅读建议与模块衔接

1. **推荐阅读顺序**：按 `01 → 02 → 03 → 04 → 05` 依次推进。先摸清向量化批处理、Pipeline Breaker、Hash Join 内存账与分布式 Shuffle 的真实硬件开销，再读第 4～5 篇的 CBO 代价搜索与基数估计，就能透彻理解优化器每一条规则背后的物理动因。
2. **前后章节衔接**：
   - 向下承接[第一部分：存储内核与物理布局](../01-存储内核与物理布局/02-存储引擎内核（行存列存、B+Tree与LSM-Tree）.md)中的列存编码、稀疏索引与 Data Skipping；
   - 向上直通[第四部分：现代 OLAP 架构与 ClickHouse 深度解析](../04-OLAP现代架构与ClickHouse/01-OLTP与OLAP架构取舍.md)中的大规模 OLAP 实战。

> [返回总目录](../README.md) · [开始阅读第 1 篇：查询执行模型](./01-查询执行模型：火山、向量化与延迟物化.md)
