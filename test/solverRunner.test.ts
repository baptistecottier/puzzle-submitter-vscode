import { test } from 'node:test';
import assert from 'node:assert/strict';
import { canRunSolver } from '../src/core/pythonRunner';
import { expandCommand, isExternalSolution, pickPart } from '../src/core/externalRunner';
import { runSolver } from '../src/core/solverRunner';
import { SolverError } from '../src/core/pythonRunner';
import { aocProvider } from '../src/providers/aoc';

const ctx = { group: '2024', index: '5', part: 2 };
const run = (command: string, input = 'abc', example?: Record<string, unknown>, timeout = 20, onSpawn?: (kill: () => void) => void) =>
  runSolver({ command, ctx }, '/w/day_05.rs', { '1': 'one', '2': input }, 'text', 2, process.cwd(), timeout, onSpawn, example);

test('placeholders are filled in both spellings, and {day:02} pads', () => {
  assert.equal(expandCommand('cargo run --bin {year}-{day:02} -- ${part} {file}', ctx, 'a.rs'), 'cargo run --bin 2024-05 -- 2 a.rs');
  assert.equal(expandCommand('x ${year}/${day}', ctx, 'a.rs'), 'x 2024/5');
});

test('a source file in another language is a solution only with a command set', () => {
  assert.equal(isExternalSolution('events/year_2024/day_05/day_05.rs'), true);
  assert.equal(isExternalSolution('events/year_2024/day_05/README.md'), false);
  assert.equal(canRunSolver(aocProvider, ctx, 'day_05.rs'), false);
  assert.equal(canRunSolver(aocProvider, ctx, 'day_05.rs', 'cargo run'), true);
  assert.equal(canRunSolver(aocProvider, ctx, 'README.md', 'cargo run'), false);
});

test("the command gets the part's input on stdin and its last line is the answer, the rest prints", async () => {
  const { parts, output, seconds } = await run('echo debug; tr a-z A-Z; echo done >&2');
  assert.deepEqual(parts, ['ABC']);
  assert.equal(output, 'debug');
  assert.ok(seconds !== undefined && seconds >= 0);
});

test('an example run tells the command so', async () => {
  const { parts } = await run('echo $PUZZLE_EXAMPLE-$PUZZLE_EXTRA', 'x', { n: 3 });
  assert.deepEqual(parts, ['1-{"n":3}']);
});

test('a failing command reports its last stderr line, with the rest as detail', async () => {
  await assert.rejects(run('echo out; echo "boom: bad" >&2; exit 3'), (error: unknown) => {
    assert.ok(error instanceof SolverError);
    assert.match(error.message, /Command failed: boom: bad/);
    assert.match(error.detail ?? '', /out/);
    return true;
  });
});

test('no output, a timeout and a cancel are each reported', async () => {
  await assert.rejects(run('true'), /no output/);
  await assert.rejects(run('sleep 5', 'x', undefined, 1), /timed out after 1s/);
  await assert.rejects(run('sleep 5', 'x', undefined, 20, (kill) => setTimeout(kill, 100)), /cancelled/);
});

test('with allParts, the last line holds every part and the running part takes its own', async () => {
  const both = (command: string, part: number) =>
    runSolver({ command, ctx: { ...ctx, part }, allParts: true }, '/w/day_05.rs', { '1': 'x', '2': 'x' }, 'text', part, process.cwd(), 20);
  assert.deepEqual((await both('echo debug; echo "(12, 34)"', 1)).parts, ['12']);
  assert.deepEqual((await both('echo "(12, 34)"', 2)).parts, ['34']);
  await assert.rejects(both('echo 12', 1), /expected every part's answer/);
  await assert.rejects(both('echo "(12,)"', 2), /none for part 2/);
});

test('pickPart reads tuples and lists, quoted strings and a trailing comma', () => {
  assert.equal(pickPart('(0, 0)', 2), '0');
  assert.equal(pickPart('[1,2,3]', 3), '3');
  assert.equal(pickPart('("a, b", "c")', 1), 'a, b');
  assert.equal(pickPart('(7,)', 1), '7');
});
