'use strict';

const express = require('express');
const { corsOrigins } = require('../constants/corsOrigins');

const resourceStages = new Set([
  'provider_return_session_fetch_start', 'provider_return_session_fetch_end',
  'provider_return_ws_resource_start', 'provider_return_ws_resource_end', 'provider_return_ws_resource_unknown',
  'provider_return_session_request_start', 'provider_return_session_request_end', 'provider_return_session_request_unknown',
]);
const popupStages = new Set([
  'provider_popup_open', 'provider_popup_finished', 'provider_social_resolved',
]);
const sessionStages = new Set([
  'provider_return_wait_offline', 'provider_return_wait_stalled',
  'provider_return_frame_start', 'provider_return_frame_ready',
  'provider_return_dispatch_sent', 'provider_return_callback_received',
  'provider_return_result_received', 'provider_return_tokens_stored',
  'provider_return_session_read_start', 'provider_return_session_read',
  'provider_return_lock_wait', 'provider_return_lock_acquired',
  'provider_return_decrypt_start', 'provider_return_decrypt_end',
]);
const nativeStages = new Set(['native_sdk_start','native_connect_start',
    'native_tab_created','native_callback_received','native_foreground','native_restart_seen',
    'native_first_busy', 'native_first_config', 'native_first_connection', 'native_first_timeout',
    'native_first_closed', 'native_first_cancelled', 'native_first_identity', 'native_first_provider',
    'native_first_other', 'native_retry_started',
    'native_profile_start', 'native_profile_done', 'native_session_start',
    'native_connect_return','native_identity_ready']);
const planetStages = new Set(['planet_assets_ready', 'planet_invite_ready']);
const returnStages = new Set([
  ...sessionStages,
  ...popupStages,
  ...resourceStages,
  'provider_return_navigation', 'provider_return_init_start', 'provider_return_init_ready',
  'provider_return_sdk_start', 'provider_return_sdk_ready', 'provider_return_sdk_failed',
  'provider_return_connector_ready', 'provider_return_connector_timeout', 'provider_return_connector_failed',
  'provider_return_auth_ready', 'provider_return_auth_connecting', 'provider_return_auth_connected',
    'provider_return_embed_pending', 'provider_return_embed_ready', 'provider_return_embed_failed',
  'provider_return_auth_errored', 'provider_return_auth_restore_failed',
  'provider_return_page_hidden', 'provider_return_page_visible',
]);
const profileResults = new Set(['session_verified', 'session_error', 'session_denied']);
const resumeStages = new Set([
  'session_start', 'session_retry', 'session_reconnect', 'session_preview', ...profileResults,
  'session_home', 'restore_start', 'restore_ready',
  'restore_timeout', 'restore_mismatch', 'restore_unavailable', 'restore_cancelled',
]);
const stages = new Set([
  ...resumeStages,
  ...nativeStages, ...planetStages,
  ...returnStages,
  'login_start', 'login_action', 'provider_return', 'account_ready', 'wallet_ready', 'login_failed',
  'provider_start', 'otp_send_start', 'otp_send_done', 'otp_verify_start', 'otp_verify_done',
  'login_cancelled', 'login_timeout', 'login_backgrounded', 'login_redirect_done', 'login_incomplete',
  'login_account_request_start', 'login_account_response',
  'open_tap', 'popup_reserved', 'ticket_ready', 'launch_requested', 'handoff_navigation', 'handoff_response', 'handoff_script_fetch', 'handoff_script_loaded',
  'handoff_ready', 'exchange_start', 'exchange_done', 'open_failed',
]);
const platforms = new Set(['ios', 'android', 'web']);
const flowId = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const requiredKeys = ['at', 'flow', 'platform', 'stage'];
const channels = new Set(['google', 'apple', 'x', 'email_otp', 'web3auth_email', 'other', 'unknown']);
const visibilities = new Set(['visible', 'hidden', 'unknown']);
const failureStages = new Set(['login_failed', 'login_timeout', 'login_incomplete', 'login_cancelled']);
const failureReasons = new Set(['cancelled', 'timeout', 'connection', 'incomplete', 'provider', 'identity', 'account',
  'unexpected', 'invalidEmail', 'invalidCode', 'unavailable', 'rateLimit', 'offline']);
const failurePhases = new Set(['provider', 'identity', 'account', 'return', 'otp_send', 'otp_verify']);
const requestResults = new Set([...profileResults, 'otp_send_done', 'otp_verify_done', 'login_account_response']);
const deliverySignals = new Set(['network', 'rejected', 'limited', 'server']);
const installFields = ['appVersion', 'appBuild', 'installSource'];
function validInstall(event) {
  if (!installFields.some(k => Object.hasOwn(event, k))) return true;
  const sources = event.platform === 'android' ? ['apk', 'play', 'unknown'] :
    event.platform === 'ios' ? ['app_store', 'testflight', 'unknown'] : [];
  return sources.length > 0 && typeof event.release === 'string' && /^[a-f0-9]{40}$/.test(event.release) &&
    (!Object.hasOwn(event, 'appVersion') || (typeof event.appVersion === 'string' && /^[0-9]{1,9}(?:\.[0-9]{1,9}){0,3}$/.test(event.appVersion))) &&
    (!Object.hasOwn(event, 'appBuild') || (typeof event.appBuild === 'string' && /^[0-9]{1,10}$/.test(event.appBuild))) &&
    (!Object.hasOwn(event, 'installSource') || sources.includes(event.installSource));
}
const allowedKeys = new Set([...requiredKeys, ...installFields, 'channel', 'visibility', 'release', 'reason', 'phase', 'requestId', 'attempt', 'delivery', 'otpNetwork']);

// A document sample has its own random ID, never an account or login flow.
function pageSample(e) {
  return e && e.stage === 'page_lcp' && platforms.has(e.platform) &&
    typeof e.flow === 'string' && flowId.test(e.flow) &&
    Object.keys(e).every(k => ['stage','platform','flow','release','lcpMs'].includes(k)) &&
    typeof e.release === 'string' && /^[a-f0-9]{40}$/.test(e.release) &&
    (['unsupported', 'unobserved'].includes(e.lcpMs) ||
      (Number.isInteger(e.lcpMs) && e.lcpMs > 0 && e.lcpMs <= 120000));
}

function validEvent(event, now) {
  return event !== null && typeof event === 'object' &&
    requiredKeys.every(key => Object.hasOwn(event, key)) && Object.keys(event).every(key => allowedKeys.has(key)) && validInstall(event) &&
    (!Object.hasOwn(event, 'channel') || channels.has(event.channel)) &&
    (!Object.hasOwn(event, 'visibility') || visibilities.has(event.visibility)) &&
    (!Object.hasOwn(event, 'release') || (typeof event.release === 'string' && /^[0-9a-f]{7,40}$/.test(event.release))) &&
    typeof event.flow === 'string' && flowId.test(event.flow) &&
    ((!Object.hasOwn(event, 'reason') && !Object.hasOwn(event, 'phase')) ||
      (failureStages.has(event.stage) && failureReasons.has(event.reason) && failurePhases.has(event.phase))) &&
    // Milliseconds to headers, body, DNS, TCP, TLS, first byte and download. -1 means unobservable.
    (!Object.hasOwn(event, 'otpNetwork') || (
      (event.stage === 'otp_send_done' || event.stage === 'otp_verify_done') &&
      event.channel === 'email_otp' && /^[0-9a-f]{40}$/.test(event.release ?? '') &&
      Array.isArray(event.otpNetwork) && event.otpNetwork.length === 7 &&
      event.otpNetwork.every(ms => Number.isInteger(ms) && ms >= -1 && ms <= 120000))) &&
    (!Object.hasOwn(event, 'delivery') || deliverySignals.has(event.delivery)) &&
    (!Object.hasOwn(event, 'attempt') || (nativeStages.has(event.stage) &&
      (event.attempt === 1 || event.attempt === 2) &&
      (event.stage !== 'native_retry_started' || event.attempt === 2) &&
      (!event.stage.startsWith('native_first_') || event.attempt === 1))) &&
    // Untrusted correlation hint, never an authenticated identity.
    (!Object.hasOwn(event, 'requestId') || (requestResults.has(event.stage) &&
      typeof event.requestId === 'string' && flowId.test(event.requestId))) &&
    stages.has(event.stage) && platforms.has(event.platform) &&
    (!resumeStages.has(event.stage) || (channels.has(event.channel) && visibilities.has(event.visibility) &&
      /^[0-9a-f]{40}$/.test(event.release ?? ''))) &&
    (!returnStages.has(event.stage) || event.platform === 'web') &&
    (!nativeStages.has(event.stage) || (event.platform !== 'web' && /^[0-9a-f]{40}$/.test(event.release ?? ''))) &&
    (!sessionStages.has(event.stage) || /^[0-9a-f]{40}$/.test(event.release ?? '')) &&
    (!popupStages.has(event.stage) || (['google', 'apple', 'x', 'other', 'web3auth_email'].includes(event.channel) &&
      /^[0-9a-f]{40}$/.test(event.release ?? ''))) &&
    (!resourceStages.has(event.stage) || (event.channel === 'web3auth_email' && /^[0-9a-f]{40}$/.test(event.release ?? ''))) &&
    Number.isSafeInteger(event.at) && event.at >= now - 20 * 60_000 && event.at <= now + 120_000;
}

// Keep the original monitor's strict event shape. Optional diagnostics are bounded
// side records linked to the same anonymous terminal, outside the event array.
function timingLog(events) {
  if (events.length === 1 && pageSample(events[0])) {
    return { event: 'wallet_page_vital', pageVital: events[0] };
  }
  const loginFailures = [];
  const otpNetworks = [];
  const providerReturns = events.filter(event => returnStages.has(event.stage));
  const timingEvents = events.filter(event => !returnStages.has(event.stage)).map(event => {
    if (event.otpNetwork) {
      const { otpNetwork, ...timing } = event;
      otpNetworks.push({ flow: event.flow, at: event.at, stage: event.stage, otpNetwork });
      return timing;
    }
    if (!event.reason) return event;
    const { reason, phase, ...timing } = event;
    loginFailures.push({ flow: event.flow, stage: event.stage, at: event.at, phase, reason });
    return timing;
  });
  if (!timingEvents.length) return { event: 'wallet_provider_return_timing', providerReturns };
  const row = { events: timingEvents };
  if (otpNetworks.length) row.otpNetworks = otpNetworks;
  if (loginFailures.length) row.loginFailures = loginFailures;
  if (providerReturns.length) row.providerReturns = providerReturns;
  return row;
}

function journeyTiming(record, env = process.env) {
  const router = express.Router();
  const origins = new Set([...corsOrigins(env), 'datadance://localhost', 'https://localhost']);
  const parseText = express.text({ type: 'text/plain', limit: '4kb', inflate: false });
  // This budget is only for optional measurements. Bound memory and log volume
  // even when callers do not have a Wallet session yet.
  let window = -1;
  let count = 0;
  const perPeer = new Map();
  router.post('/', (req, res) => {
    const origin = req.get('origin');
    res.set('Cache-Control', 'no-store');
    // Planet can only report anonymous UX observations. This conveys no login or account authority.
    const planet = origin === 'https://dataplanet.cc';
    if (!planet && !origins.has(origin)) return res.sendStatus(403);
    res.set('Access-Control-Allow-Origin', origin).vary('Origin');
    if (!req.is('text/plain')) return res.sendStatus(415);
    const minute = Math.floor(Date.now() / 60_000);
    if (minute !== window) {
      window = minute;
      perPeer.clear();
      count = 0;
    }
    const peerCount = perPeer.get(req.ip) || 0;
    if (peerCount >= 120 || count >= 600) return res.sendStatus(429);
    perPeer.set(req.ip, peerCount + 1);
    count++;
    parseText(req, res, error => {
      if (error) return res.sendStatus(error.status === 413 ? 413 : 400);
      let events;
      try { events = JSON.parse(req.body); } catch { return res.sendStatus(400); }
      const now = Date.now();
      if (planet && (!Array.isArray(events) || events.length !== 1 || !planetStages.has(events[0]?.stage) ||
        events[0].platform !== 'web' || Object.keys(events[0]).length !== requiredKeys.length)) return res.sendStatus(403);
      if (!planet && Array.isArray(events) && events.length === 1 && pageSample(events[0])) {
        record(events);
        return res.status(204).end();
      }
      if (!Array.isArray(events) || !events.length || events.length > 12 ||
          !events.every(event => validEvent(event, now) && planet === planetStages.has(event.stage))) return res.sendStatus(400);
      record(events);
      return res.status(204).end();
    });
  });
  return router;
}

module.exports = { journeyTiming, timingLog };
