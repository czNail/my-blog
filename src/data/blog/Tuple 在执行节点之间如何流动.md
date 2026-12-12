---
author: Neil Chen
pubDatetime: 2026-12-12T00:00:00+08:00
title: Tuple 在执行节点之间如何流动
description: 顺着一条带排序的查询，看一条记录从 Heap Page 到 Sort 要经过哪几种表示，以及这些数据各自能活多久。
tags:
  - postgresql
  - internals
---

# Tuple 在执行节点之间如何流动

看一条简单的查询：

```sql
SELECT id, name, upper(name) AS sort_key
FROM customer
WHERE id > 0
ORDER BY sort_key;
```

它的执行计划大致是这样：

```text
Sort
  Sort Key: upper(name)
    |
Seq Scan on customer
  Filter: id > 0
  Output: id, name, upper(name)
```

Seq Scan 从 Heap 里读出记录，检查 `id > 0`，算出 `upper(name)`，把结果交给 Sort。Sort 收齐输入，排好序，再一条条往上返回。

一条记录走过这几个节点，样子变了好几次。`id` 和 `name` 是 Heap Page 里现成的字节；`upper(name)` 是执行时算出来的，放在表达式自己的内存里；Sort 手里那份，则是为了排序另存的一份。

三份数据都叫 Tuple，存放的位置、谁来释放、能用多久，却各不相同。

上一篇讲执行器的控制流，说到节点之间用 `ExecProcNode()` 取结果，拿到的是 `TupleTableSlot` 指针。这次顺着上面那条查询，看看 Slot 里装的到底是什么。

源码以 PostgreSQL 19 开发阶段为准，只讨论串行执行。

## 一、从 Heap 里取出一条记录

假设 customer 表有三列：

```sql
CREATE TABLE customer (
    id   integer,
    name text,
    note text
);
```

Heap Page 里存着这样一条记录：

```text
Heap Page
+----------------------------------------------+
| Tuple Header | id = 2 | 'bob' | 'some notes' |
+----------------------------------------------+
```

MVCC 可见性检查通过，这条记录对当前查询有效。Heap 接下来要把它交给执行器。

`heap_getnextslot()` 里有这样一行：

```c
ExecStoreBufferHeapTuple(&scan->rs_ctup, slot,
                         scan->rs_cbuf);
```

`rs_ctup` 是个 `HeapTupleData`，记着元组长度、位置等信息，`t_data` 指向 Buffer Page 里真正的元组数据。

执行器不必把整个 Tuple 从 Buffer 里复制出来。Slot 接过这层引用就够了：

```text
Backend 私有内存                  共享 Buffer

BufferHeapTupleTableSlot
    |
    +-- tuple
    |     |
    |     v
    |   HeapTupleData
    |     |
    |     +-- t_data -----------> Heap Tuple
    |                             +--------+
    |                             | Header |
    |                             |   id   |
    |                             |  name  |
    |                             |  note  |
    |                             +--------+
    |
    +-- buffer ----------------> Buffer Page
                                   (Pinned)
```

这种 Slot 叫 `BufferHeapTupleTableSlot`，Heap AM 用的就是它。

既然还引用着页面里的数据，就得保证这块 Buffer 不被换出去，页面上这些元组占的空间也不能被人挪走或回收。Slot 因此要持有对应的 Buffer Pin。Pin 还在，其他 Backend 就不能取得 Cleanup Lock 整理这个页面，只能等待或者暂时跳过。

但 Buffer Content Lock 不必一直持有。读页面时该加的锁照加，一条可见的普通 Heap Tuple 交给执行器之后，靠 Pin 和 Heap 自己的并发约定就能维持引用有效。否则上层做一次表达式计算、处理一轮 Join，都可能把页面锁占很久。

Pin 的管理还有个小优化。`tts_buffer_heap_store_tuple()` 保存新元组时，先看它是不是还在 Slot 原先那个 Buffer 上：

```c
if (bslot->buffer != buffer)
{
    if (BufferIsValid(bslot->buffer))
        ReleaseBuffer(bslot->buffer);

    bslot->buffer = buffer;

    if (!transfer_pin && BufferIsValid(buffer))
        IncrBufferRefCount(buffer);
}
else if (transfer_pin && BufferIsValid(buffer))
{
    ReleaseBuffer(buffer);
}
```

同一页面上的元组换了一条，Pin 可以接着用。一次 Seq Scan 常常连着处理同一页里的好几条记录，每换一条就释放再重新获取，多做了一次无用功。反过来，如果页面没变、调用方又把 Pin 转交了过来，多出来的那一份引用就得还回去，代码里那个 `else if` 处理的就是这种情况。

到这里，执行器手里有了 Tuple。只是它还是一整段物理字节，`id`、`name`、`note` 并没有分开。

## 二、需要哪一列，就解析到哪一列

下一步要检查 `id > 0`。这一步只碰 `id`，跟 `name`、`note` 无关。

Heap Tuple 是一段紧凑排列的物理数据。想从中读出某个属性，得知道它的类型、长度、对齐要求，以及它在当前 Tuple 里的实际位置。这些信息一部分来自 Tuple 本身，一部分来自 `TupleDesc`。

`TupleTableSlot` 里有四个字段跟属性访问直接相关：

```c
TupleDesc   tts_tupleDescriptor;
Datum      *tts_values;
bool       *tts_isnull;
AttrNumber  tts_nvalid;
```

`TupleDesc` 描述记录结构，两个数组保存解析出来的值及其 NULL 状态，`tts_nvalid` 记着从第一个属性算起，已经填好了几个。刚把物理 Tuple 放进 Slot 时，一个都不用填，后面用到哪个再补哪个：

```text
                  id       name       note

刚拿到 Tuple：

tts_values    [    ?    |    ?    |    ?    ]
tts_isnull    [    ?    |    ?    |    ?    ]
tts_nvalid = 0


检查 id > 0：

tts_values    [    2    |    ?    |    ?    ]
tts_isnull    [  false  |    ?    |    ?    ]
tts_nvalid = 1


投影需要 name：

tts_values    [    2    |  ptr1   |    ?    ]
tts_isnull    [  false  |  false  |    ?    ]
tts_nvalid = 2
```

过滤没通过的记录，后面的属性就不必解析；就算通过了，这条查询也用不到 `note`。

这个把物理 Tuple 拆成 Datum 数组的过程，叫 Tuple Deform。

### 解析进度留在 Slot 里

假设一条 Tuple 有四个属性：

```text
+--------+-------+--------+--------+-------+
| Header |  int  |  text  |  text  |  int  |
+--------+-------+--------+--------+-------+
          attr 1   attr 2   attr 3   attr 4
```

第一个属性是定长整数，位置好找。第四个也是定长整数，偏移却不固定：前面两个 text 长度不一，可能为 NULL，属性之间还有对齐填充。要找到它，得顺着前面的属性一路算过去。

表达式先读第二列、又读第四列，每次都从开头算一遍，重复的功夫就多了。Slot 于是把已经解析出来的属性留着，具体的物理 Slot 还会记下算到哪儿，下次接着往下走。

对调用方来说，接口就很简单：

```c
if (attnum > slot->tts_nvalid)
    slot_getsomeattrs(slot, attnum);

*isnull = slot->tts_isnull[attnum - 1];

return slot->tts_values[attnum - 1];
```

属性已经准备好就直接读数组，没有就让 Slot 补齐。表达式执行引擎还能再省一步：它可以提前把自己要用的那批属性一次准备好，之后直接访问数组，连这个判断都免了。`TupleDesc` 里缓存的物理偏移，也让定长属性的定位快一些。

这些状态跟着当前这条 Tuple 走，Slot 一换元组，进度就从头开始。

### Datum 里可能只是一个地址

回头看那个 `tts_values`：`id` 里是整数 2，`name` 里却是一个指针。

`Datum` 是 PostgreSQL 用来传递属性值的类型，在 PG 19 中统一为 64 位。有的类型直接把值放进去，有的类型则通过指针引用实际数据：

```text
Pass-by-value              Pass-by-reference

Datum                      Datum
+-------+                  +---------+
|   2   |                  | address |
+-------+                  +----+----+
                                |
                                v
                            text 数据
```

integer 属于前者，text 属于后者。

Deform 因此不需要给每个 text 属性重新分配内存、复制字符串。普通的变长属性，Datum 直接指向物理 Tuple 里的那段字节。TOAST 压缩过的、或者 Heap 里只存了外部指针的，Deform 也不会主动解压或者读取外部数据；等具体函数消费这个 Datum 时，再根据实际需要决定是否 Detoast，以及需要读取多少数据。

所以复制一个 Datum，和复制它代表的数据，是两件事。后面投影、排序保存记录时，这个区别会反复出现。

## 三、执行器里的虚拟元组

过滤通过，开始投影。`name` 是 `bob`，`upper(name)` 算出 `BOB`。

这时要返回的 Tuple 已经和 Heap 上那条不一样了：

```text
Heap Tuple                 查询中间结果

id                         id
name                       name
note                       upper(name)
```

当然可以按新的结构重算一遍物理偏移，填 Header、写 NULL Bitmap，把属性拼进一段连续内存。可这条记录并不马上写进 Heap，上面的节点还是按 Datum 访问它，先打包再拆开，没有必要。

PostgreSQL 在这里直接使用 Virtual Tuple：

```text
Result Slot
+------------------------------------+
| tts_values = [  2  | ptr1 | ptr2 ] |
| tts_isnull = [  F  |  F   |  F   ] |
+------------------------------------+
                  |      |      |
                  |      |      +----------> Per-tuple Memory : 'BOB'
                  |      +-----------------> Heap Page         : 'bob'
                  +------------------------> Datum 里就是 2
```

三个属性的来源不一样。`id` 直接在 Datum 里，`name` 还指向 Heap Tuple，`upper(name)` 指向表达式刚算出来的那块内存。Slot 只要存下这些 Datum、NULL 标记，再配一个描述结果结构的 `TupleDesc`，一条完整的逻辑记录就有了。

存投影结果的 Slot，执行器里叫 Result Slot；扫描节点自己用的那个，叫 Scan Slot。

`ExecProject()` 干的就是这件事：

```c
ExecClearTuple(slot);

ExecEvalExprNoReturnSwitchContext(state, econtext);

slot->tts_flags &= ~TTS_FLAG_EMPTY;
slot->tts_nvalid = slot->tts_tupleDescriptor->natts;

return slot;
```

清掉上一轮的结果，跑一遍投影表达式，把属性数组标成全部有效。整个过程没有新的物理 Tuple 产生。

Virtual Tuple 在执行器里用得很多。Join 把两侧的属性摆到一起，投影增加计算列、去掉用不着的列，聚合把计算结果整理成一条新记录，都可以只动 Datum 数组。

有时候连 Virtual Tuple 都不用建。扫描节点如果不需要投影，Scan Slot 的结构又正好合上层的意，那过滤做完，直接把它返回就是了：

```text
无投影：

Heap --> Scan Slot --> 上层节点


有投影：

Heap --> Scan Slot --> Result Slot --> 上层节点
                        (Virtual)
```

PostgreSQL 里有四种主要的 Slot 实现：

| Slot 类型         | 数据放在哪                                      |
| ----------------- | ----------------------------------------------- |
| `BufferHeapTuple` | Buffer 页里的物理元组，或者把它复制出来自己持有 |
| `HeapTuple`       | 一个普通 HeapTuple，同样可以引用，也可以持有    |
| `MinimalTuple`    | 精简过的物理元组，没有事务信息                  |
| `Virtual`         | 只有 Datum 和 NULL 状态数组                     |

用哪种在创建时就定了，属性访问、清理、复制这些操作由 `TupleTableSlotOps` 分派。上层按同一套接口取数，具体怎么存，交给下面的节点决定。

Virtual Tuple 好用，代价是它引用的数据散在几个地方，各有各的寿命。

## 四、Slot 还在，里面的数据可能已经没了

假设上层连着向 Seq Scan 要两条记录：

```c
TupleTableSlot *first = ExecProcNode(child);
TupleTableSlot *second = ExecProcNode(child);

consume(first);
```

这段代码有问题。

Seq Scan 两次返回的通常是同一个 Result Slot：

```text
第一次调用：

first  ----->  Result Slot
               +---------------+
               | 2, bob, BOB   |
               +---------------+


第二次调用：

first  ------+
             |
             v
           Result Slot
             +-----------------+
             | 1, alice, ALICE |
             +-----------------+
             ^
             |
second ------+
```

Slot 在节点初始化时建好，之后反复使用，不必每条记录都新分配一个 Slot、一套 Datum 数组。所以存下 Slot 指针，存不下当前这条记录。

那把 Datum 数组复制一份呢？`id` 可以，`name` 和 `upper(name)` 不行，复制走的还是一个地址。

先说 `upper(name)`。

执行器的 `ExprContext` 里有两个 MemoryContext 跟表达式内存的寿命有关：

```c
MemoryContext ecxt_per_query_memory;
MemoryContext ecxt_per_tuple_memory;
```

查询期间要一直存在的表达式状态放在前者；每一轮求值产生的临时数据放在后者。一次字符串拼接可能产生好几个中间结果，一次类型转换也可能分配些内存。这些要是都留到查询结束，记录一多，内存就降不下来。

所以这些临时内存不必逐一释放。等当前结果被消费、下一轮计算开始时，直接 Reset per-tuple context，上一轮的就一起回收了。

`ExecScanExtended()` 每次进来先清一次，过滤未通过时还会再清一次：

```text
ResetExprContext

loop:
    从 Table AM 取一条 Tuple
    取不到，返回空 Slot

    过滤条件通过，执行投影，返回结果

    没通过，ResetExprContext，接着取下一条
```

`ExecProject()` 会切到 `ecxt_per_tuple_memory` 里算，所以 `BOB` 在 Seq Scan 返回之后还能用；但下一次驱动 Seq Scan，这块内存可能就被 Reset 了。

再说 `name`。它指向 Heap Page 里的字节，维持这个引用的是 Scan Slot 手里的 Buffer Pin 和 Heap 的访问约定。Slot 换到另一页，原先持有的 Pin 可能已经释放，引用也就失去了保障。

几样东西的寿命摆在一起：

```text
Query / PlanState
|-----------------------------------------------|

Result Slot 对象
|-----------------------------------------------|

Result Slot 中的记录
|--- Tuple A ---|--- Tuple B ---|--- Tuple C ---|

Per-tuple Memory
|--- A 的计算 ---|--- B 的计算 ---|--- C 的计算 ---|
                ^                ^
              Reset            Reset

Scan Slot 的 Buffer Pin
|---------- Buffer 1 ----------|--- Buffer 2 ---|
```

Slot 对象活一整条查询，表达式临时内存每条记录清一次，Buffer Pin 可能跨着好几条记录才放。三者不是一个节奏。

普通的流水线执行不碍事。上层拿到结果，用完当前这条，再向下要下一条。上一篇里的 Nested Loop 就是这样：它留住当前的外侧 Slot，反复驱动内侧，这期间没有让外侧节点继续取数。

```text
Outer Plan          Nested Loop          Inner Plan
    |                    |                    |
    |--- Tuple A ------->|                    |
    |                    |--- next() -------->|
    |                    |<------- Tuple 1 ---|
    |                    |                    |
    |                    |--- next() -------->|
    |                    |<------- Tuple 2 ---|
    |                    |                    |
    |<---- next() -------|                    |
    |--- Tuple B ------->|                    |
```

外侧节点不动，这条记录就一直有效，不必为每一对连接结果复制一次外侧 Tuple。

Sort 和 Hash Join 没这个条件。Sort 得把输入排完序才能输出，Hash Join 得把内侧建成哈希表，它们都要在继续向下取数之后，还留着之前拿到的东西。

## 五、需要把数据留下来的时候

回到开篇那条 Sort。假设 Seq Scan 按这个顺序返回三条：

```text
(2, 'bob',     'BOB')
(1, 'alice',   'ALICE')
(3, 'charlie', 'CHARLIE')
```

Sort 得先把它们收着，之后才能按顺序输出。存 Slot 指针不行，只复制 Datum 数组也不行。

所以 `ExecSort()` 每拿到一条输入，就交给 `tuplesort_puttupleslot()`：

```c
for (;;)
{
    slot = ExecProcNode(outerNode);

    if (TupIsNull(slot))
        break;

    tuplesort_puttupleslot(tuplesortstate, slot);
}
```

在驱动下层之前，先把当前这条存下来。`tuplesort_puttupleslot()` 里做这件事的是两步：

```c
MemoryContext oldcontext =
    MemoryContextSwitchTo(base->tuplecontext);

/* ... */

tuple = ExecCopySlotMinimalTuple(slot);
```

先切到排序数据自己的 MemoryContext，再为当前记录做一份 MinimalTuple。

MinimalTuple 的属性布局和 Heap Tuple 差不多，只是去掉了事务 ID、ctid 这类只有 Heap 才用的字段。排序是中间计算，存的是属性值，用不着靠 `xmin`、`xmax` 判断可见性。

```text
第 1 次取数

Result Slot A
+-----------------+
| 2, bob, BOB     |
+-----------------+
         |
         | copy
         v
Tuplesort Storage
+-----------------+
| 2, bob, BOB     |
+-----------------+


第 2 次取数

Result Slot A
+-----------------+
| 1, alice, ALICE |
+-----------------+
         |
         | copy
         v
Tuplesort Storage
+-----------------+
| 2, bob, BOB     |
| 1, alice, ALICE |
+-----------------+
```

存进去之后，Seq Scan 覆盖自己的 Slot、Reset 表达式内存、释放 Buffer Pin，都不影响 Sort 手里的数据。

排序结束往上返回时，倒不必再拷一次。这条多列排序路径调 `tuplesort_gettupleslot()` 时把 `copy` 传成 false，让 Sort 的输出 Slot 直接引用 Tuplesort 管理的 MinimalTuple：

```text
Seq Scan
    |
    | 复制，脱离下层的临时存储
    v
Tuplesort Storage
    |
    | 引用当前排序结果
    v
Sort Result Slot
    |
    v
上层节点
```

不过，这仍然是一份借来的数据。上层不能因为 Tuple 已经脱离了 Seq Scan 的生命周期，就认为它可以一直使用；继续取数或者清理 Tuplesort，都可能让当前引用失效。

同一个 Sort，输入侧跨多次取数保存记录，只好复制；输出侧的数据已经在 Tuplesort 里，不必再拷一遍。

除了 `ExecCopySlotMinimalTuple()`，Slot 还有两个接口值得单独看。

### Materialize：让 Slot 自己持有数据

`ExecMaterializeSlot()` 用来解除 Slot 对外部存储的依赖。

一个引用 Buffer Page 的 BufferHeapTupleTableSlot，可以把物理 Tuple 复制到 Slot 自己的 MemoryContext 里，再释放 Buffer Pin。

这里有个容易漏的地方。假设 Materialize 之前已经 Deform 过 `name`，`tts_values` 里存的是指向旧物理 Tuple 的地址：

```text
Materialize 之前：

Slot
  +-- tuple -----------> Buffer 中的 Tuple
  |                           |
  +-- values[1] -------------> name


复制物理 Tuple 之后：

Slot
  +-- tuple -----------> 私有内存中的 Tuple
  |
  +-- values[1] -------> Buffer 中的 name
                         （旧引用）
```

物理 Tuple 有了新副本，数组里的指针还指着老地方。这时候释放 Pin、直接用缓存的属性，照样会踩到无效地址。

所以 `tts_buffer_heap_materialize()` 先把解析进度清掉：

```c
bslot->base.off = 0;
slot->tts_nvalid = 0;
```

源码注释写得很直白：不从零开始 Deform，`tts_values[]` 就可能指向一个随时会消失的元组。清完之后再复制物理 Tuple、释放 Buffer Pin，下次读属性时基于新副本重新 Deform。

Virtual Slot 的做法不一样。它手上没有现成的物理 Tuple，只有 Datum 数组和这些 Datum 指向的数据：

```text
Materialize 之前：

Virtual Slot
  +-- id   = 2
  +-- name -----------> Heap Page
  +-- key  -----------> Per-tuple Memory


Materialize 之后：

Virtual Slot
  +-- id   = 2
  +-- name ------+
  +-- key  ----+ |
               | |
               v v
             +---------------+
             | 'BOB' | 'bob' |
             +---------------+
              Slot 自有内存
```

`tts_virtual_materialize()` 先算一遍按引用传递的属性一共要占多少空间，在 Slot 的 MemoryContext 里一次分配好，再把数据拷进去、把 Datum 里的指针改过来。碰上 Expanded Datum，还要先 Flatten，免得 Slot 还挂在原来那个 Expanded Object 上。

按值传递的属性和 NULL 不用管；所有非 NULL 属性都按值传的话，这段内存都不必分配。

走完这一遍，Slot 还是 Virtual 的。Materialize 不等于造一个物理 Tuple，也不等于把外部 TOAST 数据读出来解压——它处理的只是 Slot 对原有临时存储的依赖。

不过，Materialize 保不了永久：Slot 下次被清理或者复用，它名下的数据照样释放。

### Copy：不一定复制整个 Tuple

`ExecCopySlot()` 把一条记录复制到另一个 Slot 里，怎么复制由目标 Slot 的实现决定。

两个 BufferHeapTupleTableSlot 之间的复制就挺有意思。源 Slot 还引用着 Buffer 里的物理元组，目标 Slot 可以自己持有一份 Buffer Pin，接着引用同一份数据：

```text
Source Slot                  Destination Slot
    |                              |
    +-- HeapTupleData A            +-- HeapTupleData B
    |         |                    |         |
    |         +--------+  +--------+         |
    |                  |  |                  |
    |                  v  v                  |
    |               Heap Tuple               |
    |                                        |
    +-- Buffer Pin                 Buffer Pin
```

`HeapTupleData` 得复制一份，因为源 Slot 里那个可能更早失效。页面里的元组数据不用动，两边各持一份 Pin 就够了。

之后源 Slot 被清理、换成别的记录，都不影响目标 Slot。跟直接保存源 Slot 指针相比，这里已经建立了独立的资源持有关系。

代价在 Pin 上。长期持有大量 Buffer Pin，会影响 Buffer 替换，也挡住需要 Cleanup Lock 的页面清理。所以 Sort 那种要长时间存着大量记录的场景，把数据复制进自己的存储，比让所有输入都挂着原来的 Buffer 更划算。

三个接口对应三种保存需求：`ExecMaterializeSlot()` 让当前 Slot 自己持有数据，`ExecCopySlot()` 在另一个 Slot 里建一条独立记录和它需要的资源，`ExecCopySlotMinimalTuple()` 交出一份由调用方保管的 MinimalTuple。

## 六、一条 Tuple 走完执行计划

回到开篇那条查询：

```text
Heap Page
    |
    | 引用物理元组，持有 Buffer Pin
    v
BufferHeapTupleSlot
    |
    | 按需 Deform
    | 检查过滤条件
    | 计算投影
    v
Virtual Slot
    |
    | 复制到排序存储
    v
MinimalTuple
    |
    | Tuplesort
    | 引用当前排序结果
    v
Sort Result Slot
    |
    v
上层消费者
```

从 Heap 里读出来的是引用，用到哪个属性才 Deform；投影不构造物理 Tuple，直接组织 Datum；Sort 要跨多次取数保存记录，这时才真正复制一份。用哪种表示，看的是节点接下来要拿这条记录做什么，资源的归属也就跟着走。

这样省掉的是逐条记录反复分配、复制、重新编码的开销，多出来的是一层引用关系：执行节点在调 `ExecProcNode()` 之前，得清楚手上哪些旧数据还在用、下层再走一步之后它们还算不算数。想留着，就在发出下一次请求之前先处理好。
