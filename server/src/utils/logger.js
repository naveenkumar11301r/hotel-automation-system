import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const LOG_DIR = path.resolve(__dirname, '../../logs');
const LOG_FILE = path.join(LOG_DIR, 'hotel-automation.log');

const SENSITIVE_KEYS = [
  'apikey',
  'api_key',
  'authorization',
  'token',
  'secret',
  'password',
  'passport',
  'phone',
  'email',
  'card',
];

function redact(value) {
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') {
    return value.replace(/Bearer\s+[A-Za-z0-9._-]+/gi, 'Bearer [REDACTED]');
  }
  if (Array.isArray(value)) {
    return value.map(redact);
  }
  if (typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (SENSITIVE_KEYS.some((sk) => k.toLowerCase().includes(sk))) {
        out[k] = '[REDACTED]';
      } else {
        out[k] = redact(v);
      }
    }
    return out;
  }
  return value;
}

function formatLine(level, message, meta) {
  const ts = new Date().toISOString();
  const hotelTime = meta?.hotelTime ? ` [hotel ${meta.hotelTime}]` : '';
  const cleanMeta = meta ? redact(meta) : undefined;
  const metaStr =
    cleanMeta && Object.keys(cleanMeta).length > 0 ? ` ${JSON.stringify(cleanMeta)}` : '';
  return `[${ts}] [${level}]${hotelTime} ${redact(message)}${metaStr}`;
}

function writeToLogFile(line) {
  try {
    fs.mkdirSync(LOG_DIR, { recursive: true });
    fs.appendFileSync(LOG_FILE, `${line}\n`, 'utf8');
  } catch {
    // Never crash the automation if file logging fails
  }
}

export const logger = {
  info(message, meta) {
    const line = formatLine('INFO', message, meta);
    console.log(line);
    writeToLogFile(line);
  },
  warn(message, meta) {
    const line = formatLine('WARN', message, meta);
    console.warn(line);
    writeToLogFile(line);
  },
  error(message, meta) {
    const line = formatLine('ERROR', message, meta);
    console.error(line);
    writeToLogFile(line);
  },
  debug(message, meta) {
    if (process.env.DEBUG === 'true') {
      const line = formatLine('DEBUG', message, meta);
      console.debug(line);
      writeToLogFile(line);
    }
  },
};
