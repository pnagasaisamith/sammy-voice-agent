// core/psSafety.js - centralized PowerShell argument safety for SAMMY.
//
// SECURITY DIRECTIVE (build mode): never rely on scattered per-call-site
// escaping. All user-influenced text that reaches a PowerShell script MUST
// pass through ONE of these helpers.
//
// PowerShell SINGLE-QUOTED strings are verbatim (no $, &, |, ; expansion), so
// doubling a single quote is sufficient for quoted values. The only way user
// text breaks out of a quoted literal is an unescaped quote, or a caller that
// interpolates WITHOUT quotes. buildSafeScript() removes that class of bug:
// arguments are base64-encoded and DECODED INTO VARIABLES at runtime, so user
// text never re-enters the parser as code - injection is structurally impossible.

// Single-quote escape for use INSIDE a verbatim '...' literal.
export function psArg(value) {
  return String(value == null ? '' : value).replace(/'/g, "''");
}

// Defense-in-depth: refuse control characters in a UI/process argument.
export function assertSafePsArg(value, label = 'argument') {
  const s = String(value == null ? '' : value);
  for (let i = 0; i < s.length; i++) {
    const code = s.charCodeAt(i);
    if (code < 32 || code === 127) {
      throw new Error('Refusing unsafe ' + label + ': contains control characters');
    }
  }
  return s;
}

// Build a script that decodes each named argument from base64 into a PS
// variable, then runs body. body references $name. No argument text is ever
// parsed as PowerShell code.
export function buildSafeScript(body, args = {}) {
  const decls = Object.entries(args || {}).map(([k, v]) => {
    const b64 = Buffer.from(String(v == null ? '' : v), 'utf16le').toString('base64');
    return '$' + k + " = [Text.Encoding]::Unicode.GetString([Convert]::FromBase64String('" + b64 + "'));";
  }).join(String.fromCharCode(10));
  return decls + (decls ? String.fromCharCode(10) : '') + body;
}

// Backstop scanner: true if a top-level (outside single quotes) command
// separator appears in a fixed script. Used by tests + optional runtime guard.
// Newlines are NOT flagged: args cannot contain them (assertSafePsArg) and
// legit generated scripts separate decls from body with a newline.
export function scriptLooksInjected(script) {
  let inSingle = false;
  for (let i = 0; i < script.length; i++) {
    const c = script[i];
    if (c === "'") { inSingle = !inSingle; continue; }
    if (!inSingle && (c === ';' || c === '|' || c === '&')) return true;
  }
  return false;
}
