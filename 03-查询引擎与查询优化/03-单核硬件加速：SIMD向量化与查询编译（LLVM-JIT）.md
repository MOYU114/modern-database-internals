# 03 单核硬件加速：SIMD 向量化与查询编译（LLVM JIT）

> [返回模块总览](./README.md) · [上一篇：查询执行模型、物化与推拉架构](./02-查询执行模型、物化、推拉架构与并行基础.md) · [下一篇：多核并行调度与资源协调](./04-多核并行调度与资源协调（Morsel-Driven与NUMA）.md)

上一章我们用列式批处理（`DataChunk`）把算子调用次数压低了 4,000 倍，也让数据乖乖躺进了 CPU 的 L1/L2 缓存里。但如果你打开性能分析工具（`perf`）看单核 CPU，往往会发现一个扎心的事实：**CPU 依然远远没有跑满**。

钱花在了哪里？主要白白漏在了两处：
1. **每次只算一个数，把宽车道当单行道用**：普通 `for` 循环每次只拿 1 个整数做比较或加法，遇到 `if` 猜错方向还要急刹车重来；
2. **算子之间反复“端盘子回冰箱”**：`Filter` 算完把结果写回内存数组，`Project` 再拿出来算完写回，`HashAgg` 再拿出来读一遍——哪怕都在 L1/L2 缓存里，指令搬运也占了大头。

为了堵住这两处漏洞，现代数据库单核执行演化出了两把终极武器：**硬件并行（SIMD 与 GPU SIMT）**，以及 **查询编译（LLVM JIT）**。这一章我们不背名词，顺着五个层层递进的问题，一步步把它们彻底讲透。

---

## 3.1 为什么普通 `for` 循环浪费了 80% 算力？先看懂 SIMD

想象一座 **8 车道的跨海大桥**，每条车道都能并排跑车。但我们平时写的普通标量代码（`for (i = 0; i < n; i++) if (amount[i] > 100) ...`），相当于**每次只放 1 辆车上桥，剩下 7 条车道全程空着**。

现代 CPU 早就内置了“8 车道甚至 16 车道”的宽寄存器，叫 **SIMD（Single Instruction, Multiple Data，单指令多数据）**：**CPU 发 1 条指令，就能同时对一排连续的数据一起算**。
- x86-64 服务器上常见的是 **AVX2（256-bit，一次装 8 个 `int32`）** 和 **AVX-512（512-bit，一次装 16 个 `int32`）**；
- ARM64 服务器上对应 **NEON（128-bit）** 和 **SVE/SVE2（可伸缩宽度）**。

列式 `DataChunk` 把同一列的数据连续排在一起，刚好整整齐齐开上这 8 条车道。

### 3.1.1 两个具体问题，5 秒分清“垂直 SIMD”和“水平 SIMD”

很多人刚接触 SIMD 时最迷糊的一点是：寄存器明明都是一排横着画的格子，怎么一会儿叫“垂直”，一会儿叫“水平”？

把硬件抽象剥掉，其实只看一件事——**运算发生在两个寄存器的“相同下标”，还是同一个寄存器的“不同下标”**：

![一眼分清垂直 SIMD 与水平 SIMD 寄存器车道](../assets/diagrams/simd-vertical-vs-horizontal.svg)

- **问题 A：给 4 行订单同时判断 `amount > 100`，怎么算？**
  把 4 行的 `amount` 装进寄存器 A，把常量 `100` 复制 4 份装进寄存器 B。**下标 `0` 只和下标 `0` 比，下标 `1` 只和下标 `1` 比……通道之间绝不串门**：

```text
【垂直操作（Vertical）：两个不同向量寄存器，在相同 idx 上对齐运算】
下标 idx                     ：     0       1       2       3
寄存器 A（连续 4 行的 amount）：  [  50  |  200  |   80  |  300  ]
                                    ↓       ↓       ↓       ↓      ← 1 条指令，4 路互不干扰
寄存器 B（常量 100 广播 4 份）：  [ 100  |  100  |  100  |  100  ]
                                    ↓       ↓       ↓       ↓
结果掩码寄存器 C             ：  [ 假(0)| 真(1) | 假(0) | 真(1) ]  → 第 1、3 行命中
```

  因为每个通道上下对齐、零跨线搬运，CPU 通常 **1 个时钟周期**就能做完。过滤（`WHERE`）、列算术（`price - discount`）、`SUM` 批内累加和定长解码（Bit-Packing 解包）全靠它。

- **问题 B：现在要把上面 4 个数 `[10, 20, 30, 40]` 加成一个总金额 `100`，怎么算？**
  这时没法各算各的了，必须让**同一个寄存器里不同下标 `idx` 的元素横着两两折叠相加**：

```text
【水平操作（Horizontal）：同一个向量寄存器，在不同 idx 之间跨通道归约】
下标 idx    ：   0    1    2    3
寄存器初始值： [ 10 | 20 | 30 | 40 ]
                  └──+──┘   └──+──┘    ← idx(0)+idx(1), idx(2)+idx(3) 跨通道相加
第 1 步折叠 ： [   30    |   70    ]
                      └───+───┘        ← 再次横向折叠
最终标量总和： [        100        ]   ← 4 个数归约成 1 个标量
```

  跨通道交互需要硬件内部走线（在 AVX2 里还要跨越两个 128-bit 半区的壁垒），延迟比垂直指令高得多。

> **数据库与 AI Infra 算子共享的黄金铁律**：无论写数据库的 `SUM` 聚合，还是写 AI Infra 的矩阵乘 / Softmax 归约，**主循环里必须全程保持“垂直累加”（两个向量寄存器同 `idx` 相加）**，千万别在循环体里反复做水平求和；只在整个大循环彻底跑完的最后一刻，才做**一次**水平归约，把寄存器里的 8 个局部和折叠成最终的 1 个标量。

顺便提一个数据库里特别巧妙的“组合技”——**Google SwissTable 哈希桶探测**（DuckDB、ClickHouse 等高性能哈希表都在用）：
假设我们要在哈希表里查 **1 个键** `user_id = 42`（它对应的 1 字节短指纹是 `0x7A`），而这个哈希桶里紧挨着放了 16 个槽位的指纹。不用写 `for` 循环查 16 次，而是把 `0x7A` 复制 16 份，**先用 1 条极快的垂直比对指令（`_mm_cmpeq_epi8`）在相同 `idx` 上一拍即合，再抽成 1 个 16-bit 整数**，瞬间揪出匹配的槽位：

```text
目标指纹（广播 16 份）： [ 7A | 7A | 7A | 7A | ... | 7A ]
                           ==   ==   ==   ==         ==    ← 垂直同 idx 比对（1 周期）
哈希桶 16 个槽位 Tag ： [ 12 | 7A | 00 | 9F | ... | 7A ]
抽取 16-bit 候选掩码 ：  0b1000...0010                     → 直接核验槽位 1 和 15，其余跳过！
```

### 3.1.2 8 行数据手走一遍：AVX2 过滤是怎么把结果抠出来的？

知道了垂直比对，下一个自然问题是：**“比完之后得到一堆 `0xFFFFFFFF` 和 `0`，怎么把命中的行号塞进 `Selection Vector`？”**

用 8 行具体数据走一遍（过滤条件 `status == 1 AND amount > 100`），3 步就能看懂：

| 下标 `i + bit` | `0` | `1` | `2` | `3` | `4` | `5` | `6` | `7` |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `status`（`== 1`？） | `1` (真) | `0` (假) | `1` (真) | `1` (真) | `0` (假) | `1` (真) | `1` (真) | `1` (真) |
| `amount`（`> 100`？） | `50` (假) | `200` (真) | `150` (真) | `80` (假) | `300` (真) | `120` (真) | `40` (假) | `250` (真) |
| 垂直按位与 `m_all` | `0` | `0` | **`全 1`** | `0` | `0` | **`全 1`** | `0` | **`全 1`** |

1. **压成 1 个字节的位掩码**：1 条 `_mm256_movemask_ps` 指令把 8 个通道的符号位抽出来，直接拼成 `mask = 0b10100100`（最低位对应下标 0，因此第 2、5、7 位是 1）。
2. **全 0 秒跳过**：如果 8 行全不命中，`mask == 0`，一条 `continue` 整批跳过，连内存写都省了。
3. **只循环命中次数**：用硬件指令 `ctz`（数尾部几个 0）定位最低的那个 1，写完后把该位清零——这里只有 3 个 1，所以循环 **3 次**（而不是 8 次）就精准拿到 `sel_vec = [2, 5, 7]`。

> 如果硬件升级到 **AVX-512**，不仅一次比较 **16 行**，甚至连上面第 3 步的循环都能省掉——一条 `_mm512_mask_compressstoreu_epi32` 指令就能按 16-bit 掩码把命中下标一次性紧缩写回内存。

<details>
<summary>点击展开：上述 8 行流程对应的完整 AVX2 C++ Intrinsics 代码（进阶参考）</summary>

```cpp
#include <immintrin.h>
#include <cstdint>

size_t simd_filter_avx2(const int32_t* status, const int32_t* amount,
                        size_t n, int32_t paid_val, int32_t min_amount,
                        uint16_t* sel_vec) {
    const __m256i v_paid = _mm256_set1_epi32(paid_val);
    const __m256i v_min  = _mm256_set1_epi32(min_amount);
    size_t out_idx = 0, i = 0;

    // 垂直 SIMD 主循环：每步处理 8 个 int32（256-bit）
    for (; i + 8 <= n; i += 8) {
        __m256i v_st  = _mm256_loadu_si256(reinterpret_cast<const __m256i*>(status + i));
        __m256i v_amt = _mm256_loadu_si256(reinterpret_cast<const __m256i*>(amount + i));

        __m256i m_st  = _mm256_cmpeq_epi32(v_st, v_paid);
        __m256i m_amt = _mm256_cmpgt_epi32(v_amt, v_min);
        __m256i m_all = _mm256_and_si256(m_st, m_amt);

        // 将 8 路结果压成 8-bit 掩码 (0x00 ~ 0xFF)
        uint32_t mask = static_cast<uint32_t>(_mm256_movemask_ps(_mm256_castsi256_ps(m_all)));
        if (mask == 0) continue; // 全未命中，整批跳过

        while (mask != 0) {
            uint32_t bit = static_cast<uint32_t>(__builtin_ctz(mask));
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

</details>

### 3.1.3 工业界怎么把 SIMD 写进大型数据库？

实际工程中并不是所有算子都手写汇编，主流开源引擎按性价比分了三层：
- **编译器自动向量化（Auto-Vectorization）**：写干净的紧凑循环并加上 `__restrict__` 提示，交给 GCC/Clang 自动生成 SIMD。零维护成本，DuckDB/Velox 用它覆盖大多数简单算术核；缺点是一遇到分支或间接下标就会静默失效。
- **显式手写 Intrinsics**：针对 Bit-Unpacking、过滤掩码压缩、哈希桶指纹探测等关键热路径手写 `_mm256_*` / `_mm512_*` 或借助 `xsimd`/Google Highway 封装。
- **多版本动态分派（Dynamic Dispatch）**：一套安装包要跑在老旧 SSE4.2 机器和最新 AVX-512 机器上怎么办？ClickHouse（`TargetSpecific`）和 Velox 会在编译时把同一个核心函数自动编译出 SSE4.2 / AVX2 / AVX-512 多份机器码，进程启动时探测宿主机 CPUID，自动把函数指针挂到当前机器支持的最高版本。

---

## 3.2 延伸到 GPU：SIMT 和 CPU SIMD 到底有什么区别？

理解了 CPU SIMD，再看 GPU 的 **SIMT（Single Instruction, Multiple Threads，单指令多线程）** 以及大模型 AI Infra 算子，就会有一种“原来是一回事”的通透感。

用一个画面记住两者的差别：
- **CPU SIMD** 像 **1 辆能装 8 个集装箱的大卡车**：只有一个司机（1 个线程），司机必须自己操心把 8 个箱子码齐、处理装不满的零头。
- **GPU SIMT** 像 **32 辆编队行驶的小车（NVIDIA CUDA 称为 Warp；AMD 为 64 辆 Wavefront）**：硬件只配 1 名领航员统一发号施令（共享指令发射器 PC），但每辆车有自己的油箱和仪表盘（独立标量寄存器 + 执行掩码 Active Mask）。开发者只需写“**1 辆车怎么开**”的普通标量代码，硬件自动把 32 辆车锁步拉齐一起跑。

![GPU SIMT 束分化与 PCIe 传输墙全景](../assets/diagrams/gpu-simt-warp-divergence.svg)

| 优化视角 | CPU SIMD（AVX2 / AVX-512） | GPU SIMT（CUDA 32 线程 Warp） | 底层完全同源的优化法则 |
| --- | --- | --- | --- |
| **垂直逐元素计算** | 两个寄存器同 `idx` 并行算 `C[idx] = A[idx] + B[idx]` | 32 个线程各自算 1 行（要求连续内存**合并访存 Coalesced Access**，和列存连续数组一模一样） | 零跨通道通信，直接打满内存带宽 |
| **水平跨通道归约** | 同一寄存器不同 `idx` 逐级折叠（Horizontal Sum） | 同 Warp 的 32 个线程用 **Warp Shuffle（`__shfl_down_sync`）** 在寄存器间 5 步直接归约（$\log_2 32 = 5$），绕过慢速共享内存 | 既是 GPU 数据库 `SUM` 核心，也是 AI Infra Softmax / LayerNorm 核心 |
| **遇到 `if/else` 分支** | **分支预测失败**，冲刷流水线白丢约 18 个周期 | **束分化（Warp Divergence）**：如果车队里一半左转、一半右转，只能先让左转的过、右转原地等，再换右转的过——**串行跑两遍，吞吐腰斩** | 都靠**无分支掩码**或**预先按过滤列排序/聚簇**提高一致性来化解 |

下面这 6 行 CUDA 代码，就是 GPU SIMT 版的“水平折叠求和”——32 个线程先各自垂直累加完自己的 `val`，最后 5 步直接从隔壁线程寄存器里抓数相加，连共享内存都不用碰：

```cpp
// GPU SIMT 水平归约：5 步 Warp Shuffle 把 32 个线程的局部和 val 折成 1 个总和
__device__ __inline__ float warp_reduce_sum(float val) {
    for (int offset = 16; offset > 0; offset >>= 1) {
        val += __shfl_down_sync(0xFFFFFFFF, val, offset); // 直接从 (tid + offset) 寄存器抓值
    }
    return val; // 结束后 lane 0 拿到全部 32 路总和
}
```

> **那为什么今天大多数 OLAP 数据库还跑在 CPU 上，没全搬去 GPU？**
> 卡脖子不在 GPU 算力，而在 **PCIe 传输通道**：GPU 显存（HBM）内部带宽高达 **2～3 TB/s**，但主机内存把数据搬进 GPU 的 PCIe Gen4 x16 通道只有约 **32 GB/s**（Gen5 约 64 GB/s）。如果只是扫一遍几百 GB 的表做个简单 `WHERE + SUM`，光跨 PCIe 搬数据的耗时就把算力红利吃光了。因此 GPU SIMT 在数据领域真正吃香的是**显存常驻热数据、高算力密集型负载**：比如超大规模 **GPU 向量检索（NVIDIA cuVS / CAGRA）**、复杂多表关联，以及通过 Apache Arrow 零拷贝让数据全程留在显存里的 **RAPIDS cuDF / Spark-RAPIDS** 分析与 AI 特征管道。

---

## 3.3 写个 `if` 有多慢？分支与无分支的真实账本

聊完 SIMD 和 SIMT，回到 CPU 上一个反直觉的经典问题：**为什么把一句平平无奇的 `if (cond) out[k++] = i;` 改成看起来更笨的无分支写法 `out[k] = i; k += cond;`，有时能快 3～5 倍？**

原因在现代 CPU 的**流水线与分支预测**。CPU 为了跑得快，遇到路口（`if` 分支）不会停下来等条件算完，而是**提前猜一个方向一脚油门冲进去**。
- 如果猜对了，丝滑通过；
- 如果猜错了，冲进去的十几条半成品指令全部作废，必须**急刹车倒车重来**——现代超标量 CPU 一次猜错的代价大约是 **18 个时钟周期**。

用 Kenneth Ross（ACM TODS 2004）的经典结论算两笔极简账，你就彻底知道什么时候该用无分支、什么时候反而该用 `if`：

1. **选择率在 50% 左右（最难猜）——无分支吊打 `if` 3～5 倍**：
   - **写 `if`**：每次相当于抛硬币，一半概率猜错！光误预测惩罚每行就要白亏 $0.5 \times 18 = 9$ 个周期，加上正常计算共 **11～12 周期/行**。
   - **标量无分支**：压根没有路口可猜，稳定在 **2.5～3 周期/行**；叠加上文的 AVX2 8 路 SIMD 更是压到 **0.5～1 周期/行**。
2. **选择率极低（1%）或极高（99%）——`if` 反而可能反超**：
   - 当只有 **1%** 的行命中时，CPU 闭着眼睛猜“不命中”就有 99% 的准确率，平均惩罚骤降到 $0.01 \times 18 = 0.18$ 周期！
   - 更关键的是**短路效应**：遇到 `A AND B` 且 `A` 很便宜（命中 1%）、`B` 很贵（如正则匹配字符串），写 `if` 能直接跳过 99% 的 `B`；傻乎乎用无分支 `A & B` 反而把 100% 的 `B` 全算了一遍。

> **现代引擎“两头吃红利”的实用套路**（DuckDB、Velox、DataFusion）：先把便宜且过滤率高的条件拆出来单独算，产出紧凑的 `Selection Vector` 后，只对命中的少量行去算昂贵条件；而在单列扫描内部，用上文演示的 **SIMD 位掩码 + `if (mask == 0) continue;` 全 0 快路径**——50% 选择率下零分支风暴，1% 选择率下一次跳过 8/16 行！

---

## 3.4 SIMD 已经飞快了，为什么还要搞 LLVM JIT 查询编译？

到这里，单个算子已经快到贴近硬件极限了。那为什么学术界（HyPer / Umbra）和工业界（ClickHouse / Photon / PostgreSQL）还要大费周章引入 **LLVM JIT 查询编译**？

在聊数据库怎么用它之前，先把名字拆开讲透——**它到底是不是 LLVM 这个编译器的“即时编译（Just-In-Time）”？**

### 3.4.1 先把概念讲明白：什么是 LLVM？什么是 JIT（即时编译）？

**是的，正是 LLVM 编译器基础设施的即时编译能力！** 拆成三个词立刻看清本质：

1. **JIT（Just-In-Time Compilation，即时编译）**：平时写 C/C++ 是 **AOT（Ahead-of-Time，预先编译）**——程序发布前就已经编译成了固定的机器码；而 **JIT 是在程序运行过程中，把刚刚收到的动态代码（比如 JVM 里的 Java 字节码、浏览器 V8 里的 JS，或者数据库刚刚收到的那条 SQL 计划）当场在内存里编成宿主机原生 CPU 机器码，再拿函数指针直接跳进去执行**。
2. **LLVM（模块化编译器基础设施）**：Clang、Rust、Swift 底层共用的明星编译器框架。它把编译过程优雅地拆成三段：**前端（把不同语言翻译成统一的中间表示 LLVM IR）→ 优化器（中端 Pass：内联、死代码消除、常量传播、循环展开）→ 后端（针对 x86-64 / ARM64 生成极致机器码）**。
3. **数据库里的 LLVM JIT（ORC JIT / MCJIT）**：数据库**并不是**把 SQL 拼成 `.cpp` 文件再去启动外部 `clang` 进程（启动进程和磁盘 I/O 太慢了），而是**直接把 LLVM 编译库链接进数据库进程内部**！收到 SQL 后，数据库自己充当“前端”，用 `IRBuilder` API 直接在内存里吐出 **LLVM IR（与 CPU 无关的强类型类汇编中间代码）**，交给内嵌的 LLVM 优化器与 **ORC JIT 后端** 直接编出 x86-64 / ARM64 机器码并写入可执行内存页，最后拿到一个 C 函数指针直接调用——全程纯内存完成，就像执行一条为当前 SQL 量身手写的 C++ 函数！

**为什么数据库偏偏需要 JIT，而不能在发布数据库时就 AOT 编好？**  
因为编译数据库软件本身时，开发者根本不知道未来用户会建什么表、有哪些列类型、会拼出什么奇奇怪怪的公式（如 `amount * (1.0 - discount) + tax`）。所以传统解释器只能写“万能通用代码”（满屏 `switch(column_type)`、虚函数分发和中间数组）；而 **LLVM JIT 在运行期收到 SQL 的那一瞬间，表 Schema、列类型、常量和表达式全部尘埃落定**，直接硬编码进机器码里，把类型判断和中间数组一网打尽！

![数据库里的 LLVM JIT 即时编译到底是怎么工作的](../assets/diagrams/llvm-jit-query-compilation.svg)

理解了“LLVM JIT 就是把刚收到的 SQL 在内存里即时编成原生机器码”，再看一条稍复杂一点的分析 SQL，就能秒懂它为什么能补上纯向量化的最后一块短板：

```sql
SELECT o.user_tier, SUM(o.amount * (1.0 - o.discount)) AS net_rev
FROM orders o
JOIN dim_region r ON o.region_id = r.id
WHERE o.created_at >= '2026-01-01' AND o.status = 'PAID'
GROUP BY o.user_tier;
```

在纯向量化引擎里，即便每个小批次都能放进 L1/L2 缓存，执行过程也像流水线厨师：**切完菜装盘放进冷柜（写出 `sel_vec`）→ 下一位拿出来算完 `1.0 - discount` 写回中间数组 → 再拿出来乘 `amount` 写回 `tmp_net_rev` → 再拿出来做 `HashProbe` → 最后再拿出来 `HashAgg`**。每一道工序之间，都要多跑一轮循环、多读写一次 L1/L2 缓存。

### 3.4.2 核心思路：架一口“定制大锅”，把数据全程留在 CPU 寄存器

Thomas Neumann 在 **HyPer** 论文（PVLDB 2011）中提出了 **Data-Centric（以数据为中心）查询编译**：
**别按算子把菜盛进盛出了！干脆在执行前针对这条 SQL 现场生成一段原生机器码，把 `Scan → Filter → HashProbe → Project → HashAgg` 融合成单层紧密 `for` 循环——一行数据一旦加载进 CPU 寄存器，就一口气算完所有表达式并穿过全部非阻塞算子，直到撞上必须存盘/建表的 Pipeline Breaker（如 `HashBuild`、`Sort`）才落回内存。**

对照下面这张“火山拉模式 vs 推模式编译融合”同色系对照图，每一段融合后的循环代码是怎么从算子直译出来的，一眼就能看明白：

![控制流大反转：Pull 拉模式（Volcano）vs Push 推模式与查询编译代码融合](../assets/diagrams/pull-vs-push-compiled-model.svg)

直接对比编译前后的代码长什么样，一眼秒懂差距：

```cpp
// ==================== 编译前：向量化按算子分步跑（反复读写中间数组） ====================
filter_op.execute(chunk, sel_vec);                           // 写出 sel_vec
project_op.execute(chunk, sel_vec, tmp_net_rev);             // 算出 net_rev 写回中间数组
hash_probe_op.execute(chunk, sel_vec, build_ht, probe_sel);  // 再读 sel_vec 写 probe_sel
hash_agg_op.execute(chunk, probe_sel, tmp_net_rev, agg_ht);  // 再读 tmp_net_rev 累加

// ==================== 编译后：JIT 融合成单层紧密循环（零中间数组！） ====================
void compiled_pipeline_2(const OrdersMorsel& m, const RegionHT& build_ht, AggHT& local_agg) {
    for (size_t i = 0; i < m.row_count; ++i) {
        if (m.created_at[i] < DATE_2026_01_01 || m.status[i] != PAID) continue;
        if (!build_ht.contains(m.region_id[i])) continue;

        // net_rev 全程在 CPU 浮点寄存器里算完直接喂给哈希表，彻底消灭中间列！
        double net_rev = static_cast<double>(m.amount[i]) * (1.0 - m.discount[i]);
        local_agg.add(m.user_tier[i], net_rev);
    }
}
```

### 3.4.3 它是怎么自动拼出上面这段代码的？`produce()` / `consume()` 4 步走查

初学者常疑惑：“数据库里算子千变万化，怎么自动生成上面那段 `for` 循环？”

HyPer 的解法异常优雅：**编译期**每个算子都不处理数据，只干一件事——像拼乐高一样往同一份代码缓冲区里吐代码，靠一对回调 `produce()`（向下找源头）和 `consume()`（向上拼逻辑）两趟走完：

```text
以 3 个算子 HashAgg → Filter → TableScan 为例（在扫第一行数据之前，先拼出目标代码）：

[第 1 趟：自顶向下 produce()，一路找到最底层的扫描源头]
  1. HashAgg.produce()   → 呼叫子算子 Filter.produce()
  2. Filter.produce()    → 呼叫子算子 TableScan.produce()

[第 2 趟：自底向上 consume()，逐层把逻辑内联进同一层 for 循环]
  3. TableScan 吐出循环头： "for (size_t i = 0; i < n; ++i) {"
     └─ 回调父算子 Filter.consume()，吐出： "  if (!(created_at[i] >= ... && status[i] == PAID)) continue;"
        └─ 回调父算子 HashAgg.consume()，吐出： "  groups[user_tier[i]] += amount[i];"  ← 抵达 Breaker 停止
  4. 回调依次返回，TableScan 补上右大括号："}"
```

遇到 `HashJoin` 这种双输入算子时，它的 `produce()` 会先驱动 Build 端拼出“建表循环（Pipeline 1）”，再驱动 Probe 端拼出“探测循环（Pipeline 2）”，天然按 Pipeline Breaker 自动切段。

<details>
<summary>点击展开：HyPer `produce()/consume()` 编译器代码生成骨架（进阶参考）</summary>

```cpp
// 编译期代码生成基类：不处理业务数据，只负责向 IR/C++ 代码流 emit 目标代码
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

</details>

### 3.4.4 为什么不能对所有 SQL 无脑开 LLVM？三大现代融合解法

定制大锅虽然炒菜快，但**“现场造一口锅”本身要花时间**——把查询计划翻译成 LLVM IR 再跑完 `-O2` 优化编译，简单查询要 **10～30 ms**，复杂多表查询要 **50～200 ms**（如果早年转译成 C++ 再调外部 Clang 甚至要数百毫秒）。

算两笔账立刻明白问题在哪（假设编译花 `30 ms`，执行快 **2 倍**）：
- **炒盘小青菜（10 万行短查询）**：向量化 `0.8 ms` 跑完；开 LLVM 变成 `30 + 0.4 = 30.4 ms`——**反而慢了 38 倍**！
- **办百桌流水席（1 亿行大查询）**：向量化跑 `800 ms`；开 LLVM 变成 `30 + 400 = 430 ms`——**净省 370 ms（快了近一倍）**。

不仅如此，CMU 与 TUM 在 VLDB 2018 联合论文中还发现纯逐行 JIT 有两个隐藏盲区：**循环体里一旦混进分支和哈希查找，LLVM 自动 SIMD 往往直接罢工**；而且面对超过 L3 缓存的大哈希表，逐行查表会不断卡死在内存延迟（80～100 ns）上，反而不如向量化一次算 64 行哈希再批量发射软件预取（`_mm_prefetch`）快。

正因如此，现代数据库不再二选一，而是收敛出了三条“既要又要”的融合路线：

1. **分层热切换（Umbra Flying Start）**：HyPer 的继任者 Umbra 自研了一个 `< 1 ms` 的极速直出后端，查询一来立刻开跑；只有当系统发现这条 SQL 跑超了 50 ms，才在后台异步请 LLVM `-O3` 编译极致版本，下一个数据块无缝切换。
2. **向量化当骨架 + 只对热点表达式开 JIT（ClickHouse / Databricks Photon / PostgreSQL）**：算子主干保留列式向量化（稳吃显式 SIMD 与批量预取），只把复杂算术表达式（如 `(a*b+c)/(d-e)`）、多列 `GROUP BY` 键打包和 `ORDER BY` 比较器按需交给 LLVM 编译并放进缓存复用。比如 ClickHouse 通过 `min_count_to_compile_expression` 设门槛，一次性的短查询压根不触发编译。
3. **松弛算子融合（Relaxed Operator Fusion, ROF）**：在 JIT 生成的紧循环中间刻意插一个极小的微批次缓存（64～256 行）——简单过滤和算术保持寄存器融合，临进大表 `HashProbe` 前切回微批次做 SIMD 和批量预取，让 SIMD 和 JIT 强强联手。

---

## 3.5 一张表看懂怎么选：向量化 vs 查询编译 vs 混合路线

| 对比维度 | 纯列式向量化 + 显式 SIMD | 全查询编译（Data-Centric JIT） | 混合路线（向量化骨架 + 热点表达式 JIT / ROF） |
| --- | --- | --- | --- |
| **数据停留在哪** | L1/L2 缓存的列数组（`DataChunk`） | CPU 寄存器（仅 Breaker 落地） | 算子间 L1 `DataChunk`，复杂表达式内寄存器融合 |
| **毫秒级短查询体验** | 极佳（零编译开销） | 较差（需 Flying Start / 解释器兜底） | 极佳（按热度阈值按需编译并缓存） |
| **复杂嵌套表达式吞吐** | 较弱（中间列反复读写） | 极强（全程寄存器算完） | 很强（JIT 消除表达式解释开销） |
| **SIMD 与大哈希表预取** | 极强（显式 AVX2/512 + 批量预取） | 较弱（复杂循环易丢失向量化与预取） | 极强（两者兼得） |
| **研发与调试成本** | 低～中（火焰图清晰按算子分层） | 高（重度依赖 LLVM，调试困难） | 中等（JIT 严格收敛于表达式与聚合核） |
| **代表开源引擎** | DuckDB、Velox、Apache DataFusion | HyPer、Umbra、SingleStore | ClickHouse、Databricks Photon、PostgreSQL |

**一句话工程选型建议**：如果要从零搭建新一代分析引擎，最稳妥的路线永远是**先用“列式向量化 + 多版本动态 SIMD”打牢底座**（研发可控、调试清晰、短查询与大哈希表通吃），等线上火焰图证明复杂表达式成为明显瓶颈时，再像 ClickHouse / Photon 一样增量接入**按需表达式 JIT**。

---

## 本章关键 Takeaway

1. **垂直 SIMD**是两个向量寄存器在**相同 `idx`** 上对齐算（1 周期、零跨线），**水平 SIMD**是同一个向量寄存器在**不同 `idx`** 之间做归约；数据库与 AI Infra 算子共享同一条铁律——**循环内全程垂直累加，循环外只做一次水平归约**。
2. **GPU SIMT（Warp）**把 32 个逻辑线程锁步打包，其合并访存、**Warp Shuffle 5 步树形归约**和 **Warp Divergence（束分化）** 与 CPU SIMD 的列存布局、水平归约、分支误预测完全同源；数据库是否上 GPU 往往取决于能否绕过 **PCIe 带宽墙**。
3. CPU 一次分支预测猜错约赔 **18 个周期**：50% 选择率下无分支 + SIMD 快 3～5 倍，1%/99% 极端选择率下分支短路反超；最佳实践是**廉价高选择率谓词先行 + SIMD 全 0/全 1 快路径**。
4. **HyPer `produce()/consume()`** 用单层寄存器融合循环消灭算子间中间数组写回，但 LLVM 存在 **10～200 ms** 固定编译账；现代引擎已收敛到 **Umbra Flying Start**、**ClickHouse/Photon 按需表达式 JIT** 与 **ROF** 三条混合路线。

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

> [返回模块总览](./README.md) · [上一篇：查询执行模型、物化与推拉架构](./02-查询执行模型、物化、推拉架构与并行基础.md) · [下一篇：多核并行调度与资源协调](./04-多核并行调度与资源协调（Morsel-Driven与NUMA）.md)
