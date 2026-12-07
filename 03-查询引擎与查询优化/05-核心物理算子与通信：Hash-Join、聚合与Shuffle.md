# 05 核心物理算子与通信：Hash Join、聚合与 Shuffle

> [返回模块总览](./README.md) · [上一篇](./04-多核并行调度与资源协调（Morsel-Driven与NUMA）.md) · [下一篇](./06-查询优化器内核：逻辑重写、RBO与Cascades-CBO.md)

如果说火山模型、向量化与 Morsel-Driven 并行调度决定了数据在算子之间的“流动方式”，那么 **Hash Join（哈希连接）**、**Hash Aggregation（哈希聚合）** 与 **Distributed Exchange（分布式 Shuffle）** 就是现代分析型数据库中真正吃掉 80% 以上 CPU 周期、内存带宽与网络带宽的核心物理算子。

在顺序扫描（Table Scan）和简单过滤（Filter）阶段，现代 NVMe SSD 与列式压缩已经把带宽推到了数十 GB/s，CPU 往往游刃有余；但一旦数据进入连接与聚合算子，访问模式瞬间从**顺序流式访问**退化为**大规模随机内存访存**与**跨节点全互联网络通信**。本章从微架构缓存行（Cache Line）到分布式集群网络，逐层拆解这三类核心算子的工程内核。

---

## 5.1 Hash Join 内核深度拆解

在分析型查询中，等值连接（Equi-Join）几乎总是首选 Hash Join。它的经典执行分为两个阶段：

1. **Build 阶段**：扫描数据量较小的一侧（Build 端，记作 $R$），按连接键计算哈希值并构建内存哈希表。
2. **Probe 阶段**：流式扫描数据量较大的一侧（Probe 端，记作 $S$），逐批计算哈希值并探测哈希表，匹配成功则输出连接结果。

理论时间复杂度看似只是线性的 $O(|R| + |S|)$，但在现代多核 CPU 上，决定 Hash Join 真实吞吐的往往不是指令数，而是 **Build 端哈希表与 CPU 缓存层级（L1/L2/L3 Cache & TLB）的尺寸关系**。

### 5.1.1 为什么 500 MB 哈希表会拖垮随机 Probe

假设 Build 端有 1,000 万行，每行在哈希表与 Payload 区共占用约 50 字节，整个哈希表体积达到 **500 MB**。对照典型现代服务器 CPU 的硬件边界：

| 存储层级 | 典型容量 | 单次访问延迟 | 关键瓶颈 |
| --- | --- | --- | --- |
| **L1 / L2 Cache** | 32–48 KB / 512 KB–1 MB（每核） | ~1–4 ns | 极快，仅能装下局部热区 |
| **L3 Cache（LLC）** | 32–64 MB（多核共享） | ~12–20 ns | 远小于 500 MB 哈希表 |
| **L2 dTLB（4 KB 页）** | 1,536–2,048 条目 | 命中 ~1 ns / 未命中 15–50 周期 | 仅覆盖 **6–8 MB** 虚拟地址空间 |
| **主存 DRAM** | 数百 GB | ~80–100 ns | 随机访存成为核心停顿源 |

当 Probe 端（例如 1 亿行事实表）在 500 MB 哈希表上执行完全随机探测时，会发生双重硬件雪崩：

- **LLC Cache Miss**：500 MB 哈希表仅有不到 $10\%$ 能常驻 L3 Cache，超过 $90\%$ 的探测会穿透到 DRAM，每次随机探测白白停顿 ~90 ns。
- **TLB Miss**：若未启用 2 MB 大页（HugePages），4 KB 页表下 500 MB 哈希表跨越约 128,000 个内存页，远超 2,048 项的 L2 dTLB 覆盖范围，几乎每次 Probe 都会触发额外的页表遍历（Page Table Walk）。

围绕如何破解这一瓶颈，学术界与工业界演化出两大流派：**基数分区哈希连接（Radix Partitioned Hash Join）** 与 **非分区共享哈希表（No-Partitioning Hash Join）**。

### 5.1.2 基数分区（Radix Partitioning）vs 非分区共享哈希表

**1. 基数分区哈希连接（Radix Partitioned Hash Join）**

核心思想源自硬件感知算法（Balkesen et al., VLDB 2013）：既然 500 MB 哈希表装不进 L2/L3 Cache，就在 Build 与 Probe 之前，先对两张表按连接键哈希值的特定比特位（Radix Bits）做 **多趟基数分区**，把大表切分成数千个互相独立的小分区，然后逐分区在缓存内完成局部 Hash Join。

以 500 MB Build 表为例进行数值算账：

- 若直接做单趟 11-bit 分区（$2^{11} = 2{,}048$ 个分区），每个分区的 Build 数据平均仅占：
  $$\frac{500\text{ MB}}{2{,}048} \approx 250\text{ KB}$$
- 250 KB 恰好可以完整放进单个 CPU 核的 **L2 Cache（512 KB–1 MB）** 中，且仅占约 64 个 4 KB 内存页，完全落入 L1/L2 dTLB 的覆盖范围。
- 但单趟直接写 2,048 个目标分区本身会立刻打爆 TLB（需要同时维护 2,048 个写指针页）。因此 Radix Partitioning 通常拆成 **两趟位切片**（例如第 1 趟取低 6 位分 64 组，第 2 趟再取次 5 位各分 32 组，$64 \times 32 = 2{,}048$），并配合 **软件写合并缓冲区（SWWC, Software-Managed Write-Combining Buffer）** 攒满一个 64 字节缓存行再刷回内存，彻底消除分散写导致的 TLB 抖动。

两趟基数分区的执行流水线如下图所示：

```text
原始 500 MB Build 表（跨 ~128,000 个 4 KB 内存页）
   │
   ├─ Pass 1（按 hash[5:0] 切 64 组，SWWC 凑满 64B 写回，仅占 64 个 TLB 项）
   │    └── 每组 ≈ 7.8 MB（装入 L3 Cache）
   │
   └─ Pass 2（每组再按 hash[10:6] 切 32 子组，共 2,048 个子分区）
        └── 每子分区 ≈ 250 KB（完整装入单核 L2 Cache，TLB 100% 命中）
```

在每个 250 KB 的子分区内构建局部哈希表并执行对应 Probe 子分区的探测时，几乎不再产生主存随机读，单次 Probe 延迟从 ~90 ns 骤降至 ~4–8 ns。

**2. 非分区共享哈希表（No-Partitioning Hash Join）**

然而，DuckDB、HyPer、StarRocks 等现代主流引擎在内存充足时，反而更偏爱 **非分区共享哈希表**（或线程局部构建后统一合并的扁平哈希表）。原因非常现实：

- **避免重复物化与内存带宽浪费**：Radix Partitioning 需要把 Build 端和体积大得多的 Probe 端整表读出、切片再写回 DRAM（两趟分区相当于对 Probe 端多做 2 次全表读写），在内存带宽受限时得不偿失。
- **靠向量化批量预取隐藏 DRAM 延迟**：现代 CPU 支持高度的内存级并行（MLP, Memory-Level Parallelism，单核可同时挂起 10–16 个在途 DRAM 请求）。向量化引擎每次取一批 1,024–2,048 个 Probe Key，先用 SIMD 批量算出全部哈希值，再在循环中提前对后续第 $i+16$ 个槽位发出软件预取（`__builtin_prefetch`），把 90 ns 的串行停顿折叠成流水线吞吐。
- **天然抗数据倾斜**：Radix 分区在遇到热点连接键（例如某大客户占 30% 行数）时，单个热点分区仍会撑爆 L2/L3 Cache 甚至引发线程负载不均；共享哈希表配合 Morsel-Driven 动态切分 Probe 块，天然免疫探测端倾斜。

在向量化执行引擎中，非分区哈希表的 **软件预取 + 批量 Probe** 核心循环通常按如下方式组织，以最大化单核内存级并行度：

```cpp
// 向量化 Probe 核心循环：批量哈希 + 提前 16 槽位软件预取 + 16-bit Salt 过滤
constexpr size_t PREFETCH_DIST = 16;

void probe_batch(const uint64_t* keys, const uint64_t* hashes, size_t count,
                 const uint64_t* ht_slots, uint64_t mask, OutputBatch& out) {
    for (size_t i = 0; i < count; ++i) {
        // 1. 提前预取未来第 i + 16 个键对应的哈希桶到 L1 Cache
        if (i + PREFETCH_DIST < count) {
            uint64_t pf_idx = hashes[i + PREFETCH_DIST] & mask;
            __builtin_prefetch(&ht_slots[pf_idx], 0 /* read */, 1 /* low temporal locality */);
        }

        // 2. 线性探测当前槽位，先校验高 16 位 Salt 指纹，未命中直接跳过解引用
        uint64_t idx = hashes[i] & mask;
        uint16_t salt = static_cast<uint16_t>(hashes[i] >> 48);
        while (ht_slots[idx] != 0) {
            uint64_t entry = ht_slots[idx];
            if (static_cast<uint16_t>(entry >> 48) == salt) {
                const Tuple* build_row = reinterpret_cast<const Tuple*>(entry & 0x0000FFFFFFFFFFFFULL);
                if (build_row->key == keys[i]) {
                    out.append(i, build_row);
                }
            }
            idx = (idx + 1) & mask;
        }
    }
}
```

这段不到 25 行的代码浓缩了现代主存 Hash Join 的全部硬件直觉：当 CPU 正在比对第 `i` 条记录的 Salt 时，第 `i+1` 到 `i+16` 条记录对应的哈希槽位已经在内存控制器上并发飞行。只要主存通道带宽未被完全打满，单条 Probe 的有效均摊延迟就能从 90 ns 压低至 10 ns 左右。

| 对比维度 | Radix Partitioned Hash Join | No-Partitioning Hash Join |
| --- | --- | --- |
| **内存访问局部性** | 极佳（单分区压入 L2/L3 Cache） | 依赖批量预取（MLP）与大页隐藏 DRAM 延迟 |
| **额外内存带宽开销** | 高（Build + Probe 需多趟重排写回 DRAM） | 低（Probe 端单遍流式扫过，不落中间分区） |
| **数据倾斜容忍度** | 较弱（热点 Key 会撑爆单个分区） | 强（Probe 端按 Morsel 动态均匀调度） |
| **工程复杂度** | 高（需调优 Pass 数、SWWC 缓冲与并发分区合并） | 适中（与向量化批处理及溢写逻辑更易融合） |
| **典型系统与实践** | 学术原型、NUMA 极致调优引擎 | DuckDB、HyPer、StarRocks、Apache Doris |

> **工程融合趋势**：现代系统并非绝对二选一。DuckDB 与 StarRocks 在 Build 端能完全放入内存时默认走非分区（或单层分区）路径；一旦 Build 端超出内存预算需要落盘（Spill-to-Disk），则立刻按高比特位切分为外部基数分区，逐分区在内存内完成 Grace Hash Join。

### 5.1.3 哈希表底层设计：线性探测、拉链法与 16-bit Salt 预过滤

在哈希表数据结构选型上，单行 64 字节的 **Cache Line** 利用率决定了每次 Probe 的真实成本：

- **经典拉链法（Pointer Chaining）**：桶数组只存链表头指针，冲突元素散落在堆内存的独立节点中。每沿链表跳一步就可能触发一次新的 Cache Miss，指针追逐（Pointer Chasing）使 CPU 流水线完全停转。
- **线性探测（Linear Probing / Open Addressing）**：所有槽位紧凑连续排列在扁平数组中，冲突时顺序探测 `slot + 1, slot + 2`。只要负载因子控制在 $\alpha \le 0.5$，平均探测长度仅约 1.5 次，绝大多数探测命中**同一条 64 字节 Cache Line**，对硬件预取极度友好。
- **指针标记 + 16-bit Salt 指纹预过滤（HyPer / DuckDB 经典优化）**：在 x86-64 与 ARM64 架构下，有效虚拟地址只使用低 **48 位**，一个 64 位指针（8 字节）的高 **16 位** 默认闲置。DuckDB 和 HyPer 直接把哈希值的额外 16 位作为 **Salt（指纹标签）** 塞进指针槽位的高 16 位：

```text
64-bit Hash Table Pointer Slot (8 Bytes):
+---------------------------+---------------------------------------------------+
|  16-bit Salt (Hash[63:48])|      48-bit Pointer to Tuple Payload Arena        |
+---------------------------+---------------------------------------------------+
```

Probe 阶段扫描槽位时，CPU 先用一条位运算指令比对高 16 位 Salt：
- 若 Salt 不匹配，说明绝对不是目标 Key，**直接跳过，完全不解引用 48 位指针**；
- 只有 Salt 匹配时才跳转去 Payload Arena 读取完整 Key（可能是多列组合或长字符串）做精确相等比较。

由于 16 位指纹的误判率仅为 $2^{-16} \approx 0.0015\%$，该技巧能够直接挡掉 **99.998% 以上**因哈希冲突引发的无效随机回表访存。即使采用紧凑分块链表处理重复连接键（1:N Join），也可以在头指针槽位内集成 16-bit Bloom 掩码，显著削减不必要的链表解引用。

进一步看 **多核并发构建（Parallel Build）** 的同步开销：如果 32 个 CPU 核同时向同一张开放寻址哈希表做 CAS 写入，缓存行乒乓（Cache Line Bouncing）会让扩展性急剧坍塌。DuckDB 与 HyPer 普遍采用 **“局部收集 → 统一分配 → 无锁并行散列”** 的两阶段 Build 架构：

1. **线程局部物化（Thread-Local Sink）**：每个工作线程将分到的 Build Morsel 连续写入自己私有的 **Row Layout Arena（紧凑行块）**，并同步计算好每行的 64-bit 哈希值，全程零锁、零跨核冲突。
2. **并行构建目录（Finalize & Scatter）**：Build 输入全部结束后，引擎已精确知晓总行数 $N_{\text{build}}$，一次性分配 $2^{\lceil \log_2(2 \cdot N_{\text{build}}) \rceil}$ 大小的扁平哈希目录（彻底杜绝构建中途的 Rehash 扩容），随后多线程并行把各自 Arena 中的元组按哈希位切片或原子 CAS 填入全局目录。

这种“先紧凑落块、后一次定容建目录”的模式，既消除了动态 Rehash 带来的内存尖刺，又让 Payload 数据天然以顺序块存放，完美对接后续的落盘溢写机制。

---

## 5.2 Runtime Filter / Bloom Filter 动态下推

静态优化器只能在编译期把显式写在 `WHERE` 中的过滤条件下推到单表扫描算子。但在星型模型（Star Schema）分析查询中，最致命的过滤条件往往写在**维表**上：

```sql
SELECT o.region, SUM(o.amount)
FROM orders o              -- 事实表：10 亿行
JOIN vip_users u           -- 维表：过滤后仅 5 万行
  ON o.user_id = u.user_id
WHERE u.tier = 'DIAMOND';
```

如果老老实实扫描完 `orders` 的 10 亿行、全部按 `user_id` 做网络 Shuffle，再到 HashJoin Probe 阶段才发现其中 96% 的订单都不属于钻石会员，绝大多数磁盘 I/O、列解压和网络带宽就全白费了。

现代 MPP OLAP 引擎（StarRocks、Apache Doris、Apache Impala、Trino、DuckDB）普遍采用 **Runtime Filter（运行时动态过滤器）** 解决这一问题：在 Hash Join 的 Build 阶段，引擎“顺手”把过滤后维表键集合的摘要信息构造成轻量级过滤器，**在运行期动态反推到事实表 `Scan` 算子**。

常用的 Runtime Filter 组合包括：
- **MinMax Filter**：仅占 16 字节（`[min_key, max_key]`），可直接下推给列式存储引擎的 **ZoneMap / RowGroup 统计信息**，整块跳过不重叠的数据文件或行组。
- **Blocked Bloom Filter**：面向 5 万个维表 Key，取假阳性率 $p \approx 1\%$ 时，每个元素仅需约 9.6 bit，整个 Bloom Filter 体积约为：
  $$50{,}000 \times 9.6\text{ bits} \approx 60\text{ KB}$$
  区区 **60–64 KB** 既能瞬间通过 RPC 广播到集群全部计算节点，又能完整驻留在每个核的 **L2 Cache** 中。与传统标准 Bloom Filter（一次探测需要随机跳往 $k$ 个不同比特位、可能触发 $k$ 次 Cache Miss）不同，**Blocked Bloom Filter**（Putze et al., 2007；Apache Impala / StarRocks / DuckDB 标配）将所有 $k$ 个探测位强制约束在**同一个 256-bit（32 字节）或 512-bit（64 字节）缓存行块内**，配合 AVX2 / AVX-512 单条向量指令在 1 次 Cache Line 访存内完成整批探测，在列存延迟物化（Late Materialization）读取非连接列之前，仅凭 `user_id` 一列就把 95% 以上的无效行就地过滤。

```mermaid
sequenceDiagram
    participant U as "vip_users Scan (过滤后 5 万行)"
    participant B as "HashJoin Build (构建哈希表)"
    participant C as "Coordinator / RF Merge"
    participant O as "orders Scan (10 亿行事实表)"
    participant P as "HashJoin Probe (最终连接)"

    U->>B: "推送过滤后的 5 万条 user_id"
    B->>B: "构建 Hash Table 并生成 MinMax 与 64KB Bloom Filter"
    B->>C: "汇总各并行实例的局部 Runtime Filter"
    C->>O: "广播合并后的 Global Runtime Filter"
    O->>O: "ZoneMap 裁剪数据块并按 Bloom Filter 过滤 95% 无效行"
    O->>P: "仅将剩余不到 5% 的有效行做 Shuffle 与 Probe"
    P->>P: "命中内存哈希表并输出最终聚合输入"
```

在 StarRocks 与 Apache Doris 的生产实现中，还有三项关键工程细节决定 Runtime Filter 不会帮倒忙：

1. **Local vs Global 路由**：如果是 Broadcast Join，维表数据已在本地构建，直接生成 **Local Runtime Filter**（零跨节点通信）；如果是 Hash Shuffle Join，则各节点先构建局部 Bloom Filter，由协调节点（或主合并节点）按位 `OR` 合并后再分发为 **Global Runtime Filter**。
2. **等待超时兜底（Wait Timeout）**：事实表 Scan 不会无限死等 Build 端完成。引擎会设置短暂等待窗口（如 `runtime_filter_wait_time_ms = 1000`）；若 Build 端极慢导致超时，Probe 端会先行扫描并在过滤到达后热加载生效，避免死锁或尾延迟放大。
3. **动态熔断**：如果 Build 端实际行数远超预期（例如上千万不同 Key），Bloom Filter 体积膨胀或假阳性率飙升至 $>50\%$，引擎会自动放弃构造或下推，避免徒增 CPU 与 RPC 开销。

以 10 亿行 `orders` 表（每行 120 字节，原始体量 ~120 GB，压缩后约 30 GB，查询仅需 `user_id`、`region`、`amount` 3 列）为例，Runtime Filter 带来的端到端资源削减非常直观：

| 执行阶段 | 无 Runtime Filter | 启用 MinMax + 64 KB Blocked Bloom Filter | 资源削减幅度 |
| --- | --- | --- | --- |
| **列存 Scan 与解压** | 全量读取并解压 3 列（~10 亿行） | 仅先扫描 `user_id` 列做过滤，`region / amount` 延迟物化仅读 5% 行 | 约 **70%–85%** 磁盘与解压开销 |
| **Exchange Shuffle 网络传输** | 传输 10 亿行三列数据（~24 GB） | 仅传输命中的 5,000 万行（~1.2 GB） | 约 **95%** 网络流量 |
| **HashJoin Probe 探测** | 10 亿次主存哈希探测 | 5,000 万次哈希探测 | 约 **95%** Probe CPU 周期 |

这正是现代 MPP OLAP 引擎在星型连接基准（如 SSB / TPC-H）上能够实现数量级加速的核心秘密：**把昂贵的分布式 Join 剪枝提前推到了最廉价的本地列式 Scan 层**。

---

## 5.3 Hash Aggregation 与内存溢写（Spill-to-Disk）

`GROUP BY` 聚合与 Hash Join 同属内存密集型重算子，但面临一个独特挑战：**输出基数（NDV）跨度极大**——既可能是 `GROUP BY gender`（仅 2 组），也可能是 `GROUP BY user_id, session_id`（数亿组，远超单机可用内存）。

### 5.3.1 两阶段分布式聚合与自适应直通

分布式数据库执行 `SELECT k, SUM(v) FROM t GROUP BY k` 时，标准路径是 **两阶段聚合（Two-Phase Aggregation）**：

1. **阶段一：Local Partial Agg（本地预聚合）**：每个节点在本地 Scan 之后立刻维护一份哈希表，把局部相同 `k` 的多行合并为中间态（例如 `AVG` 拆成 `(sum, count)`）。对于低基数分组，这一步能把跨网络传输的数据量削减 100–10,000 倍。
2. **阶段二：Hash Shuffle + Global Final Agg（全局合并聚合）**：将预聚合结果按 `hash(k)` 重分布，确保相同的 `k` 汇聚到同一节点完成最终 Merge。

**高基数反优化陷阱**：如果 `k` 几乎行行唯一（如 `GROUP BY order_uuid`），本地预聚合几乎无法压缩行数，反而白白耗费内存构建巨大哈希表并引发大量 Cache Miss。因此 StarRocks、Apache Doris 等引擎引入了 **自适应流式预聚合（Streaming Pre-Aggregation）**：周期性采样本地聚合压缩率，一旦发现输入行数与分组数之比低于阈值（如 `< 1.5`），立刻停止向本地哈希表插入新 Key，改为把后续数据块直接直通（Pass-Through）发送到 Shuffle 阶段。

### 5.3.2 高基数利器：Two-Level Hash Table

ClickHouse 与 DuckDB 在单机高基数聚合时广泛采用 **两级哈希表（Two-Level Hash Table）**：

- 初始阶段，每个工作线程仅使用轻量级的 **单级哈希表**，应对绝大多数低基数查询，零额外寻址开销。
- 当线程本地分组数突破阈值（例如 65,536 或 131,072 组）时，自动把哈希表升级为 **256 个子哈希表（Bucket 0–255）**，按哈希值高 8 位路由到对应子表。

| 聚合形态 | 典型分组基数（NDV） | 推荐执行策略 | 核心收益 |
| --- | --- | --- | --- |
| **极低基数** | $1 \sim 10^3$ | 固定数组 / 单级开放寻址哈希表 + 本地预聚合 | 状态常驻 L1/L2 Cache，Shuffle 压缩比 $>1000\times$ |
| **中高基数** | $10^5 \sim 10^7$ | Two-Level Hash Table（256 桶）+ 无锁按桶合并 | 避免巨型整表 Rehash 峰值，多核并行合并零锁冲突 |
| **超高基数 / 内存受限** | $>10^7$ 或超 `query_mem_limit` | 自适应流式直通 + 按哈希分区 Spill-to-Disk | 避免无效本地预聚合，彻底杜绝单条大查询触发 OOM |

这一设计的精妙之处在于一石三鸟：

1. **单桶回归缓存**：单张数 GB 大表被拆成 256 个小桶，查询与扩容（Rehash）都以单个小桶为粒度，避免整表 Rehash 造成的秒级内存峰值翻倍。
2. **无锁并行合并**：在多线程汇总阶段，线程 0 负责合并所有工作线程的 Bucket 0，线程 1 负责 Bucket 1……256 个桶天然无冲突，彻底消除全局大锁。
3. **平滑对接落盘溢写**：256 个子桶天然就是现成的磁盘分区边界，无需在内存告急时重新做昂贵的重哈希切分。

### 5.3.3 内存溢写（Graceful Spill-to-Disk）

如果一条巨型查询的聚合状态或 Hash Join Build 表即将触碰 `query_mem_limit`，早期内存型引擎只能直接报错中止查询（OOM Kill）。现代 DuckDB、StarRocks、Apache Doris 与 ClickHouse 均实现了 **外存分区溢写（Spill-to-Disk）** 机制，以极低的吞吐折损换取“永不轻易 OOM”的稳定性：

```mermaid
flowchart LR
    A["上游输入块 (Column Batch)"] --> B{"内存占用超水位线?"}
    B -->|"否: 留在内存"| C["写入 Two-Level Hash Table"]
    B -->|"是: 触发 Spill"| D["按高 8 位哈希分 256 分区"]
    D --> E["LZ4 压缩并顺序刷盘至 NVMe"]
    E --> F["释放对应分区内存页"]
    C --> G["输入流全部结束"]
    F --> G
    G --> H["逐分区加载临时文件 (每次仅 1 分区)"]
    H --> I["内存局部归并并向下游吐出结果"]
```

具体到内存算账，假设一台 64 GB 内存的节点为单条高基数 `GROUP BY` 查询分配了 **4 GB 内存预算**，而中间聚合状态总计需要 **32 GB**（超出预算 8 倍）：

1. **触发与分区落盘（Pass 1）**：随着输入推进，当 Two-Level Hash Table 的总内存逼近 3.2 GB（80% 水位线）时，算子暂停扩张，将 256 个哈希分区中的热分区按列式格式压缩（LZ4 压缩后 32 GB 中间态通常仅占 10–14 GB 磁盘空间），**顺序批量写入**本地 NVMe 临时文件并释放对应内存页。由于每个分区只需保留 1 个写缓冲块（如 256 KB），256 个分区总写缓冲仅占 64 MB，写盘全程保持高带宽顺序 I/O。
2. **分区归并（Pass 2）**：输入流全部消费完毕后，每次只从临时盘加载 **单个分区**（平均仅 $\frac{32\text{ GB}}{256} = 128\text{ MB}$，远小于 4 GB 预算）回内存完成最终合并（在 Grace Hash Join 中则成对加载 Build 与 Probe 的同一编号分区完成内存连接），输出最终结果后立即释放该分区内存并删除临时文件。
3. **递归防倾斜**：若某个热点分区在 Pass 1 中积攒了超过 4 GB 的极端倾斜数据，引擎会在 Pass 2 加载前更换哈希种子对该分区做第二轮细粒度子分区落盘，确保内存占用始终被严格锁死在预算天花板之内。

---

## 5.4 分布式 Exchange 与通信模式对比

### 5.4.1 分布式 Join 通信拓扑与传输层瘦身

在分布式 MPP 集群中，算子之间的跨节点数据重分布统一由 **Exchange 算子**（Sender + Receiver）承接。不同的分布策略对网络带宽的消耗可能相差两个数量级。

假设一个 **16 节点（$N = 16$）** 的集群正在执行 `orders ⋈ dim_table`，其中事实表 `orders` 体积 $|R| = 100\text{ GB}$，维表 `dim_table` 体积 $|S|$ 随场景变化。四种核心分布式 Join 通信模式的网络流量算账如下：

| 分布式 Join 策略 | 通信方式 | 总跨节点网络流量估算 | 典型算账示例（$N = 16, |R| = 100\text{ GB}$） | 最佳适用边界 |
| --- | --- | --- | --- | --- |
| **Broadcast Join** | 右表全量广播到左表每个节点，左表不动 | $(N - 1) \times |S|$ | 若 $|S| = 50\text{ MB}$，仅传 **750 MB**；若误判 $|S| = 5\text{ GB}$，暴增至 **75 GB** 且单机 OOM | 过滤后极小维表（通常 $< 100\text{ MB}$）关联超大事实表 |
| **Hash Shuffle Join** | 左右两表均按 `hash(join_key)` 重分布 | $\frac{N - 1}{N} \times (|R| + |S|)$ | 若 $|S| = 20\text{ GB}$，总流量约 **112.5 GB** | 双大表关联的通用兜底方案，需防热点 Key 倾斜 |
| **Bucket Shuffle Join** | 左表不动，仅将右表按左表物理分桶规则定向发送 | $\approx |S|$ | 若 $|S| = 5\text{ GB}$，仅传 **5 GB**（仅为 Broadcast 的 $1/15$） | 左表已按 Join Key 分桶（Apache Doris / StarRocks 特色），右表规模中等 |
| **Colocate Join** | 两表建表时绑定同一 Colocate Group（同分桶数、同分布列、同副本落点） | **0 字节** | **0 GB**（完全本地化内存 Join） | 高频固定关联的大表对（如 `orders` 与 `order_items` 均按 `order_id` 分桶） |

除了靠优化器选对通信拓扑，现代执行引擎在 **Exchange 传输层** 本身也做了深度瘦身，以压低序列化与拷贝开销：

- **列式零拷贝协议（Arrow IPC / Arrow Flight）**：传统行式 RPC（如逐行序列化为 Protobuf）在千万行传输中，单是序列化与反序列化就会吃掉 30%–50% 的 CPU。采用 Apache Arrow 列式内存布局与 **Arrow Flight（基于 gRPC / HTTP2）** 后，发送端几乎直接把内存列块（Column Batch）流式推上网络，接收端直接映射为向量块消费，省去逐行编解码。
- **轻量级块压缩与异步反压（Backpressure）**：跨节点发送前使用 LZ4 或 Zstd 对列块做快速压缩，通常可把网络流量再砍掉 50%–75%；同时 Exchange Receiver 维护有界环形队列，当下游 Probe 或聚合变慢时通过流控信号暂停上游 Sender 推送，避免数据在网络接收缓冲中无限积压导致 OOM。
- **异步流水线重叠（Pipeline Overlap）**：在传统的同步阻塞 Exchange 模型中，工作线程往往一边等待网络 `recv()` 一边空占 CPU 核。现代基于 Pipeline Engine（如 StarRocks / Apache Doris PipelineX）的 Exchange 将网络收发拆解为非阻塞的异步回调队列——只要某条通道的接收缓冲为空，调度器立即把该线程切换去执行其他就绪算子（如扫描本地另一个 Tablet 或计算其他分区的哈希表），使网络 I/O 等待时间与本地 CPU 计算完全重叠。
- **Shuffle 数据倾斜应对**：在 Hash Shuffle Join 中，如果某个高频脏值（例如 `user_id = NULL` 或默认匿名账号 `0`）占据 40% 流量，单纯按 `hash(user_id)` 分发会让 1 台节点忙死、其余 15 台空等（长尾 Straggler 效应）。生产引擎常见的破解策略包括：对 `INNER JOIN` 提前在 Scan 层过滤 `IS NOT NULL` 键；以及在运行期识别出热点 Key 后，将该 Key 的左表数据加随机盐（Salting）打散到多个节点，同时仅把右表对应热点 Key 的少量行复制（Replicate）到这几个节点，在零 OOM 前提下恢复全集群负载均衡。

### 5.4.2 客户端与节点间 Wire Protocol 瓶颈：行式协议 vs Apache Arrow Flight

即便集群内部的 Scan、Join 与 Shuffle 全部打磨到亚秒级，在真实分析与数据科学场景（如 BI 看板拉取明细、Python Pandas / Polars 抽取百万级特征表、跨引擎联邦查询）中，系统仍经常卡在最后一公里——**数据序列化与传输线协议（Wire Protocol）**。

Raasveldt 与 Mühleisen 在 VLDB 2017 经典论文 *Don't Hold My Data Hostage* 中对主流数据库导出大规模结果集进行了剖析，揭示了一个反直觉的事实：**在使用传统行式协议（PostgreSQL Wire Protocol、MySQL Protocol 或经典 JDBC/ODBC 驱动）导出百万级以上结果集时，客户端与服务端往往把 70% 以上的 CPU 周期浪费在协议序列化、格式转换与内存拷贝上，物理网卡带宽连 10% 都没跑满，吞吐却被锁死在 20–100 MB/s**。

传统行式 Wire Protocol 的四大性能黑洞包括：

1. **列转行与逐字段打包开销**：现代 OLAP 引擎内部全链路采用紧凑列式向量（Column Batch），但在通过 PostgreSQL/MySQL 协议发送结果前，服务端必须把列块重新拆散成单行元组，为每一行、每一列写入长度前缀、空值标记与字节序转换，甚至在文本模式下对每个整数/浮点数调用 `snprintf` / `strtod` 格式化。
2. **驱动层二次拷贝与对象分配**：客户端 JDBC / ODBC / DB-API 驱动按行循环调用 `next()`，每行解析字段后在 JVM 堆或 Python 对象堆上创建海量短生命周期小对象，频繁触发 GC 或缓存颠簸；最终若下游是 Pandas / NumPy / PyTorch，还得再把行对象重新“行转列”塞回连续数组，平白多出两次完整布局转置。
3. **单 Coordinator 汇聚瓶颈**：传统协议假设“单个连接、单条 TCP 流”从协调节点顺序拉取结果。即便后端有 32 个计算节点并行产出了 10 GB 结果集，所有数据也必须先挤进 1 台 Coordinator 节点汇总串行外发，彻底丧失分布式并行导出能力。
4. **小包与同步往返延迟**：基于游标分批 `FETCH` 的行式协议在广域网或跨可用区环境下受限于 RTT 往返与逐包确认，链路利用率极低。

为彻底打破这一僵局，现代分析生态转向以 **Apache Arrow Flight**（基于 gRPC / HTTP2）及配套客户端标准 **ADBC（Arrow Database Connectivity）** 取代传统行式线协议（关于 Arrow 内存列式布局与零拷贝规范的底层细节，参见[《01 列式文件格式、编码与内存标准（Parquet、ORC 与 Arrow）》](./01-列式文件格式、编码与内存标准（Parquet、ORC与Arrow）.md)）：

```mermaid
flowchart LR
    C["客户端 (Python / Spark / BI)"] -->|"1. GetFlightInfo(SQL)"| Coord["Coordinator 协调节点"]
    Coord -->|"2. 返回并行 Endpoints 与 Tickets"| C
    C -->|"3. DoGet(Ticket-1) 并行拉流"| W1["Worker 1 (Arrow IPC Batch)"]
    C -->|"3. DoGet(Ticket-2) 并行拉流"| W2["Worker 2 (Arrow IPC Batch)"]
    C -->|"3. DoGet(Ticket-3) 并行拉流"| W3["Worker 3 (Arrow IPC Batch)"]
```

Apache Arrow Flight 通过三项架构变革将大结果集传输与节点间交换吞吐提升 **10～50 倍**（单机可达数 GB/s，多机并行轻松打满 10–100 Gbps 网卡）：

- **零序列化列式 IPC 直传**：Arrow Flight 直接把服务端内存中符合 Arrow 标准对齐的 `RecordBatch` 缓冲（Validity Bitmap + Offsets + Values 连续字节块）封装为 gRPC 帧流式发送，**彻底省去“列转行 → 逐字段编码 → 行转列”的双重转置**，接收端几乎零拷贝即可直接映射为 Arrow Table、DuckDB 向量或 Polars DataFrame。
- **元数据与数据面分离（并行多端点拉取）**：客户端先向 Coordinator 发送轻量级 `GetFlightInfo` 请求获取查询规划与一组 `(Endpoint, Ticket)` 令牌，随后直接向多个 Worker 节点并发发起 `DoGet(Ticket)` 流式拉取，绕开单协调节点带宽天花板。
- **批级 SIMD 与现代压缩友好**：列式载荷天然保持同类型数据连续排布，在跨机房低带宽场景下顺手叠加 LZ4 / Zstd 块压缩即可获得极高压缩比，而无需触碰逐行解析逻辑。

| 对比维度 | 传统行式协议（PG Wire / MySQL / JDBC） | 列式零拷贝协议（Apache Arrow Flight / ADBC） |
| --- | --- | --- |
| **数据组织与转换** | 引擎列式 $\to$ 逐行序列化 $\to$ 驱动行对象 $\to$ 客户端再转列 | 端到端统一 Arrow 列式内存布局，近零拷贝直通 |
| **CPU 消耗分布** | 70%+ CPU 耗在逐行编解码、类型转换与对象分配 | 几乎无逐行序列化开销，CPU 瓶颈大幅前移至网络/解压 |
| **并行导出架构** | 单连接经由单一 Coordinator 串行汇总外发 | 控制面与数据面解耦，客户端并行直连多 Worker 拉流 |
| **百万行级典型吞吐** | 20–100 MB/s（远低于现代网卡线速） | 1–10+ GB/s（**10～50 倍提升**，可打满高速网卡） |
| **最佳适用边界** | OLTP 单行/小批量点查（低首包延迟、生态最广） | OLAP 大结果集导出、分布式节点间 Exchange、AI/数据科学提数 |

---

## 5.5 延伸：环状多表连接与 Worst-Case Optimal Join（WCOJ）直觉

本章前面讨论的所有 Hash Join 优化，都建立在一个隐藏前提之上：它们全部属于 **二元连接（Binary Join）**——执行树上的每个 Join 算子每次只接收两张表（或两个中间结果），按选定的连接顺序两两依次关联。对于星型模型（Star Schema）或树状连接图，二元 Hash Join 配合 Runtime Filter 已经接近理论极限；但一旦遇到图分析、风控反欺诈或知识图谱中常见的 **环状连接（Cyclic Join）**，二元连接会撞上一道无法通过“调整连接顺序”绕开的数学高墙。

### 5.5.1 三角形查询为何让任意二元 Hash Join 爆炸

考虑最经典的 **三角形查询（Triangle Query）**——在社交网络或资金交易图中寻找所有闭合三元组：

```sql
SELECT R.a, S.b, T.c
FROM R JOIN S ON R.b = S.b
       JOIN T ON S.c = T.c AND T.a = R.a;
```

记三张边表为 $R(a, b)$、$S(b, c)$、$T(c, a)$，假设每张表各有 $N = 2M + 1$ 行（构造一个包含超级枢纽节点 `0` 的典型星型反例）：

$$R = S = T = \{(0, 0)\} \cup \{(0, i) \mid 1 \le i \le M\} \cup \{(i, 0) \mid 1 \le i \le M\}$$

取 $M = 10{,}000$（每张表仅 **20,001 行**，内存里连 1 MB 都不到），对比真实输出规模与任意二元连接的中间结果规模：

- **真实最终三角形数量**：由于每条边至少有一端是 `0`，合法三角形 `(a, b, c)` 只能包含至少两个 `0`（即 `(0, 0, 0)`、`(0, i, 0)`、`(i, 0, 0)`、`(0, 0, i)`），总计仅有 $3M + 1 = \mathbf{30{,}001\text{ 行}}$（严格为 $O(N)$）。
- **任意二元 Hash Join 的中间结果**：由于 $R, S, T$ 完全对称，无论优化器选择 `(R ⋈ S) ⋈ T`、`(S ⋈ T) ⋈ R` 还是 `(R ⋈ T) ⋈ S`，第一步两表连接都会在公共键取 `0` 时发生笛卡尔爆炸——例如先算 $R(a, b) \bowtie S(b, c)$，当 $b = 0$ 时，$R$ 中 $M$ 条 `(i, 0)` 会与 $S$ 中 $M$ 条 `(0, j)` 两两配对，凭空生成 $M^2 = \mathbf{1\text{ 亿行}}$ 形如 `(i, 0, j)`（$i, j \ge 1$）的中间结果！而等下一步拿着这 1 亿行去探测 $T(c, a)$ 时，由于 $T$ 中根本不存在两端均非零的边 `(j, i)`，这 **1 亿行中间结果竟然 100% 全部作废**！

根本病灶在于：**二元连接每次只看两张表，对第三张表（$T$）已经存在的闭合约束“视而不见”**，被迫先把 $O(N^2)$ 的中间结果全量物化或探测一遍，再在最后一步扔掉。而根据数据库理论里程碑 **AGM 界（Atserias–Grohe–Marx Bound, FOCS 2008）**，三张大小均为 $N$ 的表构成的三角形查询，在任何数据分布下的最大可能输出规模严格不超过 $O(N^{3/2}) = O(N^{1.5})$。任何传统二元连接计划在最坏情况下都需要 $O(N^2)$ 时间，与理论下界之间存在一个无法弥合的 $\sqrt{N}$ 性能鸿沟。

### 5.5.2 Leapfrog Triejoin：按属性多路求交直抵 AGM 界

为了跨越这一鸿沟，**Worst-Case Optimal Join（WCOJ，最坏情况最优连接）** 家族——以 **Leapfrog Triejoin（Veldhuizen, ICDT 2014）** 为代表——彻底颠覆了“一次连两张表（Table-at-a-Time）”的传统思维，改为 **“一次定一个属性（Attribute-at-a-Time）”的多表协同有序求交**。

算法先将三张表按全局属性序（例如 $a \to b \to c$）组织成紧凑的有序前缀树（Trie，或按两列联合排序的数组/索引）：$R(a, b)$ 按 `(a, b)` 有序、$S(b, c)$ 按 `(b, c)` 有序、$T(a, c)$ 按 `(a, c)` 有序。执行时逐列展开多路交集：

```mermaid
flowchart TD
    L1["第 1 层定属性 a: R(a) 与 T(a) 有序求交"] --> L2["第 2 层定属性 b: 固定 a 后，R_a(b) 与 S(b) 蛙跳求交"]
    L2 --> L3["第 3 层定属性 c: 固定 (a, b) 后，S_b(c) 与 T_a(c) 蛙跳求交"]
    L3 --> Out["直接输出合法三角形 (a, b, c): 零无效中间物化"]
```

这一过程之所以能从 $O(N^2)$ 奇迹般压回 $O(N^{1.5})$（在上述反例中甚至直接降回 $O(N)$），靠的是两项精妙设计：

1. **同时引入全部约束**：当外层固定了 $a = i \ge 1$ 后，进入第二层查看 $R[i]$ 的 $b$ 集合，发现只有唯一的 `{0}`，于是立刻锁定 $b = 0$；接着进入第三层求 $S[0]$（含 10,001 个元素）与 $T[i]$（仅含 `{0}` 这 1 个元素）的交集。
2. **Leapfrog（蛙跳）双向二分求交**：对两个有序集合求交时，迭代指针轮流以“指数跳跃 + 二分查找（Galloping Search）”追赶对方当前最大值。其时间复杂度严格受控于**较短集合的规模** $O(\min(|L_1|, |L_2|) \cdot \log \frac{\max(|L_1|, |L_2|)}{\min(|L_1|, |L_2|)})$。因此即便 $S[0]$ 有 10,001 个元素，由于 $T[i]$ 仅有 1 个元素 `{0}`，蛙跳求交只需 1 次二分探查即可结束，**彻底跳过了那 10,000 个注定无效的 $j$**，全程零中间结果爆炸！

| 对比维度 | 传统二元 Hash Join | Worst-Case Optimal Join（Leapfrog Triejoin） |
| --- | --- | --- |
| **执行粒度** | Table-at-a-Time（每次合并 2 张表） | Attribute-at-a-Time（每次联合求交 1 个属性） |
| **三角形查询最坏复杂度** | $O(N^2)$（无论如何调整连接顺序） | $O(N^{1.5})$（严格达到 AGM 理论最优上界） |
| **中间结果物化** | 环状查询易产生巨量被后续淘汰的无效中间行 | 全程流式回溯求交，几乎零无效中间结果 |
| **前置数据结构要求** | 动态构建无序哈希表即可，对无环查询极快 | 需要按属性序建立有序 Trie / 哈希前缀索引 |
| **现代工程落点** | 所有通用关系型与 OLAP 引擎的主力路径 | 图数据库（Kùzu）、Umbra 混合 WCOJ 及 Free Join 统一框架 |

> **工程融合方向**：由于 WCOJ 需要为参与环状连接的表预构建有序索引或哈希 Trie，在普通的无环星型/雪花查询上反而不如向量化二元 Hash Join 轻量高效。因此，现代前沿内核（如 Umbra 以及学术界最新的 **Free Join** 统一架构）正在将两者融为一体——在优化器检测到连接图存在环状子图（Cyclic Subgraph）时，仅对成环的核心子图触发 WCOJ 多路求交，而外围非环表依然走常规向量化 Hash Join，兼得二者的理论最优与工程极速。

---

## 参考资料

1. Spyros Blanas, Yinan Li, Jignesh M. Patel. *Design and Evaluation of Main Memory Hash Join Algorithms for Multi-core CPUs*. SIGMOD 2011.
2. Cagri Balkesen, Jens Teubner, Gustavo Alonso, M. Tamer Özsu. *Main-Memory Hash Joins on Multi-Core CPUs: Tuning to the Underlying Hardware*. ICDE / VLDB 2013.
3. Viktor Leis, Peter Boncz, Alfons Kemper, Thomas Neumann. *Morsel-Driven Parallelism: A NUMA-Aware Query Evaluation Framework for the Many-Core Age*. SIGMOD 2014.
4. Mark Raasveldt, Hannes Mühleisen. *Don't Hold My Data Hostage — A Case for Client Protocol Redesign*. VLDB 2017.
5. Todd L. Veldhuizen. *Leapfrog Triejoin: A Simple, Worst-Case Optimal Join Algorithm*. ICDT 2014; Hung Q. Ngo, Ely Porat, Christopher Ré, Atri Rudra. *Worst-case Optimal Join Algorithms*. PODS 2012.
6. CMU 15-721 (Spring 2024), *Advanced Database Systems — Lecture #09: Joins, Lecture #10: Worst-Case Optimal Joins & Lecture #12: Networking / Protocols*. https://15721.courses.cs.cmu.edu/spring2024/
7. Apache Arrow Flight RPC & ADBC Official Documentation; DuckDB Engineering Blog (*External Aggregation* & *Out-of-Core Hash Join*); StarRocks & Apache Doris Distributed Join Documentation.

---

> [返回模块总览](./README.md) · [上一篇](./04-多核并行调度与资源协调（Morsel-Driven与NUMA）.md) · [下一篇](./06-查询优化器内核：逻辑重写、RBO与Cascades-CBO.md)
