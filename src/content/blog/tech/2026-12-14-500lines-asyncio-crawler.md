---
title: "Asyncio Web Crawler 拆解：从阻塞等待到单线程协程并发"
date: 2026-12-14
category: tech
tags:
  - 500lines
  - python
  - asyncio
  - concurrency
summary: "面向初学者的《500 Lines or Less》Asyncio 并发爬虫完整拆解：从同步阻塞对比出发，手写最小堆 Event Loop、Future 与 Task 揭示 async/await 底层原理，最终落地并发 BFS 爬虫与生产边界。"
draft: true
---

在第一章 `Simple Web Server` 的结尾，我们留下了一个核心问题：当单线程服务器遇到一个耗时 10 秒的慢任务时，后续所有请求都会被阻塞干等。

《500 Lines or Less》中的 *A Web Crawler With asyncio Coroutines*（由 Python 之父 Guido van Rossum 与 A. Jesse Jiryu Davis 合著）从零回答了这个问题：**在不开启多线程的前提下，单个线程如何通过非阻塞 I/O、事件循环（Event Loop）与协程实现高并发？**

阅读具体代码前，可以先用一张角色表理清文中高频出现的并发概念：

| 英文名 | 直观类比 | 在并发系统里的核心作用 |
| :--- | :--- | :--- |
| Blocking I/O（阻塞） | 盯着水壶烧开才切菜 | 发出网络请求后原地等待回包，期间线程什么都不做 |
| Non-blocking I/O（非阻塞） | 放上水壶转身切菜 | 发出请求后立刻交回控制权，等待期间先处理其他任务 |
| Event Loop（事件循环） | 餐厅总调度员 | 循环监控所有等待中的任务，谁的定时/网络事件就绪就立刻唤醒谁 |
| Callback（回调） | “水开了请喊我”的纸条 | 提前登记后续处理函数，但多层嵌套会演变为回调地狱 |
| `Future` | 奶茶店取餐小票 | 代表一个“未来才会有结果”的占位凭证，结果到达时通知等待者 |
| Coroutine（协程） | 可暂停和续跑的函数 | 遇到 `yield` / `await` 原地暂停让出 CPU，数据就绪后从暂停行继续 |
| `Task` | 驱动协程的叫号员 | 负责推进协程：接住 `Future` 并登记回调，就绪后用 `send()` 唤醒协程 |
| `asyncio.Queue` | 待抓取 URL 传送带 | 多个并发 Worker 安全领取任务、归还结果，并通过 `join()` 等待归零 |

---

## 阶段一：同步阻塞 vs 单线程异步对比（`01_blocking_vs_async.py`）

假设要抓取 6 个网页，每个网页等待远程服务器回包需要 0.3 秒（CPU 本地处理不到 1 毫秒）。

```mermaid
flowchart TD
    subgraph SYNC["同步阻塞 (串行): 0.3s x 6 = 1.8s"]
        S1["抓第 1 页 (干等 0.3s)"] --> S2["抓第 2 页 (干等 0.3s)"] --> S3["... 第 6 页 (干等 0.3s)"]
    end

    subgraph ASYNC["单线程异步并发: 总计 ~0.3s"]
        A0["Event Loop 同时发出 6 个请求"] --> A1["第 1 页等待中"]
        A0 --> A2["第 2 页等待中"]
        A0 --> A3["第 3~6 页等待中"]
        A1 --> DONE["0.3s 后陆续回包，全部收齐"]
        A2 --> DONE
        A3 --> DONE
    end
```

在 Python 的 `asyncio` 中，**函数调用与真正执行是分离的**：
- 普通函数 `fetch_sync(url)` 一旦加上括号调用，就会当场运行完毕；
- 异步函数 `async def fetch_async(url)` 加上括号调用**不会执行函数体**，只会返回一个待执行的协程对象（`coroutine`）。

因此，必须先构造全部任务列表，再通过 `asyncio.gather(*tasks)` 一次性交给事件循环并发调度：

```python
async def fetch_async(url):
    await asyncio.sleep(0.3)
    return f"<html>{url}</html>"

async def run_async():
    tasks = [fetch_async(url) for url in PAGES]
    results = await asyncio.gather(*tasks)
```

一个常见误区是在 `for` 循环中直接写 `await fetch_async(url)`——这会退化为“发一个、等一个”，耗时依然是 1.8 秒。同时，在异步函数内部绝对不能调用阻塞的 `time.sleep(0.3)`，否则会把整个单线程事件循环彻底卡死。

### 阶段一实验验证

本地运行 `01_blocking_vs_async.py`，两种模式耗时对比如下：

```text
同步阻塞总耗时: 1.82 秒（共 6 页） -> 逐页串行开始与完成
单线程异步总耗时: 0.30 秒（共 6 页） -> 6 个“开始”瞬间全部打出，0.3s 后同时收尾
```

单线程异步并非把 CPU 变快了，而是把原本浪费在“干等网络回包”上的时间全部重叠利用了起来。因此它专治 **I/O 密集型任务**（爬虫、调用大模型 API、数据库查询），而对纯计算的 CPU 密集型任务无法提速。

---

## 阶段二：拆开黑盒——手写最小堆 Event Loop 与回调（`02_event_loop_callbacks.py`）

为了看清 `asyncio.run()` 内部究竟做了什么，第二阶段完全不导入 `asyncio`，只用 25 行代码基于 `heapq`（最小堆）手写一个 `MiniEventLoop`。

### 为什么必须用最小堆，而不能用普通队列或大根堆？

定时事件循环需要按**最早到期时间**唤醒任务：
- 普通队列先进先出：若先登记 10 秒后的闹钟、再登记 1 秒后的闹钟，队列会死等 10 秒把前者卡住；
- 大根堆每次弹出最晚到期的事件，顺序完全相反；
- **最小堆**保证每次 `heapq.heappop` 永远精准取出 `wake_time` 最小的闹钟。元组 `(wake_time, self._seq, callback)` 中间插入递增序号 `self._seq`，是为了避免两个闹钟同一毫秒到期时 Python 尝试比较两个函数对象的大小而触发 `TypeError`。

```python
class MiniEventLoop:
    def __init__(self):
        self.timers = []
        self._seq = 0

    def call_later(self, delay, callback):
        self._seq += 1
        wake_time = time.perf_counter() + delay
        heapq.heappush(self.timers, (wake_time, self._seq, callback))

    def run_forever_until_done(self):
        while self.timers:
            wake_time, _, callback = heapq.heappop(self.timers)
            wait = wake_time - time.perf_counter()
            if wait > 0:
                time.sleep(wait)
            callback()
```

### 回调函数带来的结构代价（回调地狱）

因为不能在函数里阻塞等待，抓取单个页面（0.3 秒网络请求 + 0.1 秒解析）必须拆成三棒接力函数并层层嵌套（利用闭包记住外层 `url`）：

```mermaid
flowchart LR
    F1["1. fetch_with_callback(url): 发请求 + 设 0.3s 闹钟 -> 立刻返回"] -- "0.3s 后闹钟响" --> F2["2. on_response(): 收响应 + 设 0.1s 闹钟 -> 立刻返回"]
    F2 -- "0.1s 后闹钟响" --> F3["3. on_parsed(): 解析完成 -> 写入 results"]
```

### 阶段二实验验证

运行 `02_event_loop_callbacks.py`：6 个页面在第 0 秒同时登记 0.3 秒后的闹钟，事件循环只睡了 **1 次 0.3 秒**，醒来后其余 5 个闹钟的 `wait <= 0` 瞬间依次触发，随后再统一睡 **1 次 0.1 秒**完成解析。总耗时 **0.41 秒**（相比串行 2.4 秒提速近 6 倍）。

真实的 `asyncio` 事件循环与 `MiniEventLoop` 架构一致，只是底层接入了操作系统的 **`epoll`（Linux）/ `kqueue`（macOS）** 多路复用机制，由操作系统内核批量监听上万个 Socket 的读写就绪事件并通知事件循环。

---

## 阶段三：用 `Future` + `Task` + `yield` 消灭回调地狱（`03_future_task_coro.py`）

回调函数虽然高效，但只要步骤一多就会嵌套成难以阅读的“回调地狱”，异常栈也会支离破碎。第三阶段直接复用 `02` 的 `MiniEventLoop`，只增加 35 行的 `Future` 与 `Task`，还原出 Python `async / await` 的底层本质：

```mermaid
flowchart LR
    C["协程 fetch_coro(): 执行到 yield 吐出 Future 并原地暂停"] --> T["Task.step(): 接住 Future，登记回调 self.step"]
    T --> L["MiniEventLoop: 到点触发 Future.set_result(数据)"]
    L --> W["Future 自动唤醒回调 Task.step(future)"]
    W --> R["Task.step(): 调用 coro.send(数据) 从暂停行恢复协程"]
```

- **`Future`（取餐小票）**：用 `add_done_callback(fn)` 登记等待者，当事件循环到点调用 `set_result(value)` 时，保存结果并逐一通知回调。
- **`Task`（叫号员）**：核心方法 `step(future)` 用 `next_future = self.coro.send(future.result)` 将上次的结果送回协程，推它跑到下一个 `yield` 拿到新小票，再把自己的 `self.step` 挂在新小票上，直到协程正常结束抛出 `StopIteration`。

有了 `Future` 与 `Task`，原本三层嵌套的回调瞬间恢复为直观的顺序写法（Python 3.5+ 只是把这里的 `yield` 包装成了 `await` 语法糖）：

```python
def fetch_coro(url):
    raw_html = yield sleep(0.3, value=f"<html>{url}</html>")
    parsed = yield sleep(0.1, value=raw_html.upper())
    results.append(parsed)
```

### 阶段三实验验证

对 6 个页面分别创建 `Task(fetch_coro(url))` 并启动 `MiniEventLoop`，依然只用 **0.41 秒**全部完成，且业务代码完全扁平可读。

---

## 阶段四：并发 BFS 爬虫实战（`04_asyncio_crawler.py`）

看穿底层后，第四阶段回到现代 Python 工程的标准写法：从一个首页 `/` 出发，抓取页面并提取其中的子链接，自动发现并爬完整张带环路的网站图（共 9 个页面，如 `/blog` 与 `/` 互相引用）。

从算法视角看，网络爬虫的本质就是**网页图上的并发 BFS（广度优先搜索）**：
- 图节点 = URL，有向边 = 页面超链接；
- BFS 队列 = `asyncio.Queue()`，防环路 `visited` 集合 = `self.seen_urls`；
- 与单人串行刷题的区别在于：这里派出固定数量的并发工人（`max_workers = 3`）同时从同一个队列消费节点，既实现并发加速，又通过**并发限流**防止瞬间发出海量请求压垮目标站点或耗尽本机 Socket。

```mermaid
flowchart LR
    Q["asyncio.Queue (待抓 URL 队列)"] -- "1. await queue.get()" --> W["3 个常驻 Worker 协程并发抓取"]
    W -- "2. await fetch_links(url) 0.2s" --> L["提取页面子链接"]
    L -- "3. seen_urls 去重后 put_nowait" --> Q
    W -- "4. finally: queue.task_done()" --> J["run(): await queue.join() 归零 -> 取消工人收工"]
```

代码职责清晰分为两层，互不重叠：
- **`worker()`（流水线工人）**：在 `while True` 循环中只管领任务、抓链接、去重入队，并在 `finally:` 中调用 `self.queue.task_done()` 打卡；
- **`run()`（站长）**：只负责初始化队列、放入首页种子、拉起 3 个常驻 Worker、`await self.queue.join()` 等待未完成计数归零，最后 `w.cancel()` 优雅解散工人。

### 阶段四实测与两个真实工程坑

在本地实测 `04_asyncio_crawler.py` 时，暴露出两个非常典型的 `asyncio` 陷阱：

1. **误对纯内存方法加 `await`**：`add_url`（内部调用无界队列的 `put_nowait`）与 `queue.task_done()` 都是纯内存瞬间完成的同步操作，不涉及 I/O 暂停，不能也不能在普通函数内加 `await`。
2. **Python 3.9 事件循环绑定错误**：最初将 `self.queue = asyncio.Queue()` 写在 `__init__` 中（早于 `asyncio.run()` 创建事件循环），触发了 `RuntimeError: got Future attached to a different loop`。将 `asyncio.Queue()` 的创建移入 `async def run(self):` 内部即可彻底解决。

修复后运行结果如下（9 个页面、每个 0.2s，串行需 1.80s；3 并发按 4 层 BFS 推进，恰好耗时 `0.2s × 4 = 0.80s`）：

```text
  [Worker-1] 开始抓取 /
  [Worker-1] 开始抓取 /about
  [Worker-2] 开始抓取 /blog
  [Worker-3] 开始抓取 /projects
  [Worker-1] 开始抓取 /links
  [Worker-2] 开始抓取 /blog/web-server
  [Worker-3] 开始抓取 /blog/template-engine
  [Worker-1] 开始抓取 /blog/crawler
  [Worker-2] 开始抓取 /projects/coursepilot

爬取完成！共抓取 9 个不重复页面，3 并发耗时: 0.80 秒
```

---

## 生产环境边界

这四步完整还原了 `asyncio` 并发爬虫的骨架，但真实生产环境还需补齐以下防线：

- **超时与错误隔离**：每个网络请求必须包一层 `asyncio.wait_for(..., timeout=...)` 与有限次数重试，防止单个无响应节点永久占住一个 Worker 槽位。
- **连接复用与礼貌抓取**：应使用 `aiohttp.ClientSession` 复用底层 TCP 连接池，并按域名做独立速率限制、遵守 `robots.txt`。
- **任务取消与优雅关闭**：`w.cancel()` 会在 Worker 暂停处抛出 `asyncio.CancelledError`，真实服务需要配合 `asyncio.gather(*workers, return_exceptions=True)` 等待清理收尾，避免未完成的资源句柄泄漏。
- **警惕误用场景**：遇到大量正则解析、图像处理或模型推理等 CPU 密集型工作时，单线程事件循环会被卡死，需交由 `loop.run_in_executor` 或独立进程池处理。
