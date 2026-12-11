// ── The Unified Connector API — every connector action, present or future,
// runs through exactly this one function. Mirrors server.js's runSteps() gate
// shape (risk.js assess → permissions.js hasGrant → execute → recordExec) so
// connector actions are gated identically to device actions, not by a
// parallel/weaker policy.
import { getConnector, isConnectorUsable } from './registry.js';
import { getValidToken } from './oauth.js';
import { assess } from '../core/risk.js';
import { hasGrant } from '../core/permissions.js';
import { recordExec } from '../memory/execHistory.js';

// { ok, type: 'action'|'confirm'|'not_connected'|'error', message, risk? }
export async function executeConnectorAction(connectorId, commandText, storageKey, confirm = false) {
  const manifest = await getConnector(connectorId);
  if (!manifest) return { ok: false, type: 'error', message: `I don't have a "${connectorId}" connector.` };

  if (manifest.authType !== 'none') {
    const connected = await isConnectorUsable(manifest, storageKey).catch(() => false);
    if (!connected) {
      return {
        ok: false, type: 'not_connected',
        message: `${manifest.name} isn't connected yet — you'll need to authorize it first before I can do that.`,
      };
    }
  }

  let matched = null;
  for (const action of manifest.actions) {
    let params;
    try { params = action.parseCommand(commandText); } catch { params = null; }
    if (params) { matched = { action, params }; break; }
  }
  if (!matched) return { ok: false, type: 'error', message: `I understood you want ${manifest.name}, but couldn't parse that into a real action.` };
  const { action, params } = matched;

  // Same effect-class → risk → confirm gate as every device action (§13
  // generic execution, no per-connector special-casing).
  const pseudoAction = { id: `connector:${connectorId}.${action.id}`, effect: action.effect, tier: 'act', category: 'connector' };
  const { risk, confirm: needsConfirm } = assess(pseudoAction);
  if (needsConfirm) {
    const granted = storageKey ? await hasGrant(storageKey, pseudoAction.id).catch(() => false) : false;
    if (!granted && !confirm) {
      return {
        ok: false, type: 'confirm', risk,
        message: `This needs a yes: ${action.description} via ${manifest.name}${params?.summary ? ` (${params.summary})` : ''}.`,
        actionId: pseudoAction.id,
      };
    }
  }

  let result;
  try {
    // getValidToken (connectors/oauth.js) is the SAME function an oauth2
    // connector's authorize/callback route persists tokens through — it
    // transparently refreshes an expired access token (and re-persists the
    // refreshed pair) before handing it to execute(), so a connector never
    // runs against a token it already knows is stale. For authType 'none'
    // there's nothing to fetch; for authType 'token' (e.g. Notion) this is
    // a passthrough read since those tokens carry no expiresAt.
    const token = manifest.authType === 'none' ? null : await getValidToken(storageKey, manifest);
    result = await action.execute(params, { storageKey, token });
  } catch (e) {
    console.error(`[connector:${connectorId}] ${action.id} threw:`, e);
    result = { ok: false, message: `Couldn't get that done with ${manifest.name} right now — want me to try again?` };
  }

  recordExec(storageKey, {
    command: `connector:${connectorId} ${commandText}`.slice(0, 200),
    actionId: pseudoAction.id,
    ok: !!result.ok,
    message: result.message,
  }).catch(() => {});

  return { ok: !!result.ok, type: 'action', message: result.message, risk, data: result.data };
}
