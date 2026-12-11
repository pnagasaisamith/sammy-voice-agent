import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __dir = path.dirname(fileURLToPath(import.meta.url));
const LOG_FILE = path.join(__dir, '..', 'sammy.log');

export function log(level, message) {
  const line = `[${new Date().toISOString()}] [${level.toUpperCase()}] ${message}\n`;
  try { fs.appendFileSync(LOG_FILE, line); } catch { /* non-fatal */ }
}

export const logger = {
  info:  (m) => log('info', m),
  warn:  (m) => log('warn', m),
  error: (m) => log('error', m),
};
