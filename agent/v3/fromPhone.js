// Which requests came from the paired phone, and the few things it must not do: anything that puts the laptop to sleep, off,
// or off the network would leave the user holding a phone that can no longer reach it. A refusal, not a second "yes".
import { AsyncLocalStorage } from 'node:async_hooks';

const ctx = new AsyncLocalStorage();
export const asPhone = (fn) => ctx.run(true, fn);
export const isFromPhone = () => ctx.getStore() === true;
export const CUTS_OFF = 'That would cut your phone off from the laptop. Do it on the laptop.';
// For free-text screen goals, where there is no action id to go by.
export const soundsLikeCutOff = (text) => /\b(shut ?down|restart|reboot|sleep|hibernate|sign ?out|log ?off|airplane mode|flight mode)\b|\b(wi-?fi|internet|network|tailscale)\b.{0,30}\b(off|disable|disconnect)\b|\b(off|disable|disconnect|quit|exit)\b.{0,30}\b(wi-?fi|internet|network|tailscale)\b/i.test(String(text || ''));
