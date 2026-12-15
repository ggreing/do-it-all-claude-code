// Command-line parsing for the CLI. Kept free of other imports so it can be tested on its own.
//
// Flags that take no value never swallow the next word (`--yes status` used to read "status" as the value of
// --yes), `--name=value` works as well as `--name value`, `-y` and `-h` are short for --yes and --help, and an
// option the CLI does not know is reported instead of silently ignored.

export type Flags = Record<string, string | boolean>;

/** Flags that are on or off. */
export const BOOLEAN_FLAGS: ReadonlySet<string> = new Set([
  'yes', 'help', 'json', 'no-plugin', 'no-start', 'new-port', 'no-grace', 'key-stdin', 'keep-key', 'allow-login', 'no-key', 'use', 'all',
]);

/** Flags that take a value. */
export const VALUE_FLAGS: ReadonlySet<string> = new Set([
  'mode', 'plugin-dir', 'claude-settings', 'project', 'out', 'since', 'until', 'before',
  'budget-L0', 'budget-L1', 'budget-L2', 'budget-L3',
]);

const SHORT: Readonly<Record<string, string>> = { y: 'yes', h: 'help' };

export interface ParsedArgs {
  cmd: string | undefined;
  flags: Flags;
  positional: string[];
  /** Options the CLI does not know, as typed (they are not applied). */
  unknown: string[];
  /** Mistakes that stop the command, such as a value flag with no value. */
  errors: string[];
}

/** Parses everything after `node cli.js`: the first word is the command (`--version`, `-v`, `--help`, `-h` count as one). */
export function parseArgs(argv: readonly string[]): ParsedArgs {
  const out: ParsedArgs = { cmd: undefined, flags: {}, positional: [], unknown: [], errors: [] };
  let i = 0;
  const first = argv[0];
  if (first !== undefined && (!first.startsWith('-') || ['--version', '-v', '--help', '-h'].includes(first))) { out.cmd = first; i = 1; }
  for (; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === '--') { out.positional.push(...argv.slice(i + 1)); break; }
    if (a.startsWith('--')) {
      const eq = a.indexOf('=');
      const name = eq === -1 ? a.slice(2) : a.slice(2, eq);
      const inline = eq === -1 ? undefined : a.slice(eq + 1);
      if (BOOLEAN_FLAGS.has(name)) {
        if (inline !== undefined) { out.errors.push(`--${name} takes no value`); continue; }
        out.flags[name] = true;
      } else if (VALUE_FLAGS.has(name)) {
        if (inline !== undefined) {
          if (inline === '') { out.errors.push(`--${name} needs a value`); continue; }
          out.flags[name] = inline;
        } else {
          const next = argv[i + 1];
          if (next === undefined || next.startsWith('--')) { out.errors.push(`--${name} needs a value`); continue; }
          out.flags[name] = next; i++;
        }
      } else {
        out.unknown.push(a);
      }
    } else if (/^-[a-zA-Z]$/.test(a)) {
      const long = SHORT[a.slice(1)];
      if (long) out.flags[long] = true; else out.unknown.push(a);
    } else {
      out.positional.push(a);
    }
  }
  return out;
}
