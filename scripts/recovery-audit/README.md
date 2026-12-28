# 换绑审批独立归档

在独立审计主机上定时读取业务库视图，将发生过的审批、撤销、过期、原账户确认、执行和回滚事件连同申请创建记录写入审计库。业务服务器和审批账号无需持有审计库凭据。使用独立的管理账号、网络权限和备份。程序检查两个数据库主机名不同，仍需在部署时确认实际隔离。

## 数据库权限

分别准备两个无继承特权的普通登录角色。禁止授予对象所有权、管理角色或其他业务表权限。用相应数据库的对象所有者执行以下步骤。先用 psql 连接目标数据库，在仓库根目录执行对应的命令。

业务库先完成 company.sql 和 transfers 表的安装，然后执行

```sql
\set ON_ERROR_STOP on
\i scripts/recovery-audit/source.sql
GRANT USAGE ON SCHEMA ddc_account_ops TO ddc_audit_reader;
GRANT SELECT ON ddc_account_ops.recovery_audit_export TO ddc_audit_reader;
```

在独立审计库执行

```sql
\set ON_ERROR_STOP on
\i scripts/recovery-audit/archive.sql
GRANT USAGE ON SCHEMA ddc_security TO ddc_audit_writer;
GRANT SELECT, INSERT
  (batch,kind,actor,occurred_at,authenticated_at,retained_id,replacement_id,
   environment,document_digest,result_digest)
  ON ddc_security.recovery_history TO ddc_audit_writer;
```

仅授权列级追加。归档时间 archived_at 由审计库生成。不要授予整表 INSERT、UPDATE、DELETE 或 TRUNCATE。审计库所有者具有管理权限，建议对历史记录另做独立的不可改写备份。

## 定时采集

1. 在审计主机将经审核的仓库版本安装至 /opt/ddc-audit，执行 `npm ci --no-audit --no-fund` 和 `npm run prisma:generate`。核对服务文件中的 Node 路径。运行账号需要能读取代码和 Prisma 引擎，无需写权限。
2. 在审计主机配置 /etc/ddc-recovery-audit.env，仅 root 可读写，权限 0600。设置 NODE_ENV=production、DDC_AUDIT_SOURCE_URL 和 DDC_AUDIT_ARCHIVE_URL。前者使用 reader，后者使用 writer。两个 PostgreSQL 地址都必须包含 `?sslmode=require&sslaccept=strict`，可附加 sslcert 指定可读的 CA 文件。检查证书和主机名，不启用 DEBUG。不要提交凭据或将其传给业务服务器。
3. 先使用隔离的测试库和 NODE_ENV=test 核对权限、证书、归档和告警。每个业务库只能包含对应环境的申请。在审计主机安装并验证服务。

```sh
cd /opt/ddc-audit
install -m 0644 scripts/recovery-audit/ddc-recovery-audit.service scripts/recovery-audit/ddc-recovery-audit.timer /etc/systemd/system/
systemctl daemon-reload
systemctl start ddc-recovery-audit.service
journalctl -u ddc-recovery-audit.service -n 10 --no-pager
systemctl enable --now ddc-recovery-audit.timer
systemctl list-timers ddc-recovery-audit.timer
```

## 核对与告警

默认每 15 秒触发，适用于低频换绑。每次全量比对已提交的事件，按环境、批次和事件类型去重。首次运行补录现有记录，源数据不变时再次运行应看到 appended、changed、missing 均为 0。按批次检查时只读取必要的字段。

```sql
SELECT batch, kind, actor, occurred_at, authenticated_at, archived_at
FROM ddc_security.recovery_history
ORDER BY archived_at DESC, occurred_at DESC LIMIT 20;
```

- 退出码 1 表示采集失败。检查权限、网络、证书和环境，恢复后下一轮补录仍可读取的事件。
- 退出码 2 表示已归档事件在源端被改动或缺失。保留归档原件和新事件，核查变动原因。不要覆盖归档或自动清除差异。
- 将非零退出、定时器停用和长时间无成功采集接入现有监控。服务本身只写本机日志。不要用最近一笔换绑的时间判断采集是否存活。

归档包含操作账号、双方 UUID、时间和摘要，不保存邮箱、钱包地址、验证码、原始申请或令牌。审批的 authenticated_at 是管理员登录时间，执行的该字段是目标邮箱验证码申请时间。记录表明哪个账号操作过，无法单独证明申请人的身份。首次采集前被删除的记录、被拒绝的请求和绕开此流程的数据库操作不在覆盖范围内。
