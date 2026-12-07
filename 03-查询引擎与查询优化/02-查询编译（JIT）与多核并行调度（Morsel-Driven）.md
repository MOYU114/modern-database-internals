# 02 查询编译（JIT）与多核并行调度（Morsel-Driven）

> [返回模块总览](./README.md) · [上一篇：查询执行模型](./01-查询执行模型：火山、向量化与延迟物化.md) · [下一篇：核心物理算子](<./03-核心物理算子：Hash Join、聚合与分布式 Shuffle.md>)

上一篇展示了向量化执行如何通过列式 `DataChunk` 和 SIMD 将单核吞吐提升一个数量级。然而，将分析查询推向现代 64～128 核服务器的硬件极限，仍需攻克两道核心瓶颈：**单核内部跨算子的缓存读写开销**（如何把数据死死留在 CPU 寄存器而非反复写回 L1/L2），以及**多核之间的负载均衡与 NUMA 访存局部性**（如何避免静态分区的长尾效应）。

工业界与学术界围绕这两大命题给出了两块里程碑式拼图：**以数据为中心的查询编译（Data-Centric Query Compilation）**与 **Morsel-Driven 推式多核并行调度**。

---

## 1. Data-Centric 查询编译（HyPer 范式）

### 1.1 为何向量化之后，算子边界依然有开销？

向量化模型虽然把虚函数调用摊薄到了批级别，但本质上仍是**以算子为中心（Operator-Centric）**的执行：数据必须按算子边界逐级物化到中间列数组中。面对一条包含多层过滤、复杂表达式和哈希探测的 SQL：

```sql
SELECT o.user_tier, SUM(o.amount * (1.0 - o.discount)) AS net_rev
FROM orders o
JOIN dim_region r ON o.region_id = r.id
WHERE o.created_at >= '2026-01-01' AND o.status = 'PAID'
GROUP BY o.user_tier;
```

在纯向量化引擎中，即便单列能装进 32 KB L1d Cache，执行路径仍要经历多轮循环：`Filter` 写 `sel_vec` → `Project` 算中间列 `1.0 - discount` 再写中间列 `amount * factor` → `HashProbe` 读 `region_id` 写匹配下标 → `HashAgg` 再次读 `user_tier` 与 `net_rev`。每次跨算子或子表达式边界，都会产生额外的 **L1/L2 Cache 读/写指令（Load/Store）** 与循环控制开销。

### 1.2 `produce()` / `consume()` 寄存器融合协议

Thomas Neumann 在 HyPer 经典论文（VLDB 2011）中提出了**以数据为中心（Data-Centric）**的推式代码生成架构。其核心原则非常纯粹：**一旦把一条元组加载进 CPU 寄存器，就让它在寄存器里一路穿过所有非阻塞算子，直到遇上必须物化的 Pipeline Breaker（如 `HashBuild`、`Sort`、`Global HashAgg`）才落回内存。**

为此，每个算子在**编译期**不再实现运行期 `next()`，而是实现一对代码生成接口 `produce()` 与 `consume(child)`：

1. **自顶向下调用 `produce()`**：从查询树根节点逐层向下触发，直到抵达叶节点扫描算子（Table Scan）或前序 Pipeline 的 Breaker。
2. **自底向上回调 `consume()`**：扫描算子输出外层 `for` 循环头，随后调用父算子的 `consume()` 把 `Filter`、`Project`、`HashProbe` 的逻辑**逐行内联（Inline）**进同一个循环体内部。
3. **在 Pipeline Breaker 处切段**：对于 `HashJoin` 这类双输入算子，`produce()` 先驱动 Build 端完成 Pipeline 1（写入哈希表即物化终止），再驱动 Probe 端开启 Pipeline 2（在探测循环内直接内联下游聚合）。

下面用精简伪代码展示编译器如何通过 `produce()/consume()` 自动生成两段融合流水线：

```cpp
// 编译期代码生成接口：不是执行数据，而是向 IR/C++ 代码流 emit 目标代码
struct CodegenOp {
    CodegenOp* parent = nullptr;
    virtual void produce(CodeStream& out) = 0;
    virtual void consume(CodegenOp* from_child, CodeStream& out) = 0;
};

struct TableScanOp : CodegenOp {
    void produce(CodeStream& out) override {
        out.emit("for (size_t i = 0; i < morsel.row_count; ++i) {");
        parent->consume(this, out); // 自底向上内联所有上游流式算子
        out.emit("}");
    }
};

struct FilterOp : CodegenOp {
    CodegenOp* child;
    void produce(CodeStream& out) override { child->produce(out); }
    void consume(CodegenOp*, CodeStream& out) override {
        out.emit("if (!(morsel.created_at[i] >= DATE_2026_01_01 && morsel.status[i] == PAID)) continue;");
        parent->consume(this, out); // 直接续写在同一层 for 循环体内
    }
};

struct HashJoinOp : CodegenOp {
    CodegenOp *build_child, *probe_child;
    void produce(CodeStream& out) override {
        build_child->produce(out);  // Pipeline 1: 先生成构建端循环并物化哈希表
        probe_child->produce(out);  // Pipeline 2: 再生成探测端循环
    }
    void consume(CodegenOp* from, CodeStream& out) override {
        if (from == build_child) {
            out.emit("build_ht.insert(r_id, r_payload);"); // Pipeline Breaker 落地
        } else {
            out.emit("if (!build_ht.contains(morsel.region_id[i])) continue;");
            parent->consume(this, out); // 探测命中后留在寄存器，继续喂给 Project/HashAgg
        }
    }
};
```

### 1.3 编译前（3 个独立算子）vs 编译后（单层寄存器融合循环）

回到上述 SQL 的探测与聚合阶段（Pipeline 2），对比编译前后的实际机器执行形态：

```cpp
// ==================== 编译前：3 个独立算子（跨算子边界反复读写缓冲区） ====================
// 1) Filter 算子：遍历整批，写出命中下标 sel_vec
filter_op.execute(chunk, sel_vec);
// 2) Project 算子：读 sel_vec，计算 net_rev 并物化到中间数组 tmp_net_rev[]
project_op.execute(chunk, sel_vec, tmp_net_rev);
// 3) HashProbe + HashAgg 算子：再次读 sel_vec 与 tmp_net_rev[]，探测哈希表并累加
hash_probe_op.execute(chunk, sel_vec, build_ht, probe_sel_vec);
hash_agg_op.execute(chunk, probe_sel_vec, tmp_net_rev, local_agg_ht);

// ==================== 编译后：produce()/consume() 融合为单层紧密循环 ====================
// 生成为 C++ 或直接 emit LLVM IR，活跃字段全程驻留 CPU 通用/向量寄存器
void compiled_pipeline_2(const OrdersMorsel& m, const RegionHT& build_ht, AggHT& local_agg) {
    for (size_t i = 0; i < m.row_count; ++i) {
        // 1. Scan + Filter 内联（created_at / status 直接加载进寄存器）
        if (m.created_at[i] < DATE_2026_01_01) continue;
        if (m.status[i] != PAID) continue;

        // 2. HashProbe 内联（region_id 留在寄存器内计算哈希并探测只读维表）
        int32_t reg_id = m.region_id[i];
        if (!build_ht.contains(reg_id)) continue;

        // 3. Project 内联（net_rev 全程在 XMM 浮点寄存器算完，零中间数组写回！）
        double net_rev = static_cast<double>(m.amount[i]) * (1.0 - m.discount[i]);

        // 4. Sink (Local HashAgg Pipeline Breaker)：仅在此处落入线程局部聚合哈希表
        local_agg.add(m.user_tier[i], net_rev);
    }
}
```

编译后，整条流水线彻底消除了虚函数分发、所有中间选择向量以及中间列 `tmp_net_rev` 的内存写回，指令密度与寄存器利用率逼近手写 C++ 代码。

---

## 2. LLVM JIT 工程权衡与“向量化 + JIT”现代融合路线

### 2.1 编译延迟账：为什么不能对所有 SQL 无脑开 LLVM？

将查询计划翻译为 LLVM IR 并跑完优化流水线（Mem2Reg、GVN、内联、指令选择与寄存器分配）产出原生机器码，本身存在不可忽视的固定时间成本：

- 简单单表过滤聚合的 LLVM `-O2` 编译耗时通常在 **10～30 ms**；
- 包含 10 张以上表关联与复杂表达式的 TPC-H / TPC-DS 查询，LLVM 优化耗时可达 **50～200 ms**。

算一笔直观的盈亏账（假设 LLVM `-O2` 编译固定耗时 `30 ms`，编译后执行速度提升 **2 倍**）：

- **短查询（10 万行小表扫描）**：向量化解释执行耗时 `0.8 ms`；开启 LLVM 后变为 `30 ms + 0.4 ms = 30.4 ms`，总延迟反而恶化 **38 倍**！
- **长查询（1 亿行复杂聚合）**：向量化执行耗时 `800 ms`；开启 LLVM 后变为 `30 ms + 400 ms = 430 ms`，净赚 **370 ms（加速 1.86 倍）**。

除此之外，纯逐行编译循环还有两项微架构硬伤（CMU 与 TUM 在 VLDB 2018 联合评测论文中给出过详尽实证）：

1. **SIMD 自动向量化脆弱**：循环体一旦夹杂哈希探测、空值分支或变长字符串，LLVM LoopVectorizer 极易放弃向量化，退化为标量逐行执行。
2. **难以隐藏大哈希表的 Cache Miss 延迟**：当 Build 端哈希表超出 L3 Cache 时，逐行探测的每次随机访存都会把 CPU 卡死约 80～100 ns 等待 DRAM；而向量化引擎可以一次性算出 64 行的哈希值，批量发出软件预取指令（`_mm_prefetch`）重叠隐藏多路内存延迟。

### 2.2 现代引擎的自适应与混合路线

为了兼得毫秒级短查询响应与大扫描吞吐，主流系统收敛出三条务实工程路径：

1. **分层自适应编译（Umbra 的 Flying Start）**：
   HyPer 的继任系统 **Umbra** 放弃了一上来就调用重型 LLVM 优化器的做法，而是自研了单遍直出后端（**Flying Start**），可在 **< 1 ms** 内直接把内部 IR 翻译为未深度优化的 x86-64/ARM64 机器码并立即开跑；只有当运行时监控发现查询耗时跨越阈值（如 > 50 ms），才在后台线程异步启动 LLVM `-O3` 编译，并在下一个 Morsel 边界热切换到极致优化的机器码。
2. **向量化骨架 + 按需表达式 JIT（ClickHouse / PostgreSQL / Databricks Photon）**：
   保留列式向量化引擎作为算子调度主干（吃满 L1d Cache、批量软件预取与手写 AVX2/AVX-512 SIMD），仅对**热点复杂表达式**（如多层嵌套四则运算与 `CASE WHEN`）、**多列 `GROUP BY` 复合键打包**以及**多列 `ORDER BY` 比较器**按需触发 LLVM JIT，并对编译结果做进程内缓存复用。例如 ClickHouse 通过热度计数阈值（`min_count_to_compile_expression`）精准避开一次性短查询的编译惩罚。
3. **松弛算子融合（Relaxed Operator Fusion, ROF）**：
   Peloton/NoisePage（VLDB 2017）提出在编译循环内刻意保留极小的微批次物化点（64～256 行），在算术过滤段保持寄存器融合，在哈希探测前切换为微批次软件预取 + SIMD，试图兼具两者优势。

### 2.3 三大执行范式多维对照

| 对比维度 | 纯向量化（DuckDB / Velox / DataFusion） | 全查询编译（HyPer / Umbra / SingleStore） | 混合路线：向量化骨架 + 热点 JIT（ClickHouse / Photon） |
| --- | --- | --- | --- |
| 算子间数据驻留 | L1/L2 Cache 列数组（`DataChunk`） | CPU 通用/向量寄存器（零中间数组） | 算子间 L1d `DataChunk`，热点表达式内寄存器融合 |
| 毫秒级短查询延迟 | 极低（无编译开销，即刻启动） | 需分层降级（解释器 / Flying Start）兜底 | 极低（按热度阈值按需触发表达式 JIT） |
| 复杂嵌套表达式吞吐 | 较弱（子表达式间多次读写向量） | 极强（单循环寄存器全融合） | 很强（JIT 消除表达式解释与中间向量） |
| SIMD 与哈希预取友好度 | 极强（手写 AVX2/AVX-512 + 批量 Prefetch） | 较难（循环内分支阻碍自动向量化与预取） | 极强（算子级手写 SIMD + 表达式级 JIT） |
| 调试、Profile 与工程维护 | 低（标准 C++/Rust 算子，火焰图清晰） | 高（LLVM 依赖重、生成代码排查难） | 中等（JIT 范围严格收敛在表达式与热点键） |

---

## 3. Morsel-Driven Parallelism 多核并行调度内核

单核压榨到极致后，多核扩展成为决定系统上限的关键。现代分析服务器普遍配备 2～4 颗 CPU Socket、64～256 个物理核心，以及显著的 **NUMA（非统一内存访问）** 特征——跨 Socket 访问远端内存的延迟是本地 DRAM 的 1.5～2 倍，跨节点互连总线（UPI / Infinity Fabric）带宽也远低于本地内存通道。

### 3.1 传统 Volcano `Exchange` 静态分区的长尾死穴

早期并行数据库采用 Volcano 论文提出的 `Exchange` 算子：优化器在编译期把计划静态切分为固定数量的分区并行度（如 32 个线程各管 1 个分区），上下游算子通过线程间有界队列传递数据。

在现代多核机器上，静态分区暴露出三大硬伤：

1. **数据倾斜导致“1 核跑满、31 核干等”**：假设 1 亿行按静态分区切给 32 核，每核 312 万行；若其中 1 个分区过滤通过率高达 80%（耗时 `500 ms`），其余 31 个分区通过率仅 10%（耗时 `80 ms`），则 31 个核心在 80 ms 后全部闲置空转，整条查询被迫等待这个尾核跑满 `500 ms`，多核加速比瞬间崩塌。
2. **线程数爆炸与上下文切换**：每个算子阶段独立绑定一组线程，高并发多查询下系统动辄创建数千线程，调度器与锁竞争吞噬大量 CPU。
3. **跨线程拷贝与 NUMA 盲区**：`Exchange` 队列强制在线程间搬运序列化块，且难以感知数据物理页所在的 NUMA 节点。

### 3.2 Morsel-Driven 推式流水线调度架构

Viktor Leis、Thomas Neumann 等人在 SIGMOD 2014 提出 **Morsel-Driven Parallelism**，用“细粒度动态窃取”取代“粗粒度静态分区”：

1. **按 Pipeline Breaker 切分执行阶段**：整棵物理计划被 `HashBuild`、`Sort`、`Global HashAgg` 等阻塞算子切分为若干条独立 Pipeline；同一条 Pipeline 内，数据被源头**主动推送（Push）**穿透全部流式算子，直至写入终点（Sink）。
2. **固定线程池（线程数 = 物理核数）**：系统全局只维护与物理核心数相等的工作线程（按 NUMA 节点做 CPU 亲和性绑定），从根源消除线程爆炸与上下文切换风暴。
3. **动态窃取小分片（Morsel）**：输入表被逻辑切分为约 **10 万行** 的小数据块，称为 **Morsel**（1 亿行表约切成 **1,000 个 Morsel**）。空闲工作线程不断从调度器领取 1 个 Morsel，在本核内以 `2048`/`4096` 行 `DataChunk`（或 JIT 循环）一口气跑完一整条 Pipeline，跑完立刻再领下一个。即便某个 10 万行 Morsel 遇到热点倾斜耗时翻 5 倍，其余 63 个核心也会自动瓜分剩下的 999 个 Morsel，所有核心几乎在同一毫秒收工。

以 `orders JOIN dim_region` 聚合查询为例，双 Pipeline 与 NUMA-Aware Morsel 调度的完整流转如下：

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
        LA --> GM["Global Merge (阶段汇总输出)"]
    end

    Q0 -->|"本地优先分配"| W0
    Q1 -->|"本地优先分配"| W1
    Q1 -.->|"Q0 耗尽时跨节点窃取"| W0
    W0 --> S1
    W1 --> S2
    HB -->|"Barrier 同步: 只读哈希表就绪"| HP
```

### 3.3 三大底层内核机制深度拆解

#### 机制一：NUMA-Aware 本地优先窃取（Locality-Aware Work Stealing）
数据列块加载进内存时，通过操作系统 `mbind` 或 First-Touch 策略均匀分散到各个 NUMA Socket 的本地 DRAM，并在元数据中标记所属节点号。运行在 Socket 0 上的工作线程向 `Dispatcher` 申请任务时，**严格优先弹出位于 Socket 0 本地队列的 Morsel**，确保扫描、过滤和局部聚合全程命中本地内存控制器；**只有当本地队列彻底清空时，才跨 UPI / Infinity Fabric 总线去窃取 Socket 1 的剩余 Morsel**。这样在 95% 以上的执行周期里维持纯本地访存带宽，又在最后 5% 的收尾阶段彻底消除节点间长尾。

#### 机制二：线程局部无锁写入与两阶段并行汇总
多线程并发写入共享 `HashBuild` 或 `HashAgg` 时，如果共用一把全局锁，64 个核心会在 CPU 缓存一致性协议（MESI 缓存行乒乓效应）下瞬间跌回单核吞吐。Morsel-Driven 采用两阶段无锁模式彻底规避锁争抢：
- **并发 `HashAgg`**：每个工作线程维护私有的 `Local HashAgg` 哈希表，整个探测 Pipeline 期间**零锁写入**；所有 Morsel 跑完进入 Barrier 后，再将各线程局部哈希表按分组键哈希分片，由 64 核并行认领不同分片完成 `Global Merge`。
- **并发 `HashBuild`**：每个线程先将 Build 端元组写入线程局部的分区缓冲区（按 Join Key 高位哈希分为 $P$ 个分区，例如 256 分区）；扫描完成后进入同步点，各线程并行认领不同分区，由单线程独占构建该分区的哈希表目录，同样全程无写锁冲突。

#### 机制三：弹性并发度（Elastic Degree of Parallelism）
由于并发度不再写死在执行计划树里，而是完全取决于此刻有多少个工作线程在消费 `Dispatcher`，调度器可以在**毫秒级 Morsel 边界**动态增减算力：集群空闲时一条大分析查询瞬间吃满 64 核；突然涌入高优先级短查询时，部分工作线程跑完当前这 10 万行 Morsel 后无缝切去执行短查询，既不阻塞也不必重启大查询。

### 3.4 量化对照：倾斜负载下静态 Exchange vs Morsel-Driven

假设一台双路 64 核（2 个 NUMA Socket × 32 核）服务器扫描 **1 亿行** `orders` 表做过滤 + 维表探测 + 聚合，其中某段连续数据存在热点倾斜（过滤通过率 80%，单核处理代价是常规段的 5 倍）：

| 对比维度 | 静态 `Exchange` 分区（64 静态分片） | Morsel-Driven（10 万行/Morsel，共 1,000 片） |
| --- | --- | --- |
| 热点倾斜时的尾核效应 | 1 个热点分片耗时约 `250 ms`，其余 63 核 `40 ms` 跑完后干等 | 热点落入约 15 个 Morsel，由多核并行分摊，全核几乎同步收工（约 `48 ms`） |
| CPU 平均利用率 | 低于 `20%`（严重木桶长尾） | `95%` 以上（自动填满收尾空隙） |
| 跨 NUMA 访存占比 | 静态哈希重分布频繁跨 Socket 写队列 | 本地优先窃取，95%+ 扫描与局部聚合命中本地 DRAM |
| 并发多查询扩展性 | 每条查询每算子建独立线程，高并发易上下文切换风暴 | 全局 64 线程固定池，Morsel 边界毫秒级弹性让渡算力 |

> 工程细节：在并行 `HashBuild` 或并行 `Global Merge` 阶段，分区数 $P$ 通常设置为大于核心数 4～8 倍的 2 的幂（如 64 核配 256～512 个逻辑分区），这样即便某个分区内键分布略微不均，收尾阶段依然能通过动态窃取分区任务抹平合并延迟，同时保证单个分区的哈希目录能够装入核心私有 L2/L3 Cache。

---

## 4. 主流开源引擎的工程落点

1. **DuckDB**：教科书级的纯 Push-Based Morsel-Driven 向量化引擎。每条 Pipeline 由 `Source -> Operator -> Sink` 组成，扫描端以约 `122,880` 行（60 个向量）作为 Morsel 单元动态分发，核内以 `2048` 行 `DataChunk` 向量化运行；工作线程在 `Sink()` 中无锁更新局部状态，通过 `Combine()` 合并，最终由 `Finalize()` 收口。
2. **StarRocks**：在分布式 MPP 架构上构建全链路 Pipeline 执行引擎，将单机 Fragment 拆分为细粒度 `PipelineDriver`，由固定大小的非阻塞工作线程池协作调度。关键突破在于将网络 Exchange 与磁盘异步 IO 与计算线程解耦——某条 Pipeline 等待远端 Shuffle 数据时立即让出核心，避免传统 MPP 线程空转与线程数随并发失控。
3. **ClickHouse**：采用基于列式数据块的 **Processor Pipeline DAG**，由固定线程池（`max_threads`）动态调度就绪算子端口；在 `GROUP BY` 阶段提供 **Two-Level Hash Table（256 桶两级哈希表）**，线程先无锁聚合到局部两级表，汇总阶段多线程按桶号并行归并，同时配合热点表达式与 `GROUP BY` 键的按需 LLVM JIT 消除复杂计算瓶颈。

---

## 5. 常见误区

1. **“JIT 编译一定全面快于向量化执行。”**  
   错。VLDB 2018 对比评测表明，在大表 Hash Join 等内存随机访存受限的算子上，向量化凭借批量软件预取与显式 SIMD 往往持平甚至反超纯代码生成；编译的真正杀手锏是消除复杂嵌套表达式和窄算子间的 L1/L2 中间物化。
2. **“Morsel 切得越小，负载均衡就越完美。”**  
   错。Morsel 过小（如 1000 行）会导致 64 核高频争抢全局分发器原子计数器，且放大每任务初始化开销；工程实践通常选在 **6.5 万～15 万行**（单核耗时数毫秒），在抹平倾斜与摊薄调度开销间取得最佳平衡。
3. **“固定线程池等于物理核数，遇到慢 IO 就会把所有核卡死。”**  
   错。现代 Pipeline 引擎（如 StarRocks、DuckDB）将 **CPU 计算线程池** 与 **异步 IO / 网络线程池** 严格隔离，计算线程仅处理已在内存中就绪的数据块，遇阻塞即刻让出调度器。

---

## 本章关键 Takeaway

1. **Data-Centric 查询编译（HyPer）**借助 `produce()/consume()` 把同一 Pipeline 内的非阻塞算子融合成单层紧密循环，让活跃列全程驻留 CPU 寄存器，仅在 Pipeline Breaker 处落回内存。
2. **LLVM JIT 有 10～100 ms 固定编译成本**，工业界主流方案已收敛为 **Umbra Flying Start 分层热切**或 **ClickHouse 式“向量化骨架 + 按需热点表达式 JIT”** 的混合路线。
3. **Morsel-Driven Parallelism** 以“Pipeline Breaker 切段 + 固定线程池 + 10 万行 Morsel 动态窃取”彻底取代静态 `Exchange` 分区，根治数据倾斜下的尾核长尾问题。
4. **NUMA 本地优先窃取、线程局部无锁聚合与两阶段并行汇总**，是单机 64～128 核分析引擎实现近线性加速的三大工程支柱。

---

## 参考资料

1. Thomas Neumann, *Efficiently Compiling Efficient Query Plans for Modern Hardware* (PVLDB 2011)  
   https://www.vldb.org/pvldb/vol4/p539-neumann.pdf
2. Viktor Leis, Peter Boncz, Alfons Kemper, Thomas Neumann, *Morsel-Driven Parallelism: A NUMA-Aware Query Evaluation Framework for the Many-Core Age* (SIGMOD 2014)  
   https://db.in.tum.de/~leis/papers/morsels.pdf
3. Timo Kersten, Viktor Leis, Alfons Kemper, Thomas Neumann, Andrew Pavlo, Peter Boncz, *Everything You Always Wanted to Know About Compiled and Vectorized Queries But Were Afraid to Ask* (PVLDB 2018)  
   https://www.vldb.org/pvldb/vol11/p2209-kersten.pdf
4. Timo Kersten, Viktor Leis, Thomas Neumann, *Tidy Tuples and Flying Start: Fast Compilation and Fast Execution of Relational Queries in Umbra* (VLDB Journal 2021)  
   https://db.in.tum.de/~kersten/papers/vldbj21-flyingstart.pdf
5. Prashanth Menon, Todd C. Mowry, Andrew Pavlo, *Relaxed Operator Fusion for In-Memory Databases: Making Compilation, Vectorization, and Prefetching Work Together At Last* (PVLDB 2017)  
   https://www.vldb.org/pvldb/vol11/p1-menon.pdf
6. ClickHouse Official Blog, *JIT in ClickHouse*  
   https://clickhouse.com/blog/clickhouse-just-in-time-compiler-jit
7. DuckDB Internals Documentation, *Overview of DuckDB Execution & Parallelism*  
   https://duckdb.org/docs/internals/overview

> [返回模块总览](./README.md) · [上一篇：查询执行模型](./01-查询执行模型：火山、向量化与延迟物化.md) · [下一篇：核心物理算子](<./03-核心物理算子：Hash Join、聚合与分布式 Shuffle.md>)
