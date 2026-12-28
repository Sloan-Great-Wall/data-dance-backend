// Bundle in Wallet. request is the Wallet's authenticated JSON client for its
// own API. Never ask the user to copy, enter or forward a session credential.
export async function reviewRecovery(request) {
  const endpoint = '/api/recovery/owner';
  const data = await request(endpoint, { method: 'GET' });
  if (
    data?.state !== 'pending' ||
    !data.batch ||
    !data.digest ||
    !Number.isSafeInteger(data.expires) ||
    data.expires <= Date.now()
  ) {
    throw new Error('当前没有可确认的申请');
  }
  const dialog = document.createElement('dialog');
  const title = document.createElement('h2');
  const summary = document.createElement('p');
  const warning = document.createElement('p');
  const cancel = document.createElement('button');
  const accept = document.createElement('button');
  title.textContent = '授权更换登录账号和钱包';
  summary.textContent =
    '将 ' +
    data.current +
    ' 的账号登录权交给 ' +
    data.replacement +
    ' 及其绑定的钱包。有效期至 ' +
    new Date(data.expires).toLocaleString() +
    '。';
  warning.textContent =
    '对方将能访问你的积分、个人资料和业务记录。旧登录会失效，链上资产不会转移。若非本人申请或邮箱不符，请勿授权。';
  cancel.type = accept.type = 'button';
  cancel.textContent = '暂不授权';
  cancel.autofocus = true;
  accept.textContent = '我已核对并授权';
  dialog.append(title, summary, warning, cancel, accept);
  document.body.append(dialog);
  try {
    const granted = await new Promise((resolve) => {
      dialog.onclose = () => resolve(dialog.returnValue === 'accept');
      cancel.onclick = () => dialog.close();
      accept.onclick = () => dialog.close('accept');
      dialog.showModal();
    });
    if (!granted) return false;
    if (Date.now() >= data.expires) throw new Error('申请已过期');
    const result = await request(endpoint, {
      method: 'POST',
      body: {
        batch: data.batch,
        digest: data.digest,
        accept: true,
      },
    });
    if (result?.state !== 'awaiting_destination') throw new Error('未能确认授权状态');
    return true;
  } finally {
    dialog.remove();
  }
}
