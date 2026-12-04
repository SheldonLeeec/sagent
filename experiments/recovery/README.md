# 后端恢复试验

```powershell
cd experiments/recovery
npm ci
node run.mjs
```

试验独立于 Sagent 应用。它用 LangGraph.js 和 SQLite 启动四个先后退出的 Node 进程，对同一运行执行文件写入后崩溃、重启后双检查汇合并暂停、再次启动批准恢复、最后重启读取完成状态。生成的 SQLite 和小文件放在系统临时目录。文件写入采用排他创建，恢复时验证已有文件内容。这只是可核对的文件副作用，其他工具操作需要单独定义对账协议。

详见 [技术决策](../../docs/DECISIONS.md) 和 [验证记录](../../docs/PROGRESS.md)。
