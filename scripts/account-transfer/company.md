# 单管理员账号恢复

该模式只在独立恢复进程启用。公司负责核实 A 的身份、恢复意愿和新邮箱。唯一管理员 `datadance-ops` 记录工单并发起。B 用新验证码登录后单独确认。无需原邮箱、钱包签名、第二名管理员或签发服务。工单由公司保存，系统记录核验声明和编号，不校验外部工单内容。持有管理员凭据且控制接收邮箱的人可以完成恢复，必须限制管理入口并审计每次操作。

## 操作

1. 确认 A 和 B 是两个已存在的个人账号，均已绑定独立的 Web3Auth 身份和钱包。纯邮箱新账号需先完成正常钱包绑定。核对原持有人同意、目标邮箱、钱包及资产、合作方和授权影响。确认各服务已部署会话版本校验，暂停相关写入和队列任务。涉及结算、组织、未清授权等冲突的申请沿用现有阻断规则。
2. 在内部管理域打开 `/api/recovery/admin.html`，登录并输入两个邮箱、核验工单编号，逐项确认。预览时核对 A 的 UUID 和两个邮箱，再发起。一次仅允许一份有效申请，预览起 15 分钟内完成。误填或发现异常可在确认前撤销。
3. 通过核验过的渠道通知 B 打开用户域的 `/api/recovery/confirm.html`。地址固定，不附加邮箱、凭证或工单。必须在发起后重新申请验证码。B 登录后查看脱敏的 A 和新邮箱，确认后生效。两种登录的有效操作窗口均为 5 分钟，超时需重新登录。
4. B 用新邮箱重新登录，核对 A 的 UUID、积分、推荐关系及业务记录。B 原账号停用，原数据留存，不并账。A 采用 B 的邮箱、登录绑定及钱包地址，链上资产和私钥不转移。两边旧会话均失效。核对后恢复业务写入。
5. 响应丢失先按工单在私有库查 `company_cases` 的批次和执行时间，再用同一批次核对 `transfers` 和 CLI 的 `status`。不要凭 HTTP 超时推断失败。撤销只适用于未执行的申请。已执行的恢复按原有 `reassign` 回滚流程重新审核，使用原批次、plan、result、`keepTargetDisabled` 和 `confirmWalletReplacement`。数据变化或身份被重新使用时禁止强制回滚。

## 审核部署

- 使用同一版后端、Prisma schema 和登录服务。先备份，核对数据库、角色和各入口的会话撤销测试。由数据库所有者在目标库运行 `psql -X -v ON_ERROR_STOP=1 -f scripts/account-transfer/company.sql`。老版 transfers 表若没有 reassign 约束，先审核并执行 `upgrade-identity.sql`。
- 配专用数据库角色。业务表沿用身份重绑定的读、行锁、User 登录字段更新及 SsoTicket 撤销权限。私有 schema 只给 USAGE，company_cases 仅允许 SELECT、插入 batch/document/expires_at 和更新状态时间、initiated_digest。transfers 仅允许 SELECT、INSERT 和更新 result。无需建表、删除、修改审查文档或访问旧签发记录的权限。普通 API 不得继承私有 schema 权限。
- 独立进程运行 `node src/recoveryServer.js`，监听回环地址。仅该进程设置以下配置，按现有密钥管理方式注入 DATABASE_URL、JWT_SECRET 和 JWT_EXPIRES_IN。与登录服务保持验签配置和时钟一致。不要传入管理员密码、签发密钥、DEBUG、DDC_RECOVERY_CASE 或 DDC_RECOVERY_REVIEW_PUBLIC_KEY。

```ini
NODE_ENV=production
PORT=3091
DDC_RECOVERY_WORKER=true
DDC_RECOVERY_MODE=company
DDC_TRANSFER_WRITE=production
DDC_TRANSFER_DATABASE=<经核对的数据库名>
OPS_ADMIN_USERNAME=datadance-ops
```

- 内部 HTTPS 域只代理恢复服务的 admin.html、GET/POST review、POST initiate、POST cancel。限制在公司管理网络。POST /api/ops/auth/login 仍由已有 Ops 服务处理，使用上述管理员账号。
- 用户 HTTPS 域只代理恢复服务的 confirm.html、GET pending、POST confirm。POST /api/auth/email-code/send 和 /verify 走已有邮箱登录服务，启用 EMAIL_OTP_LOGIN。两域都提供 /api/recovery/ 下的 recovery.js 和 recovery.css。仅放行列出的精确路径，禁跨域、禁缓存、限流，关闭请求体、凭证和数据库参数日志。
- 先在隔离环境用测试账号核对两域路径、撤销和重新登录。发布检查运行 `bash deploy/api-cutover/check-release.sh`。停用时撤销未执行申请、下线代理并停止独立进程。保留受限日志与恢复快照。

## 接口

所有路径前缀为 `/api/recovery`，使用现有 Bearer 登录凭据和 JSON。管理员 POST review 填写 current、replacement、ticket，明确确认 ownershipVerified、holderConsented、bindingsReviewed、dependenciesCleared。服务端根据真实账号生成批次和计划。GET review 可恢复当前申请。POST initiate、cancel 和用户 POST confirm 只接受返回的 batch、digest 和 accept=true。用户 GET pending 只返回本人可确认的申请。业务状态变化会阻止执行，撤销后重新核验。
