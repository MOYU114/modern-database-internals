# 01 Lance 文件格式与无 Row Group 物理布局

> [返回向量专题总览](../README.md) · [LanceDB 总览导读](../04-LanceDB与Lance列式格式初探.md) · [下一章：表层机制：Fragment、Manifest与动态更新](./02-表层机制：Fragment、Manifest与动态更新.md)

---

## 1. 问题起点：为什么 Apache Parquet 在 AI 与向量负载下失效

过去十余年，**Apache Parquet** 几乎是数据湖与 OLAP 分析领域的事实标准文件格式。它的物理设计高度契合传统 BI 聚合查询：扫描少数几列、一次读取数百万行、追求极高的压缩比与顺序吞吐。然而，当工作负载转向**多模态 AI 训练、向量近邻检索（ANN）与 RAG 上下文回表**时，访问模式发生了本质变化——系统不仅需要全表顺序扫描，更需要高频执行**按行号批量随机点查（`take(row_indices)`）**。

在 Parquet 的三层嵌套物理布局（`File -> Row Group -> Column Chunk -> Data Page`）下，随机点查会触发严重的**读放大（Read Amplification）**与**解码放大（Decode Amplification）**，其结构性根因有三点：

1. **Row Group 的跨列强耦合**：Parquet 强制将所有列按行切分为固定大小的 Row Group（常见配置为 128 MB～1 GB）。当表中同时包含轻量标量列（如 `int64`、`timestamp`）与重型多模态列（如 1536 维 `Float32` 向量占 6 KB，或单张 200 KB 的图像 Blob）时，Row Group 的大小陷入两难：
   - 若维持 128 MB 目标体积，单个 Row Group 仅能容纳几百行图像，导致标量列的压缩字典与 RLE 编码完全失效，元数据（Footer 中的 `ColumnChunkMetaData`）急剧膨胀；
   - 若为了保证标量列拥有数十万行而扩大 Row Group，单个 Row Group 的体积将膨胀至数十 GB，破坏对象存储的分片并发与内存缓冲上限。
2. **压缩 Data Page 无法行级随机定位**：Parquet 的每个 Column Chunk 内部由多个压缩 Data Page（通常 1 MB 左右）构成，使用字典编码、RLE、Bit-Packing 再叠加 Zstd/Snappy 块级压缩。即便借助可选的 `OffsetIndex`（Page Index）定位到目标行所在的 Data Page，读取器也必须拉取并解压**整个 Data Page**，再从页首线性解码到目标行偏移，才能取出短短一行数据。
3. **Dremel 嵌套编码对宽向量与复杂结构的拆解开销**：Parquet 采用 Dremel 的 Repetition Level 与 Definition Level 流来表达嵌套列表和结构体。对于包含高频空值或深层嵌套的文本 Chunk、多模态特征数组，随机还原单条记录往往需要同步解码多个辅助位流，无法直接通过定长偏移一步算址。

在 RAG 检索与模型训练场景中，上述瓶颈会直接放大为系统级性能灾难：

- **RAG Top-K 回表**：向量索引筛选出分散在不同位置的 100 条高相关行号，若底层存储在 Parquet 中，每条命中行可能落入不同 Row Group 的不同 Data Page，导致实际读取和解压的数据量比有效载荷高出 **2～3 个数量级**。
- **深度学习 Epoch Shuffle**：分布式训练器在每个 Epoch 对全量样本做全局随机打乱（Global Random Shuffle），访问轨迹高度离散。Parquet 无法高效承接随机读，工程上往往被迫额外维护 WebDataset（TAR 顺序包）或昂贵的内存缓存副本，丧失了列裁剪与 SQL 过滤能力。

**Lance File Format v2** 的设计目标正是从文件格式底层打破这一僵局：**在保持与 Parquet 同等级别的顺序扫描吞吐与压缩率的前提下，将随机点查的 I/O 放大压低至理论下界（固定宽度列 $\le 1$ 次 I/O，变长列 $\le 2$ 次 I/O）**。

---

## 2. 彻底取消 Row Group：独立分页与两层编码解耦

Lance v2（包含 v2.0 与 v2.1+ 演进版本）最核心的架构革新，是在文件物理层**彻底取消 Row Group 概念**，并将编码体系严格解耦为**结构化编码（Structural Encoding）**与**压缩编码（Compressive Encoding）**两个正交维度。

### 2.1 取消 Row Group 后的列级独立分页

在 Lance v2 文件中，每一列完全独立地按自身字节预算进行分页（默认单页目标容量约为 8 MiB），列与列之间不再受统一的物理行边界束缚：

- **高频标量列**（如 `int32` 状态码、日期）：单页可容纳数百万行，既能充分享受字典、RLE 或 Bit-Packing 压缩红利，又无需受同行大字段的体积拖累。
- **高维向量列与大文本列**：单页可能仅容纳数千行，但每一页的元数据都精确记录了该页覆盖的起始顶层行号（Page Priority / Row Offset Range）以及在文件中的字节偏移与长度。
- **列裁剪与并行调度彻底解耦**：读取器只读取 Footer（Protobuf 编码）中目标列对应的 `ColumnMetadata` 与 `Page` 目录表，按需向对象存储并发发起 Byte-Range GET 请求，不读任何无关列。

### 2.2 Lance v2 文件的物理二进制布局与单次尾读

为了保证对象存储（S3/GCS/OSS）上的冷启动打开速度，Lance v2 文件采用“**数据体在前、自描述元信息在尾、固定 40 字节 Trailer 收尾**”的物理排布：

```text
+-------------------------------------------------------------------+
| Column 0 Pages (MiniBlock / FullZip 数据页，按 8 MiB 预算切分)      |
| Column 1 Pages (独立分页，与 Column 0 行边界完全解耦)               |
| ...                                                               |
| Global Buffers (文件级全局缓冲，如 Schema Protobuf、共享字典表)     |
+-------------------------------------------------------------------+
| Column Metadata Table (每列的 Protobuf ColumnMetadata 与页偏移表)   |
| Column Metadata Offset Table (固定长度 u64 偏移数组)               |
| Global Buffer Offset Table (固定长度 u64 偏移数组)                 |
+-------------------------------------------------------------------+
| 40-Byte Fixed Footer Trailer:                                     |
|   column_meta_start (u64) | column_meta_offsets_start (u64)       |
|   global_buff_offsets_start (u64) | num_global_buffers (u32)      |
|   num_columns (u32) | major_version (u16) | minor_version (u16)   |
|   magic = "LANC" (4 bytes)                                        |
+-------------------------------------------------------------------+
```

这种尾部布局带来两项关键工程收益：
1. **单次尾读初始化**：打开文件时，读取器对文件末尾发起一次小范围读取（例如读取最后 64 KiB），即可同步取回 40 字节 Trailer、Global Buffer 目录与列元数据偏移表；
2. **元数据也能列裁剪**：即使表拥有数千列（宽特征表场景），读取器也不必把所有列的 `ColumnMetadata` 全部反序列化，而是通过 `Column Metadata Offset Table` 精准只读本次查询涉及的那几列的页目录。

```mermaid
flowchart LR
    subgraph Parquet["Parquet 物理布局（Row Group 强耦合）"]
        direction TB
        RG1["Row Group 1 (行 0..N)"]
        RG2["Row Group 2 (行 N+1..2N)"]
        RG1 --> P1["col_id Chunk (被大列切碎)"]
        RG1 --> P2["col_vec Chunk (压缩 Data Page)"]
        RG1 --> P3["col_img Chunk (撑爆 Row Group)"]
        P2 -.->|"点查 1 行需解压整页"| DecodeP["全页解压 + 线性推进"]
    end

    subgraph LanceV2["Lance v2 物理布局（取消 Row Group，列独立分页）"]
        direction TB
        Footer["Protobuf Footer (ColumnMetadata & Page 目录)"]
        ColA["col_id 独立列页\n(Page 0: 200万行 / MiniBlock)"]
        ColB["col_vec 独立列页\n(Page 0..K: 独立按 8MiB 切分 / FullZip)"]
        ColC["col_img 独立列页\n(Blob 外置指针页 / 懒加载)"]
        Footer --> ColA
        Footer --> ColB
        Footer --> ColC
        ColB -.->|"Row Address O(1) 算址"| DirectIO["直接 Range Read 单行字节"]
    end
```

### 2.3 编码架构的正交解耦

传统文件格式往往将“空值/嵌套结构如何排布”与“数值字节如何压缩”混写在同一编码器里，导致每增加一种新压缩算法（如 FSST 字符串压缩、ALP 浮点压缩、BSS 字节流切分）都要重新适配所有嵌套类型。Lance v2 将编码明确拆为两层：

1. **压缩编码层（Compressive Encoding）**：只处理扁平的原始缓冲区（如连续整数数组、连续字节流），负责减小存储体积。分为两类：
   - **透明压缩（Transparent / Per-Value Compression）**：解压单个值不需要解码相邻元素，例如定长 Bit-Packing、FSST（按符号表逐值解码）或未压缩原样存储。
   - **不透明块压缩（Opaque Block Compression）**：必须按块整体解压后才能访问内部元素，例如 LZ4、Zstd、RLE 或 Delta 编码。
2. **结构化编码层（Structural Encoding）**：负责在物理页内排布行边界、空值位图（Validity）以及嵌套列的 Repetition/Definition Level，并决定如何调用压缩编码层。Lance v2.1+ 定义了两种核心结构化布局：**MiniBlock** 与 **FullZip**。

---

## 3. MiniBlock 与 FullZip：两种结构化布局的适用边界

Lance v2 并没有试图用同一种页内布局通吃所有数据类型，而是依据**单行平均字节宽度**与**压缩特征**，自适应（或由表属性显式指定 `lance-encoding:structural-encoding`）选择 **MiniBlock** 或 **FullZip**。

### 3.1 MiniBlock 布局：兼顾高压缩率与低放大随机读

**适用对象**：定长小标量（整数、浮点数、布尔值、时间戳）以及平均长度较小（通常小于 256 字节）的变长短字符串或小列表。

**物理组织机制**：
- 一个 8 MiB 的列页内部不会作为一个整体进行不透明压缩，而是被进一步切分为大量微小的 **Mini-Block（微块）**，每个微块的大小控制在 2 的幂次行以内且压缩后体积通常不超过 **32 KiB**（对齐至 8 字节边界）。
- 页首或页尾存放紧凑的 **Chunk Metadata（微块元数据头）**，记录每个微块包含的行数与压缩字节长度。
- 在每个微块内部，Repetition Level、Definition Level（空值信息）与实际数据缓冲区按子缓冲区顺序存放，允许安全叠加 **不透明块压缩（如 LZ4、Zstd、RLE、Bit-Packing + Dictionary）**。

**为什么 MiniBlock 能兼顾扫描与点查？**
- **顺序扫描**：流式连续读取整个 8 MiB 页并按微块流水线解码，微块大小恰好契合 CPU L1/L2 缓存，向量化解码吞吐极高。
- **随机点查**：读取目标行时，根据微块元数据头二分或累加定位到对应的单个 Mini-Block，最多只需读取并解压 **$\le 32\text{ KiB}$** 的微块，而无需碰触整个 8 MiB 列页，将随机读放大控制在极低范围内。

### 3.2 FullZip 布局：面向高维向量与大变长字段的零放大直达

**适用对象**：高维稠密向量（`FixedSizeList<Float32>`，如 768/1536/3072 维，单行 3 KB～12 KB）、长文本 Chunk（数 KB）以及中等体积二进制数据（单值 $\ge 256$ 字节）。

**物理组织机制**：
- 如果对每行 6 KB 的 1536 维向量使用 MiniBlock，一个 32 KiB 微块只能装下 5 行，块压缩既没有跨行冗余可压，还引入额外的微块解包开销。
- **FullZip** 采取“列内行存拉链（Zipping）”策略：将该列每一行的结构控制信息（Rep/Def Level 或空值标记、变长字段长度）与该行的实际数值**紧密交织（Zip）在一起**，形成按行连续排布的字节序列。
- **仅允许透明压缩**：FullZip 要求其承载的压缩编码必须支持单值独立解码（例如向量原样存放、定长透明编码或逐值 FSST）。
- **精确寻址索引**：
  - 对于**定长列**（如 `FixedSizeList<Float32>` 向量），每行字节宽 $W$ 为常数，第 $r$ 行在页内的起始偏移直接由算术公式得出：
    $$\text{offset}(r) = \text{page\_data\_start} + (r - r_{\text{page\_start}}) \times W$$
    无需任何额外索引 I/O，**单次 Byte-Range Read（1 次 I/O）**即可精准取回目标向量。
  - 对于**变长列**（如长文本、`LargeUtf8`），页内附带轻量级的 **Repetition Index（行偏移索引表）**，先查偏移表获得起始与终止字节位置，再发一次 Range Read 精准拉取目标值，**至多 2 次 I/O**（若偏移表已在元数据缓存中，同样退化为 **1 次 I/O**）。

### 3.3 MiniBlock 与 FullZip 核心维度对比

| 对比维度 | MiniBlock (`miniblock`) | FullZip (`fullzip`) |
| --- | --- | --- |
| **典型数据类型** | `int`/`float`/`bool`/时间戳、短字符串（$< 256\text{ B}$） | 高维 Embedding 向量、长文档正文、大二进制对象（$\ge 256\text{ B}$） |
| **页内组织方式** | 将大页细分为 $\le 32\text{ KiB}$ 的微型压缩块，每块内按子缓冲区存放 | 将每行的结构信息（Rep/Def）与值交织（Zip）成连续行字节流 |
| **允许的压缩层** | 透明压缩 + **不透明块压缩**（LZ4/Zstd/RLE/Delta 等） | **仅限透明压缩**（单值独立解码，无跨行解压依赖） |
| **随机点查 I/O 与解码** | 读取并解压单个 $\le 32\text{ KiB}$ 微块，读放大可控 | 定长列 $\le 1$ 次 I/O，变长列 $\le 2$ 次 I/O，**零无关行解码** |
| **显式配置键** | `lance-encoding:structural-encoding = miniblock` | `lance-encoding:structural-encoding = fullzip` |

在工程实践中，Lance v2 编码器默认会根据列的数据类型与采样统计自动决策结构化布局；对于具有明确访问倾向的列，也可以在 PyArrow Schema 的字段元数据中显式覆盖策略：

```python
import pyarrow as pa

schema = pa.schema([
    # 标量主键：走 MiniBlock + 通用轻量压缩，兼顾扫描与点查
    pa.field("doc_id", pa.int64(), metadata={
        "lance-encoding:structural-encoding": "miniblock",
        "lance-encoding:compression": "lz4",
    }),
    # 长文本正文：显式指定 FullZip，保证 RAG 回表精准定位不解压相邻行
    pa.field("chunk_text", pa.large_utf8(), metadata={
        "lance-encoding:structural-encoding": "fullzip",
    }),
    # 1536 维浮点向量：定长 FullZip，1 次 Range Read 算术直达
    pa.field("embedding", pa.list_(pa.float32(), 1536)),
])
```

> **工程启示**：Lance v2 的“结构化编码 + 压缩编码”分离，本质上是在列式存储框架内实现了**按列自适应的混合布局**——小标量列享受极致的块压缩与 SIMD 扫描，而大向量与正文列享受接近行存点查的 $O(1)$ 直达能力。

---

## 4. Row Address 物理寻址与 Stable Row ID

在数据库引擎中，二级索引（如向量索引 IVF-PQ/RQ、标量 BTree 索引、全文倒排索引）在完成过滤或 Top-K 召回后，需要返回一个**轻量级行定位符**交给存储层回表（`take`）。

### 4.1 64-bit Row Address 位布局

Lance 为物理存储中的每一行定义了一个紧凑的 **64 位无符号整数（`u64`）物理行地址（Row Address，系统虚拟列 `_rowaddr`）**：

$$\text{row\_address} = (\text{fragment\_id} \ll 32) \mid \text{row\_offset}$$

- **高 32 位（`fragment_id`）**：定位该行归属的逻辑水平分片（Fragment），单表理论上可支持超过 40 亿个历史 Fragment 编号。
- **低 32 位（`row_offset`）**：该行在所属 Fragment 内的 0 基物理行偏移，单 Fragment 最多可承载约 42.9 亿行。

当向量索引返回 Top-K 的 `row_address` 列表后，Lance 执行器执行以下高度确定性的回表流水线：

1. **按 `fragment_id` 分组**：通过内存中的当前 Manifest 直接映射每个 `fragment_id` 对应的 `.lance` 数据文件列表（无目录遍历开销）。
2. **列级页定位**：针对查询投影（Projection）请求的每一列，根据该列在 Footer 中的页行号范围，用 `row_offset` 二分定位目标 Page。
3. **合并相邻区间（I/O Coalescing）**：对落在同一文件内距离相近的字节区间执行并发 Range Request 合并，在对象存储（S3/OSS）高延迟环境下显著降低请求次数与首字节等待时间。
4. **按页布局精准解码**：MiniBlock 列解压命中的微块，FullZip 列按算术偏移直读原始字节，最终拼装为标准 **Apache Arrow `RecordBatch`** 返回上层。

### 4.2 物理 `row_address` 与逻辑 `row_id` 的分离

物理偏移 `row_offset` 在不可变 Fragment 内天然稳定，但在后台执行 `compact_files`（合并碎片并物理剔除已删除行）时，存活行会被搬迁到新 Fragment 并获得新的 `row_offset`。如果所有索引只依赖物理地址，每次 Compaction 都会迫使昂贵的向量索引全量重建。

为此，Lance 引入了可选的 **Stable Row ID（逻辑行号，系统虚拟列 `_rowid`）** 机制：
- Manifest 中记录单调递增的 `next_row_id`，每个 Fragment 可附带紧凑的 `RowIdSequence` 映射结构，将稳定的逻辑 `_rowid` 映射到当前物理 `row_offset`。
- 当开启 Stable Row ID 后，Compaction 移动物理行时只需更新映射元数据，二级索引无需全量失效；查询路径则通过极快的内联映射将索引命中的 `_rowid` 翻译为当前物理 `row_address` 再发起低放大随机读。

---

## 5. 零拷贝 Schema 演进与追加 Embedding 列

在 AI 研发与检索系统迭代中，最频繁的表结构变更并非删除数据，而是**在既有数据集上追加新的衍生特征列**。例如：已有包含 1 亿条图文记录的表，如今需要用新一代多模态大模型重新计算 3072 维 `embedding_v2` 列，或通过离线推理补充 `caption`、`safety_score` 等标注列。

在 Parquet + Iceberg/Delta 体系下，由于同一个 Row Group 内的所有列必须存放在同一物理文件中，向既有行追加新列通常意味着**重写整张表的全部 Parquet 文件**——即便原有的 50 TB 图像和视频列完全没有变化，也要付出巨大的读写 I/O 与对象存储 PUT 费用。

Lance 通过 **Fragment 内的多文件列切分 + 不可变 `field_id` 寻址** 实现了真正的**零拷贝 Schema 演进（Zero-Copy Schema Evolution）**：

1. **按 `field_id` 绑定列而非按文件名或下标**：Lance Schema 中的每个字段（包括嵌套子字段）均分配全局唯一且不可复用的 `field_id`。
2. **同 Fragment 多 `DataFile` 对齐**：在 Lance 的元数据模型中，一个 Fragment 并非对应单个 `.lance` 文件，而是包含一个 `files: Vec<DataFile>` 列表。每个 `DataFile` 记录其包含的 `fields: Vec<i32>`（即 `field_id` 集合）。
3. **追加新列的物理过程（`add_columns` / `merge`）**：
   - 计算引擎逐 Fragment 扫描所需的输入列（如 `text` 列），批量生成新列 `embedding_v2`；
   - 将新生成的列**单独写入一个新的 `.lance` 数据文件**（例如 `data/new_emb_frag_0.lance`），保持行序与原 Fragment 的 `row_offset` 严格一一对应；
   - 原子提交一个新版本 Manifest：Schema 中新增 `field_id = 5`（`embedding_v2`），并在原 Fragment 的 `files` 数组中追加指向 `new_emb_frag_0.lance` 的条目。
4. **原有数据零拷贝、零重写**：旧的 `.lance` 文件（承载数十 TB 图像与历史列）在磁盘和对象存储上纹丝不动。后续查询若同时读取 `image` 与 `embedding_v2`，引擎依据 `field_id` 分别定位各自所在的 `.lance` 文件，按相同的 `row_offset` 并行读取并零拷贝拼装为单个 Arrow `RecordBatch`。

```mermaid
flowchart TD
    M1["Manifest v1\nSchema: id(0), text(1), image(2)"] --> F0_v1["Fragment 0 (行数: 1,000,000)"]
    F0_v1 --> DF1["data/aaa.lance\nfields: [0, 1, 2] (原有 50 GB 保持不动)"]

    M2["Manifest v2 (add_columns 提交)\nSchema: id(0), text(1), image(2), emb_v2(3)"] --> F0_v2["Fragment 0 (行数: 1,000,000, 行偏移严格对齐)"]
    F0_v2 --> DF1_reuse["复用 data/aaa.lance\nfields: [0, 1, 2] (零重写)"]
    F0_v2 --> DF2_new["新增 data/bbb.lance\nfields: [3] (仅写入新向量列)"]
```

---

## 6. 定量 I/O 对比示例：RAG 随机回表 100 行

为了直观感受无 Row Group 布局与 FullZip/MiniBlock 编码在真实负载下的物理差异，考虑一个典型多模态检索数据集：

- **数据规模**：$N = 10{,}000{,}000$ 行（1000 万条记录）。
- **表结构**：
  - `id`：`int64`（8 B）
  - `category`：`utf8`（平均 16 B）
  - `chunk_text`：`utf8`（平均 2 KB）
  - `embedding`：`FixedSizeList<Float32, 1536>`（定长 6 KB）
- **查询负载**：向量索引已命中分散在全表各处的 **100 个随机行号**，需要回表拉取 `id`、`category` 与 `chunk_text` 三列展示给上层 RAG 生成器（每行有效载荷约 $2.024\text{ KB}$，100 行净有效数据总量仅约 **$202.4\text{ KB}$**）。

### 方案 A：Apache Parquet（标准配置）

- 假设单行平均总宽约 8 KB，为兼顾压缩与文件数，设置每个 Row Group 约 512 MB（约 64,000 行），全表共约 156 个 Row Group。
- `chunk_text` 列在每个 Row Group 内占约 128 MB，按默认 1 MB 未压缩页切分（压缩后约 400 KB/Page）；`id` 与 `category` 各有对应 Data Page（压缩后约 100 KB～300 KB/Page）。
- 100 个随机行号高度离散，极大概率落在 100 个互不相同的 `chunk_text` Data Page 与近百个 `id`/`category` Data Page 中：
  - **网络/磁盘实际读取量**：
    $$100 \times (400\text{ KB} + 150\text{ KB} + 150\text{ KB}) \approx 70\text{ MB}$$
  - **CPU 解压计算量**：由于每个 Data Page 必须全页解压并线性解码，解压总数据量高达 **$150\text{ MB} \sim 200\text{ MB}$**。
  - **读放大倍数**：相对 202.4 KB 净有效数据，I/O 读放大约 **$350\times$**，CPU 解压放大超过 **$750\times$**。

### 方案 B：Lance File Format v2

- **物理布局分配**：
  - `id`（8 B）与 `category`（16 B）自动采用 **MiniBlock** 布局，微块体积控制在 $\le 16\text{ KiB} \sim 32\text{ KiB}$；
  - `chunk_text`（2 KB）自动采用 **FullZip** 布局，并配轻量行偏移索引；
  - `embedding`（6 KB）独立分页存储，本次查询被列裁剪完全跳过（0 字节读取）。
- **随机点查执行（Footer 与偏移表常驻缓存）**：
  - `chunk_text` 列通过 FullZip 偏移精准 Range Read 100 次，每次仅拉取约 2 KB，总计约 **$200\text{ KB}$**，零无关行解压；
  - `id` 与 `category` 列各自读取命中的 MiniBlock（假设最坏情况 100 次命中不同微块，按平均 8 KB～16 KB 压缩微块计），两列合计读取约 **$1.6\text{ MB} \sim 3.2\text{ MB}$**；
  - 若查询仅需回读定长 `embedding` 列做 `refine_factor` 重排（例如拉回 100 条 6 KB 原始向量，净载荷 600 KB），FullZip 定长算址实现严格 **$1\times$ 无放大读取（仅读 600 KB）**。
- **综合对比**：

| 指标（回表 100 行） | Apache Parquet | Lance File Format v2 | 改善幅度 |
| --- | --- | --- | --- |
| 有效载荷总量（`id` + `category` + `chunk_text`） | ~202 KB | ~202 KB | 基准 |
| 实际磁盘 / S3 读取量 | ~70 MB | ~1.8 MB ～ 3.4 MB | 减少 **20× ～ 38×** |
| CPU 解压数据量 | ~150 MB ～ 200 MB | ~1.8 MB ～ 3.4 MB | 减少 **50× ～ 100×** |
| 重排回读 100 条 6 KB 原始向量（FullZip） | ~50 MB ～ 100 MB | **~600 KB（理论下界 $1\times$）** | 减少 **80× ～ 160×** |

正是这种在底层文件格式上对“随机读放大”的根治，使得 LanceDB 能够放心地将重型原始向量与多模态内容留在廉价的对象存储与磁盘上，而在查询期通过低放大点查实时完成精排与上下文拼装：

![RAG 随机回表 100 行 I/O 放大可视化：Apache Parquet vs Lance v2](../../assets/diagrams/lance-vs-parquet-random-access.svg)

---

## 7. 参考资料

1. [Lance File Format Specification (v2 / v2.1+)](https://lance.org/format/file/) — 官方文件格式规范，涵盖列分页、MiniBlock 与 FullZip 结构化编码详解。
2. [Lance Encoding Architecture & Rust Docs (`lance-encoding`)](https://docs.rs/lance-encoding/) — 结构化编码与压缩编码解耦接口实现文档。
3. [Lance Zero-Copy Schema Evolution & Table Format Concepts](https://lance.org/format/table/) — `field_id`、Fragment 多数据文件对齐与无重写加列原理。
4. [LanceDB Official GitHub Repository (`lancedb/lance`)](https://github.com/lancedb/lance) — Lance 文件读写器、Row Address 寻址与 Arrow 集成核心源码。
