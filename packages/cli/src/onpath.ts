// Is a command name found on PATH? For setup's closing hint: after `npx do-it-all-claude-code setup` the bare
// command is usually not installed, and the follow-up commands setup names would fail with "command not found".
import fs from 'node:fs';
import path from 'node:path';

export function onPath(name: string, env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): boolean {
  const dirs = (env.PATH ?? env.Path ?? '').split(platform === 'win32' ? ';' : ':').filter(Boolean);
  const exts = platform === 'win32' ? (env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean) : [''];
  for (const d of dirs) {
    for (const e of exts) {
      try { if (fs.statSync(path.join(d, name + e)).isFile()) return true; } catch { /* not here */ }
    }
  }
  return false;
}
