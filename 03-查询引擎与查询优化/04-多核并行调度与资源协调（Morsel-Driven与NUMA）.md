# 04 多核并行调度与资源协调（Morsel-Driven 与 NUMA）

> [返回模块总览](./README.md) · [上一篇：单核硬件加速：SIMD与查询编译](./03-单核硬件加速：SIMD向量化与查询编译（LLVM-JIT）.md) · [下一篇：核心物理算子与通信](./05-核心物理算子与通信：Hash-Join、聚合与Shuffle.md)

在通过列式向量化、SIMD 与查询编译把单核吞吐压榨到极限之后，决定现代分析数据库整体上限的下一个决胜场是**多核扩展性与多租户资源协调**。当今一台主流分析服务器普遍配备 2～4 颗 CPU Socket、64～256 个物理核心，以及显著的 **NUMA（Non-Uniform Memory Access，非统一内存访问）** 硬件拓扑。如果多核调度机制设计不当，即便单核速度提升 10 倍，系统在 64 核上也可能因为数据倾斜长尾、全局锁竞争、跨 Socket 访存拥堵以及并发查询互相挤占而无法线性扩展。

本章系统剖析经典静态分区模型在多核时代的失效根源，完整拆解 **Morsel-Driven Parallelism** 推式调度内核与代码骨架、**NUMA 内存局部性硬件实账与优化**，以及生产级多并发环境下的**弹性并行度（Elastic DOP）、异步背压与多租户资源隔离机制**。

---

## 4.1 静态分区（Volcano `Exchange`）在现代多核上的死穴

早期并行数据库普遍沿用 Goetz Graefe 在 Volcano 论文（1994）中提出的 `Exchange` 算子实现查询内并行（Intra-Query Parallelism）：优化器在编译期把物理计划静态划分为固定并行度（如 64 个固定分片），在算子阶段间插入 `Exchange` 算子，由各阶段专属线程通过有界内存队列上下传递数据。

这套设计在 4～8 核、均匀内存访问（UMA）时代行之有效，但在现代 64～128 核高并发分析服务器上暴露出三大死穴：

1. **数据倾斜引发的极端长尾（1 核跑满、63 核干等）**：由于数据划分在执行前就已静态写死，一旦某个分区遭遇热点键值或过滤选择率骤增，负责该分区的单个核心被迫独自啃完数倍工作量，而其余 63 个核心早早收工后只能原地空转，整条查询的端到端延迟完全被最慢的尾核锁死。
2. **线程数爆炸与上下文切换风暴**：静态模型常为每条查询的每个算子阶段独立拉起一组工作线程。当集群同时涌入几十条并发分析查询时，操作系统瞬间背负上千个活跃线程，频繁的上下文切换、运行队列锁竞争以及 CPU 缓存（L1/L2/TLB）互相驱逐会吞噬掉大片有效算力。
3. **跨线程拷贝与 NUMA 访存盲区**：`Exchange` 算子强行在生产者与消费者线程间通过有界队列搬运数据块，引入额外的同步与内存拷贝；更糟糕的是，静态切分难以感知物理内存页实际驻留在哪颗 CPU Socket 的本地 DRAM 上，导致大量跨节点远端读写。

### 64 核倾斜负载下的硬账对照

假设一台双路 **64 核**（2 个 NUMA Socket × 32 核）服务器扫描 **1 亿行** `orders` 表，执行过滤、维表探测与聚合；其中某段连续数据存在热点倾斜（过滤通过率高达 80%，单核计算代价是常规段的 **5 倍**）：

| 对比维度 | 静态 `Exchange` 分区（64 静态分片） | Morsel-Driven 调度（10 万行/Morsel，共 1,000 片） |
| --- | --- | --- |
| **热点倾斜尾核耗时** | 1 个热点分片独扛倾斜耗时约 `250 ms`，其余 63 核 `40 ms` 跑完后干等 | 热点自动落入约 15 个 Morsel，由多核并行瓜分，全核几乎同步收工（约 `48 ms`） |
| **64 核平均 CPU 利用率** | 低于 `20%`（严重木桶长尾效应） | `95%` 以上（收尾阶段自动动态填补空隙） |
| **跨 NUMA 远端访存占比** | 静态哈希重分布导致约 `50%` 跨 Socket 访存与队列拷贝 | 本地优先窃取，95%+ 扫描与局部聚合命中本地 DRAM |
| **多查询并发扩展性** | 线程数随“并发度 × 算子数”线性膨胀，易引发切换风暴 | 全局固定线程池（线程数 = 物理核数），毫秒级 Morsel 边界平滑共享算力 |

---

## 4.2 Morsel-Driven Parallelism 推式调度内核

为了根治静态分区的长尾与 NUMA 盲区，Viktor Leis、Thomas Neumann 等人在 SIGMOD 2014 提出 **Morsel-Driven Parallelism（微片驱动并行）**，成为 HyPer、Umbra、DuckDB、StarRocks 等新一代分析引擎多核调度器的共同蓝图。

以 `orders JOIN dim_region` 聚合查询为例，双 Pipeline 与 NUMA-Aware Morsel 调度的完整拓扑如下：

```mermaid
flowchart LR
    subgraph Disp["Morsel Dispatcher (NUMA-Aware 任务分发器)"]
        Q0["NUMA Node 0 本地队列 (10万行/Morsel)"]
        Q1["NUMA Node 1 本地队列 (10万行/Morsel)"]
    end

    subgraph Pool["固定工作线程池 (线程数 = 物理核数)"]
        W0["Node 0 Worker 组 (优先窃取 Q0)"]
        W1["Node 1 Worker 组 (优先窃取 Q1)"]
    end

    subgraph P1["Pipeline 1: 维表构建流水线"]
        S1["Build Scan (dim_region)"] --> F1["Filter (向量化过滤)"]
        F1 --> HB["HashBuild (Pipeline Breaker / 分区构建)"]
    end

    subgraph P2["Pipeline 2: 事实表探测与聚合流水线"]
        S2["Probe Scan (orders Morsel)"] --> F2["Filter (status与时间过滤)"]
        F2 --> HP["HashProbe (只读共享哈希表)"]
        HP --> LA["Local HashAgg (线程局部无锁聚合)"]
        LA --> GM["Global Merge (阶段并行汇总)"]
    end

    Q0 -->|"本地优先分配"| W0
    Q1 -->|"本地优先分配"| W1
    Q1 -.->|"Q0 耗尽时跨节点窃取"| W0
    W0 --> S1
    W1 --> S2
    HB -->|"Barrier 同步: 只读哈希表就绪"| HP
```

Morsel-Driven 的高效运转依托于三大紧密咬合的内核机制：

### 4.2.1 机制一：按 Pipeline Breaker 切分执行阶段

整棵物理计划被**阻塞算子（Pipeline Breaker）**——例如 `HashBuild`、全局 `Sort`、`Global HashAgg`——切分为若干条彼此独立的流水线（Pipeline）。在任意一条 Pipeline 内部，所有算子都是非阻塞流式算子，工作线程将领到的数据片以**推模式（Push）**一口气穿透 `Scan -> Filter -> HashProbe -> Local HashAgg`，全程留在同一个核心的私有缓存与寄存器中，完全无需跨线程队列中转。只有在 Pipeline 终点（Sink）全部 Morsel 跑完后，才经过一次全局 **Barrier 同步**，解锁下一条依赖该物化结果的 Pipeline。

### 4.2.2 机制二：固定线程池动态窃取 Morsel（约 10 万行块）

系统全局仅维护与物理核数相等的常驻工作线程池（并绑定核心亲和性），彻底消灭线程创建与上下文切换开销。输入数据在逻辑上被切分为约 **10 万行** 左右的细粒度任务片，称为 **Morsel**（1 亿行表切分为约 **1,000 个 Morsel**）：
- 每个空闲工作线程通过轻量原子操作向 `Dispatcher` 领取 1 个 Morsel，在核内切分成 `2048` 或 `4096` 行的 `DataChunk` 向量化执行（或送入 JIT 融合循环），跑完立刻回头领取下一个 Morsel。
- **Morsel 粒度的黄金区间**：之所以选在 **6.5 万～15 万行**（单核耗时约 1～5 毫秒），是因为切得太小（如 1000 行）会导致 64 核高频争抢全局分发器原子计数器并放大任务初始化开销；切得太大（如 1000 万行）又会重新退化出倾斜尾核。

### 4.2.3 机制三：线程局部无锁写入与两阶段并行收尾合并

如果 64 个工作线程同时对同一张共享 `HashBuild` 或 `HashAgg` 哈希表加锁写入，CPU 缓存一致性协议（MESI）引发的缓存行乒乓效应（Cache Line Bouncing）会让多核吞吐瞬间跌回甚至低于单核。Morsel-Driven 采用**两阶段无锁并行模式**彻底绕开全局写锁：

1. **并发 `HashAgg`**：探测阶段每个工作线程仅写入自己私有的 `Local HashAgg` 哈希表，**零锁、零原子冲突**；所有 Morsel 跑完抵达 Barrier 后，各线程把私有哈希表按分组键高位哈希拆成 $P$ 个逻辑分区，随后 64 核动态认领不同分区并行执行 `Global Merge`。
2. **并发 `HashBuild`**：扫描 Build 表时，每个线程先把元组无锁写入线程局部的 $P$ 个分区缓冲区；扫描结束通过 Barrier 后，各核心并行认领不同分区，由单线程独占完成该分区的哈希表目录构建，最终拼装为只读共享哈希表供 Pipeline 2 全核无锁并发探测。

> **工程细节**：分区数 $P$ 通常设置为大于物理核数 4～8 倍的 2 的幂（例如 64 核配 $P = 256$ 或 $512$）。这样既能保证单个分区哈希目录装入核心私有 L2/L3 Cache 避免随机写穿透主存，又能在合并收尾阶段继续通过细粒度动态窃取抹平轻度键值倾斜。

下面用一段精简 C++ 内核骨架展示 **NUMA-Aware Morsel 分发器与两阶段无锁聚合** 的执行主循环：

```cpp
struct Morsel {
    const TableSegment* seg;
    size_t row_offset;   // 起始行号
    size_t row_count;    // 约 100,000 行
    int numa_node_id;    // 物理页所在 NUMA 节点
};

class NumaMorselDispatcher {
    std::vector<LockFreeQueue<Morsel>> local_queues_; // 每个 NUMA 节点一条独立队列
public:
    bool pop_morsel(int worker_node, Morsel& out) {
        // 1. 严格本地优先：优先消费本 Socket DRAM 上的数据片
        if (local_queues_[worker_node].try_pop(out)) return true;
        // 2. 仅本地耗尽时，跨 NUMA 节点窃取以消除尾核长尾
        for (size_t n = 0; n < local_queues_.size(); ++n) {
            if (static_cast<int>(n) != worker_node && local_queues_[n].try_pop(out)) {
                return true;
            }
        }
        return false; // 全部分片消费完毕
    }
};

void worker_run_pipeline2(int worker_id, int numa_node, NumaMorselDispatcher& disp,
                          const ReadOnlyHashTable& build_ht, PartitionedAggState& global_agg,
                          std::barrier<>& phase_barrier) {
    // 线程私有无锁聚合表（显式分配在本地 NUMA 节点）
    LocalHashAgg local_ht(numa_node);
    Morsel m;
    while (disp.pop_morsel(numa_node, m)) {
        // 核内按 2048/4096 行 DataChunk 推进，全程驻留本核 L1d/L2
        for (size_t off = 0; off < m.row_count; off += 4096) {
            DataChunk chunk = m.seg->slice(m.row_offset + off, 4096);
            filter_and_probe_to_local_agg(chunk, build_ht, local_ht);
        }
    }
    // 阶段 1 结束：将私有哈希表按高位哈希拆入 P 个分区槽位
    global_agg.register_local_partitions(worker_id, local_ht);
    phase_barrier.arrive_and_wait();

    // 阶段 2 并行收尾：动态窃取分区号 p，单线程独占合并该分区（全程零锁）
    size_t part_id;
    while (global_agg.claim_next_partition(part_id)) {
        global_agg.merge_partition(part_id);
    }
}
```

---

## 4.3 NUMA-Aware 内存局部性与跨 Socket 代价

在单路 16 核机器上忽略内存拓扑影响尚不明显，但在双路 64 核或四路 256 核服务器上，**NUMA 效应直接决定系统能否吃满聚合内存带宽**。下表给出一台典型双路服务器各层级访存的硬件实账：

| 访存层级 | 典型访问延迟 | 单节点/互联带宽特征 | 数据库执行器的关键应对策略 |
| --- | --- | --- | --- |
| **L1d / L2 Cache（核心私有）** | 1～4 ns | > 1 TB/s（全核聚合） | 核内批处理锁定 `2048`～`4096` 行 `DataChunk` |
| **L3 Cache（Socket 共享）** | 12～20 ns | 数百 GB/s | 分区哈希构建控制单分区尺寸适配 L2/L3 |
| **本地 DRAM（本 Socket 直连）** | **75～85 ns** | 约 150～300 GB/s / Socket | Morsel 本地优先队列 + 线程私有 `LocalHashAgg` |
| **远端 DRAM（跨 UPI / Infinity Fabric）** | **130～170 ns（1.5x～2x）** | 跨片互联带宽仅为本地通道的 30%～50% | **避免常驻跨节点访问，仅在最后 5% 收尾阶段窃取** |

若数据加载阶段由单个主线程把 100 GB 表全量读入内存，Linux 默认的 **First-Touch 内存页分配策略**会把全部物理页落在主线程所在的 Socket 0 上；随后的 64 核并行扫描中，Socket 1 上的 32 个核心全部被迫跨总线争抢 Socket 0 的内存控制器，系统吞吐瞬间腰斩。

Morsel-Driven 调度器通过三层协同将跨 NUMA 访存压至最低：

1. **First-Touch 分散绑定与元数据标记**：表数据页加载进内存或内存缓存池初始化时，按 Morsel 或行组（Row Group）轮询交错分布到各个 NUMA 节点（通过对应节点的工作线程执行 First-Touch 触页，或显式调用 Linux `mbind` / `numa_alloc_onnode`），并在元数据目录中记录每个 Morsel 的归属 `numa_node_id`。
2. **本地优先队列 + 末尾跨节点窃取（Locality-Aware Work Stealing）**：如上节代码所示，绑定在 Socket 0 的工作线程严格优先弹出 Socket 0 本地队列的 Morsel，在 95% 以上的执行周期维持 100% 本地 DRAM 通道带宽；唯有本地队列清空时才允许跨总线窃取其他 Socket 剩余 Morsel，用极小比例的远端访存换取全机近乎零长尾的同步收工。
3. **可变状态本地化与只读表策略**：频繁随机写的 `Local HashAgg` 与局部构建缓冲区严格分配在工作线程本地 NUMA 节点；对于 Pipeline 2 共享的只读 `HashBuild` 哈希表，极小维表（数 MB 级）可在各 NUMA 节点保留副本彻底消灭跨节点探测，较大维表则按页交错打散到各节点以均衡内存通道负载。

---

## 4.4 自适应并行度（Elastic DOP）、背压与多租户资源隔离

真实生产环境极少是“单条大 SQL 独占整台 64 核裸机”，更多时候是**高并发仪表盘短查询、定时报表大扫描与数据导入任务混跑**。在这一场景下，执行调度器必须从单纯的“单查询加速”升维为**全局资源协调器（Resource Coordinator）**。

```mermaid
flowchart LR
    subgraph Ingress["多租户查询接入 (Workload Groups / 内存准入)"]
        WG1["高优短查询组 (MLFQ Q0 / 高权重)"]
        WG2["批处理大扫描组 (MLFQ Q2 / 限流配额)"]
    end

    subgraph Sched["全局协作调度器 (Elastic DOP + 非阻塞状态机)"]
        RQ["就绪 PipelineDriver 队列"]
        CPU["固定 CPU 计算线程池 (线程数 = 物理核数)"]
        IO["独立异步 IO / 网络线程池 (io_uring / epoll)"]
    end

    subgraph Control["背压与内存治理"]
        BP["下游满队列背压 (暂停上游 Driver 调度)"]
        MEM["层次化 MemoryTracker (软限 Spill / 硬限取消)"]
    end

    WG1 --> RQ
    WG2 --> RQ
    RQ -->|"毫秒级 Morsel 边界弹性分配核心"| CPU
    CPU -.->|"遇磁盘/网络未就绪: 立即让出核心"| IO
    IO -->|"数据块就绪回调: 重新入队"| RQ
    BP -.->|"高水位暂停派发"| RQ
    MEM -.->|"降 DOP 或触发 Spill-to-Disk"| RQ
```

### 4.4.1 自适应并行度（Elastic DOP）

传统静态并行引擎在计划编译时就锁死了并行度（如固定 32 线程），执行中途既无法借用空闲核，也无法向高优查询让渡算力。而在 Morsel-Driven 架构中，**并行度与执行计划彻底解耦**——一条查询此刻占用多少核心，完全取决于调度器当下分配给它多少工作线程在消费 `Dispatcher`：
- 当集群空闲时，一条大表扫描可瞬间弹性扩展至全部 64 核；
- 一旦突发一批高优先级亚秒级点查或看板查询，部分工作线程在跑完手头这 10 万行 Morsel（仅需 1～3 ms）后，**无需中断或重启大查询**，直接在 Morsel 边界平滑切换去服务短查询，待短查询毫秒级完成后再无缝切回大查询继续消化剩余 Morsel。

### 4.4.2 异步 IO 解耦与显式背压（Backpressure）

固定线程池（线程数等于物理核数）面临一个经典质疑：“如果线程在读慢磁盘、拉取对象存储或等待远端 Shuffle 网络包时阻塞了，岂不是把宝贵的 CPU 核全部卡死？”

现代 Pipeline 执行引擎通过**计算与 IO 线程池严格分离 + 状态机协作调度**彻底解决这一难题：
1. **非阻塞异步 IO 卸载**：CPU 计算线程绝不执行同步阻塞系统调用。凡是涉及磁盘读取、对象存储预取或网络收发的操作，均由独立的异步 IO 线程池（结合 Linux `io_uring` / `epoll`）完成；计算线程发现数据未就绪时立即将当前 `PipelineDriver` 挂起到等待态并切去执行其他就绪任务，待 IO 完成后再由回调重新唤醒入队。
2. **显式背压（Backpressure）**：当下游算子消费变慢（例如输出客户端接收缓慢、内存溢出正在向磁盘 Spill、或网络发送缓冲区打满）时，下游有界队列触发高水位标记，调度器立即**暂停派发该 Pipeline 的上游 Driver**，将 CPU 核心让渡给其他就绪查询，从根源防止上游疯狂生产数据导致中间缓冲区无限膨胀直至 OOM。

### 4.4.3 多租户资源隔离（Workload Groups 与内存治理）

为了防止一条失控的大宽表全表关联把整个集群的 CPU 与内存拖垮，现代引擎构建了“**CPU 分层调度 + 内存准入与溢写联动**”的双重防线：
- **CPU 隔离与防饥饿调度**：在用户态调度器内实现**多级反馈队列（Multilevel Feedback Queue, MLFQ）**或按资源组（Workload Group / Resource Pool）配额的加权公平时间片轮转——刚到达的短查询自动进入高优先级队列获得即时响应，持续消耗大量 CPU 时间的重查询自动降级至低优先级队列，避免短查询被长扫饿死；在操作系统层可进一步结合 **Linux `cgroups` v2**（`cpu.weight` 软权重与 `cpu.max` 硬上限）实现租户间的强算力隔离。
- **内存配额与动态控并发**：通过层次化内存追踪器（`MemoryTracker`：全局 → 资源组 → 单查询 → 单算子）实时统计哈希表、排序缓存与中间缓冲区占用。触及软阈值时，协调器优先降低该查询的 Elastic DOP 或触发算子级 **Spill-to-Disk** 释放内存；触及硬上限则快速精准终止异常查询，保住整个集群的稳定性。

### 4.4.4 主流开源引擎调度器实现对照

| 对比维度 | DuckDB（Push Pipeline） | StarRocks（MPP Pipeline Engine） | ClickHouse（`PipelineExecutor`） |
| --- | --- | --- | --- |
| **执行抽象与驱动方式** | 纯推式 Pipeline（`Source -> Operator -> Sink`），显式 `Combine()` / `Finalize()` 收口 | 将 MPP Fragment 拆解为非阻塞 `PipelineDriver` 状态机，由全局调度器协作派发 | 推拉混合的 `ExecutingGraph` + `IProcessor` 端口状态机（`NeedData` / `Ready` / `Finished`） |
| **任务切分与并行粒度** | 扫描端约 `122,880` 行（60 个向量）作为 Morsel，核内以 `2048` 行 `DataChunk` 运行 | 按 Tablet/Rowset 细粒度切分 Scan Morsel，固定线程池动态窃取 | 按 MergeTree Granule 范围动态分发数据块，聚合采用 **256 桶 Two-Level Hash Table** 并行归并 |
| **IO 解耦与背压机制** | 单机嵌入式场景结合缓冲池异步预取与多线程窃取，支持算子级内存溢写 | 计算线程池与异步扫描/网络线程池严格隔离，Driver 遇 IO 或下游满队列立即让出核心（显式背压） | 异步读池 + 端口级原生背压（下游声明 `NotNeeded` 或缓冲区满时自动停止拉取上游） |
| **多租户与资源隔离** | 侧重单查询极致压榨与并发连接轻量共享线程池，支持全局内存上限与线程数限制 | 原生 **Resource Group / Workload Group** + MLFQ 时间片调度 + Linux `cgroups` 软硬隔离 | 支持 **Workload Scheduling**（IO 与 CPU 资源队列配额）、`max_threads` 弹性控制与查询级内存追踪 |

---

## 4.5 常见工程误区

1. **“Morsel 切得越小，负载均衡就越完美。”**  
   错。过小的 Morsel（如 1000 行）会让 64～128 核高频争抢分发器原子状态，并放大每任务状态初始化开销；工程实践通常落在 **6.5 万～15 万行**，在抹平倾斜与摊薄调度之间取得平衡。
2. **“固定线程池等于物理核数，一旦遇到慢 IO 就会把整台机器卡死。”**  
   错。计算线程池只负责执行内存中已就绪的数据块；磁盘与网络阻塞均卸载至异步 IO 线程池，未就绪的 `PipelineDriver` 立即挂起让出核心，CPU 利用率不受慢 IO 拖累。
3. **“在双路 NUMA 机器上直接全局开启 `numactl --interleave=all` 就万事大吉。”**  
   不准确。全局内存交错虽然避免了全挤在 Socket 0 的最坏情况，但也把每次扫描的本地命中率强行拉低到 50%；真正的高性能方案是 **Morsel 级 NUMA 亲和绑定 + 本地优先队列 + 仅末尾跨节点窃取**，在 95% 时间内维持接近 100% 的本地 DRAM 带宽。

---

## 本章关键 Takeaway

1. 静态 `Exchange` 分区在 64+ 核倾斜负载下极易陷入“1 核跑满、63 核干等”的木桶长尾，且易引发高并发线程爆炸与跨节点拷贝开销。
2. **Morsel-Driven Parallelism** 通过 **Pipeline Breaker 切段 + 物理核数固定线程池 + 10 万行 Morsel 动态窃取 + 线程局部无锁两阶段汇总**，在倾斜负载下依然能维持 95%+ 的多核利用率。
3. 面对双路/四路服务器跨 Socket 1.5～2 倍的访存惩罚，**First-Touch 本地页绑定 + NUMA 本地优先队列 + 仅本地耗尽时跨节点窃取**是同时守住本地带宽与消除长尾的黄金法则。
4. 生产级多租户引擎将单查询调度扩展为全局协调：依靠 **Elastic DOP** 在毫秒级 Morsel 边界让渡算力，依靠**计算/IO 线程池解耦与显式背压**防止阻塞与 OOM，并结合 **MLFQ / Workload Groups / `cgroups` 与内存追踪器**实现多查询公平隔离。

---

## 参考资料

1. Viktor Leis, Peter Boncz, Alfons Kemper, Thomas Neumann, *Morsel-Driven Parallelism: A NUMA-Aware Query Evaluation Framework for the Many-Core Age* (SIGMOD 2014)  
   https://db.in.tum.de/~leis/papers/morsels.pdf
2. Goetz Graefe, *Volcano - An Extensible and Parallel Query Evaluation System* (IEEE TKDE 1994)  
   https://dl.acm.org/doi/10.1109/69.273032
3. CMU 15-721 (Spring 2024) Advanced Database Systems, *Lecture #08: Scheduling & Coordination*  
   https://15721.courses.cs.cmu.edu/spring2024/
4. DuckDB Internals Documentation, *Overview of DuckDB Execution & Morsel-Driven Parallelism*  
   https://duckdb.org/docs/internals/overview
5. StarRocks Architecture Documentation, *Pipeline Execution Engine & Resource Groups*  
   https://docs.starrocks.io/docs/administration/management/resource_management/resource_group/
6. ClickHouse Documentation, *Workload Scheduling & Query Execution Pipeline*  
   https://clickhouse.com/docs/en/operations/workload-scheduling

> [返回模块总览](./README.md) · [上一篇：单核硬件加速：SIMD与查询编译](./03-单核硬件加速：SIMD向量化与查询编译（LLVM-JIT）.md) · [下一篇：核心物理算子与通信](./05-核心物理算子与通信：Hash-Join、聚合与Shuffle.md)
