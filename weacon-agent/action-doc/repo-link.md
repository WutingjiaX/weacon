# `repo-link`

## 功能与契约

把 DevBox 上已有的本地 Git 仓库登记为 Weacon managed repo，不复制、不移动原目录。payload 为
`{ path:string, name?:string }`；path 必须是绝对路径且必须等于 Git top-level，name 默认取目录名。
不支持 bare repo、重复逻辑名，或与现有 managed repo 共享同一 Git common-dir 的路径。关联与
clone/delete/unlink 共用仓库名称锁；registry 写入另有跨进程文件锁，冲突时要求调用方重试。

成功返回完整 repo detail：

```ts
{
  name: string;
  source: "linked";
  path: string;
  remoteUrl: string | null;
  defaultBranch: string | null;
  status: "ready";
}
```

关联记录原子写入 `~/.weacon/repositories.json`（0600），同时记录 canonical Git common-dir。
`repo-list` 每次读取时重新校验路径和 common-dir，防止原路径被替换为另一个仓库。

## 执行记录、通知与安全

这是同步、平台记 outcome 的 action。Platform 写入 `started` 与 `done`/`failed`，终态派生
“仓库关联成功/失败”通知。action 只保存元数据，不修改被关联仓库，但直连使用设备绑定凭据，仍只限可信 LAN。

## 上下游依赖

- 上游：Platform Add repo 弹窗的“关联已有仓库”模式。
- 实现：`weacon-agent/src/repositories/registry.ts`、`actions/index.ts`。
- 下游：`repo-list`、`task-create` 通过统一 resolver 消费关联路径。
- 移除：必须使用 `repo-unlink`，`repo-delete` 会拒绝 linked repo。

## Changelog

| 日期 | 变更 |
| --- | --- |
| 2026-07-24 | 新增本地已有 Git 仓库关联、路径身份校验和同步通知。 |

- 自托管版更新：直连请求从首次访问起校验设备绑定凭据。未绑定时返回 HTTP 401，执行记录与通知语义保持不变。
