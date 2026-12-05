const { performance } = require('node:perf_hooks');

const flowId = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

function loginFlow(value) {
  return typeof value === 'string' && value.length === 36 && flowId.test(value) ? value : undefined;
}

function observeAccountLogin(record) {
  return (req, res, next) => {
    const start = performance.now();
    const flow = loginFlow(req.body?.flow);
    const dimensions = { reqId: req.reqId, ...(flow && { flow }) };
    const phases = {};
    res.locals.accountPhases = phases;
    record('wallet_account_received', dimensions);
    const finish = () => {
      res.off('close', finish);
      res.off('finish', finish);
      record('wallet_account_result', {
        ...dimensions, ...phases, elapsedMs: Math.round(performance.now() - start),
        ...(res.writableFinished ? { status: res.statusCode } : { disconnected: true }),
      });
    };
    res.once('finish', finish);
    res.once('close', finish);
    next();
  };
}

async function measureAccountPhase(res, field, operation) {
  const start = performance.now();
  try {
    return await operation();
  } finally {
    if (res.locals?.accountPhases) res.locals.accountPhases[field] = Math.round(performance.now() - start);
  }
}

module.exports = { loginFlow, observeAccountLogin, measureAccountPhase };
