# 05 核心物理算子与通信：Hash Join、聚合与 Shuffle

> [返回模块总览](./README.md) · [上一篇：多核并行调度与资源协调](./04-多核并行调度与资源协调（Morsel-Driven与NUMA）.md) · [下一篇：查询优化器内核：逻辑重写、RBO与Cascades-CBO](./06-查询优化器内核：逻辑重写、RBO与Cascades-CBO.md)

前面两章，我们把单核 CPU 跑满了（SIMD + JIT），也把 64 个核都调度起来了（Morsel-Driven + NUMA）。可一旦跑起真实的复杂分析 SQL，你会发现顺风顺水的表扫描（NVMe + 列存压缩轻松跑出几十 GB/s）往往只占零头，**真正吃掉 80% 以上 CPU、内存和网络带宽的，永远是三座大山：Hash Join、Hash 聚合，以及跨机器的数据倒腾（Shuffle / Wire Protocol）**。

为什么一碰上它们就突然变慢？因为数据的访问姿势瞬间变了——从 CPU 最喜欢的“一路向前的顺序流”，坍塌成了**满内存乱跳的随机访存**，外加**跨机器全互联的网络洪流**。

这一章我们沿着五个层层递进的工程问题，从 CPU 缓存行一路拆到分布式网络，最后再送上一个颠覆认知的图查询“算法彩蛋”。

---

## 5.1 Join 算子是怎么实现的？从三大经典算法到 500 MB 硬件调优

### 5.1.1 三大经典物理 Join：嵌套循环、排序归并与哈希连接

给两张表做关联（`orders JOIN users ON orders.user_id = users.id`），在谈缓存行和硬件预取之前，数据库底层其实只有三条经典算法路线：

1. **嵌套循环连接（Nested Loop Join, NLJ）——最朴素，但配索引就是 OLTP 神器**：
   - **朴素版**：两层 `for` 循环，外表每拿 1 行就全表扫一遍内表，复杂度 $O(|R| \cdot |S|)$；1 万行关联 10 万行要做 **10 亿次**比对，大表直接卡死。
   - **索引嵌套循环（Index NLJ）**：如果外表过滤后只剩 10 行、内表在连接键上建有 B+Tree 索引，外表每行只需走 1 次索引点查（$O(\log |S|)$），总共 10 次点查瞬间完事——这是 **OLTP 高并发点查关联的绝对王者**，也是**非等值连接**（如 `a.ts BETWEEN b.start AND b.end`、`a.price < b.limit`）无法用哈希表时的通用兜底。
2. **排序归并连接（Sort-Merge Join, SMJ）——拉拉链式推进，极省内存**：
   - 先把左右两表分别按连接键排好序（如果两表本来就按连接键有序，如主键顺序或 B+Tree 扫描，直接免排序！），随后各派 1 个指针像**拉拉链**一样同步向右推进，键值相等就拼装输出，较小的一侧指针前进。
   - 复杂度为 $O(|R|\log|R| + |S|\log|S|)$（已有序时退化为线性 $O(|R| + |S|)$）。它的优势是**内存极省、天然输出有序（顺手省掉后续 `ORDER BY`）、不怕大表哈希表 OOM**，因此 PostgreSQL 内存受限大表关联和 ClickHouse 的 `partial_merge` 都依赖它。
3. **哈希连接（Hash Join）——现代分析引擎等值连接（Equi-Join）的绝对主力**：
   - 专门面向无序大表的等值关联（`=`），无需排序，均摊时间复杂度仅 **$O(|R| + |S|)$**，严格分成两阶段：
     - **Build 阶段（Pipeline Breaker）**：挑**较小**的一侧作为 Build 端，一口气扫完全部行，按连接键算哈希建成内存哈希表；
     - **Probe 阶段（流式执行）**：逐批流式扫过较大的 Probe 端，每行算同样的哈希查表，命中即把两表字段拼装吐出。

用 2 行用户表 + 3 行订单表，手把手把基础的 **Build → Probe（含外连接小细节）** 走一遍：

```text
小表 Build 端 users ： (u1, Alice), (u2, Bob)
大表 Probe 端 orders： (o1, u1, 100), (o2, u3, 50), (o3, u1, 200)

【阶段 1：Build 建表（全量读完 users，每个槽位附带 1 个 matched=false 标记）】
  HashTable = { u1 → (Alice, matched=false),  u2 → (Bob, matched=false) }

【阶段 2：Probe 探测（流式扫过 orders）】
  - 读 (o1, u1, 100) → 命中 u1！标 u1.matched=true → 输出 (o1, u1, 100, Alice)
  - 读 (o2, u3,  50) → 未命中！INNER JOIN 直接丢弃；若是 LEFT JOIN 则补 NULL 输出 (o2, u3, 50, NULL)
  - 读 (o3, u1, 200) → 命中 u1！                 → 输出 (o3, u1, 200, Alice)

【阶段 3（仅 RIGHT / FULL OUTER JOIN 需要）：收尾补漏】
  - 扫一遍 HashTable，发现 u2 的 matched 仍为 false → 补 NULL 输出 (NULL, u2, NULL, Bob)
```

| 对比维度 | 嵌套循环（NLJ / Index NLJ） | 排序归并（Sort-Merge Join） | 哈希连接（Hash Join） |
| --- | --- | --- | --- |
| **典型时间复杂度** | 无索引 $O(\lvert R \rvert \cdot \lvert S \rvert)$；有索引 $O(\lvert R \rvert \log \lvert S \rvert)$ | 无序 $O(N\log N)$；已有序 $O(\lvert R \rvert + \lvert S \rvert)$ | **$O(\lvert R \rvert + \lvert S \rvert)$**（均摊单遍） |
| **支持非等值条件（`<`、`BETWEEN`）** | **支持**（任意连接谓词） | 部分支持（范围区间） | **仅限等值连接（`=`）** |
| **内存占用特征** | 极低（无需建大表） | 极省（支持外排归并） | 需装下 Build 端哈希表（超限需 Spill） |
| **输出是否有序** | 保留外表顺序 | **天然按连接键有序** | 无序 |
| **最佳适用场景** | OLTP 极小外表 + 内表索引点查、非等值兜底 | 输入已有序、内存严格受限、需保序输出 | **现代 OLAP 无序大表等值关联绝对主力** |

### 5.1.2 真实语义变体：Build 端重复键与 SEMI / ANTI 短路

刚才的 2 行 + 3 行示例里，Build 端 `users` 的连接键恰好唯一。但真写业务 SQL 时，Hash Join 立刻要面对两个绕不开的现实问题：**（1）如果 Build 端本身有重复键（如 1 笔订单挂了 5 张优惠券），哈希表怎么存？** **（2）SQL 里的 `IN` / `EXISTS` / `NOT EXISTS` 子查询，到底怎么靠 Hash Join 跑出极速？**

- **Build 端 1:N / M:N 重复键的两种内存组织**：
  1. **同键隐式链表（Next-Pointer Chain）**：哈希表槽位只存该键第 1 条记录的指针，后续同键记录通过头部内嵌的 `next` 指针串起。Probe 命中后顺链吐出全部匹配行，适合重复度不高的场景，也能与下文的 16-bit Salt 指纹无缝兼容。
  2. **紧凑偏移数组（CSR-Style Contiguous Block）**：向量化引擎（如 DuckDB、Velox）在两阶段并行建表时，顺手按键把重复行紧凑搬到一段**连续内存**里。Probe 命中一次就能顺序批量拷贝全部同键行，彻底消除链表随机跳转。
- **六种 SQL Join 语义在 Hash Join 里的底层差异**：其实只需在 Build 槽位里加一个 `1-bit matched` 标记，配合 Probe 端的输出开关，一套框架就能通吃全部变体：

| SQL 语义变体 | Build 端额外动作 | Probe 端命中后的行为 | Probe 结束后的收尾扫描 |
| --- | --- | --- | --- |
| **`INNER JOIN`** | 无需 `matched` 标记 | 吐出该键对应的全部 Build 匹配行 | 无 |
| **`LEFT OUTER JOIN`**（Probe 为左表） | 无需 `matched` 标记 | 命中则吐出全部匹配行；未命中补 `NULL` 输出 | 无 |
| **`RIGHT / FULL OUTER JOIN`** | 每条 Build 行置 `matched = false` | 命中时置 `matched = true` 并输出（`FULL` 未命中也补 `NULL`） | 扫描哈希表，输出所有 `matched == false` 的 Build 行并补 `NULL` |
| **`LEFT SEMI JOIN`**（`IN / EXISTS`） | Build 端可提前按连接键去重 | 命中**第 1 条**即刻输出 Probe 行并**短路跳过**剩余同键链，杜绝笛卡尔膨胀 | 无 |
| **`LEFT ANTI JOIN`**（`NOT EXISTS / NOT IN`） | 若为 `NOT IN`，额外记录 Build 端是否含 `NULL` | 命中则直接丢弃该 Probe 行；仅**零命中**时才输出（`NOT IN` 遇 Build 含 `NULL` 直接返回空集） | 无 |

> **为什么优化器拼命把 `EXISTS` / `IN` 子查询改写成 Hash Semi Join？**
> 只要 Probe 行在哈希表里撞上第一个同键记录，引擎立刻**短路退出（Short-Circuit）**，不管 Build 端挂了 10 条还是 10 万条重复记录，既省掉遍历开销，又天然满足去重语义。

### 5.1.3 不就是一个哈希表吗，为什么 500 MB 的 Hash Join 会把 CPU 拖成慢动作？

基础的 Build → Probe 看起来就这么两步，复杂度也是漂亮的线性 $O(|R| + |S|)$。可真到线上，只要 Build 端稍微大一点——比如 1,000 万行、每行连键带 Payload 占 50 字节，整张哈希表刚好 **500 MB**——CPU 瞬间就会像踩了泥潭一样慢下来。

原因打个比方就秒懂：**CPU 的 L3 缓存（32～64 MB）就像你手边那张能放几十本书的办公桌，而 500 MB 的哈希表是一座整整五层楼的巨型图书馆**。大表 1 亿行数据涌进来随机探测，相当于每查一条记录，CPU 都得从座位上站起来、跨楼层满图书馆乱跑去翻书！

| 存储层级 | 典型容量 | 单次访问延迟 | 面对 500 MB 哈希表的真实瓶颈 |
| --- | --- | --- | --- |
| **L1 / L2 Cache** | 32–48 KB / 512 KB–1 MB（每核） | ~1–4 ns | 极快，仅装得下局部热区 |
| **L3 Cache（LLC）** | 32–64 MB（多核共享） | ~12–20 ns | 远小于 500 MB，装不下整表 |
| **L2 dTLB（4 KB 页）** | 1,536–2,048 条目 | 命中 ~1 ns / 未命中 15–50 周期 | 仅覆盖 **6–8 MB** 虚拟地址空间 |
| **主存 DRAM** | 数百 GB | ~80–100 ns | 随机访存成为核心停顿源 |

这直接引爆了双重硬件雪崩：
- **LLC Cache Miss**：500 MB 哈希表连 $10\%$ 都塞不进 L3 缓存，超过 $90\%$ 的探测穿透到主存 DRAM，每次白白发呆 ~90 ns；
- **TLB Miss**：若没开 2 MB 大页（HugePages），4 KB 页表下 500 MB 跨了足足 **128,000 个内存页**，远超 2,048 项的 L2 dTLB 覆盖范围，几乎每次查表还得额外走一遍页表翻译（Page Table Walk）。

### 5.1.4 两大破局流派：先分小书架（Radix） vs 提前派人取书（批量预取）

为了救活这个 500 MB 哈希表，学术界和工业界走出了两条风格迥异的路线：

**路线一：基数分区（Radix Partitioning）——先把书分进小书架，再逐架核对**  
Balkesen 等人（VLDB 2013）的想法很直观：既然整座图书馆放不上办公桌，那就**先把 Build 和 Probe 两堆数据按哈希值的特定比特位切碎成几千个小分区**，保证每一小份都能完整放上桌子（L2 缓存），再逐个分区飞速匹配！

拿 500 MB Build 表算笔账：切出 11-bit 共 $2^{11} = 2{,}048$ 个小分区，每份平均只有：
$$\frac{500\text{ MB}}{2{,}048} \approx 250\text{ KB}$$
250 KB 刚好严丝合缝塞进单核 **L2 Cache（512 KB–1 MB）**，只占约 64 个 4 KB 页，TLB 100% 命中！不过如果一趟直接往 2,048 个输出区乱写，写指针自己就会把 TLB 打爆，所以通常拆成 **两趟位切片**（第 1 趟按低 6 位分 64 组，第 2 趟按次 5 位各分 32 组，$64 \times 32 = 2{,}048$），再配合 **SWWC（软件写合并缓冲区）** 攒满整条 64 字节缓存行再刷回内存：

```text
原始 500 MB Build 表（跨 ~128,000 个 4 KB 内存页）
   │
   ├─ Pass 1（按 hash[5:0] 切 64 组，SWWC 凑满 64B 写回，仅占 64 个 TLB 项）
   │    └── 每组 ≈ 7.8 MB（装入 L3 Cache）
   │
   └─ Pass 2（每组再按 hash[10:6] 切 32 子组，共 2,048 个子分区）
        └── 每子分区 ≈ 250 KB（完整装入单核 L2 Cache，TLB 100% 命中）
```

**多核并行切分怎么做到完全不加锁？** 秘密藏在经典的 **Histogram → Prefix Sum → Lock-Free Scatter** 三步流水线里：

![多核无锁基数分区（Radix Partitioning）三步执行流水线](../assets/diagrams/radix-partitioning-pipeline.svg)

1. **Pass 1a（局部直方图计数）**：每个线程只扫自己的输入块，在各自私有数组里统计每个桶各有多少行——全程读写本地 L1 Cache，**零锁、零缓存行乒乓**；
2. **全局前缀和（Prefix Sum）**：把所有线程的直方图纵向累加，精准算出“总输出数组里，每个桶从哪开始，以及每个线程专属哪一段连续子区间”（比如上图中桶 `01` 占 `[2..4]`，提前划定 `T0` 写 `[2..3]`、`T1` 写 `[4]`）；
3. **Pass 1b（零锁散射写回 + SWWC）**：各线程再扫一遍输入，直接把每条记录写进属于自己的专属槽位，彼此地址区间完全不重叠，无需任何锁或原子操作；写回前先放进 L1 Cache 里每桶 64 字节的 **SWWC（软件写合并缓冲区）**，凑满整条缓存行再用非临时存储指令（如 `_mm256_stream_si256`）整行直写主存，既省带宽又不污染缓存。

切完后，单次探测延迟从 ~90 ns 暴降到 **~4–8 ns**。值得一提的是，现代向量化引擎在实现 `ORDER BY` 时，也常把这套 **Histogram → Prefix Sum → Scatter** 机械按字节高位/低位反复套用，这就是能突破比较排序 $O(N \log N)$ 下界、在定长整数/浮点列上跑出 $O(N)$ 线性速度的 **基数排序（Radix Sort）**。

> 数据库世界里处处都叫“分区”（表级 `PARTITION BY`、集群 Sharding / Hash Bucket、执行期 Shuffle、以及这里的单机 Radix / Spill 分区），它们在架构上属于完全不同的四个层次，可对照 [第 2 部分第 2 章：数据库里的四层“分区”全景对比](../02-分布式系统与控制面/02-分布式数据库架构设计（分片、复制与一致性）.md) 一次理清。

**路线二：非分区共享哈希表 + 批量软件预取——书架不动，一次派 16 个跑腿提前取书**  
可翻开 DuckDB、HyPer、StarRocks 的源码你会惊讶地发现：内存够用时，它们默认竟然都选了**不分区**！理由极其务实：
1. **省下大表的二次搬运**：Radix 分区得把庞大的 Probe 表整张读出、切片写回 DRAM（两趟就是多出 2 次全表读写），在内存带宽紧张时反而赔本；
2. **靠批量预取把 90 ns 叠成 10 ns**：现代 CPU 单核支持 **MLP（内存级并行）**，能同时在路上挂起 10～16 个 DRAM 请求。向量化引擎一次拿 1,024～2,048 个 Probe Key，先用 SIMD 批量算好全部哈希值，循环处理第 `i` 行时，顺手发一条 `__builtin_prefetch` 提前把未来第 `i + 16` 行的哈希桶拉进 L1 缓存——等轮到第 `i + 16` 行时，数据已经乖乖躺在桌上了，均摊延迟直接从 90 ns 压到 **~10 ns**；
3. **天然抗倾斜**：遇到占 30% 行数的超级大客户，Radix 分区会被单个热点分区撑爆；共享哈希表配合上一章的 Morsel-Driven 动态切分 Probe 块，轻松化解倾斜。

<details>
<summary>点击展开：非分区哈希表批量软件预取 + 16-bit Salt 探测 C++ 代码（进阶参考）</summary>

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

</details>

| 对比维度 | Radix Partitioned Hash Join | No-Partitioning Hash Join |
| --- | --- | --- |
| **内存访问局部性** | 极佳（单分区压入 L2/L3 Cache） | 依赖批量预取（MLP）与大页隐藏 DRAM 延迟 |
| **额外内存带宽开销** | 高（Build + Probe 需多趟重排写回 DRAM） | 低（Probe 端单遍流式扫过，不落中间分区） |
| **数据倾斜容忍度** | 较弱（热点 Key 会撑爆单个分区） | 强（Probe 端按 Morsel 动态均匀调度） |
| **工程复杂度** | 高（需调优 Pass 数、SWWC 缓冲与并发分区合并） | 适中（与向量化批处理及溢写逻辑更易融合） |
| **典型系统与实践** | 学术原型、NUMA 极致调优引擎 | DuckDB、HyPer、StarRocks、Apache Doris |

> **工程上的“成年人全都要”**：DuckDB 与 StarRocks 在内存够用时走非分区快车道；一旦 Build 端超出内存预算需要落盘（Spill-to-Disk），立刻切换成按高比特位切分的外存基数分区（Grace Hash Join），逐分区读回内存优雅收官。

### 5.1.5 哈希表内部暗招：为什么“看一眼书脊颜色”就能排掉 99.998% 的错书？

除了分区与预取，哈希表本身的内存布局也藏着三个立竿见影的微架构技巧：

1. **线性探测干掉链表追逐**：经典拉链法（Pointer Chaining）把冲突节点散落在堆内存里，沿链表跳一步就可能吃一次 Cache Miss；改用扁平数组的**线性探测（Open Addressing）**后，只要负载因子控制在 $\alpha \le 0.5$，平均仅探测 ~1.5 次，绝大多数比对都落在**同一条 64 字节缓存行**内。
2. **16-bit Salt 指纹预过滤（看书脊颜色免翻书）**：在 x86-64 与 ARM64 上，虚拟地址其实只用掉 64 位指针的低 **48 位**，高 **16 位** 默认闲着。HyPer 与 DuckDB 直接把哈希值的高 16 位作为 **Salt（指纹标签）** 塞进这 16 位空位里：

```text
64-bit Hash Table Pointer Slot (8 Bytes):
+---------------------------+---------------------------------------------------+
|  16-bit Salt (Hash[63:48])|      48-bit Pointer to Tuple Payload Arena        |
+---------------------------+---------------------------------------------------+
```

   探测槽位时先用一条位运算瞄一眼高 16 位 Salt——就像找书前先扫一眼书脊颜色，颜色不对直接走人，**压根不用顺着指针去 Payload 区翻完整字符串或复合键**！16 位指纹误判率只有 $2^{-16} \approx 0.0015\%$，直接拦掉 **99.998% 以上**因哈希冲突触发的无效随机回表（处理 1:N 重复键时也可在头指针里塞入 16-bit Bloom 掩码同理削减链表跳转）。
3. **两阶段无锁并行建表**：为了避免 32 个核同时对共享表做 CAS 引发缓存行乒乓，Build 阶段先由各线程无锁把行顺序写进私有 **Row Layout Arena** 并预算出 64-bit 哈希值；全部扫完精准得知总行数 $N_{\text{build}}$ 后，一次性分配 $2^{\lceil \log_2(2 \cdot N_{\text{build}}) \rceil}$ 大小的扁平目录（**彻底消灭中途 Rehash**），再多线程并行散列填入。

下面这张微架构图把 Hash Join 的 **16-bit Salt 指针布局** 与 `5.3.2` 节即将展开的 **向量化聚合单 Cache Line 打包** 放在一起对照，方便一眼看懂现代引擎如何抠干每一字节缓存：

![内存微架构绝招：16-bit Salt 指纹预过滤与聚合状态单缓存行打包](../assets/diagrams/hash-salt-and-agg-cacheline.svg)

### 5.1.6 内存装不下 Build 表怎么办？Grace Hash Join 外存分区

前面讨论的硬件调优都有一个前提：**500 MB 的 Build 哈希表塞得进机器内存**。可如果单条查询的内存预算只有 **4 GB**，Build 表却高达 **32 GB**，硬塞内存只会当场 OOM 崩溃。

经典的破局算法叫 **Grace Hash Join（外存双表分区哈希连接）**——它的直觉非常朴素：**既然整张大表放不进内存，就把 Build 表 $R$ 和 Probe 表 $S$ 用同一把尺子切成 256 对小文件，保证相同的键一定落进同号文件里，最后每次只把 1 对小文件请进内存配对！**

```mermaid
flowchart LR
    R["Build 表 R (32 GB)"] --> H1["Pass 1: 按 h1(key) mod 256 对称分桶"]
    S["Probe 表 S (200 GB)"] --> H1
    H1 --> D1["NVMe 临时分区: R_0..R_255 与 S_0..S_255 (LZ4 压缩)"]
    D1 --> P2["Pass 2: 逐对加载 (R_i, S_i)"]
    P2 --> H2["对 R_i 用独立哈希 h2(key) 建内存表 (均仅 128 MB)"]
    H2 --> Out["流式扫 S_i 完成探测输出并立刻释放内存"]
```

跟着一笔真实算账看清它的三个工程精髓：
1. **Pass 1：两表按 $h_1$ 对称切分，顺序写盘不卡顿**：流式扫过 $R$（32 GB）和 $S$（200 GB），统一按第一颗哈希函数 $h_1(k) \bmod 256$ 分到 256 个桶中。每个桶只需 1 块 256 KB 的写缓冲（256 桶合计仅占 **64 MB** 内存），攒满后经 LZ4 压缩顺序刷盘，全程把随机 IO 变成高速顺序写。
2. **Pass 2：换用独立哈希函数 $h_2$，每次只扛 1/256 的内存**：分桶结束后，依次处理第 $i = 0 \dots 255$ 号分区——先把 $R_i$ 读进内存（平均仅 $\frac{32\text{ GB}}{256} = 128\text{ MB}$，远低于 4 GB 上限），用**另一颗独立哈希函数 $h_2(k)$** 建表（**绝不能复用 $h_1$**，因为同一桶内所有键的 $h_1$ 低位完全相同，复用会导致哈希冲突雪崩！），再流式扫过 $S_i$ 探测输出，算完即删临时文件并释放内存。
3. **Hybrid 优化与热点倾斜兜底**：现代引擎（DuckDB、PostgreSQL、StarRocks）采用 **Hybrid Hash Join**——如果内存装得下前几个分区，Pass 1 就直接把它们留在内存里当场匹配完，省掉无谓的落盘和回读；万一某个热点分区 $R_k$ 独自超过 4 GB，就换颗新种子 $h_3$ 递归切碎该桶，若全桶都是同一个超级热点键实在切不动，则退化为块嵌套循环安全兜底。

### 5.1.7 OLTP 与 OLAP 的 Join 分水岭：为什么 OLTP 偏爱索引，OLAP 绕不开哈希？

把单机 Join 的原理、硬件调优与外存溢写串起来看，就能一眼看穿 **OLTP 与 OLAP 在关联算子上的根本分野**：

- **OLTP 几乎把命押在 Index NLJ 上**：典型交易关联是“查某 1 个用户最近 20 笔订单及其商品名称”——外表过滤后往往只有**几行到几十行**，内表主键/外键建有现成的 B+Tree 索引。走 **Index NLJ** 只需几十次 $O(\log N)$ 点查、**零 Build 建表启动延迟（首行毫秒级吐出）**、几乎不耗额外内存，几千并发互不干扰；相反，如果拿 Hash Join 去把千万行商品表扫一遍建哈希表，主库瞬间就会被内存和 CPU 拖垮。
- **OLAP 几乎把命押在 Hash Join 上**：分析查询动辄“10 亿行订单关联 500 万行用户做维度汇总”，外表不再是 20 行而是 **10 亿行**，列存也不可能为每个外键维护行级 B+Tree。强走 Index NLJ 会引爆 10 亿次随机访存灾难；而 **Hash Join** 只需对两表各顺序扫一遍（均摊 $O(\lvert R \rvert + \lvert S \rvert)$），且天然契合 SIMD 批量哈希、软件预取、Runtime Filter 与多核无锁并行。

| 对比维度 | OLTP 中的 Join（MySQL InnoDB / PostgreSQL 等） | OLAP 中的 Join（ClickHouse / Doris / StarRocks / DuckDB） |
| --- | --- | --- |
| **典型参与规模** | 极小驱动表（几行～数千行）关联有索引大表 | 百万～千亿行事实表关联万～亿行维表/大表 |
| **索引前提** | 强依赖主键与二级 B+Tree 索引 | 列存通常**无行级外键索引**，默认面向无序全量扫描 |
| **首选物理算子** | **Index Nested Loop Join**（小范围无索引时辅以小内存 Hash Join / SMJ） | **向量化 Hash Join + Runtime Filter**（内存超限时自动切换 Grace Hash Join；已有序时可选 SMJ） |
| **延迟与并发特征** | 追求**首行极速返回（无阻塞）**与万级高并发隔离，严控单连接内存 | 追求**全量高吞吐**，接受 Build 阶段作为 Pipeline Breaker 独占多核与大内存 |
| **高频翻车点** | 漏建外键索引或隐式类型转换导致索引失效，退化成 $O(\lvert R \rvert \cdot \lvert S \rvert)$ 灾难 | **Build/Probe 选反**建大表 OOM、严重热点 Key 倾斜、非等值关联无法走哈希 |

> **使用 Hash Join 的四条生产防翻车铁律**：
> 1. **小表永远放 Build 端**：基数估计一旦严重失真把事实表错选成 Build 端，内存瞬间打爆（需结合第 7 章的直方图统计与 AQE 运行时 Build/Probe 翻转保命）。
> 2. **等值条件先行**：纯非等值关联（如时间区间 `a.ts BETWEEN b.start AND b.end`）无法直接走 Hash Join；若业务允许，尽量补充等值分桶键（如按天 `a.day = b.day`）先用 Hash Join 收窄候选集再做范围过滤。
> 3. **警惕空值与默认热点键**：如果 30% 订单都挂在 `user_id = 0`（未登录游客）上，同键链或单分区会被瞬间撑爆，生产上应在关联前提前过滤无效默认值或交由引擎做热点拆分（Skew Join）。
> 4. **分布式大表高频关联要从架构瘦身**：单机 Hash Join 再极致也扛不住跨机百 GB Shuffle——到了分布式 OLAP 生产层，还需结合下方 **5.4.2 节**的宽表打平、Colocate 分桶与字典加速从源头削减跨机关联。

---

## 5.2 10 亿行表关联 5 万行表，凭什么把 95% 无效数据挡在扫描门外？Runtime Filter

聊完 Hash Join 内部，再抬头看一个星型模型（Star Schema）里天天上演的“冤大头场景”：

```sql
SELECT o.region, SUM(o.amount)
FROM orders o              -- 事实表：10 亿行
JOIN vip_users u           -- 维表：过滤后仅 5 万行
  ON o.user_id = u.user_id
WHERE u.tier = 'DIAMOND';
```

静态优化器只能在编译期把 `tier = 'DIAMOND'` 下推给维表，对 `orders` 表束手无策。如果傻傻地把 10 亿行订单全从磁盘解压出来、跨网络 Shuffle 到各节点，最后进到 Hash Probe 才发现 **95%+ 压根不是钻石会员**，岂不是把磁盘、CPU 和网卡全白烧了一遍？

现代 MPP 引擎（StarRocks、Apache Doris、Impala、Trino、DuckDB）的绝招叫 **Runtime Filter（运行时动态过滤器）**：既然 Hash Join 总是先扫完那 5 万行小维表建哈希表，Build 端干脆**顺手织一张极轻的“过滤网”反手甩给事实表的 Scan 算子**，让看门大爷在扫盘第一现场就把 95% 的无效订单直接拦在门外！

这张“过滤网”通常是一对黄金搭档：
- **MinMax Filter**：只有 16 字节（`[min_key, max_key]`），直接喂给列存的 **ZoneMap / RowGroup 统计信息**，连文件块都不用解压就整块跳过。
- **Blocked Bloom Filter**：装下 5 万个钻石会员 ID、控制假阳性率 $p \approx 1\%$，每个键只需约 9.6 bit，整张网的大小仅仅是：
  $$50{,}000 \times 9.6\text{ bits} \approx 60\text{ KB}$$
  区区 **60–64 KB**，一眨眼就能广播到全集群，还能舒舒服服整张躺进每个核的 **L2 Cache** 里！而且工程上用的是 **Blocked Bloom Filter**（Putze et al., 2007）：把 $k$ 个探测位硬锁在**同一条 256-bit（32 B）或 512-bit（64 B）缓存行块内**，一条 AVX2/AVX-512 指令、1 次缓存行访问就能判定整批数据，再配合列存延迟物化（Late Materialization），先只扫 `user_id` 一列过滤，剩下 95% 淘汰行的 `region` 和 `amount` 列连读都不用读！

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

算一笔 10 亿行 `orders` 表（每行 120 B，原始 ~120 GB，压缩后 ~30 GB，查询仅需 `user_id`、`region`、`amount` 3 列）的端到端省流账：

| 执行阶段 | 无 Runtime Filter | 启用 MinMax + 64 KB Blocked Bloom Filter | 资源削减幅度 |
| --- | --- | --- | --- |
| **列存 Scan 与解压** | 全量读取并解压 3 列（~10 亿行） | 仅先扫描 `user_id` 列做过滤，`region / amount` 延迟物化仅读 5% 行 | 约 **70%–85%** 磁盘与解压开销 |
| **Exchange Shuffle 网络传输** | 传输 10 亿行三列数据（~24 GB） | 仅传输命中的 5,000 万行（~1.2 GB） | 约 **95%** 网络流量 |
| **HashJoin Probe 探测** | 10 亿次主存哈希探测 | 5,000 万次哈希探测 | 约 **95%** Probe CPU 周期 |

> **三个生产防翻车保险丝（StarRocks / Doris 实践）**：
> 1. **Local vs Global 路由**：Broadcast Join 下维表就在本机，直接生成 **Local Runtime Filter**（零 RPC）；Hash Shuffle Join 下各节点先算局部网，由合并节点按位 `OR` 汇成 **Global Runtime Filter** 再下发。
> 2. **超时不死等**：事实表 Scan 最多等一小会儿（如 `runtime_filter_wait_time_ms = 1000`）；Build 端太慢就先开工，过滤网后脚到了再热加载生效。
> 3. **高基数熔断**：若 Build 端实际爆出上千万不同 Key、假阳性率飙过 $50\%$，引擎果断放弃构造，绝不帮倒忙。

---

## 5.3 聚合算子（Aggregation）是怎么实现的？从基础状态机到高基数溢写

离开 Join，我们迎面撞上分析查询里的第二大核心算子——**聚合（`GROUP BY`）**。在谈高基数优化和落盘溢写之前，必须先把地基打牢：**数据库到底是怎么把几亿行原始数据“折叠”成每个分组的 `COUNT`、`SUM`、`AVG` 的？**

### 5.3.1 两条基本实现路线：排序聚合（Sort）vs 哈希聚合（Hash）

给一堆无序订单按 `user_tier` 分组统计，数据库底层只有两条基本路线：

1. **排序聚合（Sort-Based / Stream Aggregation）**：
   - 思路非常朴素：**先把数据按分组键 `user_tier` 排好序**，相同的键自然就挨在了一起。
   - 随后只需从头到尾扫一遍，内存里永远只维护**当前这 1 组**的状态；一旦发现下一行的 `user_tier` 变了，立刻把上一组的结果吐给下游，清空状态开始算下一组！
   - **最大亮点**：如果输入本身已经按 `GROUP BY` 键有序（例如刚好走完主键/B+Tree 索引，或 ClickHouse 开启 `optimize_aggregation_in_order`），排序聚合只需 **$O(1)$ 常量内存**且能流式输出，完全不用等全表扫完。但如果输入无序，就得先付出 $O(N \log N)$ 的外排代价。
2. **哈希聚合（Hash-Based Aggregation）——现代 OLAP 的绝对主力**：
   - 不排序，直接开一张哈希表：**键（Key）是分组列的值（如 `VIP`、`STD`），值（Value）是该分组对应的聚合状态槽（Payload State）**。
   - 扫到每一行只需 $O(1)$ 算一次哈希找到对应槽位，就地累加；全表扫完后遍历整张哈希表输出所有分组（因此 Hash Agg 是一个典型的 **Pipeline Breaker**，必须吃完全部输入才能输出结果）。

| 对比维度 | 排序聚合（Sort-Based Agg） | 哈希聚合（Hash-Based Agg） |
| --- | --- | --- |
| **输入无序时的时间复杂度** | $O(N \log N)$（需先排序） | **$O(N)$**（均摊单遍扫描） |
| **输入已按分组键有序时** | **极优**：$O(N)$ 流式执行、**$O(1)$ 内存** | 仍需建哈希表（浪费已有有序性） |
| **内存占用特征** | 顺序流式极省内存（或外排归并可控） | 与**不同分组数（NDV）**成正比 |
| **输出是否有序** | 天然按 `GROUP BY` 键有序（顺便满足后续 `ORDER BY`） | 无序 |
| **典型适用场景** | 已有排序键/索引覆盖、`ORDER BY` 与 `GROUP BY` 同键 | 绝大多数无序分析表 `GROUP BY` 查询 |

### 5.3.2 聚合算子的心脏：四阶段状态机与向量化批量更新

不管走排序还是哈希，真正负责算数的并不是算子外壳，而是每个聚合函数实现的**四阶段状态机接口**——看懂它，你就能瞬间理解为什么 `AVG` 不能直接“对平均数再求平均”，也能看懂为什么分布式两阶段聚合与 ClickHouse 的 `avgState / avgMerge` 能无缝工作：

| 聚合函数 | 槽位中实际保存的中间状态（State） | `init()` 初始化 | `update(state, val)` 单行吸收 | `merge(s1, s2)` 跨线程/节点合并 | `finalize(state)` 输出终值 |
| --- | --- | --- | --- | --- | --- |
| `COUNT(x)` | `int64 cnt` | `cnt = 0` | `if (x != NULL) cnt++` | `s1.cnt += s2.cnt` | 返回 `cnt` |
| `SUM(x)` | `int64 sum` | `sum = 0` | `sum += x` | `s1.sum += s2.sum` | 返回 `sum` |
| **`AVG(x)`** | **`{ double sum; int64 cnt; }`** | `sum=0, cnt=0` | `sum += x; cnt++` | **`s1.sum+=s2.sum; s1.cnt+=s2.cnt`** | **返回 `sum / cnt`** |
| `MAX(x)` | `T max_val` | $-\infty$ | `max_val = max(max_val, x)` | `max(s1, s2)` | 返回 `max_val` |
| `COUNT(DISTINCT x)` | 精确 HashSet 或 12 KB **HyperLogLog** | 空集合 / 全 0 桶 | 插入集合 / 更新桶号 | 集合求并 / **逐桶取 `max`** | 集合大小 / HLL 估值 |

用一条具体查询和 4 行数据，把单机**向量化哈希聚合**的真实执行步骤手把手走一遍：

```sql
SELECT user_tier, COUNT(*) AS cnt, AVG(amount) AS avg_amt
FROM orders
GROUP BY user_tier;
```

假设当前这一批 `DataChunk` 来了 4 行：`(VIP, 100)`、`(STD, 50)`、`(VIP, 200)`、`(VIP, 300)`。现代向量化引擎（DuckDB、Velox、ClickHouse）绝不是逐行查 2 次哈希表，而是按**“批量定位指针 + 连续状态槽更新”**三步走完：

```text
第 1 步（批量算哈希并定位状态槽指针，整批只查 1 次哈希表！）：
  - 一次性算出 4 行的 hash(user_tier)，探测开放寻址哈希表：
    * row 0 ("VIP")：未找到 → 新分配状态槽 S0，调用 init() 置零 {cnt=0, sum=0, avg_cnt=0}
    * row 1 ("STD")：未找到 → 新分配状态槽 S1，调用 init() 置零 {cnt=0, sum=0, avg_cnt=0}
    * row 2 ("VIP")：命中！直接复用指针 S0
    * row 3 ("VIP")：命中！直接复用指针 S0
  - 产出本批指针数组：state_ptrs = [ S0, S1, S0, S0 ]

第 2 步（按聚合函数逐列紧密循环更新状态，同一组的多状态紧挨在同一条 Cache Line 里）：
  - 更新 COUNT(*) 状态偏移 +0 B：依次对 state_ptrs[0..3] 的 cnt++  → S0.cnt=3, S1.cnt=1
  - 更新 AVG(amount) 状态偏移 +8 B：依次把 amount[0..3] 累加进 sum/avg_cnt
                                   → S0={sum:600, avg_cnt:3}, S1={sum:50, avg_cnt:1}

第 3 步（全部输入扫完后，调用 finalize() 吐出最终列）：
  - S0 ("VIP") → cnt = 3, avg_amt = 600 / 3 = 200.0
  - S1 ("STD") → cnt = 1, avg_amt =  50 / 1 =  50.0
```

> **为什么把 `COUNT(*)` 和 `AVG(amount)` 的状态打包放进同一个行式状态槽（Payload Row）里？**
> 看似在列式引擎里又“倒退回行存”，实则是绝妙的缓存设计：一次哈希探测拿到 `S0` 指针后，同一个分组的 3～5 个聚合状态字段全落在**同一条 64 字节 Cache Line** 中，更新所有聚合函数只需一次指针定位，免去了为每个聚合函数各建一张哈希表的成倍开销。

单机低基数下，上面这三步跑得飞快；但一旦进入**分布式集群**或撞上**分组基数（NDV）的极端贫富差距**（上一条 SQL 是 `GROUP BY gender` 总共 2 组，下一条就是 `GROUP BY user_id, session_id` 几亿组），单张普通哈希表就会瞬间崩溃——这就引出了现代引擎必配的三重工程护城河。

### 5.3.3 分布式两阶段聚合与“不划算就直通”

有了上面的 `merge(s1, s2)` 接口，分布式 `GROUP BY` 就能顺理成章地拆成**两阶段聚合**：先在各节点本地做 **Local Partial Agg**，把本地相同的键全部压成中间状态（例如 `AVG` 传的是 `{sum, cnt}` 结构体而不是平均数！），低基数下能把跨网流量砍掉 100～10,000 倍；再按 `hash(k)` 做 **Hash Shuffle**，由下游执行 **Global Final Agg**（调用 `merge()` 合并状态 + `finalize()` 算出终值）。

**但遇到 `GROUP BY order_uuid` 这种几乎行行唯一的键，本地预聚合反而成了累赘**——压根压缩不了几行，还白烧内存建巨表。因此 StarRocks、Doris 做了**自适应流式预聚合（Streaming Pre-Aggregation）**：实时抽样本地压缩率，一旦发现“输入行数 / 分组数”跌破阈值（如 `< 1.5`），立刻收手停插新 Key，把后续数据块直接直通（Pass-Through）发往 Shuffle。

### 5.3.4 高基数利器：Two-Level Hash Table（一石三鸟）

单机扛几百万到几千万分组时，ClickHouse 和 DuckDB 都偏爱 **两级哈希表（Two-Level Hash Table）**：
- 起步时每个线程只用极轻的**单级哈希表**，低基数查询零额外开销；
- 一旦本地分组数冲破阈值（如 65,536 或 131,072 组），立刻自动升级成 **256 个独立小哈希表（Bucket 0–255）**，按哈希值高 8 位分桶落座。

这一变身堪称一石三鸟：**（1）扩容不抽风**——Rehash 缩到单桶粒度，不再出现整张数 GB 大表突然翻倍扩容的内存尖刺；**（2）收尾零锁并发**——线程 0 专合全机所有线程的 Bucket 0，线程 1 专合 Bucket 1，256 桶互不打架；**（3）现成的落盘边界**——万一内存告急，256 个小桶直接就能当外存分区写盘，连重哈希都省了！

| 聚合形态 | 典型分组基数（NDV） | 推荐执行策略 | 核心收益 |
| --- | --- | --- | --- |
| **极低基数** | $1 \sim 10^3$ | 固定数组 / 单级开放寻址哈希表 + 本地预聚合 | 状态常驻 L1/L2 Cache，Shuffle 压缩比 $>1000\times$ |
| **中高基数** | $10^5 \sim 10^7$ | Two-Level Hash Table（256 桶）+ 无锁按桶合并 | 避免巨型整表 Rehash 峰值，多核并行合并零锁冲突 |
| **超高基数 / 内存受限** | $>10^7$ 或超 `query_mem_limit` | 自适应流式直通 + 按哈希分区 Spill-to-Disk | 避免无效本地预聚合，彻底杜绝单条大查询触发 OOM |

### 5.3.5 内存真不够了怎么办？Graceful Spill-to-Disk 优雅溢写

如果聚合状态实在太大、即将撞破 `query_mem_limit`，早期内存数据库只能两手一摊直接 OOM 报错。现代 DuckDB、StarRocks、Doris、ClickHouse 全部配上了**外存分区溢写（Spill-to-Disk）**，像“桌子堆不下就把归类好的文件夹先装箱放进储藏室，最后每次只抱一箱上桌整理”：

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

算一笔具体账：一台 64 GB 节点给单条高基数 `GROUP BY` 划了 **4 GB 预算**，结果中间状态飙到 **32 GB**（超预算 **8 倍**）：
1. **分桶顺序刷盘（Pass 1）**：内存逼近 **3.2 GB（80% 水位线）** 时，把 256 桶里的热桶列式 LZ4 压缩（32 GB 压完通常只占 10–14 GB 磁盘）顺序刷进 NVMe 并释放内存；每桶只留 1 块 256 KB 写缓冲，256 桶总共才占 **64 MB**，全程高速顺序写。
2. **每次只抱一箱上桌（Pass 2）**：输入全扫完后，每次只加载 **1 个分区**（平均仅 $\frac{32\text{ GB}}{256} = 128\text{ MB}$，远低于 4 GB 预算）回内存合并吐出（Grace Hash Join 则是成对加载同号 Build/Probe 分区），算完立刻释放删文件。
3. **极端倾斜递归兜底**：哪怕倒霉撞上某个热点桶独自超过 4 GB，Pass 2 前也能换颗哈希种子把它二次切碎落盘，把内存牢牢锁死在天花板之下。

### 5.3.6 为什么哈希聚合是 OLAP 的命脉？OLTP 与 OLAP 的聚合分水岭及选型指南

学完哈希聚合的四阶段状态机、两阶段分布式压缩、两级哈希表与优雅溢写，你可能还会有一个更本质的疑问：**既然排序聚合只需要 $O(1)$ 内存，为什么现代 OLAP 引擎几乎把“命”都押在了哈希聚合上？而反过来，在 MySQL / PostgreSQL 这类 OLTP 数据库里，为什么又处处警惕大哈希聚合？**

先把答案摊开来看：**哈希聚合完美踩中了 OLAP “海量无序输入、极高降维比、多核/多机并行”的全部命门；而它的代价（阻塞管道、消耗大块私有内存）恰恰撞在了 OLTP “毫秒低延迟、万级高并发”的红线上。**

**为什么哈希聚合对 OLAP 如此致命重要？** 核心有四笔硬账：
1. **扛住任意维度的“即席无序分组”**：业务分析里常见几十个维度自由组合（今天按 `city, channel`，明天按 `os, app_version, hour`），宽表不可能为每一种组合预先建好 B+Tree 索引。对 10 亿行无序数据，排序聚合要先花 $O(N \log N)$ 做外排（约 30 倍比较与大量随机数据搬运），而哈希聚合只需**单遍 $O(N)$ 扫过**即可就地折叠。
2. **内存占用只跟分组数（NDV）挂钩，不跟输入行数挂钩**：绝大多数 OLAP 报表都是典型的**“亿行进、百行出”**——扫描 10 亿行订单按 200 个城市汇总，整张哈希表加上状态槽总共只有**十几 KB**，可以舒舒服服锁死在 **CPU L1 Cache** 中，使吞吐直接贴近主存顺序读带宽上限。
3. **天然契合多核无锁并行与分布式极速瘦身**：每个核、每台机器都能各自扫分片做 `Local HashAgg`（全程零锁冲突），在跨网络 Shuffle 之前先把 10 亿行原地压成几百个中间状态，把最昂贵的跨机网络流量压缩 **100～100,000 倍**。
4. **与列存、向量化和字典编码构成“连招”**：列存先靠列裁剪只读参与分组和聚合的 2～3 列；如果分组列采用字典编码（例如把 200 个城市字符串编码成整数 `0..199`），哈希聚合甚至可以彻底退化成**零哈希、零冲突的直接数组寻址（Direct-Mapped Array：`states[dict_code] += amount`）**，连算哈希的 CPU 周期都一并省掉。

**反过来看，OLTP 为什么通常“敬而远之”大哈希聚合？**
OLTP 主库的头等大事是**高并发下的毫秒级稳定延迟**（如几千并发同时下单、扣款、查订单）。而大哈希聚合有两个天然让 OLTP 难受的特性：一是它是 **Pipeline Breaker**（必须把输入全吃光才能吐出第一行），二是每个连接都要独占一块哈希表内存。如果 500 个业务连接同时在 OLTP 主库上跑大范围 `GROUP BY` 建 20 MB 哈希表，瞬间就会吃掉 10 GB 内存并打满 CPU，把核心交易拖入雪崩。因此 OLTP 面对统计需求时，首选从来不是“硬扫硬哈希”，而是**走二级/覆盖 B+Tree 索引小范围扫描 + 极轻的流式排序聚合（Stream Agg）**，或者在**写入事务里顺手维护计数列/汇总表**（把读时聚合的代价平摊到写时）。

把两套体系的聚合逻辑放在同一张表里对照，界限一目了然：

| 对比维度 | OLTP 中的聚合（MySQL InnoDB / PostgreSQL 等） | OLAP 中的聚合（ClickHouse / Doris / StarRocks / DuckDB） |
| --- | --- | --- |
| **典型输入规模** | 几行到数万行（通常带高选择率点查/窄范围 `WHERE`） | 百万行到千亿行（大范围甚至全表列式扫描） |
| **分组键有序性与索引** | 高度依赖 B+Tree 复合索引 / 覆盖索引提前保证有序 | 分析维度任意组合，**默认无序、无二级索引** |
| **首选物理算子** | **索引顺序扫描 + 流式排序聚合**（或直接查预维护汇总列）；小结果集才走内存临时哈希表 | **向量化哈希聚合**（低基数退化为字典直址数组；高基数升级 Two-Level + Spill）；仅当命中排序键前缀时切有序流式聚合 |
| **并发模型与内存哲学** | 成千上万并发连接共享有限内存，严控单查询内存（如 MySQL `tmp_table_size` / PG `work_mem`），忌大阻塞算子 | 几十到数百并发，单查询可独占多核与数 GB 内存预算，通过 `Spill-to-Disk` 兜底不 OOM |
| **延迟 vs 吞吐优先** | **尾延迟（P99）与隔离性优先**：绝不允许一条统计 SQL 拖垮在线交易 | **端到端扫描吞吐优先**：用批量化、SIMD、两阶段预聚合压榨硬件极限 |
| **典型避坑与优化手段** | 建覆盖索引避免回表与 `Using temporary; Using filesort`；高频计数改由触发器/业务写入维护或放 Redis | 开启本地预聚合 + 字典直址；按高频时间/租户列设排序键触发 `optimize_aggregation_in_order`；超高基数去重用 HLL / Bitmap 近似 |

**生产架构选型指南（5 类高频场景直接对号入座）**：

| 真实业务场景 | 推荐落地方案 | 背后的核心考量 |
| --- | --- | --- |
| **1. 在线交易实时小聚合**（如“查当前用户近 30 天订单数 / 账户余额”） | **OLTP 覆盖索引 + 流式排序聚合**，或写入时原子更新计数列 / 余额字段 | 数据范围极小且并发极高，走索引天然有序、$O(1)$ 内存且毫秒级返回，绝不扫全表建哈希表 |
| **2. BI 看板、多维下钻、漏斗分析**（亿行扫描、低中基数无序 `GROUP BY`） | **OLAP 向量化哈希聚合 + 字典编码直址 + 两阶段预聚合** | 哈希聚合的绝对主场：状态表常驻 L1/L2 Cache，跨机 Shuffle 压缩千倍以上 |
| **3. 时序监控 / 固定维度滚动汇总**（如按小时统计全站 QPS，且表已按 `ts` 排序） | **有序流式排序聚合**（如 ClickHouse 开启 `optimize_aggregation_in_order`） | 直接复用存储层的物理有序性，$O(1)$ 内存、无需大哈希表且可边扫边吐出前序时间片 |
| **4. 超高基数明细去重 / 用户级宽汇总**（`GROUP BY user_id, session_id`，NDV 千万～上亿） | **Two-Level Hash Table + 自适应流式直通 + Spill-to-Disk**；允许 1% 误差时 `COUNT(DISTINCT)` 改用 **HyperLogLog / RoaringBitmap** | 消除整表 Rehash 尖刺与无效本地预聚合，彻底锁死内存上限防 OOM |
| **5. 高并发写入 + 秒级实时分析看板（混合负载）** | **OLTP 专注交易 + CDC 实时同步至 OLAP（或启用 OLAP 增量物化视图预聚合）** | 物理隔离事务与分析资源；既保住主库毫秒级 P99，又让分析端尽情释放哈希聚合与列存威力 |

---

## 5.4 多台机器怎么倒腾数据？分布式 Exchange 与 Arrow Flight 打破通信墙

单机算子全优化好了，现在把镜头拉远到多台机器组成的分布式集群。跨节点倒腾数据有两道关：一道是**集群内部节点之间怎么 Shuffle**，另一道是**算完的大结果集怎么交给客户端**。

### 5.4.1 先看懂 Exchange：两张表散在不同机器上，怎么凑到一起配对？

在单机上，两张表都在同一块内存里，直接建哈希表探测就行；可到了 3 台机器组成的分布式集群里，数据是分片存放的——比如 `orders` 表按 `order_id` 分片，`users` 表按 `user_id` 分片：
- `user_id = 42` 的订单可能躺在 **Node 1**，
- 而 `user_id = 42` 的用户资料却躺在 **Node 3**！

两台机器老死不相往来，怎么完成 `orders JOIN users ON orders.user_id = users.id`？这就必须请出分布式查询的“跨机快递员”——**`Exchange` 算子（由上游 `Sender` 和下游 `Receiver` 组成）**：

```text
【Hash Shuffle 快递分拣示例：3 台机器按 hash(user_id) % 3 重新凑对】
上游扫描阶段（数据各在各家）：
  Node 1 扫到：orders(uid=42, amt=100), orders(uid=7, amt=50)
  Node 3 扫到：users(uid=42, "Alice"),  users(uid=7, "Bob")

Exchange Sender 按同一套规则 hash(user_id) % 3 分拣发包：
  - 假设 hash(42) % 3 == 0 → 不管来自哪张表、哪台机器，全部发给 Node 0 的 Receiver！
  - 假设 hash(7)  % 3 == 1 → 不管来自哪张表、哪台机器，全部发给 Node 1 的 Receiver！

下游本地执行阶段（相同 Key 已经齐聚同一台机器！）：
  Node 0 的本地 HashJoin 收到 orders(42) 和 users(42) → 直接在本机内存完成配对！
  Node 1 的本地 HashJoin 收到 orders(7)  和 users(7)  → 直接在本机内存完成配对！
```

理解了“**跨机关联的本质，就是用 `Exchange` 让拥有相同连接键的行在某台机器上见面**”，再看四种分布式 Join 策略的区别就豁然开朗——它们无非是在回答：**“到底让谁动身去见谁，路上搬的字节最少？”**

拿一个 **16 节点（$N = 16$）** 集群跑 `orders ⋈ dim_table` 算笔硬账（事实表 $|R| = 100\text{ GB}$，维表 $|S|$ 随场景变化）：

| 分布式 Join 策略 | 通信方式 | 总跨节点网络流量估算 | 典型算账示例（$N = 16, \lvert R \rvert = 100\text{ GB}$） | 最佳适用边界 |
| --- | --- | --- | --- | --- |
| **Broadcast Join** | 右表全量广播到左表每个节点，左表不动 | $(N - 1) \times \lvert S \rvert$ | 若 $\lvert S \rvert = 50\text{ MB}$，仅传 **750 MB**；若误判 $\lvert S \rvert = 5\text{ GB}$，暴增至 **75 GB** 且单机 OOM | 过滤后极小维表（通常 $< 100\text{ MB}$）关联超大事实表 |
| **Hash Shuffle Join** | 左右两表均按 `hash(join_key)` 重分布 | $\frac{N - 1}{N} \times (\lvert R \rvert + \lvert S \rvert)$ | 若 $\lvert S \rvert = 20\text{ GB}$，总流量约 **112.5 GB** | 双大表关联的通用兜底方案，需防热点 Key 倾斜 |
| **Bucket Shuffle Join** | 左表不动，仅将右表按左表物理分桶规则定向发送 | $\approx \lvert S \rvert$ | 若 $\lvert S \rvert = 5\text{ GB}$，仅传 **5 GB**（仅为 Broadcast 的 $1/15$） | 左表已按 Join Key 分桶（Apache Doris / StarRocks 特色），右表规模中等 |
| **Colocate Join** | 两表建表时绑定同一 Colocate Group（同分桶数、同分布列、同副本落点） | **0 字节** | **0 GB**（完全本地化内存 Join） | 高频固定关联的大表对（如 `orders` 与 `order_items` 均按 `order_id` 分桶） |

选对拓扑之后，现代引擎还在 Exchange 传输层叠加了四项瘦身与防卡顿标配：
- **列式直传 + 块压缩**：抛弃逐行 Protobuf 序列化（千万行吃掉 30%–50% CPU），改用 Arrow 列式块发包，发前顺手 LZ4/Zstd 压缩把流量再砍 **50%–75%**；
- **异步流水线重叠 + 背压**：非阻塞回调收发（StarRocks / Doris PipelineX），网络缓冲空了立刻切去算本地任务，下游慢了就发流控信号暂停上游 Sender；
- **Shuffle 热点倾斜急救**：遇到 `user_id = NULL` 或匿名账号 `0` 占 40% 流量压垮单台机器时，`INNER JOIN` 先在 Scan 层剔除 `IS NOT NULL`，对非空热点 Key 则把左表加随机盐（Salting）打散、仅把右表对应热点少量行复制（Replicate）到这几台机器，瞬间恢复负载均衡。

### 5.4.2 既然 OLAP 做 JOIN 这么贵，生产环境到底怎么落地？

工程界常流传一句经验：“OLAP 尽量别做 JOIN。”需要先把这个老观念校准一下——它主要源于早期引擎（如经典 ClickHouse、Druid）强在单表大扫描、弱在跨节点 Shuffle；如今 **StarRocks、Apache Doris 3.x、Snowflake、DuckDB** 依靠 CBO、Runtime Filter 与 Colocate 已经能轻松驾驭多表关联。今天真正忌讳的不是“所有 JOIN”，而是**“高并发看板里反复跑无约束的多大表全网 Shuffle”**。

面对绕不开的多表分析需求，生产数仓通常遵循**“能提前拼就不现场拼 → 维表常变就降维成内存点查 → 必须现场拼就消灭跨网 Shuffle”**的递进原则，落地为五种主流模式：

| 落地模式 | 核心做法 | 最大收益 | 代价与适用边界 |
| --- | --- | --- | --- |
| **1. 上游打大宽表（OBT）** | 写入前用 Flink 实时维表关联或 Spark/dbt 离线拼成 50～200 列宽表 | 查询退化为纯单表列裁剪与聚合，**0 Shuffle、0 建表**，列存压缩极高 | 维表历史变更难以追溯回刷；最适合**快照语义 + 超高并发看板** |
| **2. 内存字典点查（Dictionary）** | 事实表仅存 ID，百万级以内维表热加载进各节点内存（如 ClickHouse `dictGet`） | $O(1)$ 内存查表、零单次建表开销，实时可见最新维表 | 仅适合中小型维表，超大规模维表受限于单机内存 |
| **3. 嵌套 / 数组类型内嵌** | 用 `Nested / Array(Struct) / Map` 把一对多父子表收进同一行 | 彻底消灭订单头/明细这类高频双大表 JOIN，保留列存裁剪 | 更新子项粒度较粗；适合强绑定的一对多事件或明细 |
| **4. 异步物化视图透明改写** | 底层存规范星型多表，后台增量/定时物化高频 JOIN 聚合结果（StarRocks / Doris） | 业务照写多表 SQL，CBO 自动路由命中，兼得**好维护与亚秒响应** | 存在秒级～分钟级刷新延迟与额外存储占用 |
| **5. 现代 MPP 现场优化三板斧** | 星型模型配 **Broadcast + Runtime Filter**；固定双大表绑定 **Colocate Join** | 兜底灵活 Ad-hoc 探索与实时最新维表，避免宽表回刷噩梦 | 依赖合理建表分桶设计与准确统计信息 |

**一线架构选型速查**：维表稳且并发极高选**大宽表**；维表常改且不大选**内存字典或星型 + Runtime Filter**；固定双大表天天连选 **Colocate Join 或嵌套类型**；既要规范建模又要亚秒报表，直接上**异步物化视图透明改写**。真实企业数仓往往分层共存：底层明细保规范表兜底灵活探索，上层核心看板走宽表或物化视图提速。

### 5.4.3 算得飞快，导出却慢如蜗牛？传统 JDBC vs Apache Arrow Flight

很多数据团队都遇过一件极其憋屈的事：**数据库内部 0.3 秒就把 500 万行结果算完了，结果 Python Pandas 或 BI 工具通过 JDBC/ODBC 拉取这批数据，居然硬生生卡了十几秒！**

Raasveldt 和 Mühleisen 在 VLDB 2017 经典论文 *Don't Hold My Data Hostage* 里拆开抓包一看，真相令人震惊：**走传统行式协议（PostgreSQL Wire / MySQL / JDBC / ODBC）导大结果集时，客户端和服务端把超过 70% 的 CPU 全浪费在了“拆箱打包、转格式、造小对象”上，物理网卡连 10% 都没跑满，吞吐被死死按在 20–100 MB/s！**

这相当于库房里货物本来整整齐齐打好了托盘（列式向量），发货前却非要拆成单个零件塞进小信封（列转行 + `snprintf`/`strtod` 逐字段编码），全挤进 1 台协调节点（单 Coordinator 瓶颈）排着单队走小包 `FETCH` 发出去；收货端拆开信封在 JVM/Python 堆上造出几百万个短命对象疯狂触发 GC，最后送进 Pandas / PyTorch 前还得再重新码回连续数组（二次行转列）！

现代分析生态的解法直截了当——换上基于 gRPC / HTTP2 的 **Apache Arrow Flight** 及配套客户端标准 **ADBC**（Arrow 内存列式规范详见[《01 列式文件格式、编码与内存标准（Parquet、ORC 与 Arrow）》](./01-列式文件格式、编码与内存标准（Parquet、ORC与Arrow）.md)）：

```mermaid
flowchart LR
    C["客户端 (Python / Spark / BI)"] -->|"1. GetFlightInfo(SQL)"| Coord["Coordinator 协调节点"]
    Coord -->|"2. 返回并行 Endpoints 与 Tickets"| C
    C -->|"3. DoGet(Ticket-1) 并行拉流"| W1["Worker 1 (Arrow IPC Batch)"]
    C -->|"3. DoGet(Ticket-2) 并行拉流"| W2["Worker 2 (Arrow IPC Batch)"]
    C -->|"3. DoGet(Ticket-3) 并行拉流"| W3["Worker 3 (Arrow IPC Batch)"]
```

就像把“拆信封单线发货”升级成了**“集装箱整柜直装 + 多码头并行提货”**：
1. **零序列化列式直传**：服务端直接把内存里的 Arrow `RecordBatch`（Validity Bitmap + Offsets + Values）整块流式发出，客户端近零拷贝直接变成 Arrow Table / Polars DataFrame，彻底消灭双重转置；
2. **控制面与数据面解耦**：客户端向 Coordinator 拿一张 `(Endpoint, Ticket)` 提货单，随即并发直连多台 Worker 拉流，绕开单协调节点瓶颈；
3. **压缩友好**：连续列块顺手叠加 LZ4/Zstd 块压缩，跨机房也能轻松拉满高速网卡。

| 对比维度 | 传统行式协议（PG Wire / MySQL / JDBC） | 列式零拷贝协议（Apache Arrow Flight / ADBC） |
| --- | --- | --- |
| **数据组织与转换** | 引擎列式 $\to$ 逐行序列化 $\to$ 驱动行对象 $\to$ 客户端再转列 | 端到端统一 Arrow 列式内存布局，近零拷贝直通 |
| **CPU 消耗分布** | 70%+ CPU 耗在逐行编解码、类型转换与对象分配 | 几乎无逐行序列化开销，CPU 瓶颈大幅前移至网络/解压 |
| **并行导出架构** | 单连接经由单一 Coordinator 串行汇总外发 | 控制面与数据面解耦，客户端并行直连多 Worker 拉流 |
| **百万行级典型吞吐** | 20–100 MB/s（远低于现代网卡线速） | 1–10+ GB/s（**10～50 倍提升**，可打满高速网卡） |
| **最佳适用边界** | OLTP 单行/小批量点查（低首包延迟、生态最广） | OLAP 大结果集导出、分布式节点间 Exchange、AI/数据科学提数 |

---

## 5.5 延伸彩蛋：为什么三张表首尾相连，任何传统 Hash Join 都会爆炸？（WCOJ 直觉）

最后送上一道让人拍案叫绝的算法彩蛋。上面所有 Hash Join 都有一个我们习以为常的默认前提——**二元连接（Binary Join）**：每次只抓两张表配对，配完再拿中间结果去连第三张表。星型模型下这几乎无敌，可一旦碰上社交网络、反洗钱资金环路或知识图谱里的**三角形查询（Cyclic Join）**：

```sql
SELECT R.a, S.b, T.c
FROM R JOIN S ON R.b = S.b
       JOIN T ON S.c = T.c AND T.a = R.a;
```

**不管优化器怎么换 Join 顺序，传统二元 Hash Join 都会撞上一堵数学死墙！**

看一个极具震撼力的迷你反例：假设三张边表 $R(a, b)$、$S(b, c)$、$T(c, a)$ 完全一样，里面有个超级枢纽节点 `0`，每张表只有 $N = 2M + 1$ 行：

$$R = S = T = \{(0, 0)\} \cup \{(0, i) \mid 1 \le i \le M\} \cup \{(i, 0) \mid 1 \le i \le M\}$$

取 $M = 10{,}000$——每张表区区 **20,001 行**，塞在内存里连 **1 MB** 都不到！现在对比结果：
- **真正合法的三角形有多少个？** 因为每条边至少一端沾 `0`，合法三角形至少有两个 `0`（`(0,0,0)`、`(0,i,0)`、`(i,0,0)`、`(0,0,i)`），总数只有 $3M + 1 = \mathbf{30{,}001\text{ 行}}$（严格 $O(N)$）。
- **任意二元 Hash Join 跑起来会发生什么？** 三张表完全对称，无论先算 `(R ⋈ S)`、`(S ⋈ T)` 还是 `(R ⋈ T)`，第一步撞上公共键 `0` 都会瞬间笛卡尔爆炸——$R$ 里 $10{,}000$ 条 `(i, 0)` 和 $S$ 里 $10{,}000$ 条 `(0, j)` 两两配对，凭空生出 $M^2 = \mathbf{1\text{ 亿行}}$ 中间结果 `(i, 0, j)`！更扎心的是，等下一步拿这 1 亿行去探测 $T(c, a)$ 时，因为 $T$ 里压根没有两端都不为 `0` 的边，**这 1 亿行中间结果竟然 100% 全是废品，统统扔进垃圾桶**！

病根很简单：**每次只看两张表，对第三张表手里捏着的闭合约束“睁眼瞎”**。根据理论里程碑 **AGM 界（FOCS 2008）**，三张 $N$ 行表最多只能产出 $O(N^{3/2}) = O(N^{1.5})$ 个三角形，而任何二元连接最坏都要扛 $O(N^2)$，中间横着一道换顺序也跨不过的 $\sqrt{N}$ 鸿沟。

### 蛙跳求交（Leapfrog Triejoin）：一次定一个属性，废品归零！

**WCOJ（最坏情况最优连接）**的代表作 **Leapfrog Triejoin（Veldhuizen, ICDT 2014）** 彻底掀了桌子：**别再“一次连两张表（Table-at-a-Time）”了，改成“一次定一个属性（Attribute-at-a-Time）”，让涉及该属性的表一起有序求交！**

先把三张表按属性序 $a \to b \to c$ 排成紧凑有序前缀树（Trie）：$R(a, b)$、$S(b, c)$、$T(a, c)$，再逐层缩小范围：

```mermaid
flowchart TD
    L1["第 1 层定属性 a: R(a) 与 T(a) 有序求交"] --> L2["第 2 层定属性 b: 固定 a 后，R_a(b) 与 S(b) 蛙跳求交"]
    L2 --> L3["第 3 层定属性 c: 固定 (a, b) 后，S_b(c) 与 T_a(c) 蛙跳求交"]
    L3 --> Out["直接输出合法三角形 (a, b, c): 零无效中间物化"]
```

回到刚才那 1 亿条废品的反例，看看它有多优雅：当外层定下 $a = i \ge 1$ 后，第二层查 $R[i]$ 立刻锁定唯一的 $b = 0$；第三层要同时满足 $S[0]$（10,001 个元素）和 $T[i]$（只有 `{0}` 这 **1 个元素**）的交集。**Leapfrog（蛙跳）双向二分求交**像两只青蛙轮流用“指数跳跃 + 二分查找”追赶对方当前最大值，复杂度严格受控于**较短集合**：$O(\min(|L_1|, |L_2|) \cdot \log \frac{\max(|L_1|, |L_2|)}{\min(|L_1|, |L_2|)})$。于是 10,001 对 1 只需 **1 次二分探查**秒出 `{0}`，直接跨过了那 10,000 个注定无效的 $j$——**1 亿条废品一条都没造过**！

| 对比维度 | 传统二元 Hash Join | Worst-Case Optimal Join（Leapfrog Triejoin） |
| --- | --- | --- |
| **执行粒度** | Table-at-a-Time（每次合并 2 张表） | Attribute-at-a-Time（每次联合求交 1 个属性） |
| **三角形查询最坏复杂度** | $O(N^2)$（无论如何调整连接顺序） | $O(N^{1.5})$（严格达到 AGM 理论最优上界） |
| **中间结果物化** | 环状查询易产生巨量被后续淘汰的无效中间行 | 全程流式回溯求交，几乎零无效中间结果 |
| **前置数据结构要求** | 动态构建无序哈希表即可，对无环查询极快 | 需要按属性序建立有序 Trie / 哈希前缀索引 |
| **现代工程落点** | 所有通用关系型与 OLAP 引擎的主力路径 | 图数据库（Kùzu）、Umbra 混合 WCOJ 及 Free Join 统一框架 |

> **前沿融合方向**：无环星型查询依然是二元向量化 Hash Join 的主场，而 Umbra 及学术界最新的 **Free Join** 框架已经做到两全其美——优化器检测到连接图里成环的子图时，仅对环状核心切 WCOJ 多路求交，外围非环表继续走传统 Hash Join。

---

## 本章关键 Takeaway

1. 大哈希表的真正杀手是 **LLC Cache Miss + TLB Miss**；现代内存引擎常以**非分区共享表 + 批量软件预取（MLP）+ 线性探测 + 16-bit Salt 指纹预过滤（拦掉 99.998% 无效回表）**打满主存，内存不够时切外存基数分区（Grace Hash Join）兜底。
2. **Runtime Filter（MinMax + 64 KB Blocked Bloom Filter）** 把 Build 端键摘要反推到事实表 Scan 层，配合列存延迟物化，常能一举砍掉 **70%–85%** 扫描解压与 **95%** 网络 Shuffle。
3. 面对跨度极大的 `GROUP BY`，**自适应流式预聚合**防高基数反优化，**256 桶 Two-Level Hash Table** 同时拿下无峰值扩容、无锁合并与现成分区边界，配合 **Spill-to-Disk** 让大查询彻底告别轻易 OOM。
4. 分布式通信靠 **Broadcast / Hash / Bucket / Colocate** 选对拓扑省流量，更要靠 **Apache Arrow Flight / ADBC** 打破传统 JDBC/ODBC 逐行序列化吃掉 70% CPU 的魔咒，实现 **10～50 倍**并行零拷贝导出。
5. 遇到环状多表连接（如三角形查询），任何二元 Hash Join 都会撞上 $O(N^2)$ 中间结果爆炸墙，而 **WCOJ（Leapfrog Triejoin）** 改按属性多路蛙跳求交，以零无效物化直抵 $O(N^{1.5})$ 的 AGM 理论最优界。

---

## 参考资料

1. Spyros Blanas, Yinan Li, Jignesh M. Patel. *Design and Evaluation of Main Memory Hash Join Algorithms for Multi-core CPUs*. SIGMOD 2011.
2. Cagri Balkesen, Jens Teubner, Gustavo Alonso, M. Tamer Özsu. *Main-Memory Hash Joins on Multi-Core CPUs: Tuning to the Underlying Hardware*. ICDE / VLDB 2013.
3. Viktor Leis, Peter Boncz, Alfons Kemper, Thomas Neumann. *Morsel-Driven Parallelism: A NUMA-Aware Query Evaluation Framework for the Many-Core Age*. SIGMOD 2014.
4. Mark Raasveldt, Hannes Mühleisen. *Don't Hold My Data Hostage — A Case for Client Protocol Redesign*. VLDB 2017.
5. Todd L. Veldhuizen. *Leapfrog Triejoin: A Simple, Worst-Case Optimal Join Algorithm*. ICDT 2014; Hung Q. Ngo, Ely Porat, Christopher Ré, Atri Rudra. *Worst-case Optimal Join Algorithms*. PODS 2012.
6. CMU 15-721 (Spring 2024), *Advanced Database Systems — Lecture #09: Joins, Lecture #10: Worst-Case Optimal Joins & Lecture #12: Networking / Protocols*. https://15721.courses.cs.cmu.edu/spring2024/
7. Apache Arrow Flight RPC & ADBC Official Documentation; DuckDB Engineering Blog (*External Aggregation* & *Out-of-Core Hash Join*); StarRocks & Apache Doris Distributed Join Documentation.

> [返回模块总览](./README.md) · [上一篇：多核并行调度与资源协调](./04-多核并行调度与资源协调（Morsel-Driven与NUMA）.md) · [下一篇：查询优化器内核：逻辑重写、RBO与Cascades-CBO](./06-查询优化器内核：逻辑重写、RBO与Cascades-CBO.md)
