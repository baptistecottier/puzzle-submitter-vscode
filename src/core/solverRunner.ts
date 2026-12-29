import * as cp from 'node:child_process';
import { PuzzleInputParts, SolverInputShape } from '../types';
import { expandCommand, ExternalRunner, pickPart } from './externalRunner';
import { PythonRunResult, runPythonSolver, SolverError } from './pythonRunner';

const MAX_OUTPUT_BYTES = 10 * 1024 * 1024;

function lastLine(text: string): string | undefined {
  return text.trim().split('\n').filter(Boolean).at(-1);
}

/** Runs a solution through a configured command: the part's input goes to its stdin, the
 * last non-empty line of stdout is the answer (with `allParts`, the part's element of the
 * `(a, b)` it holds), and whatever came before it counts as the
 * solution's prints. stderr (a compiler's chatter, say) is only shown if the command fails.
 * The time is the command's whole run, so a command that builds first counts the build.
 * An example run sets PUZZLE_EXAMPLE=1, and PUZZLE_EXTRA to the example's extra values. */
function runExternalSolver(
  runner: ExternalRunner,
  solutionFile: string,
  inputParts: PuzzleInputParts,
  targetPart: number,
  cwd: string,
  timeoutSeconds: number,
  onSpawn?: (kill: () => void) => void,
  example?: Record<string, unknown>
): Promise<PythonRunResult> {
  const input = inputParts[String(targetPart)] ?? Object.values(inputParts)[0] ?? '';
  const command = expandCommand(runner.command, runner.ctx, solutionFile);
  const env = { ...process.env };
  if (example) {
    env.PUZZLE_EXAMPLE = '1';
    if (Object.keys(example).length) env.PUZZLE_EXTRA = JSON.stringify(example);
  }
  return new Promise((resolve, reject) => {
    // Its own process group (outside Windows), so a timeout or cancel ends what the shell
    // started — cargo and the program it runs — not only the shell.
    const child = cp.spawn(command, { cwd, env, shell: true, detached: process.platform !== 'win32' });
    const kill = () => {
      try {
        if (process.platform !== 'win32' && child.pid) process.kill(-child.pid, 'SIGKILL');
        else child.kill();
      } catch {
        // already gone
      }
    };
    child.stdin.on('error', () => {}); // a program that never reads its input
    child.stdin.end(input.endsWith('\n') ? input : input + '\n');

    const startedAt = performance.now();
    let stdout = '';
    let stderr = '';
    let cancelled = false;
    let timedOut = false;
    let tooMuchOutput = false;
    let settled = false;
    const timer = setTimeout(() => {
      timedOut = true;
      kill();
    }, timeoutSeconds * 1000);

    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      stdout += chunk;
      if (stdout.length + stderr.length > MAX_OUTPUT_BYTES && !tooMuchOutput) {
        tooMuchOutput = true;
        kill();
      }
    });
    child.stderr.on('data', (chunk: string) => {
      stderr += chunk;
    });

    const finish = (settle: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      settle();
    };
    child.on('error', (error) => finish(() => reject(new SolverError(`Command failed: ${error.message}`))));
    child.on('close', (code) =>
      finish(() => {
        const seconds = (performance.now() - startedAt) / 1000;
        const asPrinted = (text: string) => (text.trim() ? text.replace(/\r?\n$/, '') : undefined);
        if (cancelled) return reject(new SolverError('Solver run cancelled.', asPrinted(stdout)));
        if (timedOut) {
          return reject(
            new SolverError(`Command timed out after ${timeoutSeconds}s (puzzleSubmitter.solverTimeoutSeconds) — killed.`, asPrinted(stdout))
          );
        }
        if (tooMuchOutput) return reject(new SolverError('Command printed more than 10 MB — killed.'));
        if (code !== 0) {
          const detail = [asPrinted(stdout), asPrinted(stderr)].filter(Boolean).join('\n\n');
          return reject(new SolverError(`Command failed: ${lastLine(stderr) ?? `exited with code ${code}`}`, detail || undefined));
        }
        const lines = stdout.split('\n');
        let at = lines.length - 1;
        while (at >= 0 && !lines[at].trim()) at--;
        if (at < 0) return reject(new SolverError('Command produced no output to use as an answer.', asPrinted(stderr)));
        const output = asPrinted(lines.slice(0, at).join('\n')) ?? '';
        let answer = lines[at].trim();
        if (runner.allParts) {
          try {
            answer = pickPart(answer, targetPart);
          } catch (error) {
            return reject(new SolverError(`Command: ${error instanceof Error ? error.message : String(error)}`, asPrinted(stdout)));
          }
        }
        resolve({ parts: [answer], output, seconds });
      })
    );
    onSpawn?.(() => {
      cancelled = true;
      kill();
    });
  });
}

/** Runs a solution file the way its language needs: through the Python runner for a
 * Python interpreter path, through a configured command for an ExternalRunner (see
 * resolveSolverRunner). Same arguments and result as runPythonSolver, so a caller doesn't
 * care which. `onInput` (Python's input()) means nothing to a command, which has stdin. */
export function runSolver(
  runner: string | ExternalRunner,
  solutionFile: string,
  inputParts: PuzzleInputParts,
  shape: SolverInputShape,
  targetPart: number,
  cwd: string,
  timeoutSeconds: number,
  onSpawn?: (kill: () => void) => void,
  example?: Record<string, unknown>,
  onInput?: (prompt: string, newOutput: string) => Promise<string | undefined>
): Promise<PythonRunResult> {
  return typeof runner === 'string'
    ? runPythonSolver(runner, solutionFile, inputParts, shape, targetPart, cwd, timeoutSeconds, onSpawn, example, onInput)
    : runExternalSolver(runner, solutionFile, inputParts, targetPart, cwd, timeoutSeconds, onSpawn, example);
}
