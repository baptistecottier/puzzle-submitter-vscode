import { test } from 'node:test';
import assert from 'node:assert/strict';
import { describeMissingForm, flipflopProvider, readFlipflopForm, parseFlipflopRecordedAnswers, parseFlipflopVerdict } from '../src/providers/flipflop';

const ctx = { group: '2026', index: '3', part: 2 };
const URL_ = 'https://flipflop.codes/2026/3';
const form = '<form action="/2026/3/submit" method="post"><input type="text" name="answer"></form>';
const solvedPart = (answer: string) => `<p>Your answer was: <code>${answer}</code></p>`;
const page = (...answers: string[]) => `<main><article></article>${answers.map(solvedPart).join('')}${form}</main>`;
const verdict = (heading: string, detail: string) => `<h1>x</h1><main>\n<h2>${heading}</h2>\n<p>${detail}</p></main>`;
const html = (body: string) => new Response(body, { headers: { 'Content-Type': 'text/html; charset=UTF-8' } });
const plain = (body: string) => new Response(body, { headers: { 'Content-Type': 'text/plain;charset=UTF-8' } });

function stubFetch(t: { after(fn: () => void): void }, ...responses: Response[]): { url: string; init?: RequestInit }[] {
  const calls: { url: string; init?: RequestInit }[] = [];
  const real = globalThis.fetch;
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    calls.push({ url, init });
    const response = responses.shift();
    assert.ok(response, `unexpected request to ${url}`);
    return response;
  }) as typeof fetch;
  t.after(() => {
    globalThis.fetch = real;
  });
  return calls;
}

test('flipflop detects year_YYYY/puzzle_NN/, and scaffolds that same layout', () => {
  assert.deepEqual(flipflopProvider.detect('year_2026/puzzle_01/puzzle_01.py'), { group: '2026', index: '1', part: 1 });
  assert.deepEqual(flipflopProvider.detect('src/year_2025/puzzle_12/main.rs'), { group: '2025', index: '12', part: 1 });
  assert.equal(flipflopProvider.detect('year_2026/day_01/day_01.py'), undefined);
  assert.equal(flipflopProvider.scaffoldPath!(ctx), 'year_2026/puzzle_03/puzzle_03.py');
  assert.equal(flipflopProvider.puzzleUrl(ctx), URL_);
});

test('flipflop shares one input between the three parts', async (t) => {
  const calls = stubFetch(t, plain('41\n87\n'));
  assert.deepEqual(await flipflopProvider.fetchInput!(ctx, 'abc', 'me@example.com'), { '1': '41\n87', '2': '41\n87', '3': '41\n87' });
  assert.equal(calls[0].url, `${URL_}/input`);
  assert.deepEqual(calls[0].init?.headers, { Cookie: 'PHPSESSID=abc', 'User-Agent': 'puzzle-submitter-vscode' });
});

test('flipflop never takes an error for an input', async (t) => {
  stubFetch(t, plain('You must be logged in to view the input!'), html('<main></main>'), new Response('', { status: 404 }));
  await assert.rejects(flipflopProvider.fetchInput!(ctx, 'old', ''), /expired/);
  await assert.rejects(flipflopProvider.fetchInput!(ctx, 'abc', ''), /page instead/);
  await assert.rejects(flipflopProvider.fetchInput!(ctx, 'abc', ''), /not open yet/);
});

test('flipflop posts the answer when the part is the one the site expects', async (t) => {
  const calls = stubFetch(t, html(page('7')), html(verdict('That is correct!', 'Well done!')));
  assert.equal((await flipflopProvider.submit!(ctx, 'abc', '4 2', '')).status, 'correct');
  assert.equal(calls[1].url, `${URL_}/submit`);
  assert.equal(calls[1].init?.method, 'POST');
  assert.equal(String(calls[1].init?.body), 'answer=4+2');
});

test("flipflop sends nothing when the answer would go to another part", async (t) => {
  const calls = stubFetch(t, html(page('7', '8')), html(page()), html('<main></main>'));
  assert.equal((await flipflopProvider.submit!(ctx, 'abc', '42', '')).status, 'already-solved');
  assert.match((await flipflopProvider.submit!(ctx, 'abc', '42', '')).message, /part 1 first/);
  assert.match((await flipflopProvider.submit!({ ...ctx, part: 1 }, 'abc', '42', '')).message, /no answer form/);
  assert.equal(calls.length, 3);
  assert.ok(calls.every((call) => call.init?.method === undefined));
});

test('flipflop reports an expired session on the puzzle page', async (t) => {
  const loggedOut = "<main><p>\n You must <a href='/auth'>login</a> to get your input and play!</p></main>";
  stubFetch(t, html(loggedOut), html(loggedOut));
  await assert.rejects(flipflopProvider.submit!(ctx, 'old', '1', ''), /expired/);
  await assert.rejects(flipflopProvider.fetchRecordedAnswers!(ctx, 'old', ''), /expired/);
});

test('flipflop reads recorded answers in part order', () => {
  assert.deepEqual(parseFlipflopRecordedAnswers(page('568341', 'a &lt; b')), ['568341', 'a < b']);
  assert.deepEqual(parseFlipflopRecordedAnswers(page()), []);
});

test("flipflop reads the page's own form, however it is written", () => {
  const read = (source: string) => {
    const found = readFlipflopForm(`<form><input name="q"></form>${source}`, URL_, 'a b');
    return found && `${found.url} ${found.body}`;
  };
  assert.equal(read(form), `${URL_}/submit answer=a+b`);
  assert.equal(read("<form method='post' action='3/submit'><input name='answer'></form>"), `${URL_}/submit answer=a+b`);
  assert.equal(read('<form method="post"><input type="hidden" name="part" value="2"><input name="answer"></form>'), `${URL_} part=2&answer=a+b`);
  assert.equal(read('<form action="https://example.com/"><input name="answer"></form>'), undefined);
});

test('flipflop explains a page without a form', () => {
  const at = (footer: string) => describeMissingForm(`<main><article>story</article>${footer}</main><footer>x</footer>`, 1_000_000);
  const cooldown = at('<p>Wait <span class="timer" targettime="1030"></span></p>');
  assert.equal(cooldown.status, 'rate-limited');
  assert.match(cooldown.message, /wait 30 s/);
  assert.match(at('<p>Come <b>back</b> later.</p>').message, /The page says: Come back later\.$/);
  assert.equal(at('').status, 'unknown');
});

test('flipflop verdicts', () => {
  assert.equal(parseFlipflopVerdict(verdict('That is correct!', 'Well done!')).status, 'correct');
  assert.equal(parseFlipflopVerdict(verdict('This answer is incorrect!', 'Your answer is incorrect.')).status, 'incorrect');
  assert.equal(parseFlipflopVerdict(verdict('This answer is incorrect!', 'Please wait 30 seconds.')).status, 'incorrect');
  assert.equal(parseFlipflopVerdict(verdict('Slow down!', 'Please wait 30 seconds.')).status, 'rate-limited');
  assert.deepEqual(parseFlipflopVerdict(verdict('Hm', 'Odd.')), { status: 'unknown', message: 'FlipFlop Codes said: Hm Odd.' });
});
