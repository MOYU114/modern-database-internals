# 03 单核硬件加速：SIMD 向量化与查询编译（LLVM JIT）

> [返回模块总览](./README.md) · [上一篇：查询执行模型、物化与推拉架构](./02-查询执行模型、物化、推拉架构与并行基础.md) · [下一篇：多核并行调度与资源协调](./04-多核并行调度与资源协调（Morsel-Driven与NUMA）.md)

上一章通过批处理向量化（`DataChunk`）将算子虚函数调用摊薄了数千倍，并把活跃列精准锁定在 CPU L1d/L2 缓存之内。但要真正逼近现代单核 CPU 的指令发射与访存硬件极限，执行引擎还需要直面两类更深层的微架构瓶颈：**单条指令只能处理一个标量元素的算力浪费（以及条件分支误预测引发的流水线冲刷）**，以及**多算子串联与复杂表达式求值时反复读写 L1/L2 中间数组的数据搬运开销**。

围绕榨干单核 CPU 算力，现代数据库引擎演化出两条终极加速路线：**SIMD 硬件向量化与无分支执行**，以及 **Data-Centric 查询编译（LLVM JIT）**。本章系统剖析两者的底层微架构原理、代码实现、工程权衡，以及当代主流引擎如何将两者融为一体。

---

## 3.1 SIMD 硬件向量化：垂直与水平并行模式

**SIMD（Single Instruction, Multiple Data，单指令多数据）**允许 CPU 用一条向量指令同时对多个连续数据通道（Lane）执行相同的算术、比较或位运算。在 x86-64 服务器上，向量寄存器宽度从 SSE（128-bit）演进到 AVX2（256-bit YMM 寄存器）与 AVX-512（512-bit ZMM 寄存器）；在 ARM64 服务器上则对应 NEON（128-bit）与 SVE/SVE2（128～2048-bit 可伸缩向量）。

### 3.1.1 垂直 SIMD（Vertical SIMD）vs 水平 SIMD（Horizontal SIMD）

初学者第一次看到“垂直向量化”和“水平向量化”常会困惑：向量寄存器明明都是一排横着摆的格子，为什么还分垂直和水平？

其实只需记住一句最直白的比喻：**垂直 SIMD 是“8 条平行车道，同时推进 8 行不同数据，车道之间互不串门”；水平 SIMD 是“把多个通道拧成一股绳，要么通道之间横着汇总/交换，要么集中整条寄存器帮单次查找一次扫完一整个数据块（如哈希桶或索引节点）”**。下面用具体数字把两种画面直接画出来：

#### 1. 垂直向量化（Vertical SIMD：跨行同列，各通道上下对齐、互不干扰）

假设我们要过滤 4 行订单的 `amount > 100`（真实 AVX2 一次装 8 个 `int32`，AVX-512 装 16 个，这里用 4 个方便演示）。CPU 把同一列连续 4 行的数值装进寄存器 A，把常量 `100` 复制 4 份装进寄存器 B，**第 `k` 格只和第 `k` 格竖着对齐比较**，1 条指令同时出 4 行结果：

```text
【垂直 SIMD：4 路完全独立、竖着对齐算，互不串门】
寄存器 A（连续 4 行的 amount）：  [  50  |  200  |   80  |  300  ]
                                    ↓       ↓       ↓       ↓      ← 1 条指令同时做 4 次 ">"
寄存器 B（常量 100 广播 4 份）：  [ 100  |  100  |  100  |  100  ]
                                    ↓       ↓       ↓       ↓
结果掩码寄存器               ：  [ 假(0)| 真(1) | 假(0) | 真(1) ]  → 第 1、3 行命中
```

列式 `DataChunk` 把同一列的数据连续存放在一起，天然契合垂直 SIMD，因此它是 **`Filter` 谓词过滤、算术表达式求值（如 `price - discount`）和定长编码解码（Bit-Packing 解包、RLE 展开）**的绝对主力。

#### 2. 水平向量化（Horizontal SIMD：跨通道横向汇总，或集中全通道加速单次操作）

水平向量化常见于两类无法“各算各的”场景：

- **场景 A（寄存器内部横向折叠归约，如 Horizontal Sum）**：当我们需要把同一寄存器里的 4 个数 `[10, 20, 30, 40]` 合并成**一个总和 `100`** 时，数据必须在不同通道之间**横着交互相加**（类似场景还包括前缀和 Prefix Sum、以及在寄存器内互相交换元素的排序网络）：

```text
【水平 SIMD 场景一：同一寄存器内跨通道横向折叠求和】
寄存器初始值： [ 10 | 20 | 30 | 40 ]
                  └──+──┘   └──+──┘    ← 相邻通道横向相加
第 1 步折叠 ： [   30    |   70    ]
                      └───+───┘        ← 再次横向相加
最终标量总和： [        100        ]   ← 4 个数归约成 1 个标量结果
```

- **场景 B（集中整条寄存器服务单次查找，如 SwissTable 哈希桶并行探测）**：假设要在开放寻址哈希表里查找 **1 个键** `user_id = 42`（它的 1 字节短指纹为 `0x7A`），而目标哈希桶里连续存放了 16 个槽位的指纹。普通标量代码得写一个循环逐格比对最多 16 次；使用水平探测思路，只需把目标指纹 `0x7A` 广播填满整条 128-bit 寄存器，**用 1 条指令同时和桶内 16 个槽位横向比对**，瞬间定位候选槽位（同样思路也用于 B+Tree 单节点内一次比对多个分隔键）：

```text
【水平 SIMD 场景二：1 个查询 Key 一次横扫哈希桶内 16 个指纹槽位】
目标指纹（广播 16 份）： [ 7A | 7A | 7A | 7A | ... | 7A ]
                           ==   ==   ==   ==         ==    ← 1 条指令横扫整桶，零分支！
哈希桶 16 个槽位 Tag ： [ 12 | 7A | 00 | 9F | ... | 7A ]
16-bit 候选槽位位图  ： [  0 |  1 |  0 |  0 | ... |  1 ]   → 立刻跳去核验槽位 1 和 15
```

| 对比维度 | 垂直 SIMD（Vertical） | 水平 SIMD（Horizontal） |
| --- | --- | --- |
| **一句话直觉** | 1 条指令同时推进 **8/16 行不同数据** | 集中整条寄存器处理 **跨通道归约或单次多槽查找** |
| **通道间是否交互** | 否（通道 `k` 只和通道 `k` 运算） | 是（跨通道折叠/交换，或所有通道共同服务 1 个查找目标） |
| **典型数据库算子** | `WHERE` 过滤、列加减乘除、Bit-Packing 解包 | `SUM` 尾部归约、前缀和、SwissTable 哈希探测、B+Tree 节点查找 |
| **代表开源落点** | DuckDB / Velox / ClickHouse 全链路列扫描 | Google SwissTable、DuckDB / ClickHouse 哈希表与排序核 |

```mermaid
flowchart LR
    subgraph VERT["垂直 SIMD (Vertical SIMD: 跨行同列 8 路并行)"]
        C1["列数组 status (连续 8 行)"] --> R1["YMM 寄存器 (8 x int32)"]
        R1 --> OP1["_mm256_cmpeq_epi32 (单指令比对 8 行)"]
        OP1 --> M1["8-bit 命中位掩码 (0x00 ~ 0xFF)"]
    end

    subgraph HORZ["水平 SIMD (Horizontal SIMD: 单桶多槽横向比对)"]
        B1["哈希桶控制字节 Tag (16 个槽位)"] --> R2["XMM 寄存器 (16 x uint8)"]
        R2 --> OP2["_mm_cmpeq_epi8 (单指令匹配目标指纹)"]
        OP2 --> M2["16-bit 候选槽位掩码 (零分支定位)"]
    end
```

### 3.1.2 AVX2 8 路 `int32` 过滤实现与 AVX-512 演进

以下 C++ Intrinsics 代码展示了如何用 **AVX2（256-bit）** 在单次循环迭代内同时对 8 行数据执行 `status == PAID && amount > min_amount`，并将命中行号压缩写入 `Selection Vector`：

```cpp
#include <immintrin.h>
#include <cstdint>

size_t simd_filter_avx2(const int32_t* status, const int32_t* amount,
                        size_t n, int32_t paid_val, int32_t min_amount,
                        uint16_t* sel_vec) {
    const __m256i v_paid = _mm256_set1_epi32(paid_val);
    const __m256i v_min  = _mm256_set1_epi32(min_amount);
    size_t out_idx = 0;
    size_t i = 0;

    // 垂直 SIMD 主循环：每步并行处理 8 个 int32（256 bit）
    for (; i + 8 <= n; i += 8) {
        __m256i v_st  = _mm256_loadu_si256(reinterpret_cast<const __m256i*>(status + i));
        __m256i v_amt = _mm256_loadu_si256(reinterpret_cast<const __m256i*>(amount + i));

        // 单条指令同时完成 8 路等值/大于比较，命中通道置 0xFFFFFFFF，否则为 0
        __m256i m_st  = _mm256_cmpeq_epi32(v_st, v_paid);
        __m256i m_amt = _mm256_cmpgt_epi32(v_amt, v_min);
        __m256i m_all = _mm256_and_si256(m_st, m_amt);

        // 将 8 个 32-bit 通道符号位压缩为 1 个 8-bit 掩码 (0x00 ~ 0xFF)
        uint32_t mask = static_cast<uint32_t>(_mm256_movemask_ps(_mm256_castsi256_ps(m_all)));

        // 全 0 快路径：8 行全部未命中时直接跳过写回
        if (mask == 0) continue;
        while (mask != 0) {
            uint32_t bit = static_cast<uint32_t>(__builtin_ctz(mask)); // 定位最低有效 1 位
            sel_vec[out_idx++] = static_cast<uint16_t>(i + bit);
            mask &= (mask - 1); // 清除最低有效 1 位（单周期 BLSR 指令）
        }
    }
    // 尾部不足 8 行的标量无分支收尾
    for (; i < n; ++i) {
        uint8_t hit = (status[i] == paid_val) & (amount[i] > min_amount);
        sel_vec[out_idx] = static_cast<uint16_t>(i);
        out_idx += hit;
    }
    return out_idx;
}
```

> **8 行具体数字走查（一秒看懂上面那段 AVX2 Intrinsics 在干什么）**：
>
> 假设 `paid_val = 1`、`min_amount = 100`，本轮加载的 8 行连续数据如下：
>
> | 通道下标 `i + bit` | `0` | `1` | `2` | `3` | `4` | `5` | `6` | `7` |
> | --- | --- | --- | --- | --- | --- | --- | --- | --- |
> | `status`（`== 1`？） | `1` (真) | `0` (假) | `1` (真) | `1` (真) | `0` (假) | `1` (真) | `1` (真) | `1` (真) |
> | `amount`（`> 100`？） | `50` (假) | `200` (真) | `150` (真) | `80` (假) | `300` (真) | `120` (真) | `40` (假) | `250` (真) |
> | `m_all = m_st & m_amt` | `0` | `0` | **`0xFFFFFFFF`** | `0` | `0` | **`0xFFFFFFFF`** | `0` | **`0xFFFFFFFF`** |
>
> 1. **1 条指令压成 8-bit 掩码**：`_mm256_movemask_ps` 抽取 8 个通道的最高位（`0xFFFFFFFF` 取 1，`0` 取 0），直接得到 1 个字节 `mask = 0b10100100`（低位对应下标 0，高位对应下标 7，因此第 2、5、7 位为 1）。
> 2. **只对命中的 3 位做提取**：内层 `while (mask != 0)` 仅循环 **3 次**（而不是 8 次）：
>    - 第 1 次：`__builtin_ctz(0b10100100) = 2` → 写入 `sel_vec[0] = 2`，清除最低 1 位得 `0b10100000`；
>    - 第 2 次：`__builtin_ctz(0b10100000) = 5` → 写入 `sel_vec[1] = 5`，清除最低 1 位得 `0b10000000`；
>    - 第 3 次：`__builtin_ctz(0b10000000) = 7` → 写入 `sel_vec[2] = 7`，清除后 `mask == 0` 退出！
> 3. **全未命中秒跳**：如果 8 行全不满足，`mask == 0` 直接 `continue`，连提取循环都不用进。

向 **AVX-512（512-bit）** 演进时，向量宽度不仅翻倍至 **16 路 `int32`**，指令集本身还为数据库算子引入了两项质变特性：
1. **原生掩码寄存器（`__mmask16`）**：`_mm512_cmpgt_epi32_mask` 直接产出 16-bit 掩码寄存器，省去额外的 `movemask` 转换。
2. **单指令无分支压缩存储（Compress Store）**：`_mm512_mask_compressstoreu_epi32` 可按 16-bit 掩码将命中行号紧缩后直接写回 `sel_vec`，彻底消灭内层 `while (mask != 0)` 循环。此外，AVX-512 的冲突检测指令（`VPCONFLICT`）还让带重复键的向量化直方图与哈希聚合成为可能。工程上需留意早期 Intel Skylake/Cascade Lake 处理器执行重型 512-bit 指令时可能触发轻度降频，而在新一代 Intel Sapphire Rapids 与 AMD Zen 4/5 上该降频副作用已基本消除。

### 3.1.3 Auto-Vectorization vs Explicit Intrinsics vs Dynamic Dispatch

在大型开源数据库代码库中，落地 SIMD 存在三种典型工程方式：

| 落地方式 | 实现原理 | 核心优势 | 主要局限与工程对策 |
| --- | --- | --- | --- |
| **Auto-Vectorization（编译器自动向量化）** | 编写干净的紧凑循环，配合 `__restrict__` 消除指针别名，交由 GCC/Clang `-O3` 自动生成 SIMD | 跨 x86/ARM 零维护成本，代码可读性极高 | 极易因分支、变长数据或 `SelectionVector` 间接访存而静默放弃向量化；DuckDB/Velox 常借此处理简单算术列核 |
| **Explicit Intrinsics（显式手写指令）** | 直接调用 `_mm256_*` / `_mm512_*` / ARM NEON 或借助 Google Highway / `xsimd` 封装层 | 精准掌控位掩码压缩、Bit-Unpacking、哈希指纹比对与 Gather/Scatter | 平台强绑定、代码量膨胀，需为不同指令集维护多套实现 |
| **Dynamic Dispatch（多版本编译运行时路由）** | 同一核函数通过编译属性（如 `target("avx2")`）编译出 SSE4.2/AVX2/AVX-512 多份机器码，启动时探测 CPUID 动态绑定函数指针 | **兼得二进制可移植性与极致硬件性能**：单份安装包自动吃满部署机器最高指令集 | 需控制多版本编译范围以防二进制体积膨胀；ClickHouse 的 `TargetSpecific` / `DECLARE_MULTITARGET_CODE` 与 Velox 均采用此模式 |

---

## 3.2 分支（Branching）vs 无分支（Branchless）的 CPU 周期算账

很多工程师误以为“无分支过滤在任何情况下都比 `if` 分支更快”。实际上，分支与无分支的性能交叉点完全由**过滤选择率 $p$** 与 **CPU 分支误预测惩罚**共同决定（Kenneth Ross 在经典论文 *Selection Conditions in Main Memory* 中首次定量揭示了这一规律）。

假设现代超标量 CPU 一次分支误预测会冲刷重排序缓冲区（ROB），带来约 **18 个时钟周期** 的惩罚，且输入数据分布近似独立随机：

1. **中等选择率（$p = 50\%$）——无分支大胜 3～5 倍**：
   - **分支写法**（`if (cond) sel_vec[out++] = i;`）：分支预测器命中率跌至 50%，每行平均仅误预测惩罚就高达 $0.50 \times 18 = 9.0$ 个周期，加上加载、比较和写回约 2～3 周期，单行耗时 **11～12 周期**。
   - **标量无分支写法**（`sel_vec[out] = i; out += hit;`）：零误预测惩罚，单行稳定在 **2.5～3 周期**。
   - **AVX2 垂直 SIMD + 查表压缩**（Lookup Table + `_mm256_permutevar8x32_epi32`）：单行可进一步压低至 **0.5～1 周期**，比分支写法快 **3～5 倍以上**。
2. **极端选择率（$p = 1\%$ 或 $p = 99\%$）——分支预测与短路可能反超**：
   - 当 $p = 1\%$ 时，CPU 分支预测器几乎总预测“不跳转”，误预测概率仅 1%，平均惩罚骤降至 $0.01 \times 18 = 0.18$ 个周期！此时分支写法不仅几乎没有预测惩罚，还能**直接跳过 99% 的内存写操作**。
   - 更关键的是**复合谓词短路（Short-Circuiting）**：面对 `A AND B`，当 `A` 仅命中 1%、`B` 为昂贵计算（如正则/字符串匹配或额外列解码）时，分支写法对 99% 的行直接短路跳过 `B`；而朴素无分支写法（`A & B`）会对 100% 的行无差别计算 `B`，白白浪费大量指令与内存带宽。
   - 同理，当 $p = 99\%$ 时，分支预测命中率同样高达 99%，分支路径几乎零误预测。

> **工程最佳实践（两头吃红利）**：现代向量化引擎（DuckDB、Velox、DataFusion）采用两级策略——在算子间将高选择性廉价谓词拆分优先执行，生成紧缩的 `Selection Vector` 后再仅对命中行评估昂贵谓词；而在单列扫描循环内部采用 **SIMD 位掩码 + 全 0/全 1 快路径**（如上文 `if (mask == 0) continue;` 与全 1 批量拷贝），既消除 50% 选择率下的分支风暴，又在 1% 选择率下一次跳过 8/16 行，兼得全选择率区间的最优吞吐。

---

## 3.3 Data-Centric 查询编译（HyPer `produce()/consume()` 寄存器融合）

### 3.3.1 向量化之后的最后一道墙：跨算子中间数组写回

向量化模型虽将虚函数调用摊薄到批级别，但本质上仍是**以算子为中心（Operator-Centric）**的执行架构：数据必须按算子与子表达式边界逐级物化到中间列数组中。考虑以下典型分析 SQL：

```sql
SELECT o.user_tier, SUM(o.amount * (1.0 - o.discount)) AS net_rev
FROM orders o
JOIN dim_region r ON o.region_id = r.id
WHERE o.created_at >= '2026-01-01' AND o.status = 'PAID'
GROUP BY o.user_tier;
```

在纯向量化引擎中，即便单列能塞进 32 KB L1d Cache，探测流水线仍需执行多轮独立循环：`Filter` 产出 `sel_vec` → `Project` 算出中间向量 `tmp_factor = 1.0 - discount` 再写回 `tmp_net_rev = amount * tmp_factor` → `HashProbe` 读取 `region_id` 写出匹配下标 `probe_sel_vec` → `HashAgg` 再次读取 `user_tier` 与 `tmp_net_rev` 累加。每次跨算子或子表达式边界，都会引入额外的 **L1/L2 Cache 读写指令（Load/Store）** 与循环控制开销。

### 3.3.2 `produce()` / `consume()` 推式代码生成协议

Thomas Neumann 在 HyPer 经典论文（PVLDB 2011）中提出了**以数据为中心（Data-Centric）**的推式查询编译范式。其核心原则极其凝练：**一旦把一条元组的活跃列加载进 CPU 寄存器，就让它在寄存器里一口气穿过所有非阻塞算子，直到遇上必须物化数据的 Pipeline Breaker（如 `HashBuild`、`Sort`、`Global HashAgg`）才落回内存。**

为此，每个算子在**编译期**不再实现运行期 `next()`，而是实现一对代码生成回调 `produce()` 与 `consume(from_child)`：

1. **自顶向下调用 `produce()`**：从查询树根节点逐层向下触发，直到抵达叶节点扫描算子（Table Scan）或前序 Pipeline 的物化点。
2. **自底向上回调 `consume()`**：扫描算子输出外层 `for` 循环头，随后调用父算子的 `consume()`，把 `Filter`、`HashProbe`、`Project` 的计算逻辑**逐行内联（Inline）**到同一个循环体内。
3. **在 Pipeline Breaker 处切段**：对于 `HashJoin` 这类双输入算子，`produce()` 先驱动 Build 端完成 Pipeline 1（写入哈希表即物化终止），再驱动 Probe 端开启 Pipeline 2（探测命中后继续停留在寄存器内流向聚合）。

下面用精简 C++ 骨架展示编译期如何自动生成融合流水线：

```cpp
// 编译期代码生成基类：不处理数据，而是向 IR/C++ 代码流 emit 目标代码
struct CodegenOp {
    CodegenOp* parent = nullptr;
    virtual void produce(CodeStream& out) = 0;
    virtual void consume(CodegenOp* from_child, CodeStream& out) = 0;
};

struct TableScanOp : CodegenOp {
    void produce(CodeStream& out) override {
        out.emit("for (size_t i = 0; i < morsel.row_count; ++i) {");
        parent->consume(this, out); // 自底向上内联全部非阻塞上游算子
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
            parent->consume(this, out); // 命中后留在寄存器，继续喂给 Project/HashAgg
        }
    }
};
```

> **编译期 4 步拼积木走查（为什么代码生成器自己不跑数据，而是“吐代码”）**：
>
> 以简化的 3 算子树 `HashAgg → Filter → TableScan` 为例，在 SQL 真正扫描第一行数据**之前**，编译器先沿着树走一趟“向下 `produce` + 向上 `consume`”，像拼字符串一样把目标代码拼出来：
> ```text
> [向下 produce 阶段：找源头]
> 1. HashAgg.produce()   → 调用子算子 Filter.produce()
> 2. Filter.produce()    → 调用子算子 TableScan.produce()
>
> [向上 consume 阶段：逐层往同一份代码缓冲区 emit 代码]
> 3. TableScan.produce() 先写下外层循环头："for (size_t i = 0; i < n; ++i) {"
>    └─ 随即回调父算子 Filter.consume()
>       └─ Filter 紧接着写下："  if (!(created_at[i] >= ... && status[i] == PAID)) continue;"
>          └─ 随即回调父算子 HashAgg.consume()
>             └─ HashAgg 写下："  groups[user_tier[i]] += amount[i];"  ← 抵达 Breaker，停止向上
> 4. 回调依次返回，TableScan 补上右大括号："}"
> ```
> 走完这 4 步，编译期就产出了一段**完全没有任何 `Operator::next()` 虚函数、所有字段留在 CPU 寄存器里一口气跑完**的 C++/LLVM IR 代码，最后才交给 CPU 执行！

### 3.3.3 编译前（独立算子）vs 编译后（单层寄存器融合循环）

回到 `orders JOIN dim_region` 查询的探测与聚合阶段（Pipeline 2），直接对照编译前后的执行形态：

```cpp
// ==================== 编译前：3 个独立算子（跨边界反复读写中间缓冲区） ====================
filter_op.execute(chunk, sel_vec);                           // 写出命中下标 sel_vec
project_op.execute(chunk, sel_vec, tmp_net_rev);             // 算完 net_rev 写回中间数组
hash_probe_op.execute(chunk, sel_vec, build_ht, probe_sel);  // 再读 sel_vec 写 probe_sel
hash_agg_op.execute(chunk, probe_sel, tmp_net_rev, agg_ht);  // 再读 tmp_net_rev 累加

// ==================== 编译后：produce()/consume() 融合为单层紧密循环 ====================
// 生成为 LLVM IR 并编译为原生机器码，活跃字段全程驻留 CPU 通用/向量寄存器
void compiled_pipeline_2(const OrdersMorsel& m, const RegionHT& build_ht, AggHT& local_agg) {
    for (size_t i = 0; i < m.row_count; ++i) {
        // 1. Scan + Filter 内联（created_at / status 直接加载进寄存器）
        if (m.created_at[i] < DATE_2026_01_01) continue;
        if (m.status[i] != PAID) continue;

        // 2. HashProbe 内联（region_id 留在寄存器计算哈希并探测只读维表）
        int32_t reg_id = m.region_id[i];
        if (!build_ht.contains(reg_id)) continue;

        // 3. Project 内联（net_rev 全程在 XMM 浮点寄存器算完，零中间数组写回！）
        double net_rev = static_cast<double>(m.amount[i]) * (1.0 - m.discount[i]);

        // 4. Sink（Pipeline Breaker）：仅在此处落入线程局部聚合哈希表
        local_agg.add(m.user_tier[i], net_rev);
    }
}
```

编译融合后，整条流水线彻底消除了虚函数分发、全部选择向量以及中间列 `tmp_net_rev` 的内存写回，生成的机器码紧凑度与手写特化 C++ 几乎一致。

---

## 3.4 LLVM JIT 编译延迟权衡与现代融合路线

### 3.4.1 编译延迟盈亏账与纯代码生成的微架构盲区

把查询计划翻译为 LLVM IR 并跑完优化流水线（Mem2Reg、GVN、内联、指令选择与寄存器分配）产出原生机器码，必然带来不可忽略的**固定编译延迟**：
- 简单单表过滤聚合的 LLVM `-O2` 编译耗时通常在 **10～30 ms**；
- 包含 10 张以上表关联与复杂表达式的 TPC-H / TPC-DS 查询，LLVM 优化耗时可达 **50～200 ms**。

算一笔直观的盈亏账（假设 LLVM `-O2` 编译耗时 `30 ms`，编译后吞吐提升 **2 倍**）：
- **短查询（10 万行小表扫描）**：向量化执行仅需 `0.8 ms`；开启 LLVM 后变为 `30 ms + 0.4 ms = 30.4 ms`，端到端延迟反而恶化 **38 倍**！
- **长查询（1 亿行复杂聚合）**：向量化执行耗时 `800 ms`；开启 LLVM 后变为 `30 ms + 400 ms = 430 ms`，净省 **370 ms（加速 1.86 倍）**。

除此之外，CMU 与 TUM 在 VLDB 2018 联合实证评测中揭示了纯逐行代码生成的两项微架构盲区：
1. **自动 SIMD 向量化极易失效**：融合循环体一旦包含哈希探测、空值处理或字符串分支，LLVM `LoopVectorizer` 往往放弃向量化而退回标量执行。
2. **大哈希表 Cache Miss 难以隐藏**：当 Build 端哈希表超出 L3 Cache（几十 MB）时，逐行探测的随机访存会让 CPU 每次卡死 80～100 ns 等待 DRAM；而向量化引擎能一次算出 64 行的哈希值，批量发射软件预取指令（`_mm_prefetch`）并行重叠多路内存延迟。

### 3.4.2 两条编译代码生成路径：Transpilation vs LLVM IR

在实现查询编译时，代码生成后端通常面临两种架构取舍：
- **源码转译（Transpilation，如转译为 C/C++ 调用 Clang/GCC）**：早期 HyPer 与 HIQUE 曾探索此路。优点是生成的 C++ 代码可读可调试、可直接复用标准库头文件；致命短板是启动外部编译器走完预处理、词法/语法解析与模板实例化耗时动辄 **200 ms～数秒**，仅适合模板化高频复用的预编译计划（如 SingleStore 的参数化计划缓存）。
- **直接生成 LLVM IR**：现代 JIT 引擎（HyPer 后续版本、ClickHouse、PostgreSQL JIT）直接通过 `IRBuilder` 构造内存态 SSA IR，跳过前端词法/语法分析，将编译延迟压缩一个数量级（10～100 ms）；代价是 IR 编写与调试门槛高，且需持续适配 LLVM 版本升级的 API 变更。

### 3.4.3 现代融合演进：Umbra Flying Start、热点表达式 JIT 与 ROF

为了兼得毫秒级短查询响应、极致寄存器融合与 SIMD 预取能力，现代数据库收敛出三条标志性演进路线：

1. **分层自适应编译（Umbra Flying Start）**：
   HyPer 的继任系统 **Umbra** 不再一上来就调用重型 LLVM 优化器，而是自研单遍直出后端（**Flying Start**），可在 **< 1 ms** 内将内部 IR 直接翻译为未深度优化的 x86-64/ARM64 机器码并立即执行；只有当运行时监控发现查询耗时超过阈值（如 > 50 ms），才在后台线程异步启动 LLVM `-O3` 优化编译，并在下一个 Morsel 边界无缝热切换到极致优化的机器码。
2. **向量化骨架 + 按需热点表达式 JIT（ClickHouse / Databricks Photon / PostgreSQL）**：
   保留列式向量化引擎作为算子主干（吃满 L1d Cache、手写 AVX2/AVX-512 SIMD 与批量软件预取），仅对**嵌套算术/逻辑表达式**（如 `(a * b + c) / (d - e)`、`CASE WHEN`）、**多列 `GROUP BY` 复合键打包**以及**多列 `ORDER BY` 比较器**按需触发 LLVM JIT，并对编译产物做进程内 LRU 缓存复用。ClickHouse 通过热度计数阈值（`min_count_to_compile_expression`）精准避开一次性短查询的编译惩罚。
3. **松弛算子融合（Relaxed Operator Fusion, ROF）**：
   Peloton/NoisePage（PVLDB 2017）打破“全融合 vs 全向量化”的二元对立，在编译生成的紧循环中刻意插入极小的微批次缓冲区（Stage，约 64～256 行）：在过滤与算术段保持零物化寄存器融合，在进入大表 `HashProbe` 前切为微批次批量计算哈希、发射 `_mm_prefetch` 并触发 SIMD 探测，让 **SIMD 与 JIT 真正联手**。

---

## 3.5 向量化 vs 查询编译：横向对比与工程选型指南

| 对比维度 | 纯列式向量化 + 显式 SIMD | 全查询编译（Data-Centric JIT） | 混合路线（向量化骨架 + 热点表达式 JIT / ROF） |
| --- | --- | --- | --- |
| **算子间数据驻留** | L1d/L2 Cache 列数组（`DataChunk`） | CPU 通用/向量寄存器（仅 Breaker 落地） | 算子间 L1d `DataChunk`，复杂表达式内寄存器融合 |
| **代码维护成本** | 低～中（标准 C++/Rust 模板 + 局部 SIMD 核） | 高（重度依赖 LLVM，生成 IR 构造复杂） | 中等（JIT 严格收敛于表达式、聚合键与排序核） |
| **调试与性能剖析可读性** | 极佳（标准符号表、火焰图按算子清晰分层） | 较差（运行时生成地址，需专用 JIT Profiler 映射） | 良好（主干算子清晰，仅热点表达式为 JIT 符号） |
| **毫秒级短查询启动延迟** | 极低（零编译延迟，亚毫秒冷启动） | 较差（需 Flying Start 或解释器降级兜底） | 极低（按执行次数/代价阈值按需触发并缓存） |
| **复杂嵌套表达式吞吐** | 较弱（子表达式间多次读写中间向量） | 极强（单层寄存器融合，彻底消除中间列） | 很强（JIT 消除表达式树解释与中间向量写回） |
| **SIMD 利用率与哈希预取** | 极强（显式 AVX2/AVX-512 + 64 路批量 Prefetch） | 较弱（复杂分支易破坏自动向量化与预取重叠） | 极强（算子级显式 SIMD 预取 + 表达式级 JIT 融合） |
| **代表开源与工业引擎** | DuckDB、Velox、Apache DataFusion | HyPer、Umbra、SingleStore | ClickHouse、Databricks Photon、PostgreSQL（表达式 JIT） |

**工程选型与避坑指南**：
1. **构建新一代通用分析引擎（嵌入式或存算分离计算层）**：优先以**列式向量化 + Dynamic Dispatch SIMD** 作为底座（参考 DuckDB / Velox / DataFusion），研发可控、调试直观、对随机访存型 Hash Join 友好；待表达式计算成为实测热点后，再增量引入**按需表达式 JIT**（ClickHouse / Photon 模式）。
2. **追求极致内存计算与复杂计算密集型流水线**：采用 **Umbra Flying Start** 式分层编译架构，用 `< 1 ms` 快速后端兜底短查询，同时在长查询中释放全流水线寄存器融合威力。
3. **常见误区辨析**：切勿迷信“JIT 全面吊打向量化”或“手写 SIMD 处处更快”——在 L3 外大表 Hash Join 上，批量软件预取的向量化常反超纯逐行 JIT；而在 1% 极端选择率的复合谓词过滤上，先拆廉价谓词再走 SIMD 全 0 快路径远胜盲目无分支全算。

---

## 本章关键 Takeaway

1. **垂直 SIMD**（AVX2 8 路 / AVX-512 16 路跨行同列）主导过滤与解码，**水平 SIMD** 主导哈希桶指纹并行比对与横向归约；工业引擎普遍用 **Dynamic Dispatch** 兼顾单份二进制可移植性与最新指令集性能。
2. 基于 18 周期的分支误预测惩罚，50% 选择率下无分支 + SIMD 领先传统分支 3～5 倍，而 1%/99% 极端选择率下分支短路更省带宽；生产级过滤应采用**廉价谓词先行 + SIMD 全 0/全 1 快路径**。
3. **HyPer `produce()/consume()`** 将非阻塞算子融合成单层寄存器循环，仅在 Pipeline Breaker 落回内存，彻底消除复杂表达式与窄算子间的 L1/L2 中间数组写回。
4. **LLVM JIT 存在 10～200 ms 固定编译成本**，且在复杂循环中容易丢失 SIMD 与批量预取；现代引擎已收敛为 **Umbra Flying Start 分层热切**、**ClickHouse/Photon 向量化 + 热点表达式 JIT** 与 **Relaxed Operator Fusion** 三大融合路线。

---

## 参考资料

1. Kenneth A. Ross, *Selection Conditions in Main Memory* (ACM TODS 2004)  
   https://dl.acm.org/doi/10.1145/1005566.1005569
2. Orestis Polychroniou, Arun Raghavan, Kenneth A. Ross, *Rethinking SIMD Vectorization for In-Memory Databases* (SIGMOD 2015)  
   https://dl.acm.org/doi/10.1145/2723372.2747645
3. Thomas Neumann, *Efficiently Compiling Efficient Query Plans for Modern Hardware* (PVLDB 2011)  
   https://www.vldb.org/pvldb/vol4/p539-neumann.pdf
4. Timo Kersten, Viktor Leis, Alfons Kemper, Thomas Neumann, Andrew Pavlo, Peter Boncz, *Everything You Always Wanted to Know About Compiled and Vectorized Queries But Were Afraid to Ask* (PVLDB 2018)  
   https://www.vldb.org/pvldb/vol11/p2209-kersten.pdf
5. Timo Kersten, Viktor Leis, Thomas Neumann, *Tidy Tuples and Flying Start: Fast Compilation and Fast Execution of Relational Queries in Umbra* (VLDB Journal 2021)  
   https://db.in.tum.de/~kersten/papers/vldbj21-flyingstart.pdf
6. Prashanth Menon, Todd C. Mowry, Andrew Pavlo, *Relaxed Operator Fusion for In-Memory Databases: Making Compilation, Vectorization, and Prefetching Work Together At Last* (PVLDB 2017)  
   https://www.vldb.org/pvldb/vol11/p1-menon.pdf
7. ClickHouse Official Blog, *JIT in ClickHouse* & *Multi-versioning with TargetSpecific*  
   https://clickhouse.com/blog/clickhouse-just-in-time-compiler-jit
8. Alexander Behm et al., *Photon: A Fast Query Engine for Lakehouse Systems* (SIGMOD 2022)  
   https://dl.acm.org/doi/10.1145/3514221.3526054

> [返回模块总览](./README.md) · [上一篇：查询执行模型、物化与推拉架构](./02-查询执行模型、物化、推拉架构与并行基础.md) · [下一篇：多核并行调度与资源协调](./04-多核并行调度与资源协调（Morsel-Driven与NUMA）.md)
