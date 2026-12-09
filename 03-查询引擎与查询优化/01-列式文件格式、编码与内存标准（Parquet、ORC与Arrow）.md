# 01 列式文件格式、编码与内存标准（Parquet、ORC 与 Arrow）

> [返回模块总览](./README.md) · [下一篇：查询执行模型、物化、推拉架构与并行基础](./02-查询执行模型、物化、推拉架构与并行基础.md)

在现代分析型数据库（OLAP）与数据湖仓架构中，查询执行的速度首先取决于**数据在磁盘和内存中的物理摆放方式**。一条只汇总 2 列指标的分析 SQL，如果底层按行存放，CPU 不得不把整行几十列全部拖进内存和缓存；而即便按列存放，如果磁盘编码无法与 CPU 缓存、SIMD 指令和零拷贝内存布局协同，CPU 依然会被解压与反序列化活活拖垮。

本章围绕现代列式数据底座的四块基石展开：**页内物理布局演进（NSM → DSM → PAX）**、**列式轻量编码与压缩态直接求值**、**磁盘列式双雄（Apache Parquet 与 ORC）及 AI 时代的新演进（Lance）**，以及**内存列式统一标准（Apache Arrow）**。

---

## 1.1 页内物理布局演进：NSM、DSM 与 PAX

假设一张订单表包含 4 列：`id (INT64)`、`country (CHAR(2))`、`tier (INT32)`、`amount (INT64)`，且底层存储以 **16 KB 或 64 KB 数据页（Page）** 为基本 I/O 与缓存管理单位。围绕“同一页内如何排布多行多列”，数据库系统演化出三种经典物理模型。

### 1.1.1 三种页内布局对比

```text
[1] NSM 行存页（N-ary Storage Model，如 PostgreSQL / MySQL InnoDB）
+------------------------------------------------------------------------+
| Page Header | (id1, US, 1, 50) | (id2, CN, 3, 80) | (id3, US, 2, 120)  |
+------------------------------------------------------------------------+
  -> 优点：按主键点查/整行插入只需 1 次页定位。
  -> 痛点：执行 SUM(amount) 时，64B 缓存行中 80% 以上装满无关列，缓存严重污染。

[2] DSM 纯列存（Decomposition Storage Model，如早期 C-Store / MonetDB）
File_id:      [ (rid1, id1), (rid2, id2), (rid3, id3), ... ]
File_country: [ (rid1, US),  (rid2, CN),  (rid3, US),  ... ]
File_amount:  [ (rid1, 50),  (rid2, 80),  (rid3, 120), ... ]
  -> 优点：单列顺序扫描极快，同类型值连续紧致，压缩率极高。
  -> 痛点：拼接多列重构整行（Tuple Reconstruction）需跨文件随机拼装，写入放大重。

[3] PAX 混合行列页（Partition Attributes Across，Ailamaki et al., VLDB 2001）
+------------------------------------------------------------------------+
| Page / Row Group Header (元数据、列偏移量、Min/Max 统计)               |
+------------------+------------------+-----------------+----------------+
| Mini-Page: id    | Mini-Page: ctry  | Mini-Page: tier | Mini-Page: amt |
| [id1, id2, id3]  | [US, CN, US]     | [1, 3, 2]       | [50, 80, 120]  |
+------------------+------------------+-----------------+----------------+
  -> 核心思想：先水平切分行组（Row Group），再在行组内部按列垂直切片。
```

三种布局在关键指标上的工程取舍如下表所示：

| 对比维度 | NSM（行存） | DSM（纯列存） | PAX（混合行列页） |
| --- | --- | --- | --- |
| **OLTP 整行点查与写入** | **最优**（单页命中全列） | 极差（写 1 行触发 $N$ 列分散 I/O） | 良好（同一行组内局部定位） |
| **单列/少列分析扫描** | 极差（读入大量无关列） | **最优**（仅读目标列文件） | **极优**（按列块偏移跳过无关列） |
| **CPU Cache Line 利用率** | 低（缓存行被无关属性污染） | 高（64B 缓存行满载同列值） | **极高**（同列连续且对齐 SIMD） |
| **多列元组重构成本** | 零（天然整行连续） | 高（跨独立文件/表对齐 RowID） | **低**（组内等长/偏移直接对齐） |
| **压缩友好度** | 差（相邻字节类型混杂） | 极高 | **极高**（每个列切片独立选用编码） |
| **典型开源系统** | PostgreSQL、MySQL InnoDB | 早期 MonetDB、C-Store | Parquet、ORC、DuckDB、ClickHouse |

### 1.1.2 为什么现代列式格式全都走向了 PAX

早期 PAX 论文将“水平分组”粒度定在单个 8 KB～64 KB 数据库页内；而现代大数据与分析引擎将这一思想自然放大到了磁盘与对象存储尺度：**Apache Parquet 的 Row Group（128～512 MB）**、**Apache ORC 的 Stripe（64～256 MB）** 以及 **DuckDB 的 Row Group（默认 122,880 行）**，本质上都是大尺度 PAX。

这种架构一举解决了四个工程难题：
1. **列内极致局部性**：同一 Row Group 内每列连续存储，可针对该列的数据分布独立选择最优轻量编码，并完美喂给 AVX2/AVX-512 向量寄存器。
2. **有界元组重构**：一行数据的所有列都被框定在同一个 Row Group 内，不需要像纯 DSM 那样跨海量独立文件做全局 RowID Join。
3. **天然并行切分单位**：每个 Row Group 自包含完整的列块与统计信息，调度器可直接把不同 Row Group 分发给多个 CPU 核心或计算节点无锁并行扫描。
4. **粗细粒度组合裁剪**：Row Group 级元数据支持整块跳过，组内 Page 级偏移又支持按需 Range Read（如 S3 HTTP Range 请求只拉取所需列）。

---

## 1.2 列式轻量编码与压缩态直接求值

列式存储天然把**同一列、同数据类型、值域高度聚集**的数据排在一起，这让数据库可以在应用通用压缩算法之前，先施加极低 CPU 开销的**列式轻量编码（Lightweight Encoding）**。

### 1.2.1 五大核心轻量编码与数值实例

1. **字典编码（Dictionary Encoding）**：将重复度高的变长字符串或宽键映射为紧凑的连续整数编码（Code）。
   - 示例：原始 `country` 列 `["US", "CN", "US", "DE", "US"]`（共 10 字节外加长度头）。
   - 编码后：字典表 `{0: "US", 1: "CN", 2: "DE"}` + 编码流 `[0, 1, 0, 2, 0]`。原本变长的 UTF-8 字符串变为定长整数，通常只需 2～16 bit，且极大降低了后续哈希与比较成本。
2. **游程编码（RLE, Run-Length Encoding）**：将连续重复出现的相同值压缩为 `(值, 连续长度)` 二元组，对排序键或低基数聚集列（如 `status`、`country`、`event_date`）威力惊人。
   - 示例：`[3, 3, 3, ...(连续 5000 个), 1, 1, ...(连续 1200 个)]`。
   - 编码后：`(val=3, run=5000), (val=1, run=1200)`。6,200 个 32-bit 整数（24.8 KB）直接被压成仅 **16 字节**。
3. **位打包（Bit-Packing）**：当一列整数的最大值远小于其声明类型位宽时，按实际所需最小比特数 $b = \lceil \log_2(\max + 1) \rceil$ 紧凑拼接，消除高位全零浪费。
   - 示例：8 个 `INT32` 字典编码 `[0, 5, 2, 7, 1, 3, 6, 4]`，值域 `0..7` 仅需 **3 bit/值**。
   - 编码前：`8 × 32 bit = 256 bit`（32 字节）；位打包后：`8 × 3 bit = 24 bit`（仅 3 字节），空间缩减 **10.7 倍**，且固定步长极易用 SIMD 移位与掩码指令批量解包。
   - 工程中（如 Parquet `RLE_DICTIONARY`）常采用 **RLE / Bit-Packing 混合编码**：遇到连续重复段用 RLE，遇到高熵散列段自动切换 Bit-Packing，避免数据抖动时 RLE 反而膨胀。
4. **差值编码（Delta Encoding）**：对单调递增或局部平滑序列（时间戳、自增 ID、时序指标）仅存首值与相邻差值，再叠加 Bit-Packing。
   - 示例：时间戳 `[1704067200, 1704067202, 1704067205, 1704067206]`（32 字节 `INT64`）。
   - 编码后：基准值 `1704067200` + 差值流 `[+2, +3, +1]`。差值仅需 2 bit 即可表示，结合 Delta-of-Delta（二次差分，如 Facebook Gorilla）连固定采样间隔的时间戳都能压到 1 bit/点。
5. **基准偏移编码（FOR, Frame-of-Reference）**：选取一个数据块（Frame，如 128 行）内的最小值作为基准 `base`，每行存储相对该基准的偏移量 `val - base`，再做 Bit-Packing。
   - 示例：一组聚集价格 `[10002, 10009, 10001, 10015]`。
   - 编码后：`base = 10000` + 偏移 `[2, 9, 1, 15]`（仅 4 bit/值）。
   - **与 Delta 的核心差异**：Delta 解码第 $i$ 行必须从头累加前缀和，不支持随机跳读；而 FOR 的第 $i$ 行等于 `base + offset[i]`，具备 **$O(1)$ 随机访问与无依赖 SIMD 并行解码**能力！

下表汇总了五种轻量列式编码的适用场景与工程特性，便于结合数据分布做精准选型：

| 编码算法 | 典型适用数据分布 | $O(1)$ 随机访问 | 压缩态直接求值能力 | 典型工业落点 |
| --- | --- | --- | --- | --- |
| **Dictionary** | 低/中基数字符串与宽键（国家、状态、类别） | 支持 | **极强**（字典裁剪 + 整数直比/分组） | Parquet、ORC、DuckDB、StarRocks |
| **RLE** | 已排序键、高连续重复值（日期、分区键） | 需配合索引跳段 | **极强**（整段命中/跳过/直接累加） | Parquet、ORC、DuckDB、Vertica |
| **Bit-Packing** | 值域紧凑的小整数、字典编码流、R/D 层级 | 支持 | 强（SIMD 移位掩码批量比对） | Parquet、DuckDB、ClickHouse |
| **Delta** | 单调递增时间戳、自增 ID、平滑时序值 | 不支持（需前缀和） | 较弱（通常需先块级 SIMD 还原） | Parquet `DELTA_BINARY_PACKED`、ClickHouse |
| **FOR** | 局部值域聚集的无序整数、价格、偏移量 | **支持** | 强（`val > X` 转为 `offset > X - base`） | DuckDB、StarRocks、Lucene |

### 1.2.2 为什么列式引擎偏好轻量编码 + LZ4/Zstd 而避开 gzip

数据库压缩追求的不是“最小文件体积”，而是**最小化总查询延迟（磁盘 I/O 时间 + CPU 解压时间）**。现代 NVMe SSD 阵列与并行对象存储预取带宽轻松达到 **3～10 GB/s**，内存带宽更达 **50～200 GB/s**：

- **通用重压缩算法（如 `gzip` / `bzip2`）**：单核解压吞吐通常仅 **200～400 MB/s**。即便它把文件再多压小 15%，CPU 也会在解码阶段瞬间成为死瓶颈，且完全破坏了列内结构，必须整块完整解压后才能做任何过滤。
- **轻量列式编码 + 极速通用压缩（LZ4 / Snappy / Zstd）**：先靠 Dictionary/RLE/FOR/Bit-Packing 拿走 70%～90% 的冗余（解码吞吐达 **数 GB/s 至十余 GB/s**），再按需叠加 **LZ4**（单核解压 3～5 GB/s，偏向热数据低延迟）或 **Zstd**（单核解压 1～1.5 GB/s，压缩比接近 gzip，偏向冷数据与对象存储降本），才能让解压速度追平甚至超过现代 I/O 带宽。

### 1.2.3 压缩态直接求值（Operating Directly on Compressed Data）

轻量编码更深远的红利，在于执行引擎可以**跳过解压，直接在压缩字节流上完成过滤、聚合甚至连接**（Abadi et al., SIGMOD 2006）：

假设 `events` 表的 `country` 列采用 **Dictionary + RLE** 编码，执行如下查询：

```sql
SELECT COUNT(*) FROM events WHERE country = 'US';
```

传统做法需把全部行解压成完整 UTF-8 字符串再逐行 `memcmp`，而具备压缩态求值能力的列式引擎（如 DuckDB、StarRocks、ClickHouse、Velox）执行路径如下：

1. **字典查表与块级短路（Dictionary Filtering）**：只查询该列块的字典一次，将 `'US'` 映射为整数编码 `3`。如果当前 Row Group 的字典中根本不含 `'US'`，**直接以 $O(1)$ 代价整块跳过数百万行**，连 Data Page 都不用读。
2. **RLE 游程直接求值**：扫描压缩游程流。当读到 `(val=3, run=5000)` 时，仅执行 **1 次整数比较** `3 == 3`，命中后直接执行 `count += 5000`——**完全无需在内存中解压出 5,000 个 `"US"` 字符串**；遇到 `(val=1, run=1200)` 则 1 次比较直接跳过 1,200 行。
3. **延伸优化**：
   - **位打包 SIMD 直比**：将目标编码 `3` 复制广播到 256-bit 寄存器，直接在 Bit-Packed 整数流上批量比对。
   - **字典态哈希聚合**：执行 `GROUP BY country` 时，直接以紧凑整数 Code `0..K-1` 作为数组下标做 Direct-Mapped 聚合（零哈希计算），仅在最终输出少量分组结果时回查字典还原字符串。

---

## 1.3 磁盘列式双雄：Apache Parquet 与 ORC 物理格式解剖

在开源大数据与湖仓一体生态（Iceberg、Delta Lake、Hudi、DuckDB、Spark、DataFusion）中，**Apache Parquet** 与 **Apache ORC** 是最核心的两种开放列式文件标准。

### 1.3.1 Parquet 四层物理结构与元数据下推

Parquet 严格遵循大尺度 PAX 布局，并将核心元数据（Footer）置于文件末尾，天然适配 HDFS 与 S3 对象存储的**一次写入、追加不可变（Write-Once, Append-Only）**特性：

```mermaid
flowchart TD
    HDR["File Header (4B Magic: PAR1)"] --> RG1["Row Group 1 (128~512 MB, 水平行分片)"]
    RG1 --> RG2["Row Group 2 ... N"]
    RG2 --> FTR["File Footer (Schema / RowGroup Offsets / Column Stats / 4B Magic: PAR1)"]

    subgraph RG_DETAIL["Row Group 内部列切片结构"]
        CC1["Column Chunk: id"]
        CC2["Column Chunk: country"]
        CC3["Column Chunk: amount"]
    end

    RG1 --> RG_DETAIL

    subgraph PAGE_DETAIL["Column Chunk 内部页结构 (通常 1 MB/Page)"]
        DP0["Dictionary Page (可选字典页)"]
        DP1["Data Page 1 (R/D Levels + 编码值 + Min/Max ZoneMap)"]
        DP2["Data Page 2 ... + Column Bloom Filter (可选)"]
    end

    CC2 --> PAGE_DETAIL
    FTR -. "读取路径: 1. 尾读 Footer -> 2. ZoneMap/Bloom 裁剪 -> 3. Range Read 目标列" .-> RG_DETAIL
```

读取一个 10 GB Parquet 文件执行 `SELECT SUM(amount) FROM t WHERE country = 'US'` 时，执行引擎只需三步：
1. **尾读 Footer**：通过一次小体积 Range Request 读取文件末尾的 `Footer Length` 与 `FileMetadata`，获取完整 Schema、每个 Row Group 的字节起止偏移，以及各列块的 `Min/Max`、`NullCount` 统计信息。
2. **元数据与索引裁剪（Data Skipping）**：先用 Row Group 级 `Min/Max`（ZoneMap）和可选的列级 **Bloom Filter**（针对高基数点查如 `user_id = 'u_9812'`）过滤掉不命中的 Row Group；进一步结合 **Page Index（OffsetIndex / ColumnIndex）** 在 Row Group 内跳过无关的 1 MB Data Page。
3. **列裁剪异步预取**：仅对幸存的 `country` 与 `amount` Column Chunk 发起合并后的异步并发 Range Read，其他数十个无关列一字节都不从磁盘或对象存储拉取。

### 1.3.2 Dremel 嵌套数据扁平化：Definition Level 与 Repetition Level

真实业务数据大量存在半结构化嵌套（JSON、Protobuf、数组与结构体）。Parquet 继承了 Google **Dremel** 论文的核心编码算法，只用两个极小的非负整数——**Repetition Level（重复层级 $R$）** 与 **Definition Level（定义层级 $D$）**，就能将任意深度的嵌套结构无损压平为纯列流，且读取子字段时无需解析兄弟字段。

以如下 3 条包含可选重复字段 `tags` 的嵌套 JSON 记录为例（Schema：`id: required`, `tags: optional repeated string`，因此 `tags` 的最大重复层级 $\max R = 1$，最大定义层级 $\max D = 2$，分别代表 `tags` 列表存在且元素非空）：

```json
Record 1: {"id": 1, "tags": ["vip", "promo"]}
Record 2: {"id": 2, "tags": []}
Record 3: {"id": 3}
```

两条编码规则极度简洁：
- **$R$（Repetition Level）**：当前值是在哪一层 `repeated` 路径上开启了新一次重复。**$R = 0$ 表示一条全新的顶层 Record 开始**；$R = 1$ 表示仍在同一条 Record 的 `tags` 数组内追加下一个元素。
- **$D$（Definition Level）**：从根节点向下，当前路径中有多少个 `optional` 或 `repeated` 字段是实际已定义的。只有当 $D = \max D$ 时，该槽位才真正持有非空值；当 $D < \max D$ 时表示某层祖先为空或数组为空，无需写入物理值，仅保留 `(R, D)` 即可精确区分“数组为空 `[]`”与“字段缺失 `null`”。

压平后，`tags` 列的物理存储流如下（$R$ 和 $D$ 本身再用 RLE/Bit-Packing 压缩，每条记录往往仅占 1～2 bit）：

| 对应记录 | 实际存储值（仅 $D=2$ 写入） | $R$（重复层级） | $D$（定义层级） | 解码含义 |
| --- | --- | --- | --- | --- |
| Record 1 第 1 个标签 | `"vip"` | `0` | `2` | 新记录开始，`tags` 存在且含非空元素 `"vip"` |
| Record 1 第 2 个标签 | `"promo"` | `1` | `2` | 延续同一记录的 `tags` 数组，追加 `"promo"` |
| Record 2 | *(不写值)* | `0` | `1` | 新记录开始，`tags` 列表已定义但为空 `[]` |
| Record 3 | *(不写值)* | `0` | `0` | 新记录开始，整个 `tags` 字段缺失（`NULL`） |

查询引擎只需一个微型有限状态机顺序扫描 `(R, D)` 流，就能百分百无损还原出嵌套 JSON 树；如果只需统计 `COUNT(tags)`，甚至只扫描 $D$ 流统计 $D = 2$ 的个数即可。

### 1.3.3 Parquet vs ORC 对比与 AI 多模态格式演进（Lance）

| 对比维度 | Apache Parquet | Apache ORC（Optimized Row Columnar） |
| --- | --- | --- |
| **水平分片粒度** | Row Group（默认 128～512 MB） | Stripe（默认 64～256 MB） |
| **组内细粒度索引** | Page Index（ColumnIndex + OffsetIndex） | 内置 **Row Index**（默认每 10,000 行一组 Min/Max + 位置） |
| **嵌套数据表示** | Dremel `R/D` 层级扁平化（生态最通用） | 独立 `Present` 位图 + `Length` 流（按树逐列拆分） |
| **生态定位** | 湖仓事实标准（Spark、DuckDB、Iceberg、Delta、DataFusion） | 深度绑定 Hive / Trino 传统数仓与早期 Hive ACID |

**面向 AI 多模态随机点查的边界——为什么出现了 Lance 格式？**

Parquet 与 ORC 为“高吞吐顺序全表扫描”而生，但其 **128～512 MB 大 Row Group** 与变长压缩页设计，在 AI 训练数据打乱（Shuffle）、向量检索回表取原图/文本（`take([row_id_1, row_id_2, ...])`）等**大规模随机点查（Random Access）**场景下暴露了明显短板：
- 要随机取出第 `k` 行的一张 500 KB 图片或 1536 维向量，Parquet 不得不先定位 Row Group、解析页头并顺序解码整页压缩块，导致严重的 I/O 放大与尾部延迟；
- 宽表（上千维特征/多模态 Blob）下 Row Group 内存缓冲区极易 OOM，且追加新特征列必须重写整份 Parquet 文件。

新一代列式格式 **Lance** 通过**打破固定 Row Group 束缚、引入页级固定偏移映射与无碎片随机寻址**，将列式格式的随机点查性能提升了一个数量级以上。关于 Lance 如何重构磁盘物理页与零重写列演进，可延伸阅读[01-Lance文件格式与无RowGroup物理布局](../05-向量与多模数据库实现/LanceDB深度解析/01-Lance文件格式与无RowGroup物理布局.md)。

---

## 1.4 内存列式统一标准：Apache Arrow 与零拷贝生态

Parquet 与 ORC 统治了**磁盘与对象存储**，但在过去十余年间，数据一旦被读入内存，不同系统却各自为政：Spark JVM 用堆内/堆外行块、Pandas 用 NumPy 对象数组、PostgreSQL 用行元组、PyTorch 用 Tensor。每当数据在存储引擎、SQL 引擎与 AI/Python 生态间流转，系统往往要把 **60%～80% 的 CPU 时间白白烧在跨格式序列化与反序列化（Serialization Tax）上**。

**Apache Arrow** 的诞生，正是为了建立一套**跨语言、硬件友好的内存列式统一标准**。

### 1.4.1 Arrow 物理内存布局（64-Byte 对齐与多 Buffer 模型）

与 Parquet 追求“磁盘最小化（允许变长编码与顺序解码）”截然不同，Arrow 追求**“内存零解码开销、$O(1)$ 随机索引与 SIMD 原生对齐”**。以包含 4 行数据的变长字符串列 `["US", NULL, "CN", "DE"]` 为例，Arrow 将其拆分为三块独立、连续且 **64-Byte 对齐（完美契合 CPU 缓存行与 AVX-512 512-bit 向量寄存器）** 的物理内存 Buffer：

```text
逻辑列内容:  row[0]="US" | row[1]=NULL | row[2]="CN" | row[3]="DE"

Buffer 0: Validity Bitmap (位图, 1 bit/行, LSB 优先, 64B 对齐)
+-------------------------------------------------------------------+
| bit0=1 (valid), bit1=0 (NULL), bit2=1 (valid), bit3=1 (valid) ... |
+-------------------------------------------------------------------+

Buffer 1: Offsets Buffer (INT32[N+1], 连续字节起止偏移, 64B 对齐)
+-------+-------+-------+-------+-------+---------------------------+
|   0   |   2   |   2   |   4   |   6   |  (padding to 64B)         |
+-------+-------+-------+-------+-------+---------------------------+
  row[0]: [0,2)   row[1]: [2,2)   row[2]: [2,4)   row[3]: [4,6)

Buffer 2: Values Data Buffer (原始连续字节流, 无指针追踪, 64B 对齐)
+---+---+---+---+---+---+-------------------------------------------+
| U | S | C | N | D | E |  (padding to 64B)                         |
+---+---+---+---+---+---+-------------------------------------------+
```

这种布局带来三重直接硬件红利：
1. **彻底消灭指针追踪（Pointer Chasing）**：传统 `std::vector<std::string>` 或 Python `list` 把每个字符串分散在堆内存各处，遍历时 Cache Miss 频发；Arrow 将全部字节平铺在连续 `Values Buffer` 中，取第 $i$ 行只需两次 $O(1)$ 数组寻址：`start = offsets[i], len = offsets[i+1] - start`。
2. **SIMD 空值掩码协同**：定长整型数组只需 `Validity Bitmap` + `Values Buffer` 两块内存，SIMD 指令可直接加载连续数值做批量运算，最后再与 `Validity Bitmap` 按位与合并空值状态，避免逐行 `if (is_null)` 分支破坏流水线。
3. **Parquet 与 Arrow 的天生互补**：**磁盘用 Parquet/ORC 省空间与 I/O，入内存解码为 Arrow RecordBatch 做极速计算**，构成了现代分析引擎的黄金搭档。

![现代分析底座黄金搭档：Parquet 磁盘列存 vs Apache Arrow 零拷贝内存](../assets/diagrams/parquet-and-arrow-layout.svg)

两者在设计目标上的边界非常清晰：

| 对比维度 | Apache Parquet（磁盘存储标准） | Apache Arrow（内存计算标准） |
| --- | --- | --- |
| **首要优化目标** | 最小化磁盘占用、对象存储成本与网络 I/O | 最小化 CPU 访存延迟、消除解码与序列化税 |
| **编码与压缩** | 深度叠加 Dictionary/RLE/Delta + LZ4/Zstd | 默认非压缩定长/偏移连续 Buffer（可选字典编码） |
| **随机行访问** | 较弱（需定位 Row Group 与解压整页） | **$O(1)$ 直接数组下标寻址**（64B SIMD 对齐） |
| **典型生命周期** | 持久化在 HDFS、S3、本地 NVMe SSD 上 | 驻留于 CPU 内存、GPU 显存与进程间零拷贝传递 |

### 1.4.2 C Data Interface 与跨引擎 $O(1)$ 零拷贝生态

为了彻底终结进程内跨语言的数据拷贝，Arrow 定义了极简且无外部运行时依赖的 **C Data Interface**（仅包含两个标准 C 结构体 `struct ArrowSchema` 与 `struct ArrowArray`）：

```c
struct ArrowArray {
    int64_t length;
    int64_t null_count;
    int64_t offset;
    int64_t n_buffers;
    const void** buffers;      // 直接指向 Validity / Offsets / Values 物理内存地址
    void (*release)(struct ArrowArray*); // 消费者用完后回调的生命周期释放函数
    void* private_data;
};
```

当你在同一个 Python 进程中用 **DuckDB** 查询完 10 GB Parquet，再把结果传给 **Pandas / Polars / PyTorch / LanceDB**，或由 **Apache DataFusion（Rust）** 移交给 **Velox（C++）** 时：
- 生产者只需将指向底层 Buffer 的 `ArrowArray*` 指针交接给消费者，时间复杂度 **$O(1)$**，**零字节内存拷贝、零格式转换**；
- 消费者通过 `release` 回调归还所有权，跨语言内存生命周期安全闭环；
- 而在跨进程/跨节点网络传输场景，**Arrow Flight** 基于 gRPC 直接流式发送 Arrow IPC 内存列块，同样省去了传统 JDBC/ODBC 逐行封包与拆包的巨额 CPU 税，将分布式数据交换吞吐推高一个数量级。

---

## 本章关键 Takeaway

1. **PAX 是现代列式存储的共同归宿**：通过“水平切分 Row Group/Stripe + 组内按列连续切片”，同时兼顾了高缓存行利用率、高压缩比、有界元组重构与无锁并行切分。
2. **轻量编码 + 压缩态求值是列存性能倍增器**：Dictionary、RLE、Bit-Packing、Delta 与 FOR 不仅压小体积，更允许执行器在压缩整数流和游程上直接完成过滤与聚合；通用压缩层首选高解压吞吐的 LZ4/Zstd，而非 CPU 吃紧的 gzip。
3. **Parquet 靠尾置 Footer、ZoneMap/Bloom Filter 与 Dremel `R/D` 编码统治湖仓分析扫描**；而在面向 AI 多模态高并发随机点查时，需要像 Lance 这样打破 Row Group 边界的新格式补位。
4. **Apache Arrow 以 64-Byte 对齐的多 Buffer 布局和 C Data Interface 统一了内存列式世界**：Parquet/ORC 负责持久化存储，Arrow 负责内存中与跨引擎间的 $O(1)$ 零拷贝流转，为下一章的向量化执行引擎铺平了硬件跑道。

---

## 参考资料

1. Anastassia Ailamaki, David J. DeWitt, Mark D. Hill, Marios Skounakis, *Weaving Relations for Cache Performance* (VLDB 2001)  
   https://www.vldb.org/conf/2001/P169.pdf
2. Daniel Abadi, Samuel Madden, Miguel Ferreira, *Integrating Compression and Execution in Column-Oriented Database Systems* (SIGMOD 2006)  
   https://dl.acm.org/doi/10.1145/1142473.1142548
3. Sergey Melnik et al., *Dremel: Interactive Analysis of Web-Scale Datasets* (VLDB 2010)  
   https://research.google/pubs/dremel-interactive-analysis-of-web-scale-datasets/
4. Apache Parquet Documentation, *File Format, Encodings & Page Index Specification*  
   https://parquet.apache.org/docs/file-format/
5. Apache ORC Documentation, *ORC File Format Specification*  
   https://orc.apache.org/specification/ORCv1/
6. Apache Arrow Documentation, *Arrow Columnar Format & C Data Interface*  
   https://arrow.apache.org/docs/format/Columnar.html
7. Andy Pavlo, *CMU 15-721 Advanced Database Systems (Spring 2024): Modern Storage Formats & Compression*  
   https://15721.courses.cs.cmu.edu/spring2024/

> [返回模块总览](./README.md) · [下一篇：查询执行模型、物化、推拉架构与并行基础](./02-查询执行模型、物化、推拉架构与并行基础.md)
