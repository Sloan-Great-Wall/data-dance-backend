# 单管理员账号恢复

适用于两个已有独立 Web3Auth 登录和钱包的个人账号。管理员只输入两个邮箱。系统从登录会话取得操作者身份，自动记录审批和撤销。无需填写工单、上传材料或找第二个管理员。审批不能代替原持有人的授权。

## 使用条件及结果

- A 必须保有申请创建前已登录的有效 Wallet 会话。A 在原设备查看 B 的邮箱并主动授权，不重新验证旧邮箱，不要求钱包签名。A 没有可用会话时不能使用此流程。
- A 的 UUID、积分、任务、推荐关系和业务记录保留。A 采用 B 的邮箱、登录绑定及钱包地址。B 原账号停用，原业务记录不合并、不删除。旧会话失效，私钥和链上资产不转移。
- Wallet 需要接入同版本的 `src/recovery/ownerConsent.mjs`。该组件随本仓库提供，单独部署后端不会自动给现有 Wallet 增加授权按钮。
- 沿用账号重绑定的业务限制，包括资产、组织、有效授权、在途写入和数据变化。不要为通过检查而删除相关记录。

## 审核部署

1. 备份并核对数据库和发行版本。确认所有登录、SSO、合作方服务和 API 已启用会话版本校验。用数据库所有者在目标库执行 `psql -X -v ON_ERROR_STOP=1 -f scripts/account-transfer/company.sql`。旧版 transfers 表若没有 reassign 约束，先审核并执行 `upgrade-identity.sql`。旧版未执行的申请不能自动升级为新审批，等待旧申请过期。
2. 为恢复进程设置专用数据库角色。业务表沿用身份重绑定的查询、行锁、User 登录字段更新及 SsoTicket 撤销权限。私有 schema 仅给 USAGE。company_cases 仅给 SELECT、插入 batch/document/expires_at 和更新状态、审批、授权时间及摘要所需列。transfers 仅给 SELECT、INSERT 和更新 result。普通 API 不得访问私有 schema。限制访问审计记录及备份，关闭凭据、请求体和 SQL 参数日志。
3. 登录服务保留原有管理员登录及邮箱验证码登录。两个独立进程使用与登录服务一致的 JWT 验签配置和系统时间，私下注入 DATABASE_URL、JWT_SECRET 和 JWT_EXPIRES_IN。不要给恢复进程传管理员密码、DEBUG、DDC_RECOVERY_CASE 或 DDC_RECOVERY_REVIEW_PUBLIC_KEY。仅在恢复进程设置下列配置。

```ini
NODE_ENV=production
DDC_RECOVERY_WORKER=true
DDC_RECOVERY_MODE=company
DDC_TRANSFER_WRITE=production
DDC_TRANSFER_DATABASE=<经核对的数据库名>
OPS_ADMIN_USERNAME=datadance-ops
```

4. 内网管理进程使用 `node src/recoveryServer.js`，配置独立 PORT，绑定回环地址。管理域仅代理 /api/recovery/ 下的 admin.html、recovery.js、recovery.css、GET/POST review、POST initiate 和 POST cancel。/api/ops/auth/login 仍由 Ops 登录服务处理。禁止将管理域暴露给公众。
5. 在 Wallet 的账号安全页打包引入 ownerConsent.mjs，在用户主动点击时调用 `await reviewRecovery(request)`。request 接受相对路径和含 method、可选 JSON 对象 body 的参数，复用当前账号的已认证请求，成功返回响应 JSON，非成功状态抛错，切换账号时中止。返回 true 表示已授权，false 表示用户关闭或取消。切勿让用户粘贴登录凭据。
6. 用户域仅允许一次性进程提供 /api/recovery/ 下的 GET/POST owner、GET confirm.html、recovery.js、recovery.css、GET pending 和 POST confirm。Wallet 的 owner 请求应到达这个进程。/api/auth/email-code/send 和 /api/auth/email-code/verify 仍使用原登录服务。各域使用 HTTPS，禁跨域、禁缓存并限流。先用测试账号验证，发布检查见 `bash deploy/api-cutover/check-release.sh`。

## 单次操作

1. 在内部管理域打开 `/api/recovery/admin.html`，以 datadance-ops 登录，输入 A 和 B 邮箱，核对 UUID、邮箱和影响后批准。预览起 15 分钟内完成，管理员和 B 的登录需在 5 分钟内。一次仅一笔有效申请。
2. 在单次进程中使用不同的 PORT，将管理页显示的批次和摘要分别绑定到 DDC_CONFIRM_BATCH、DDC_CONFIRM_DIGEST。启动 `node src/confirmationWindow.js`，关闭自动重启。该进程只接受匹配且已发起的申请，不提供管理员入口，成功或过期即关闭。
3. 由 A 在原 Wallet 会话确认授权。刷新后台核对状态，随后请 B 打开用户域的 `/api/recovery/confirm.html`，新申请邮箱验证码，登录并确认接收。普通登录不会迁移数据。不要把批次、邮箱、令牌或验证码放到链接中。
4. B 使用新邮箱重新登录，核对 A 的 UUID、积分及业务数据。完成后停止临时进程并关闭代理。未执行的申请可由管理员撤销。网络中断时应先核对私有回执，不重复操作。

## 审计

按 batch 关联 company_cases 和 transfers。document 记录 A、B 账号、操作版本和计划。approved_by、admin_login_at、initiated_at 记录审批账号、登录和批准时间。owner_login_at、owner_confirmed_at、owner_digest 记录 A 的授权。otp_started_at、executed_at 记录 B 的验证码申请时间和成功执行时间。cancelled_by 和 revoked_at 记录管理员撤销。单一账号只能证明使用了该登录身份，管理员密码不得共享。

已执行的申请按原 reassign 回滚流程另行审核。回滚不会恢复旧会话。发现数据变化或原身份已被复用时停止自动回滚。

[独立审计归档](../recovery-audit/README.md)由审计主机定时采集已提交的事件，记录审批、撤销和执行结果。需单独安装并配置告警。
