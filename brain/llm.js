// brain/llm.js — the ONE small free-model call Lane L uses (Groq gpt-oss ladder via core/providerCall.js, ₹0). Injectable everywhere it is used,
// so tests pass a fake. Returns the model's text, or null when no model could be reached ("could not check" is never "nothing found").
export async function smallComplete({ system, user, tag = 'brain', maxTokens = 600 }) {
  try {
    const { groqComplete } = await import('../core/providerCall.js');
    const r = await groqComplete({ messages: [{ role: 'system', content: system }, { role: 'user', content: user }], models: ['openai/gpt-oss-20b', 'openai/gpt-oss-120b'], maxTokens, temperature: 0, json: true, tag, maxKeysPerModel: 3, timeoutMs: 15000 });
    return r.ok ? r.content : null;
  } catch { return null; }
}
export function parseJson(s) {
  try { const m = String(s || '').replace(/^```(?:json)?|```$/gim, '').trim(); return JSON.parse(m.slice(m.indexOf('{'), m.lastIndexOf('}') + 1)); } catch { return null; }
}
