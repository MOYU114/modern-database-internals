# 04 多核并行调度与资源协调（Morsel-Driven 与 NUMA）

> [返回模块总览](./README.md) · [上一篇：单核硬件加速：SIMD与查询编译](./03-单核硬件加速：SIMD向量化与查询编译（LLVM-JIT）.md) · [下一篇：核心物理算子与通信](./05-核心物理算子与通信：Hash-Join、聚合与Shuffle.md)

上一章我们用 SIMD、无分支和 LLVM JIT 把单核 CPU 压榨到了硬件极限。可现实中，一台主流分析服务器往往装着 **2～4 颗 CPU 插槽（Socket）、64～256 个物理核心**。按理说，单核快了 10 倍，乘以 64 个核岂不是直接起飞？

但很多工程师把系统搬上 64 核机器后，打开监控一看却傻眼了：**CPU 利用率常常卡在 20% 上下，明明买了 64 核，干活的却像只有几个核**。

算力白白蒸发在了三个地方：
1. **干活分赃不均**：某个热点分区把 1 个核累死，剩下 63 个核早早收工原地发呆；
2. **跨插槽搬运数据太远**：多路服务器里内存并不是人人平等的，去对面 CPU 插槽借数据，延迟直接翻倍；
3. **多条查询互相抢地盘**：一条大表全扫冲进来，瞬间把所有核心和内存吃干抹净，旁边的看板点查直接卡死。

这一章我们顺着四个环环相扣的问题，把现代分析引擎的多核调度内核——**Morsel-Driven Parallelism**、**NUMA 本地优先策略**，以及生产级**弹性并发与多租户隔离**——彻底讲透。

---

## 4.1 买了 64 核服务器，为什么跑查询时 63 个核都在摸鱼？

先想象一个生活画面：一家大超市开了 **64 个收银台**，但经理定了个死规矩——**按顾客姓氏首字母固定分队**，A 排 1 号台、B 排 2 号台……Z 排 26 号台。结果周末一开门，姓张、姓赵、姓周的顾客排起了百米长龙，而隔壁 60 多个收银台空无一人，收银员只能干瞪眼；更糟的是，超市规定不能跨队结账，整批顾客什么时候走完，完全取决于**最长那条队什么时候结完**。

早期并行数据库用的正是这套“提前把队伍分死”的思路。1994 年 Goetz Graefe 在经典 Volcano 论文中提出了 **`Exchange` 算子**实现查询内并行（Intra-Query Parallelism）：优化器在执行前就把物理计划静态切成固定并行度（比如 64 个分片），在算子阶段之间插进 `Exchange`，各阶段拉起专属线程，靠有界内存队列上下传递数据。

在 4～8 核、所有核心访问内存一样快（UMA，统一内存访问）的年代，这套模型简单好用；但搬到现代 64～128 核高并发分析服务器上，立刻暴露出三大死穴：

1. **数据倾斜引发的极端长尾（1 核跑满、63 核干等）**：分区边界在执行前就写死了，一旦某个分片撞上热点键值，或者该段数据过滤通过率骤增，负责它的 1 个核就得独自啃完几倍工作量，其余 63 个核早早空转，整条查询的耗时被最慢的尾核彻底锁死。
2. **线程数爆炸与上下文切换风暴**：静态模型常给每条查询的每个算子阶段单独配一组线程。并发一高（同时涌入几十条 SQL），操作系统瞬间背上几千个活跃线程——内核忙着来回切上下文、争抢运行队列锁，还把宝贵的 L1/L2 缓存和 TLB 来回冲刷干净。
3. **跨线程拷贝与 NUMA 盲区**：`Exchange` 强行用内存队列在生产者与消费者线程间来回搬运数据块，白添同步与拷贝开销；而且静态切分压根不知道这批数据物理上躺在哪颗 CPU 插槽的本地内存里，导致大量跨插槽远端读写。

### 算一笔 64 核倾斜负载的真实硬账

假设一台双路 **64 核**（2 个 NUMA Socket × 32 核）服务器扫描 **1 亿行** `orders` 表，做过滤、维表探测与聚合；其中某段连续数据存在热点倾斜（过滤通过率高达 80%，单核计算代价是常规段的 **5 倍**）：

| 对比维度 | 静态 `Exchange` 分区（64 静态分片） | Morsel-Driven 调度（10 万行/Morsel，共 1,000 片） |
| --- | --- | --- |
| **热点倾斜尾核耗时** | 1 个热点分片独扛倾斜耗时约 `250 ms`，其余 63 核 `40 ms` 跑完后干等 | 热点自动落入约 15 个 Morsel，由多核并行瓜分，全核几乎同步收工（约 `48 ms`） |
| **64 核平均 CPU 利用率** | 低于 `20%`（严重木桶长尾效应） | `95%` 以上（收尾阶段自动动态填补空隙） |
| **跨 NUMA 远端访存占比** | 静态哈希重分布导致约 `50%` 跨 Socket 访存与队列拷贝 | 本地优先窃取，95%+ 扫描与局部聚合命中本地 DRAM |
| **多查询并发扩展性** | 线程数随“并发度 × 算子数”线性膨胀，易引发切换风暴 | 全局固定线程池（线程数 = 物理核数），毫秒级 Morsel 边界平滑共享算力 |

---

## 4.2 Morsel-Driven 怎么破局？把数据切成“一口一块的小点心”抢着干

回到刚才的超市：怎么彻底消灭“1 条队排到门口、63 个台空着”的怪象？答案小朋友都知道——**取消固定分队，所有人排成一条总队，哪个收银台一空，就立刻喊下一个人过来结账！**

2014 年，Viktor Leis、Thomas Neumann 等人在 SIGMOD 论文中把这一直觉精准落进了数据库内核，提出了 **Morsel-Driven Parallelism（微片驱动并行）**——“Morsel”在英文里就是“一口大小的小点心”。如今 HyPer、Umbra、DuckDB、StarRocks 等新一代分析引擎的多核调度器，几乎全站在这套蓝图之上。

先看全景图：以 `orders JOIN dim_region` 聚合查询为例，双 Pipeline 与 NUMA-Aware Morsel 调度器是怎么协同运转的：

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

整套架构之所以丝滑，靠的是三道环环相扣的内核设计：

### 4.2.1 一刀切段：按 Pipeline Breaker 划出独立流水线

一棵查询计划树里，有些算子必须把输入全部看完才能吐结果（比如 `HashBuild` 建表、全局 `Sort`、`Global HashAgg`），它们叫 **Pipeline Breaker（流水线阻塞算子）**。

Morsel-Driven 直接用这些 Breaker 把计划砍成几条彼此独立的流水线（Pipeline）：
- **在一条 Pipeline 内部**：全是流式算子，工作线程领到一块数据后，以**推模式（Push）**一口气冲过 `Scan -> Filter -> HashProbe -> Local HashAgg`，全程留在自己核心的私有 L1/L2 缓存和寄存器里，**彻底砍掉算子之间的跨线程队列拷贝**。
- **在 Pipeline 终点（Sink）**：等全机把当前阶段的所有 Morsel 都消化完，过一道全局 **Barrier 同步栅栏**，再放行下一条依赖它的 Pipeline（比如维表哈希表建好后，统一开放只读探测）。

### 4.2.2 切小点心：固定线程池 + 10 万行 Morsel 动态窃取

数据库不再给每条 SQL 疯狂开新线程，而是全局只养一支**与物理核数严格相等的常驻工作线程池**（并绑死 CPU 亲和性），直接把上下文切换清零。

与此同时，输入表在逻辑上被切成每块约 **10 万行** 的细粒度任务片——**Morsel**（1 亿行表约切成 **1,000 个 Morsel**）：
1. 空闲核心通过极轻量的原子操作向 `Dispatcher` 领走 1 个 Morsel；
2. 领回核心内部后，再拆成 `2048` 或 `4096` 行的 `DataChunk` 喂给向量化或 JIT 流水线，跑完立刻回头抢下一块。

> **为什么偏偏切 10 万行，而不是 1,000 行或 1,000 万行？**
> 工程上的黄金区间在 **6.5 万～15 万行**（单核耗时约 **1～5 ms**）：切得太碎（如 1,000 行），64 个核会高频哄抢分发器原子计数器，每片任务的初始化开销也被放大；切得太粗（如 1,000 万行），热点数据又会砸在单个核头上，退回木桶长尾。

把双路服务器的 NUMA 本地内存、跨路 UPI 总线以及空闲核跨路“偷”热尾块的协作画出来，整套动态抗倾斜调度一目了然：

![NUMA 双路硬件拓扑与 Morsel-Driven 动态工作窃取](../assets/diagrams/morsel-numa-work-stealing.svg)

### 4.2.3 消灭写锁风暴：线程局部无锁写入 + 两阶段并行收尾

领任务动态化了，马上会冒出第二个麻烦：**64 个核同时往同一张 `HashBuild` 或 `HashAgg` 哈希表里写数据，加锁岂不是瞬间堵死？**

没错！多核并发写同一个内存槽位，会触发 CPU 缓存一致性协议（MESI）的**缓存行乒乓效应（Cache Line Bouncing）**——同一条 64 字节缓存行在 64 个核之间来回横跳，多核吞吐甚至会跌得比单核还慢。

Morsel-Driven 的破局套路是**“先各写各的、收尾再分桶合”**：
1. **并发 `HashAgg`**：扫表探测时，每个线程只往**自己私有的 `Local HashAgg`** 里写，全程零锁、零冲突；等所有 Morsel 扫完过 Barrier，各线程按分组键高位哈希把私有表拆成 $P$ 个分区，接着 64 个核动态认领不同分区号，单线程独占做 `Global Merge`（依然零锁！）。
2. **并发 `HashBuild`**：扫描维表时，各线程先把行无锁塞进局部的 $P$ 个分区缓冲；过 Barrier 后各核认领分区，各自独占构建该分区的哈希目录，最后拼成一张只读共享哈希表，供 Pipeline 2 全核无锁并发探测。

> **一个小细节**：分区数 $P$ 通常设为物理核数的 **4～8 倍**且取 2 的幂（比如 64 核配 $P = 256$ 或 $512$）。这样每个分区的哈希目录都能轻松装进单核 L2/L3 缓存，避免随机写穿透主存，收尾合并时还能继续靠动态认领抹平轻度键值倾斜。

把上面整个 Pipeline 2 的工作线程主循环浓缩成 4 步人话，逻辑极其清爽：
1. **抢 Morsel**：优先从本 NUMA 节点队列弹 1 个 10 万行 Morsel，本地空了再去偷隔壁节点的；
2. **核内批处理**：把 10 万行切成 `4096` 行 `DataChunk`，一路推完 `Filter -> HashProbe -> LocalHashAgg`；
3. **注册并汇合**：所有 Morsel 吃干抹净后，把私有聚合表按高位哈希挂到 $P$ 个分区槽位上，在 `Barrier` 处等齐队友；
4. **并行收尾**：抢占分区号 `part_id`，单线程无锁独占合并该分区，全部合完即刻收工。

<details>
<summary>点击展开：NUMA-Aware Morsel 分发器与两阶段无锁聚合 C++ 骨架（进阶参考）</summary>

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

</details>

---

## 4.3 跨 CPU 插槽取数据有多慢？NUMA 本地优先与 First-Touch

看完上一节，敏锐的读者立刻会追问：**“既然所有核都去抢点心，那 64 个核闭着眼睛随便抢不就行了吗？干嘛还要按 NUMA 节点分成 `Q0` 和 `Q1` 两条队列？”**

这就得聊聊多路服务器里一个藏得很深的硬件现实——**NUMA（Non-Uniform Memory Access，非统一内存访问）**。

在一台双路 64 核或四路 256 核服务器上，主板上有 2～4 颗独立的 CPU 插槽（Socket），每颗插槽身边都直连着自己的内存条。对 CPU 来说：
- 读**自己插槽直连的本地内存**，就像**伸手从自己办公桌抽屉里拿文件夹**，顺手极快；
- 读**对面插槽连着的远端内存**，就得穿过跨片互联总线（Intel UPI / AMD Infinity Fabric）绕远路，相当于**离开工位跑去对面楼层搬箱子**——不仅路途延迟暴涨 1.5～2 倍，走廊宽度（互联带宽）也只有本地通道的 30%～50%！

看一眼典型双路服务器各层访存的真实硬件账本：

| 访存层级 | 典型访问延迟 | 单节点/互联带宽特征 | 数据库执行器的关键应对策略 |
| --- | --- | --- | --- |
| **L1d / L2 Cache（核心私有）** | 1～4 ns | > 1 TB/s（全核聚合） | 核内批处理锁定 `2048`～`4096` 行 `DataChunk` |
| **L3 Cache（Socket 共享）** | 12～20 ns | 数百 GB/s | 分区哈希构建控制单分区尺寸适配 L2/L3 |
| **本地 DRAM（本 Socket 直连）** | **75～85 ns** | 约 150～300 GB/s / Socket | Morsel 本地优先队列 + 线程私有 `LocalHashAgg` |
| **远端 DRAM（跨 UPI / Infinity Fabric）** | **130～170 ns（1.5x～2x）** | 跨片互联带宽仅为本地通道的 30%～50% | **避免常驻跨节点访问，仅在最后 5% 收尾阶段窃取** |

更坑的一个陷阱叫 Linux 默认的 **First-Touch（首次触页）内存分配策略**：操作系统不会在你 `malloc` 时分配物理内存，而是**谁第一个写入这块内存，就把物理页落到谁所在的 CPU 插槽上**。

想象一下灾难现场：如果数据库启动时，由 1 个主线程单枪匹马把 100 GB 热表全读进内存，这 100 GB 物理页会 **100% 堆在主线程所在的 Socket 0 上**！等后面 64 核并行扫描时，Socket 1 上的 32 个核心全部被迫挤过窄窄的跨片总线去抢 Socket 0 的内存控制器，整机吞吐瞬间腰斩。

Morsel-Driven 用一套三层组合拳，把跨插槽访存压到了地板上：

1. **分散触页 + 元数据记账**：数据加载或缓冲池初始化时，按 Morsel 或行组（Row Group）轮询交错分布到各个 NUMA 节点——由对应节点的工作线程亲自执行 First-Touch（或显式调用 Linux `mbind` / `numa_alloc_onnode`），并在目录里打上归属标签 `numa_node_id`。
2. **本地优先 + 末尾再偷（Locality-Aware Work Stealing）**：正如上一节折叠代码所写，Socket 0 的核心在 **95% 以上的时间里只吃 `Q0` 里的本地点心**，稳稳吃满本地内存通道带宽；**只有自己抽屉彻底空了，才允许跑去隔壁 `Q1` 偷剩饭**——用不到 5% 的远端访存代价，换来全机几乎同时收工的零长尾体验。
3. **写本地化、读看体量**：高频随机写的 `Local HashAgg` 和局部构建缓冲，铁律是分配在本线程本地 NUMA 节点；至于 Pipeline 2 共享的只读 `HashBuild` 表，小维表（几 MB 级）干脆在每个节点各放一份副本彻底消灭跨节点探测，大维表则按页交错打散到各节点，雨露均沾分摊内存通道压力。

---

## 4.4 多个人同时查库，怎么防止一条大 SQL 抢光整台机器？

前面聊的都是“如何让 1 条查询跑满 64 核”。可真实生产环境哪有这么清净？同一秒钟里，老板正在刷**亚秒级 BI 看板**，分析师刚甩进来一条**扫 10 亿行的定时大报表**，后台还有**批量数据导入**在轰鸣。

如果调度器只管闷头加速单条 SQL，那条 10 亿行大扫描一进来就会把 64 核和内存全部霸占，老板的看板直接卡成转圈圈。因此，生产级引擎必须把多核调度器升维成一台**全局资源协调器（Resource Coordinator）**：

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

围绕这张全局协调图，现代引擎靠三项关键机制管好“并发、慢 IO、抢资源”三大难题：

### 4.4.1 弹性并行度（Elastic DOP）：随时借核、随时让核

在静态并行引擎里，一条查询编译时写死了“用 32 核”，跑起来就既借不到空闲核，也没法把核临时让给急活。而在 Morsel-Driven 里，**并行度和执行计划彻底脱钩**——一条 SQL 此刻占几个核，纯粹看调度器当下派了几个工作线程去帮它拿 Morsel：
- 凌晨机器空闲？一条大表扫描瞬间弹性吃满全部 64 核；
- 突然涌进来一批高优先级看板短查询？部分核心只需把手头正在嚼的这 1 块 10 万行 Morsel 咽下去（仅 **1～3 ms**），**既不用杀掉也不用暂停重启大查询**，直接在 Morsel 边界丝滑切去服务短查询，几毫秒跑完再无缝切回大查询接着啃。

### 4.4.2 异步 IO 解耦与显式背压：慢盘慢网绝不卡死 CPU

听到“线程池大小等于物理核数”，很多老司机立刻皱眉：**“如果 64 个线程都在等慢磁盘、等 S3 对象存储、或者等远端 Shuffle 网络包，整台机器的 CPU 不全卡死成 0% 了吗？”**

答案藏在**计算与 IO 彻底分家 + 非阻塞状态机**里：
1. **CPU 线程绝不做阻塞等待**：磁盘读、对象存储预取和网络收发全甩给独立的异步 IO 线程池（底层配合 Linux `io_uring` / `epoll`）。CPU 计算线程只处理已经在内存里就绪的数据块；一旦发现某条 Pipeline 缺数据，立刻把对应的 `PipelineDriver` 挂起放到一旁，转身去跑其他就绪任务，等数据到了再由回调重新唤醒入队。
2. **显式背压（Backpressure）防撑爆**：反过来，如果上游扫描飞快，下游却因为客户端接收慢、网络缓冲打满或正在向磁盘溢写而消化不及，下游有界队列触及高水位就会发信号，调度器立刻**暂停派发上游 Driver**，把 CPU 核让给别的查询，从根上堵死中间缓冲无限膨胀导致的 OOM。

### 4.4.3 多租户隔离：CPU 分层排队 + 内存准入防线

为了不让一条失控 SQL 拖垮整座集群，引擎同时架起 CPU 和内存两道护城河：
- **CPU 防饥饿与强隔离**：调度器内部常用 **多级反馈队列（MLFQ）** 或按资源组（Workload Group / Resource Pool）加权公平分片——新来的短查询默认坐头等舱（高优队列）秒级响应，一直狂吃 CPU 的重查询会自动降级到低优队列，绝不让短查询被长扫描饿死；在操作系统层还可叠加 **Linux `cgroups` v2**（`cpu.weight` 软权重 + `cpu.max` 硬封顶）实现租户间硬核隔离。
- **层次化内存记账（`MemoryTracker`）**：按“全局 → 资源组 → 单查询 → 单算子”四级实时盯住哈希表、排序和缓冲区内存。撞上软水位线时，先主动调低该查询的 Elastic DOP 或触发算子级 **Spill-to-Disk**（详见下一章）腾出内存；撞上硬天花板则果断精准终止异常 SQL，保住整机稳如泰山。

### 4.4.4 三大开源标杆引擎是怎么落地的？

| 对比维度 | DuckDB（Push Pipeline） | StarRocks（MPP Pipeline Engine） | ClickHouse（`PipelineExecutor`） |
| --- | --- | --- | --- |
| **执行抽象与驱动方式** | 纯推式 Pipeline（`Source -> Operator -> Sink`），显式 `Combine()` / `Finalize()` 收口 | 将 MPP Fragment 拆解为非阻塞 `PipelineDriver` 状态机，由全局调度器协作派发 | 推拉混合的 `ExecutingGraph` + `IProcessor` 端口状态机（`NeedData` / `Ready` / `Finished`） |
| **任务切分与并行粒度** | 扫描端约 `122,880` 行（60 个向量）作为 Morsel，核内以 `2048` 行 `DataChunk` 运行 | 按 Tablet/Rowset 细粒度切分 Scan Morsel，固定线程池动态窃取 | 按 MergeTree Granule 范围动态分发数据块，聚合采用 **256 桶 Two-Level Hash Table** 并行归并 |
| **IO 解耦与背压机制** | 单机嵌入式场景结合缓冲池异步预取与多线程窃取，支持算子级内存溢写 | 计算线程池与异步扫描/网络线程池严格隔离，Driver 遇 IO 或下游满队列立即让出核心（显式背压） | 异步读池 + 端口级原生背压（下游声明 `NotNeeded` 或缓冲区满时自动停止拉取上游） |
| **多租户与资源隔离** | 侧重单查询极致压榨与并发连接轻量共享线程池，支持全局内存上限与线程数限制 | 原生 **Resource Group / Workload Group** + MLFQ 时间片调度 + Linux `cgroups` 软硬隔离 | 支持 **Workload Scheduling**（IO 与 CPU 资源队列配额）、`max_threads` 弹性控制与查询级内存追踪 |

---

## 4.5 三个最容易踩坑的工程误区

1. **“Morsel 切得越小，负载均衡就越完美。”**  
   错。切到 1,000 行一片时，64～128 核会天天在分发器原子计数器上堵车，每片任务的初始化开销也会吞掉算力；**6.5 万～15 万行**才是兼顾抹平倾斜与摊薄调度的黄金甜点。
2. **“固定线程池等于物理核数，一碰上慢磁盘或慢网络就会把机器卡死。”**  
   错。计算线程池压根不碰阻塞 IO；慢盘慢网全交给异步 IO 线程池，缺数据的 `PipelineDriver` 瞬间挂起让核，CPU 利用率丝毫不受拖累。
3. **“双路 NUMA 机器上直接开 `numactl --interleave=all` 就万事大吉了。”**  
   治标不治本。全局交错分配虽然躲开了全挤在 Socket 0 的最坏灾难，却把每次扫描的本地内存命中率硬生生砍到了 **50%**；真正的高手做法是 **Morsel 级 NUMA 亲和绑定 + 本地优先队列 + 仅末尾跨节点窃取**，把 95% 以上的扫描稳稳锁在本地 DRAM 高速通道里。

---

## 本章关键 Takeaway

1. 静态 `Exchange` 分区像“按姓氏固定排收银台”，在 64+ 核倾斜负载下极易陷入“1 核累死、63 核摸鱼”的木桶长尾，且高并发下容易引发线程与上下文切换风暴。
2. **Morsel-Driven Parallelism** 用 **Pipeline Breaker 切段 + 物理核数固定线程池 + 10 万行 Morsel 动态窃取 + 线程局部无锁两阶段汇总**，把倾斜负载下的多核利用率拉到 **95%+**。
3. 多路服务器跨 Socket 访存延迟翻倍（130～170 ns）、带宽腰斩，靠 **First-Touch 分散触页 + NUMA 本地优先队列 + 末尾跨节点窃取**，才能同时吃满本地带宽又消灭收尾长尾。
4. 多租户混跑场景下，调度器借 **Elastic DOP** 在毫秒级 Morsel 边界丝滑让核，借**计算/IO 分离与显式背压**防阻塞防 OOM，再用 **MLFQ / Workload Groups / `cgroups` + 层次化 `MemoryTracker`** 守住多租户隔离底线。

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
