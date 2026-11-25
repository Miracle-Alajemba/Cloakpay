import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

let envLoaded = false;

/**
 * Loads .env file into process.env portably across Node versions (18, 20, 22, 24+).
 * Uses native process.loadEnvFile when available, with a zero-dependency fallback parser.
 */
export function loadEnv() {
  if (envLoaded) return;
  envLoaded = true;

  const __filename = fileURLToPath(import.meta.url);
  const __dirname = path.dirname(__filename);
  const candidates = [
    path.resolve(process.cwd(), '.env'),
    path.resolve(__dirname, '../.env'),
    path.resolve(__dirname, '.env'),
  ];

  for (const envPath of candidates) {
    if (fs.existsSync(envPath)) {
      if (typeof process.loadEnvFile === 'function') {
        try {
          process.loadEnvFile(envPath);
          return;
        } catch {
          // If native load fails, fall through to manual parser
        }
      }
      try {
        const content = fs.readFileSync(envPath, 'utf8');
        for (const line of content.split(/\r?\n/)) {
          const trimmed = line.trim();
          if (!trimmed || trimmed.startsWith('#')) continue;
          const eqIdx = trimmed.indexOf('=');
          if (eqIdx === -1) continue;
          const key = trimmed.slice(0, eqIdx).trim();
          let val = trimmed.slice(eqIdx + 1).trim();
          if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
            val = val.slice(1, -1);
          }
          if (key && process.env[key] === undefined) {
            process.env[key] = val;
          }
        }
        return;
      } catch {
        // Ignore read errors
      }
    }
  }
}

// Auto-load on import
loadEnv();
