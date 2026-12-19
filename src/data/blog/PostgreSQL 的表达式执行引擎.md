---
author: Neil Chen
pubDatetime: 2026-12-19T00:00:00+08:00
title: 表达式求值：从表达式树到指令与 JIT
description: 从一条 Tuple 的过滤与投影出发，看看 PostgreSQL 怎样把表达式树变成指令序列、让计算结果在指令之间直接传递，以及解释执行和 JIT 如何降低重复求值的开销。
tags:
  - postgresql
  - internals
---

# 表达式求值：从表达式树到指令与 JIT

前面两篇分别看了 PostgreSQL 的执行器如何组织 PlanState Tree，以及 Tuple 如何在不同执行节点之间流动。

不过，一条 Tuple 从 Seq Scan 读出来之后，并不一定会直接交给上层节点。它可能需要经过过滤，也可能需要重新计算其中的某些属性。这些工作都离不开表达式求值。

比如下面这条查询：

```sql
SELECT a + b AS total
FROM t
WHERE a > 0 AND b > 0;
```

假设 a、b 是表 t 的前两列，类型都是 integer，且没有合适的索引，执行计划大致如下：

```text
Seq Scan on t
  Output: (a + b)
  Filter: ((a > 0) AND (b > 0))
```

Seq Scan 每读到一条记录，都要先用 Filter 判断它是否通过；通过之后才计算 Output。表里哪怕有一千万条记录，每次变化的也只是记录里的数据；表达式的结构在执行开始前就已经确定。

那么，哪些工作可以放到扫描开始之前，又有哪些工作必须在每次求值时完成？

下面以 PostgreSQL 19 源码为准，沿着这条查询，从初始化一直看到实际求值。为便于讨论，暂不涉及 SubPlan、集合返回函数及其他特殊表达式。

## 一、执行节点里的表达式

Seq Scan 的 Plan 节点持有过滤条件 `qual` 和输出目标 `targetlist`。执行器初始化时会建立对应的 `PlanState`，并为过滤和投影准备各自的运行时状态。

```text
    Seq Scan Plan                 SeqScanState.ss.ps (PlanState)
         |                                      |
         +-- qual ------- 初始化 -----> qual: ExprState
         |   a > 0, b > 0                       +-- steps[]
         |
         +-- targetlist - 初始化 -----> ps_ProjInfo: ProjectionInfo
             a + b                              +-- pi_state (ExprState)
                                                        +-- steps[]
```

这里有两条表达式程序：

- Qual：通过 `ExecInitQual()` 建立 `ExprState`，判断当前 Tuple 是否通过过滤。
- Projection：需要时由 `ExecAssignScanProjectionInfo()` 调用 `ExecBuildProjectionInfo()` 建立 `ProjectionInfo`；其中的 `pi_state` 也是 `ExprState`，负责计算输出属性。

两者共用同一套表达式执行机制。有些查询不需要投影，可以直接返回 Scan Slot；这条查询要计算 `a + b`，所以必须经过投影。

初始化完成后，真正的扫描过程大致如下：

```text
        获取下一条 Tuple
                |
                v
             Scan Slot
                |
                v
             ExecQual
              /     \
          不通过      通过
             |         |
      继续扫描下一行   ExecProject
                       |
                       v
                   Result Slot
                       |
                       v
                   返回上层节点
```

`ExprContext` 保存当前求值所需的 Slot、MemoryContext 等信息，也把扫描节点和表达式程序连接起来。在这里，表达式通过 `ecxt_scantuple` 取得输入。

扫描节点负责提供 Tuple、决定何时求值；表达式引擎负责计算。接下来先看初始化阶段如何准备这两条程序。

## 二、从表达式树到指令序列

### 1. 为什么不直接执行表达式树？

在解析和规划阶段，`a + b` 已经被描述成一棵表达式树：

```text
               OpExpr
         (integer 加法)
             /     \
          Var(a)  Var(b)
```

`Var` 描述属性的来源、编号和类型，`OpExpr` 描述运算符及其对应的函数。对于 integer 加法，最终调用的是内置函数 `int4pl()`。

早期 PostgreSQL 就是递归遍历这棵树：先求两个 `Var`，再调用 `OpExpr` 对应的函数。

但表达式节点和计划节点的分量相差很远。Seq Scan 可能涉及 Buffer 访问，Sort 可能处理大量记录，而 Var 求值可能只是从数组中取一个 Datum 和一个 NULL 标记。计算本身很轻时，递归调用、栈帧和间接访存的开销就格外显眼。

2017 年 3 月，Andres Freund 提交了[表达式求值与 Projection 的重构](https://www.postgresql.org/message-id/E1crtuL-0002bw-Pq%40gemulon.postgresql.org)，这项改动后来进入 PostgreSQL 10。表达式树在初始化阶段被转换成一组线性指令，运行时改用指令分派，Projection 也被纳入同一套求值框架。这项重构同时为后续的 JIT 打下了基础。

计划节点仍沿 PlanState Tree 组织，表达式则在各自的 `ExprState` 里按指令序列执行。表达式树还用于初始化，但运行时通常不再直接遍历它。

这些指令没有在 Planner 阶段生成，原因是它们不只描述计算逻辑，还需要引用这一次执行实例中的函数调用状态、参数空间和结果地址。一个缓存的 Plan 可以被不同的执行实例重复使用；这些具体的运行时状态，却必须在执行器初始化时重新建立。

### 2. 为当前查询生成指令

表达式初始化的主要代码位于 [execExpr.c](https://github.com/postgres/postgres/blob/REL_19_STABLE/src/backend/executor/execExpr.c)。普通标量表达式使用 `ExecInitExpr()` 作为入口，过滤和投影则分别通过 `ExecInitQual()`、`ExecBuildProjectionInfo()` 进入。它们最终都调用 `ExecInitExprRec()` 递归处理表达式节点，生成的 `ExprEvalStep` 连续存放在 `ExprState` 的 `steps` 数组里。

先看这条查询初始化出来的两组 Step。这里假设输入来自普通 Heap 扫描的 Slot，需要 Deform，没有启用函数调用统计，Planner 也保留了示例中的条件顺序。下面的指令列表省略了具体地址和内部字段，只是示意，并非调试器抓取的原样输出。

**Qual：**

```text
0  EEOP_SCAN_FETCHSOME     准备前两个属性
1  EEOP_SCAN_VAR           读取 a
2  EEOP_FUNCEXPR_STRICT_2  计算 a > 0
3  EEOP_QUAL               若未通过，跳到 7
4  EEOP_SCAN_VAR           读取 b
5  EEOP_FUNCEXPR_STRICT_2  计算 b > 0
6  EEOP_QUAL               若未通过，跳到 7
7  EEOP_DONE_RETURN        返回过滤结果
```

**Projection：**

```text
0  EEOP_SCAN_FETCHSOME     准备前两个属性
1  EEOP_SCAN_VAR           读取 a
2  EEOP_SCAN_VAR           读取 b
3  EEOP_FUNCEXPR_STRICT_2  计算 a + b
4  EEOP_ASSIGN_TMP         将结果写入 Result Slot
5  EEOP_DONE_NO_RETURN     结束投影
```

两者用到的是同一类取值和函数调用指令。区别在于，Qual 要判断是否提前结束并返回布尔值，Projection 则要把计算结果写进结果记录。

### 3. 递归发生在初始化阶段

当 `ExecInitExprRec()` 处理 `a + b` 的 `OpExpr` 时，会先准备加法函数的调用信息和参数空间，再递归处理两个 `Var`。两个子表达式生成完毕，才把调用加法函数的 Step 追加到数组中。

```text
初始化 OpExpr
    |
    +-- 准备加法函数及两个参数的位置
    |
    +-- 初始化 Var(a) -> 追加 SCAN_VAR
    +-- 初始化 Var(b) -> 追加 SCAN_VAR
    |
    +-- 追加 FUNCEXPR_STRICT_2
```

递归并没有消失，只是从每条记录的求值过程挪到了初始化阶段。表达式节点和 Step 也不必一一对应：常量参数可能直接填入，复杂表达式则会生成多条指令。

最后，`ExecReadyExpr()` 为 `ExprState` 选定求值入口，存进 `evalfunc`。从这一刻起，执行节点就可以反复调用这段表达式程序。

为了先把 Step 本身的含义讲清楚，下面的分析先假设不使用 JIT，由解释器执行这些指令；JIT 怎样利用同一套 Step，留到最后一节再谈。

## 三、指令之间如何传递数据

在跟着一条 Tuple 走完整个执行过程之前，先拆开 Projection 中的 `a + b`，看看这几条指令如何协同完成一次计算。

假设输入的 Scan Slot 中，`a = 2`，`b = 3`。

### 1. 从 Scan Slot 取得属性

上一篇介绍过 `slot_getattr()`：要访问的属性还没解析出来时，得先调用 `slot_getsomeattrs()` 完成相应的 Deform，再从 Slot 的数组里取值。

但表达式初始化时，执行器已经知道它需要哪些属性。

`ExecCreateExprSetupSteps()` 会检查表达式需要访问的字段，按输入 Slot 统计需要准备到的最大属性编号，并生成必要的 `FETCHSOME` 指令。

对于 `a + b`，`a`、`b` 是前两列：

```text
EEOP_SCAN_FETCHSOME (2)
              |
              v
          Scan Slot
    tts_values = [ 2, 3, ... ]
    tts_isnull = [ false, false, ... ]
              |
              +-- EEOP_SCAN_VAR (0)
              +-- EEOP_SCAN_VAR (1)
```

这样，后面的 `SCAN_VAR` 指令就可以直接访问 `tts_values` 和 `tts_isnull`，而不必每取一个属性就检查一次 Deform 的进度。

如果 Slot 已经准备好了需要的属性，`FETCHSOME` 也不会重新解析它们。

这样的安排也有代价。比如当前记录被 WHERE 的第一个条件拒绝时，程序开头的 `FETCHSOME` 仍已经把第二个条件用到的属性一并解析了。也就是说，它有时会提前解析一些最终用不到的属性。

换来的是后面每次属性访问都能直接读数组。这里的提前 Deform 只是准备 Datum 和 NULL 标记，不等于 Detoast，更不意味着后面分支里的函数已经被执行。

### 2. 取出来的值写到哪里？

栈式解释器通常会将 `a`、`b` 压栈，让 `ADD` 指令弹出两个操作数，再将结果压回栈中。PostgreSQL 没有为表达式设置通用操作数栈，而是在初始化阶段就为每条指令安排输出位置。

`ExprEvalStep` 中有三个重要的字段：

```c
intptr_t opcode;
Datum   *resvalue;
bool    *resnull;
```

`opcode` 决定当前 Step 的行为，`resvalue` 和 `resnull` 说明计算出来的 Datum 和 NULL 标记应该写到哪里。各类指令专用的额外信息放在结构体的联合体中。

以 `a + b` 为例，两个 `Var` 的结果都交给加法函数。初始化时已经知道这一点，于是可以直接把它们写进函数的参数位置。

### 3. FMGR 与函数参数

PostgreSQL 里的运算符最终都由函数实现。这里的 integer 加法调用 `int4pl()`，即使它是内置函数，也遵循 PostgreSQL 的 FMGR 调用约定。

初始化函数调用时，`ExecInitFunc()` 会准备两类数据：

- `FmgrInfo`：描述函数入口、STRICT 等调用属性，也可以保存函数使用的缓存信息。
- `FunctionCallInfo`：包含本次调用需要的参数数组、参数个数、Collation、返回值的 NULL 标记等。

函数的调用状态和参数空间在初始化后可以一直沿用，每次求值只需要更新其中与当前数据相关的内容。

在 `ExecInitFunc()` 里，非常量参数就是按下面的方式递归初始化的：

```c
ExecInitExprRec(arg, state,
                &fcinfo->args[argno].value,
                &fcinfo->args[argno].isnull);
```

这里传入的不是整个表达式的结果地址，而是函数第 `argno` 个参数的地址。

于是，读取 `a` 的 Step 会直接把结果写入 `args[0]`，读取 `b` 的 Step 则写入 `args[1]`。

```text
                   FunctionCallInfo (int4pl)
                   +-----------------------+
  SCAN_VAR a ----->| args[0]: 2, not null   |
  SCAN_VAR b ----->| args[1]: 3, not null   |
                   +-----------+-----------+
                               |
                     FUNCEXPR_STRICT_2
                               |
                               v
                    ExprState.resvalue = 5
                    ExprState.resnull  = false
```

执行到函数调用指令时，参数已经就位，只要按 FMGR 的调用约定调用对应函数。

子表达式不必通过一层层函数返回把结果交给父节点，再由父节点重新组织参数。

Qual 中的 `a > 0` 也是同样的机制，只是第二个参数 `0` 是常量。在初始化阶段，`ExecInitFunc()` 就可以将它的 Datum 和 NULL 标记直接填入参数数组，因此这一比较不需要额外的 `EEOP_CONST` 指令。

这也是为什么第二节的 Qual 指令里没有读取常量 `0` 的 Step：读完 `a`，紧接着就是比较。

### 4. STRICT 函数与中间结果的复用

函数带有 STRICT 属性时，只要任意一个输入参数为 NULL，结果就一定是 NULL，不需要进入函数本体。由于这一属性在初始化时已经确定，可以提前选择相应的 opcode。

这里的整数加法和比较都是 STRICT 的双参数函数。没有启用函数调用统计时，可以选用 `EEOP_FUNCEXPR_STRICT_2` 这类针对固定参数个数优化过的指令。

它的核心行为可以用伪代码表示：

```c
if (fcinfo->args[0].isnull || fcinfo->args[1].isnull)
    *resnull = true;
else
{
    fcinfo->isnull = false;
    *resvalue = invoke_function(fcinfo);
    *resnull = fcinfo->isnull;
}
```

STRICT 省掉的只是函数本体的调用。参数表达式对应的 Step 已经排在前面，不会因为函数是 STRICT 就被跳过。

如果 `a + b` 作为另一个表达式 `(a + b) * c` 的子表达式，加法 Step 的输出地址就会指向乘法的第一个参数，而不是整个 `ExprState` 的结果字段：

```text
a -> add.args[0] --+
                   +-- add() -> mul.args[0] --+
b -> add.args[1] --+                          +-- mul() -> result
c ----------------------------> mul.args[1] --+
```

表达式树被转换成这些 Step 后，计算依赖仍保存在执行顺序和结果写入位置中。

还有一个比较容易忽略的内存问题：生成 Step 的过程中，`steps` 数组的空间可能不足，需要扩容。如果某个 Step 的输出指针直接指向数组内部另一个 Step 的字段，那么数组搬到新地址后，指针可能失效。

因此，需要地址稳定的中间结果可以分配在 `steps` 数组之外。例如上面的 `FunctionCallInfo` 和其他专门分配的临时状态，都可以作为输出目标，而不受 Step 数组扩容的影响。

上一次求值的中间结果用完后，这些位置就可以被下一条记录覆盖。如果值指向动态分配的内存，其生命周期仍由相应的 `MemoryContext` 管理。

至此，Projection 中一次算术运算的内部过程已经清楚了。但在真正的 Seq Scan 中，Projection 并不是直接执行的：在这之前，还要由 Qual 判断记录是否通过。接下来回到扫描节点，看看这两组表达式指令如何配合处理一条 Tuple。

## 四、回到执行节点：一条 Tuple 的过滤与投影

Seq Scan 完成初始化后，每取得一条记录，就把 Scan Slot 放进 `ExprContext`，按先过滤、后投影的顺序处理。

以扫描路径中的 `ExecScanExtended()` 为例，省略重检查、统计信息和 `MemoryContext` 重置等处理，控制流程可以理解为：

```c
// 示意代码，不是完整的 Seq Scan 实现
for (;;)
{
    slot = get_next_tuple();
    if (slot_is_empty(slot))
        return slot;
    econtext->ecxt_scantuple = slot;

    if (!ExecQual(qual, econtext))
        continue;

    return ExecProject(projInfo);
}
```

`ExecQual` 和 `ExecProject` 最终都通过各自 `ExprState` 的 `evalfunc` 求值，`ExprContext` 提供当前求值环境。

### 1. 先执行 Qual

仍然使用前面的记录：

```text
a = 2, b = 3
```

Qual 会依次执行第二节列出的 0～7 号指令。`FETCHSOME` 先确保属性可用，第一次比较得到 TRUE，`EEOP_QUAL` 放行；第二次比较也为 TRUE，最后由 `DONE_RETURN` 返回 TRUE。

两个比较使用各自的函数参数空间，但最终布尔结果可以复用 Qual `ExprState` 的 `resvalue/resnull`：前一个结果经过 `EEOP_QUAL` 检查后就不再需要，可以被后一个结果覆盖。

只有 Qual 通过，才会进入 Projection。

### 2. 再执行 Projection

Projection 用的是 `ProjectionInfo` 里的另一个 `ExprState`。它读取同一个 Scan Slot，执行自己的指令序列。

```text
Projection
    |
    +-- SCAN_FETCHSOME (2)       属性已准备好，无需重复 Deform
    +-- SCAN_VAR a               args[0] = 2
    +-- SCAN_VAR b               args[1] = 3
    +-- FUNCEXPR_STRICT_2        resvalue = 5
    +-- ASSIGN_TMP               result[0] = 5
    +-- DONE_NO_RETURN
```

新出现的关键步骤是 `EEOP_ASSIGN_TMP`。`ExecBuildProjectionInfo()` 对普通计算列先生成求值指令，把结果写到投影 `ExprState` 的 `resvalue/resnull`，再追加一条赋值指令，标明要写入 Result Slot 的哪个属性。

对应到这里：

```text
                 ExprState
                resvalue = 5
                resnull  = false
                      |
                  ASSIGN_TMP (0)
                      |
                      v
                  Result Slot
                tts_values[0] = 5
                tts_isnull[0] = false
```

加法结果没有直接写进 Result Slot，是因为投影使用的 Slot 不一定始终不变。`ASSIGN_TMP` 在执行时通过 `state->resultslot` 取到当前的结果 Slot，再按属性编号赋值，因此不必在初始化时把地址固定到某个 Slot 上。

如果结果类型可能带有 expanded datum，还会改用 `EEOP_ASSIGN_TMP_MAKE_RO`，把值处理成只读后再写入。简单 `Var` 则可以使用 `EEOP_ASSIGN_SCAN_VAR` 等专用指令，直接把输入 Slot 的 Datum 和 NULL 标记写进 Result Slot，省掉临时结果。

最后，`EEOP_DONE_NO_RETURN` 表示投影程序到此结束，不需要返回标量求值结果。`ExecProject` 会把填好的 Result Slot 标记为有效的虚拟 Tuple，然后返回。

整个过程没有为 `a + b` 另造一条 Heap Tuple，只是把要输出的属性值填进 Result Slot。之后需要物化时，再由相应的 Slot 操作完成。

这条查询的一次完整执行可以概括为：

```text
Scan Slot       Qual                     Projection        Result Slot
[2, 3]  ----->  2 > 0 AND 3 > 0  ----->  2 + 3  -------->  [5]
                     TRUE
```

### 3. 下一条记录

如果下一条记录是 `a = -1`、`b = 3`，第一个比较得到 FALSE，随后的 `EEOP_QUAL` 会直接跳到结束位置。第二个比较不必执行，Projection 更不会被调用。如果 `a` 的值为 NULL，STRICT 比较函数得到 NULL，Qual 同样拒绝这条记录。

两条程序已经准备好了，但对于不同的 Tuple，不一定会执行相同的 Step。这就涉及表达式程序中的控制流。

## 五、表达式程序中的控制流

### 1. Qual 为什么可以直接结束？

回看第二节中的两个 `EEOP_QUAL`：

```text
2  FUNCEXPR_STRICT_2 (a > 0)
3  EEOP_QUAL -------------------+
4  SCAN_VAR b                   |
5  FUNCEXPR_STRICT_2 (b > 0)    |
6  EEOP_QUAL -------------------+
7  EEOP_DONE_RETURN <-----------+
```

在规划后的执行计划中，传给 `ExecInitQual()` 的顶层条件列表采用隐式 AND 的语义。只要其中某项不为 TRUE，当前记录就不应该被保留。

因此，`ExecInitQual()` 对每个条件生成具体的求值 Step 后，会追加一条 `EEOP_QUAL`。其执行逻辑可以概括为：

```c
// 伪代码
if (result_is_null || !result_is_true)
{
    result_is_null = false;
    result_value = false;
    jump_to_end();
}
```

`EEOP_QUAL` 把 NULL 和 FALSE 都转成非 NULL 的 FALSE，然后直接跳到结尾。这样做的前提是调用者只关心记录是否通过过滤，不需要区分 FALSE 与 NULL。

### 2. 普通 AND 与 WHERE 的不同

换一个位置，如果把同一个 `a > 0 AND b > 0` 作为 SELECT 的输出表达式，而不是过滤条件，就必须保留真实的布尔结果。

| a > 0 | b > 0 | 普通 AND 的结果 | WHERE 是否保留 |
| --- | --- | --- | --- |
| TRUE | TRUE | TRUE | 是 |
| FALSE | TRUE | FALSE | 否 |
| NULL | TRUE | NULL | 否 |
| NULL | FALSE | FALSE | 否 |

如果第一个比较为 FALSE，普通 AND 也能提前返回 FALSE。但如果第一个比较为 NULL，则不能立刻确定 AND 的最终结果，还必须看第二个比较。

所以普通 AND 需要保存一个额外的状态：之前是否遇到过 NULL。

表达式初始化时，会为这个状态分配一个 `anynull` 标记，并使用 `EEOP_BOOL_AND_STEP_FIRST`、`EEOP_BOOL_AND_STEP`、`EEOP_BOOL_AND_STEP_LAST` 等指令实现 SQL 的三值逻辑。

```text
计算第一项
    |
    +-- FALSE -------> 返回 FALSE
    |
    +-- NULL --------> 记录 anynull
    |                      |
    +-- TRUE --------------+
                           |
                      计算后续项
                           |
                     确定最终布尔值
```

普通 AND 必须区分 FALSE 和 NULL，WHERE 的 Qual 条件列表却只关心是否通过，两类程序因此选用了不同的指令。

当然，WHERE 中嵌套的普通布尔表达式仍要保留自身的 SQL 语义，`EEOP_QUAL` 并不是对所有 AND 的通用替换。

### 3. 分支目标怎么确定？

`EEOP_QUAL` 的跳转最终要跳到某条具体的 Step，但在生成第一条 `EEOP_QUAL` 时，整个程序还没有构造完成。

`ExecInitQual()` 会先生成带有待确定目标的指令，并记录需要回填的 Step 下标，所有条件生成完毕之后，再将跳转目标统一设置到结束指令的位置。

CASE 的条件跳转也一样。假设投影表达式换成：

```sql
CASE WHEN b <> 0 THEN a / b ELSE 0 END
```

只考虑控制流，可以简化成下面几个逻辑步骤（每一步实际都可能对应多条 opcode）：

```text
0  计算 b <> 0
1  若条件不为 TRUE，跳到 4
2  计算 a / b
3  跳到 5
4  计算 ELSE 0
5  后续操作或结束
```

初始化 THEN 分支之前，还不知道它需要多少条指令，因此无法立刻确定 ELSE 的起点。实际构造时可以先追加条件跳转，再生成 THEN 分支和后面的无条件跳转，最后将相应的目标下标回填。

CASE 的不同结果分支可以共用同一个最终输出地址。运行时选中的分支把 Datum 和 NULL 标记写进去，后面的 Step 就不必知道结果来自哪个分支。

这里记录的是目标 Step 的数组下标，而不是直接保存数组元素的地址。这样即使构造过程中数组扩容，已经记录的跳转目标也不会因此失效。

不过，上面描述的是已经生成的程序怎样执行，并不等于 SQL 规定了从左到右的求值顺序。Planner 可能重排 WHERE 中的条件，也可能提前计算常量表达式。因此，仅靠 SQL 文本里条件书写的先后，并不能可靠地避开运行时错误；`CASE` 可以表达分支，但其中的常量表达式仍可能在规划阶段被提前求值。

## 六、同一组指令，怎样执行得更快？

前面的 Step 已经明确了计算顺序、数据读写的位置和控制流。最后再看这些指令具体怎样执行，以及如何降低每次求值的成本。

### 1. 从 ExecReadyExpr 到解释器

第二节中提到过，当 `ExprState` 的 Step 全部生成后，`ExecReadyExpr()` 会为它准备实际的执行入口。它先尝试 JIT 编译；如果不走 JIT，再由 `ExecReadyInterpretedExpr()` 准备解释执行。

`ExecQual` 和 `ExecProject` 最后都会调用 `ExprState` 的 `evalfunc`。普通解释执行的核心是 [execExprInterp.c](https://github.com/postgres/postgres/blob/REL_19_STABLE/src/backend/executor/execExprInterp.c) 中的 `ExecInterpExpr()`，可以抽象成这样一个循环：

```c
// 示意代码
for (;;)
{
    switch (op->opcode)
    {
        case VAR:
            read_var(op);
            op++;
            break;

        case FUNC:
            call_func(op);
            op++;
            break;

        case DONE:
            return result;
    }
}
```

顺序执行时移动到下一条，遇到跳转则移动到目标位置。这已经减少了递归调用的开销，但执行 `VAR`、`ASSIGN_TMP` 这类轻量操作时，指令分派本身仍可能比较昂贵。

### 2. Switch 与 direct threading

PostgreSQL 还提供了一种基于 computed goto 的指令分派方式。

GCC、Clang 等支持 labels as values 扩展的编译器，可以把代码标签的地址用作跳转目标。采用 direct threading 模式时，`ExecReadyInterpretedExpr()` 会把 Step 的 opcode 字段替换为对应处理代码的地址。

下面以读取两次属性、调用一次函数为例，比较两种分派方式：

```text
Switch threading                  Direct threading

      Dispatch                       VAR handler
         |                                 |
         v                                 v
    VAR handler                         VAR handler
         |                                 |
         v                                 v
      Dispatch                         FUNC handler
         |                                 |
         v                                 v
    VAR handler                         Next handler
         |
         v
      Dispatch
         |
         v
    FUNC handler
         |
         v
      Dispatch
```

direct threading 在执行完当前指令的处理逻辑后，直接按下一 Step 中保存的地址跳转，不必再回到统一的 switch 分派点。

间接跳转仍然存在，但省掉了统一分派带来的额外跳转；由于分派点分散在各处，CPU 的分支预测器也可能更容易预测下一次跳转。能快多少，仍取决于编译器、处理器和具体的指令序列。

源码用 `EEO_NEXT`、`EEO_JUMP` 等宏统一顺序执行和跳转逻辑，让两种解释器模式共享指令实现；编译器不支持 computed goto 时，仍可退回标准 C 的 switch 版本。

### 3. 针对简单表达式的快速路径

有些表达式甚至没有必要进入完整解释器。

例如一个只读取某个属性的表达式，真正需要做的可能只是准备对应属性并取值。对于这种常见又短小的指令序列，`ExecReadyInterpretedExpr()` 会选择专门的快速执行函数，例如 `ExecJustScanVar()`。

这里还有一处和第一篇提到的 `ExecProcNodeFirst` 相似。为了检查当前 Slot 的属性是否仍与表达式中的 `Var` 兼容，首次求值会先经过 `ExecInterpExprStillValid()`；检查结束后，`evalfunc` 切换为之前选定的实际执行函数。

这样既保留了必要的兼容性检查，又不必在每次求值前重复检查。

复杂操作仍然交给独立的 C 辅助函数，没有必要继续拆成大量基本指令。操作本身的成本已经很高时，指令分派的开销占比自然就低了。

### 4. 从解释执行到 JIT

PostgreSQL 11 引入了 LLVM JIT。它不重新遍历原始表达式树，而是直接以初始化生成的 Step 序列为基础继续编译。

```text
           Expression Tree
                  |
                  v
            表达式初始化
                  |
                  v
            ExprEvalStep[]
              /       \
             /         \
     Interpreter       LLVM JIT
          |                |
       指令分派        生成专用机器码
          |                |
          +-------+--------+
                  |
             求值或投影
```

在 [llvmjit_expr.c](https://github.com/postgres/postgres/blob/REL_19_STABLE/src/backend/jit/llvm/llvmjit_expr.c) 中，JIT 先把 Step 翻译成 LLVM 中间代码。首次求值时，`ExecRunCompiledExpr()` 取得编译后的函数地址，再把 `evalfunc` 切过去。

对 `a + b` 来说，JIT 不必在每次计算时经过通用解释器逐条分派，而可以把读取 `a`、读取 `b`、调用加法这些行为直接编成针对当前表达式的机器码。达到内联阈值时，函数调用还可能被内联。

NULL 传播、integer 溢出检查等 SQL 语义仍要保证，复杂操作也可以继续调用已有的 C 辅助函数。

Tuple Deform 也是一样。通用实现要兼容任意布局，可是一次查询里的 `TupleDesc` 和所需属性范围通常已经明确，于是可以针对这份布局生成专用代码，省去部分通用判断。

这也是把表达式准备与具体执行方式分开的好处：解释器和 JIT 共用前端生成的表达式程序，也共用输入和结果的传递方式，不必各写一套 SQL 表达式语义。

### 5. JIT 为什么不总是更快？

JIT 能减少重复求值的开销，但也要额外付出代码生成、优化和编译的成本。

粗略来说，如果这个表达式要求值 `N` 次，JIT 让每次执行省下 `Δt`，那么只有累计的 `N × Δt` 超过了新增的编译成本，JIT 才可能划算。

回到这条 Seq Scan。设实际扫描了 `N` 条记录，其中 `M` 条通过过滤：

- `N` 条记录都要经过 Qual，但每条不一定执行完所有条件。
- Projection 则只对通过过滤的 `M` 条记录求值。
- Deform、存储访问和其他执行节点的开销，同样影响整个查询的耗时。

PostgreSQL 在规划阶段根据估算代价、JIT 开关以及 `jit_above_cost` 等阈值决定是否启用 JIT，真正的编译发生在执行阶段。是否内联、是否进行更重的代码优化，也各有阈值。

估算代价毕竟不是实际耗时。如果瓶颈在 I/O、排序或其他执行算法上，表达式本身快一点，对总耗时的影响也可能很有限。

另外，PostgreSQL 的 JIT 主要加速表达式求值和 Tuple Deform，并没有把整棵 PlanState Tree 融合成一段机器码。Seq Scan 仍然按原来的方式获取记录、检查过滤条件、计算投影，再逐条把 Tuple 返回给上层。

---

如果说 PlanState Tree 决定了 Tuple 如何经过不同执行节点，那么 ExprState 中的指令序列则决定了 Tuple 在某个节点内部如何参与计算。

从第一次求值到第一千万次求值，函数参数的位置、指令顺序和分支目标都已经准备好。下一条记录进入 Slot 时，变化的主要是数据，而不是计算这些数据所需的程序。

这种将表达式结构与运行时数据分离的设计，既降低了重复求值的成本，也为解释执行和 JIT 提供了共同的基础。
