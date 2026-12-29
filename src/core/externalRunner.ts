import { PuzzleContext } from '../types';

/** A solution written in another language, run through the `puzzleSubmitter.runCommand`
 * template: the command is expanded for `ctx` and gets the puzzle input on stdin. */
export interface ExternalRunner {
  command: string;
  ctx: PuzzleContext;
  /** The command's last line holds every part's answer, as `(a, b)` — see pickPart. */
  allParts?: boolean;
}

/** Source files the extension treats as solutions when a run command is configured —
 * what the tree scans for, and what the panel offers its Run buttons on. Deliberately a
 * list: a puzzle folder also holds READMEs, inputs and build output. */
export const EXTERNAL_EXTENSIONS = [
  'rs', 'go', 'js', 'mjs', 'ts', 'c', 'cc', 'cpp', 'cs', 'java', 'kt', 'swift', 'rb', 'zig', 'hs', 'ml',
  'jl', 'php', 'lua', 'dart', 'scala', 'nim', 'ex', 'clj', 'fs', 'r', 'sh',
];

/** Whether `filePath` is a source file in one of the languages run through a command. */
export function isExternalSolution(filePath: string): boolean {
  const dot = filePath.lastIndexOf('.');
  return dot !== -1 && EXTERNAL_EXTENSIONS.includes(filePath.slice(dot + 1).toLowerCase());
}

/** Fills in a run command's placeholders: {year}, {day}, {part} and {file}, also written
 * ${year} and so on. `{day:02}` pads to two digits ({year}-{day:02} → 2024-05). */
export function expandCommand(template: string, ctx: PuzzleContext, file: string): string {
  const values: Record<string, string> = { year: ctx.group, day: ctx.index, part: String(ctx.part), file };
  return template.replace(/\$?\{(year|day|part|file)(?::(\d+))?\}/g, (_match, key: string, width?: string) =>
    width ? values[key].padStart(Number(width), '0') : values[key]
  );
}

/** Reads one part's answer out of a last line holding all of them: `(1, 2)` or `[1, 2]`,
 * as a Rust `{:?}` or a Python print gives. Elements split at commas outside double
 * quotes, a "quoted" one loses its quotes, and a trailing comma — `(1,)` — is ignored.
 * Throws if the line isn't such a list, or has no element for `part`. */
export function pickPart(line: string, part: number): string {
  const match = /^\s*[([](.*)[)\]]\s*$/s.exec(line);
  if (!match) throw new Error(`expected every part's answer as "(a, b)" on the last line, got "${line}".`);
  const elements: string[] = [];
  let current = '';
  let quoted = false;
  for (const char of match[1]) {
    if (char === '"') quoted = !quoted;
    if (char === ',' && !quoted) {
      elements.push(current);
      current = '';
    } else {
      current += char;
    }
  }
  if (current.trim()) elements.push(current);
  const element = elements[part - 1]?.trim();
  if (element === undefined) throw new Error(`the last line has ${elements.length} answer(s), none for part ${part}: "${line}".`);
  return /^".*"$/s.test(element) ? element.slice(1, -1) : element;
}
