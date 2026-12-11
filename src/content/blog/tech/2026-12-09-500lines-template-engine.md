---
title: "Template Engine 拆解：将 HTML 模板编译为 Python 函数"
date: 2026-12-09
category: tech
tags:
  - 500lines
  - python
  - template-engine
  - compiler
summary: "面向初学者的《500 Lines or Less》Templite（252 行）完整拆解：从为什么 str.format 不够用出发，配五张流程图讲清代码生成、正则切词、递归翻译、栈式控制流解析与运行时 _do_dots。"
draft: true
---

## 为什么需要模板引擎？

在上一章 `Simple Web Server` 中，动态页面是通过 Python 字符串的 `str.format(**values)` 生成的。这种方式只能完成一对一的占位替换（例如将 `{path}` 替换为 `/hello`），无法表达两类最常见的网页逻辑：

- **条件渲染**：例如仅在登录状态下显示用户名，未登录时显示登录入口；
- **循环渲染**：例如文章列表今天有 3 篇、明天有 50 篇，需要按数据长度动态生成对应数量的 `<li>` 标签。

如果在 Python 业务代码里直接用循环拼接 HTML 字符串，页面结构和业务逻辑很快会混在一起，难以维护。因此 Web 框架引入了**模板引擎**（如 Django Templates、Jinja2）：页面本身依然是可读的 HTML，只在动态位置嵌入少量约定的标记语法：

- `{{ expr }}`：输出一个表达式的值；
- `{% if ... %}` / `{% for ... %}` / `{% end... %}`：控制流指令；
- `{# ... #}`：模板注释，渲染时直接丢弃。

实现模板引擎有两种常见架构：

1. **解释型**：每次收到请求时重新扫描一遍模板文本，解析标记并手动模拟循环与分支；请求量大时重复解析开销较高。
2. **编译型**（本章 Templite 采用的方案）：在初始化阶段将 HTML 模板**一次性翻译为原生 Python 函数源码**，通过 `exec()` 编译为可调用对象并缓存；后续无论渲染多少次，只需直接传入数据字典调用该 Python 函数，直接复用 Python 原生的 `if` 与 `for`。

```mermaid
flowchart LR
    T["HTML 模板文本 (含 {{}} 与 {%%})"] --> C["编译期 (只执行 1 次): 切词 -> 解析 -> 生成 Python 源码 -> exec()"]
    C --> F["驻留内存的 Python 函数: render_function(context, do_dots)"]
    D["每次请求传入的新数据字典 context"] --> F
    F --> H["最终输出给浏览器的纯 HTML 字符串"]
```

为了把 252 行完整实现拆解清楚，下面将其分为四个递进阶段逐一构建并验证。在进入细节前，可以先记住整套引擎里最核心的八个组件分工：

| 类名 / 函数 / 变量 | 直观类比 | 在编译器里的核心作用 |
| :--- | :--- | :--- |
| `CodeBuilder` | 自动排版打字机 | 负责维护 4 空格缩进、拼接 Python 源码，最后用 `exec()` 编译出真函数 |
| `add_section()` | 页首留白占位区 | 在函数开头预留空位，等模板全扫完再回头补写变量提取语句 |
| `tokenize()` | 词法切分器 | 用正则把一整段 HTML 模板切成“普通文本 / 变量 / 控制标签 / 注释”碎片 |
| `expr_code()` | 表达式翻译官 | 递归把 Python 不认识的 `a.b\|upper` 翻译成合法 Python 表达式 |
| `ops_stack` | 括号配对核对栈 | 用“后进先出”检查 `{% if %}` / `{% for %}` 与结束标签是否严格闭合 |
| `all_vars - loop_vars` | 外部依赖清单 | 用模板用到的全部变量减去循环临时变量，得出必须从外部 `context` 取的值 |
| `_do_dots()` | 数据结构统一适配器 | 运行时按“对象属性 → 字典键 → 无参方法”的顺序统一解析 `user.name` |
| `Templite` | 编译与渲染隔离外壳 | `__init__` 只编译一次模板，`render()` 负责反复传入新数据执行 |

---

## 阶段一：代码生成器 `CodeBuilder`（`01_code_builder.py`）

编译器生成目标代码时，如果直接用普通字符串拼接 Python 源码，很快会遇到两个工程难题：Python 严格依赖缩进（每层 4 空格）来划分代码块，手工维护缩进极易出错；且函数开头需要提前声明的变量，往往要等扫描完整个模板后才能确定。

`CodeBuilder` 专门负责解决源码排版与编译加载，核心由四个方法组成：

- `indent()` / `dedent()`：将当前缩进级别 `self.indent_level` 增加或减少 `INDENT_STEP`（4 个空格）。
- `add_line(line)`：自动在行首补齐 `" " * self.indent_level`、行尾补齐 `"\n"`，并将片段存入列表 `self.code`，最后统一由 `"".join(...)` 拼接（避免反复 `+` 拼接字符串带来的内存拷贝）。
- `add_section()`：**延迟回填机制**。写下 `def render_function(context, do_dots):` 时，程序尚未读取后面的模板，不知道要从 `context` 中提取哪些变量。此时在 `self.code` 当前位置插入一个空的子 `CodeBuilder` 实例作为占位区块；等整个模板扫描结束后，再向这个子块写入 `c_name = context['name']`。最后调用 `str(code)` 时，父块与子块会递归拼接为完整源码。
- `get_globals()`：先执行 `assert self.indent_level == 0` 确认所有缩进块已正确闭合，再调用内置函数 `exec(python_source, global_namespace)`，将源码字符串现场编译为真实的 Python 函数并返回该命名空间字典。

```mermaid
flowchart TD
    A["1. 创建主 CodeBuilder()"] --> B["2. 写出函数头 def render_function(context): 并 indent()"]
    B --> C["3. vars_code = code.add_section() 在函数开头预留子块"]
    C --> D["4. 继续扫描模板，向主块写入函数体 result.append(...)"]
    D --> E["5. 扫描结束，回头向 vars_code 写入 c_name = context['name']"]
    E --> F["6. dedent() 缩进归零 -> str(code) 递归拼成完整源码"]
    F --> G["7. exec(source, ns) 编译出可直接调用的 Python 函数"]
```

需要注意一个实现细节：`__str__` 是只读展示方法，应当直接 `return "".join(str(c) for c in self.code)`，而不要将 `self.code` 自身覆写为字符串，否则在打印之后继续调用 `add_line()` 会因类型从 `list` 变为 `str` 而报错。

### 阶段一实验验证

在 `01_code_builder.py` 中先写入函数体，最后再向开头预留的 `vars_section` 补写变量提取语句，输出源码与执行结果如下：

```python
def greet(context):
    c_name = context['name']
    result = []
    result.append('你好，')
    result.append(str(c_name))
    result.append('！')
    return ''.join(result)
```

从 `cb.get_globals()["greet"]` 取出编译后的函数并传入 `{"name": "Yufan"}`，返回 `你好，Yufan！`。

---

## 阶段二：词法切分与表达式翻译（`02_tokenizer_expr.py`）

有了负责写代码的后端，接下来需要构建理解模板的前端，包含**词法切分**与**表达式翻译**两步。

### 1. 用正则完成词法切分（Tokenization）

词法切分的作用是把一整段模板字符串拆成最小单元列表（Token），以便后续按类型分别处理：

```python
tokens = re.split(r"(?s)({{.*?}}|{%.*?%}|{#.*?#})", text)
```

这条正则包含四个关键语法：
- `(?s)`：开启跨行模式，使 `.` 也能匹配换行符 `\n`，避免多行注释或标签被截断；
- `(...)`：捕获分组。默认情况下 `re.split` 会丢弃分隔符，加上外层括号后，切出的 `{{...}}`、`{%...%}` 和 `{#...#}` 会原样保留在结果列表中；
- `|`：逻辑“或”，同时匹配三种标记；
- `.*?`：非贪婪匹配，遇到第一个结束符（如 `}}`）立即停止，防止将 `{{a}} 与 {{b}}` 误合并为一个整体。

### 2. 递归翻译模板表达式（`expr_code`）

切出 `{{ user.profile.name|strip|upper }}` 后，去掉首尾两个字符并去空格，得到内部表达式 `user.profile.name|strip|upper`。Python 本身不支持用 `|` 表示函数管道，也不支持用点号 `.` 直接访问字典的键，因此 `expr_code(expr)` 按优先级从低到高递归拆解：

```mermaid
flowchart TD
    E1["输入: user.profile.name|strip|upper"] --> P1["检测到 | -> 拆出左侧 user.profile.name 递归翻译"]
    P1 --> E2["输入: user.profile.name"]
    E2 --> P2["检测到 . -> 拆出左侧 user 递归翻译"]
    P2 --> E3["输入: user (无 | 也无 .)"]
    E3 --> R3["校验合法变量名 -> 记入 all_vars -> 返回 c_user"]
    R3 --> R2["回到点号层 -> 包装为 do_dots(c_user, 'profile', 'name')"]
    R2 --> R1["回到管道层 -> 依次套入过滤器 c_upper(c_strip(do_dots(...)))"]
```

每个变量名都会经过正则 `r"[_a-zA-Z][_a-zA-Z0-9]*$"` 校验（必须以字母或下划线开头，防止非法标识混入生成代码），记入 `self.all_vars` 集合，并统一添加 `c_` 前缀。加前缀的目的在于隔离命名空间：生成函数内部使用了 `result`、`context`、`do_dots` 等变量名，如果用户模板中也写了 `{{ result }}`，不加前缀会导致 `result = context['result']` 直接覆盖内部的 `result = []` 列表。

### 阶段二实验验证

运行 `02_tokenizer_expr.py`，切词与表达式翻译输出如下：

```text
=== 1. 词法切分结果 ===
  TOKEN: '<h1>Hello '
  TOKEN: '{{user.name|upper}}'
  TOKEN: '!</h1>'
  TOKEN: '{# 注释 #}'
  TOKEN: '{% if ok %}'
  TOKEN: 'yes'
  TOKEN: '{% endif %}'

=== 2. 表达式翻译结果 ===
  name                            -->  c_name
  user.name                       -->  do_dots(c_user, 'name')
  user.name|upper                 -->  c_upper(do_dots(c_user, 'name'))
  user.profile.name|strip|upper   -->  c_upper(c_strip(do_dots(c_user, 'profile', 'name')))
  收集到的变量集合: ['name', 'strip', 'upper', 'user']
```

---

## 阶段三：控制流解析与栈配对（`03_control_flow.py`）

第三阶段将 `01` 的 `CodeBuilder` 与 `02` 的 `tokenize`、`ExprCompiler` 正式接通。主循环逐个读取切分出的 Token，根据开头标记分派给不同处理分支：

- `{#` 开头：注释，直接 `continue` 忽略；
- `{{` 开头：用 `token[2:-2].strip()` 去掉外层花括号与两端空格，交给 `expr_code` 翻译，并写入 `result.append(str(...))`；
- `{%` 开头：用 `token[2:-2].strip().split()` 拆成单词列表（如 `["if", "show_list"]` 或 `["for", "topic", "in", "topics"]`），按控制标签生成对应 Python 语句并调整缩进；
- 其他非空文本：用 `repr(token)` 转义为安全的 Python 字符串字面量，写入 `result.append(...)`。

这一阶段需要解决两个容易出错的编译器约束：

### 1. 用栈 `ops_stack` 校验嵌套配对

模板支持 `if` 与 `for` 多层嵌套，结束标签必须满足“后开先关”。程序维护一个列表作为栈：遇到 `if` 或 `for` 时 `append` 压入栈顶；遇到 `endif` 或 `endfor` 时 `pop()` 弹出栈顶核对。若出现交叉嵌套，编译期即可精确捕获错误：

```mermaid
flowchart LR
    A["读到 {% if ok %} -> 栈: ['if']"] --> B["读到 {% for x in items %} -> 栈: ['if', 'for']"]
    B --> C["读到 {% endif %} -> 弹出栈顶 'for'"]
    C --> D{"'for' == 'if' ?"}
    D -- "否" --> E["抛出 TempliteSyntaxError: 期待 endfor，实际遇到 endif"]
```

遍历结束后若栈仍非空，说明存在未闭合的开始标签，同样在编译期报错。

### 2. 用集合差集 `all_vars - loop_vars` 回填变量

考虑模板片段 `{% for topic in topics %} {{ topic }} {% endfor %}`。外部传入的数据字典是 `{"topics": ["A", "B"]}`，其中并不包含 `"topic"` 这个键——`topic` 是循环语句 `for c_topic in c_topics:` 自身创建的临时变量。

因此解析 `for` 标签时，需要将循环变量名记入 `loop_vars` 集合。扫描完整个模板后，向开头预留的 `vars_code` 区块回填变量提取语句时，执行集合差集 `compiler.all_vars - loop_vars`，从而只从 `context` 中提取真正的外部变量，避免运行时触发 `KeyError: 'topic'`。

### 阶段三实验验证

将包含过滤器、`if` 嵌套 `for` 的模板送入 `compile_template()`，三个模块协作生成的完整 Python 函数如下（可见 `topic` 已被剔除出顶部解包区，嵌套缩进与开头变量区均准确生成）：

```python
def render_function(context, do_dots):
    c_name = context['name']
    c_show_list = context['show_list']
    c_topics = context['topics']
    c_upper = context['upper']
    result = []
    result.append('<h1>Hello ')
    result.append(str(c_upper(c_name)))
    result.append('!</h1>\n')
    if c_show_list:
        result.append('\n<ul>\n')
        for c_topic in c_topics:
            result.append('\n    <li>')
            result.append(str(c_topic))
            result.append('</li>\n')
        result.append('\n</ul>\n')
    result.append('\n')
    return ''.join(result)
```

---

## 阶段四：合体渲染与运行时 `_do_dots`（`04_templite_full.py`）

最后一阶段将编译与执行封装进 `Templite` 类：

- **编译期（`__init__`）**：保存全局默认上下文（常用于注册 `{"upper": str.upper}` 等过滤器），调用 `compile_template(text).get_globals()["render_function"]` 完成一次性编译并缓存函数引用；
- **运行期（`render(context)`）**：将默认上下文与本次传入的数据字典合并，直接调用缓存好的 `self._render_function(render_context, self._do_dots)`。

### 运行时点号求值 `_do_dots`

在 Python 中，同一个逻辑概念 `user.name` 对应的底层数据结构可能有三种形态：
- 字典：`user = {"name": "yufan"}`，只能用 `user["name"]` 访问；
- 对象属性：`user.name = "yufan"`，只能用 `user.name` 访问；
- 对象方法：`def name(self): return "guest"`，取出后还需加括号 `()` 调用。

模板编写者不希望关心底层究竟是字典还是对象，一律写作 `{{ user.name }}`。运行时由 `_do_dots(self, value, *dots)` 逐段统一兼容——其中内置函数 `getattr(value, dot)` 等价于动态版本的 `value.属性名`：

```mermaid
flowchart TD
    S["收到 (value, dot)"] --> A["尝试对象属性: getattr(value, dot)"]
    A -- "成功" --> C{"callable(value) 为真?"}
    A -- "抛出 AttributeError" --> B["回退字典下标: value[dot]"]
    B --> C
    C -- "是 (无参方法)" --> D["自动调用: value = value()"]
    C -- "否 (普通值)" --> E["进入下一段 dot 或返回结果"]
    D --> E
```

### 阶段四实验验证

在 `04_templite_full.py` 中对同一个已编译的 `Templite` 实例连续传入两份结构不同的数据（第一份中 `user` 为字典、`show_list=True`；第二份中 `user` 为带 `name()` 方法的类实例、`show_list=False`），无需重新编译，输出如下：

```html
=== 渲染结果 1 ===
<h1>你好，YUFAN！</h1>
<ul>
    <li>正在学：Web Server</li>
    <li>正在学：Template Engine</li>
    <li>正在学：Asyncio Crawler</li>
</ul>

=== 渲染结果 2（对象方法 + 隐藏列表）===
<h1>你好，GUEST！</h1>
```

---

## 生产环境边界（对比 Jinja2 / Django）

这个 252 行的引擎完整呈现了编译型模板引擎的骨架，但投入生产前仍有三个明确边界需要补齐：

- **HTML 自动转义（防 XSS）**：当前实现直接将变量转为字符串拼入 HTML。若用户输入包含 `<script>` 标签，会被浏览器当作脚本执行；生产引擎默认会对 `<`、`>`、`&`、`"` 等字符做 HTML 实体转义。
- **报错行号映射（Source Map）**：经 `exec()` 执行生成的函数一旦在运行期抛出异常，错误栈指向的是动态生成的 Python 代码行号，而非原始 HTML 模板行号，需要额外的行号映射表才能方便排查。
- **跨文件布局复用**：缺少模板继承（`extends` / `block`）与局部包含（`include`），难以维护多页面站点的共享导航栏与页脚结构。

下一篇将进入 *A Web Crawler With asyncio Coroutines*，从第一章遗留的单线程阻塞问题出发，拆解非阻塞 I/O、事件循环与协程并发。
