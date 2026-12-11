// Shared, honest error-detail helper for connector actions (2026-08-17,
// Rule Zero red-team sweep). Every connector's execute() catches its own
// HTTP/API errors and used to discard the real reason in favor of a static
// "couldn't do X, try again?" message — not a FAKE success (ok:false was
// already correct), but it hid the actual, often actionable reason (Slack's
// "channel_not_found", Dropbox's "invalid_access_token") from the user.
// Found live via scripts/connector-eval.mjs's mocked-failure tests, which
// assert the specific reason surfaces in the message, not just ok:false.
// Short and cleaned — safe to show a user, never a raw stack trace.
export function connectorErrorDetail(e) {
  const msg = String(e?.message || e || '').replace(/^request failed:?\s*/i, '').trim();
  return msg ? msg.slice(0, 160) : '';
}
