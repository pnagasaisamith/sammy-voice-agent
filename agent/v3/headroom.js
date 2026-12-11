// ─────────────────────────────────────────────────────────────────────────────
// agent/v3/headroom.js — TOKEN COMPRESSION FOR TOOL RESULTS.
//
// ── WHAT HEADROOM ACTUALLY IS (investigated, not assumed — directive §14) ────
//
// The founder expected to supply "a Headroom-related key/service". Headroom is
// neither of those: it is an OPEN-SOURCE local compression layer
// (github.com/chopratejas/headroom, PyPI `headroom-ai`, npm `headroom-ai`).
// It needs NO API key. The npm package is a thin HTTP CLIENT; the actual
// compressor is a local proxy you run yourself (`headroom proxy`).
//
// One trap worth recording: the npm client's default base URL is
// http://localhost:8787 — which is EXACTLY the port Sammy's own server binds.
// Left at its default it POSTs /v1/compress into Sammy's Express app and gets
// a 404 that looks like a Headroom bug. We therefore pin the proxy to 8791 and
// always pass HEADROOM_BASE_URL explicitly.
//
// ── MEASURED, IN TWO PASSES (2026-08-27, live proxy) ────────────────────────
//
// SYNTHETIC probe — establishes WHERE compression engages at all:
//
//   payload                              tokens    ratio   transform
//   raw DOM as a USER message            6832→6832  1.00   router:noop
//   raw DOM as a TOOL result             6854→6854  1.00   router:noop
//   server logs as a TOOL result         6054→5358  0.885  router:search
//   synthetic structured JSON (tool)    11078→4848  0.438  router:mixed
//
// REAL Sammy payloads — what we actually ship:
//
//   browser_search result   (1.7 KB)      632→612    0.968  router:mixed
//   browser_read_page result (11.8 KB)   3939→3188   0.810  router:mixed
//   ── aggregate over a real mission:  4571→3800 = 16.9% saved
//
// The honest conclusion: Headroom compresses TOOL RESULTS, and it pays on
// STRUCTURED data. It does literally nothing for raw HTML. The 56% figure from
// the synthetic pass came from highly repetitive JSON; real page content
// compresses ~19%, and small payloads barely at all. We quote 16.9% because
// that is what was measured on real traffic — not the headline number.
//
// It still shapes the browser design (directive §5: do not make Sammy guess at
// pixels when the page can be read as structure) — structured extraction is
// both the better representation AND the only one Headroom can help with.
//
// ── FAIL-OPEN, DELIBERATELY ─────────────────────────────────────────────────
//
// This is an OPTIMISATION, never a dependency. If the proxy is down, slow, or
// returns something unexpected, we return the ORIGINAL payload uncompressed.
// Losing compression costs tokens; losing the payload would cost correctness,
// and directive §14 is explicit that critical state must not be discarded to
// save tokens.
// ─────────────────────────────────────────────────────────────────────────────

const BASE_URL = process.env.HEADROOM_BASE_URL || 'http://127.0.0.1:8791';
const ENABLED = process.env.SAMMY_HEADROOM !== '0';
const TIMEOUT_MS = Number(process.env.HEADROOM_TIMEOUT_MS) || 4000;

// Below this there is nothing worth compressing and the round trip costs more
// than it saves. Chosen from the measurements above: every payload that
// actually compressed was several thousand tokens.
const MIN_CHARS = 1500;

let _available = null;       // null = unprobed, true/false = last known
let _lastProbeAt = 0;
const PROBE_TTL_MS = 30_000;

const _stats = {
  attempts: 0, compressed: 0, noop: 0, failures: 0, skipped: 0,
  tokensBefore: 0, tokensAfter: 0, tokensSaved: 0, totalMs: 0,
};

export function headroomStats() {
  const pct = _stats.tokensBefore
    ? +(100 * _stats.tokensSaved / _stats.tokensBefore).toFixed(1) : 0;
  return { ...(_stats), reductionPct: pct, available: _available, baseUrl: BASE_URL, enabled: ENABLED };
}

/** Cheap liveness probe, cached — never throws. */
export async function headroomAvailable() {
  if (!ENABLED) return false;
  if (_available !== null && Date.now() - _lastProbeAt < PROBE_TTL_MS) return _available;
  _lastProbeAt = Date.now();
  try {
    // 5s, not 2s: a cold proxy answered /health in 642ms on the first hit and
    // 12ms thereafter, so a tight timeout turns a warming proxy into a
    // permanently "unavailable" one for the whole TTL window.
    const r = await fetch(`${BASE_URL}/health`, { signal: AbortSignal.timeout(5000) });
    _available = r.ok;
  } catch { _available = false; }
  return _available;
}

/**
 * Compress one tool result. Returns the text to actually send to the model.
 *
 * @returns {Promise<{content:string, saved:number, ratio:number, transform:string}>}
 *          `saved` is tokens saved (0 when nothing happened — never inflated).
 */
export async function compressToolResult(toolName, payload) {
  const original = String(payload ?? '');
  const untouched = { content: original, saved: 0, ratio: 1, transform: 'skipped' };

  if (!ENABLED || original.length < MIN_CHARS) {
    _stats.skipped += 1;
    return untouched;
  }
  if (!(await headroomAvailable())) {
    _stats.skipped += 1;
    return { ...untouched, transform: 'proxy_unavailable' };
  }

  _stats.attempts += 1;
  const started = Date.now();
  try {
    // Shape matters: Headroom's router only engages on a `tool` role message.
    // The same bytes sent as a user message measured router:noop.
    const r = await fetch(`${BASE_URL}/v1/compress`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'gpt-4o-mini',
        messages: [
          { role: 'assistant', content: null,
            tool_calls: [{ id: 'c1', type: 'function', function: { name: toolName || 'tool', arguments: '{}' } }] },
          { role: 'tool', tool_call_id: 'c1', content: original },
        ],
      }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!r.ok) throw new Error('http_' + r.status);
    const j = await r.json();

    _stats.totalMs += Date.now() - started;

    const out = Array.isArray(j?.messages)
      ? j.messages.find((m) => m.role === 'tool')?.content
      : null;
    // FIELD-NAME TRAP (found live, 2026-08-27): the raw HTTP API answers in
    // snake_case (tokens_before), while the npm SDK normalises the same
    // response to camelCase (tokensBefore). Reading only camelCase off a raw
    // fetch silently yields 0/0 — compression that reports itself as having
    // saved nothing. Both spellings are accepted so neither transport lies.
    const before = Number(j?.tokens_before ?? j?.tokensBefore) || 0;
    const after = Number(j?.tokens_after ?? j?.tokensAfter) || 0;
    const applied = j?.transforms_applied ?? j?.transformsApplied;
    const transform = Array.isArray(applied) ? applied.join(',') : 'unknown';

    // Guard against a "compression" that is not one. A proxy that returned
    // something longer, or empty, is a bug we absorb rather than propagate.
    if (typeof out !== 'string' || !out.length || out.length >= original.length) {
      _stats.noop += 1;
      return { ...untouched, transform };
    }

    const saved = Math.max(0, before - after);
    _stats.compressed += 1;
    _stats.tokensBefore += before;
    _stats.tokensAfter += after;
    _stats.tokensSaved += saved;
    return { content: out, saved, ratio: before ? after / before : 1, transform };
  } catch (e) {
    // A compression failure must never fail the tool call that produced the
    // payload. Return the original and record it honestly.
    _stats.failures += 1;
    _available = null; // force a re-probe next time
    return { ...untouched, transform: 'error:' + String(e?.message || e).slice(0, 40) };
  }
}
