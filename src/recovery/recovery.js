'use strict';
const el = (id) => document.getElementById(id);
const admin = !!el('prepare');
const statusLine = el('status');
let token;
let pending;
async function api(path, body, login = false) {
  const headers = { 'Content-Type': 'application/json' };
  if (!login) headers.Authorization = 'Bearer ' + token;
  const response = await fetch(path, {
    method: body ? 'POST' : 'GET',
    body: JSON.stringify(body),
    headers,
    cache: 'no-store',
    credentials: 'omit',
    redirect: 'error',
  });
  if (!response.ok) throw response.status;
  return response.json();
}
function on(id, event, action) {
  el(id).addEventListener(event, async (e) => {
    e.preventDefault();
    const buttons = document.querySelectorAll('button');
    if (el('accept').disabled) return;
    buttons.forEach((b) => {
      b.disabled = true;
    });
    statusLine.textContent = '处理中…';
    try {
      await action();
    } catch (err) {
      statusLine.textContent =
        {
          400: '请核对输入内容和验证码。',
          401: '登录失败或会话失效，请重新登录。',
          403: '无权操作或登录已过期，请重新登录。',
          404: '未找到有效申请，请确认已发起申请后重新获取验证码。',
          409: admin ? '请核对账号绑定、授权状态和有效期。' : '当前申请不可用，请联系支持。',
          429: '操作过于频繁，请稍后再试。',
        }[err] || '暂时无法确定处理结果，请重新登录核对状态。';
    } finally {
      buttons.forEach((b) => {
        b.disabled = false;
      });
    }
  });
}
function awaitingConfirmation(ownerConfirmed = false) {
  el('accept').hidden = true;
  statusLine.textContent = [
    ownerConfirmed ? '原账号已确认，等待 B 接收。' : '申请已批准，等待 A 在 Wallet 内确认。',
    '以下信息仅供内部核对。',
    '批次　' + pending.batch,
    '摘要　' + pending.digest,
  ].join('\n');
}
function show(data) {
  pending = { batch: data.batch, digest: data.digest, accept: true };
  el('login').hidden = true;
  if (admin) el('prepare').hidden = true;
  el('review').hidden = false;
  el('summary').textContent = [
    ...(admin ? ['保留编号　' + data.source] : []),
    '原邮箱 A　' + data.current,
    '新邮箱 B　' + data.replacement,
    '有效期至　' + new Date(data.expires).toLocaleString(),
  ].join('\n');
  statusLine.textContent = '';
  if (admin && data.state === 'pending') awaitingConfirmation(data.ownerConfirmed);
}
if (admin) {
  on('prepare', 'submit', async () =>
    show(
      await api('review', {
        current: el('current').value,
        replacement: el('replacement').value,
      })
    )
  );
  on('cancel', 'click', async () => {
    await api('cancel', pending);
    location.reload();
  });
} else {
  on('send', 'click', async () => {
    if (!el('email').reportValidity()) {
      statusLine.textContent = '';
      return;
    }
    await api('/api/auth/email-code/send', { email: el('email').value }, true);
    statusLine.textContent = '请查看邮箱，验证码仅供本人登录使用。';
  });
}
on('login', 'submit', async () => {
  const field = el(admin ? 'password' : 'code');
  const secret = field.value;
  field.value = '';
  const result = admin
    ? await api('/api/ops/auth/login', { username: 'datadance-ops', password: secret }, true)
    : await api('/api/auth/email-code/verify', { email: el('email').value, code: secret }, true);
  token = result.data.token;
  try {
    show(await api(admin ? 'review' : 'pending'));
  } catch (err) {
    if (!admin || err !== 404) throw err;
    el('login').hidden = true;
    el('prepare').hidden = false;
    statusLine.textContent = '';
  }
});
on('accept', 'click', async () => {
  const result = await api(admin ? 'initiate' : 'confirm', pending);
  if (admin && result.state === 'pending') {
    awaitingConfirmation();
  } else if (!admin && result.state === 'applied') {
    token = pending = undefined;
    el('review').hidden = true;
    statusLine.textContent = '恢复成功。请使用新邮箱重新登录 DDC。';
  } else throw 503;
});
