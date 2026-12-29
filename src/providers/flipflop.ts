import { findAll, parseHtml, textOf } from '../core/htmlTree';
import { PuzzleContext, PuzzleProvider, SubmitResult } from '../types';

const SITE = 'https://flipflop.codes';

/** FlipFlop Codes has no API, only its web pages. Inputs are personal and shared by a
 * puzzle's three parts, at /YEAR/N/input. Answers go through the puzzle page's own form,
 * which doesn't say which part it is for: the site judges it against the first unsolved
 * one. So submit() reads the page first, to never spend an answer on another part. */

const EXPIRED = "FlipFlop Codes didn't accept your session cookie — it has probably expired; clear the token and set a new one.";

function plainText(html: string): string {
  return textOf(parseHtml(html)).replace(/\s+/g, ' ').trim();
}

/** Pure so it can be unit tested without a network call. The verdict page is a heading and
 * a sentence: "That is correct!" and "This answer is incorrect!" have been seen for real.
 * The wording of the cooldown after a wrong answer hasn't: a heading that isn't a verdict,
 * on a page about waiting, is taken as one. Anything else is passed through as 'unknown'
 * with the site's own words. */
export function parseFlipflopVerdict(html: string): SubmitResult {
  const main = html.slice(Math.max(html.indexOf('<main'), 0));
  const heading = plainText(main.match(/<h[12][^>]*>([\s\S]*?)<\/h[12]>/i)?.[1] ?? '');
  const detail = plainText(main.match(/<p[^>]*>([\s\S]*?)<\/p>/i)?.[1] ?? '');
  const message = [heading, detail].filter(Boolean).join(' ');
  if (/\bincorrect\b|\bnot\b.*\bcorrect\b/i.test(heading)) return { status: 'incorrect', message };
  if (/\bcorrect\b/i.test(heading)) return { status: 'correct', message: heading };
  if (/\bwait\b|\bcooldown\b|\btoo (?:soon|fast|quickly|many)\b/i.test(message)) return { status: 'rate-limited', message };
  return {
    status: 'unknown',
    message: message ? `FlipFlop Codes said: ${message}` : 'Unexpected response from FlipFlop Codes — check the output channel.',
  };
}

/** Pure so it can be unit tested without a network call. A puzzle's page shows
 * "Your answer was: <code>…</code>" after each solved part, in part order. */
export function parseFlipflopRecordedAnswers(html: string): string[] {
  return [...html.matchAll(/<p>\s*Your answer was:\s*<code>([\s\S]*?)<\/code>/gi)].map((match) => plainText(match[1]));
}

/** What follows the puzzle's text on its page: the answer form, or why there is none. */
function pageFooter(html: string): string {
  const main = html.slice(Math.max(html.indexOf('<main'), 0)).replace(/<\/main>[\s\S]*$/i, '');
  return main.slice(main.lastIndexOf('</article>') + 1).replace(/^\/article>/i, '');
}

/** Pure so it can be unit tested without a network call. The page's answer form: where it
 * posts to, and its fields with `answer` filled in (a hidden one, if any, goes along as is). */
export function readFlipflopForm(html: string, pageUrl: string, answer: string): { url: string; body: URLSearchParams } | undefined {
  for (const [source] of html.matchAll(/<form\b[\s\S]*?<\/form>/gi)) {
    const root = parseHtml(source);
    const inputs = findAll(root, 'input');
    const field = inputs.find((input) => input.attrs.name === 'answer');
    if (!field) continue;
    const url = new URL(findAll(root, 'form')[0]?.attrs.action || pageUrl, pageUrl);
    // The session cookie goes with it: never to another site.
    if (url.origin !== SITE) continue;
    const body = new URLSearchParams();
    for (const input of inputs) {
      if (input !== field && input.attrs.type === 'hidden' && input.attrs.name) body.set(input.attrs.name, input.attrs.value ?? '');
    }
    body.set('answer', answer);
    return { url: url.href, body };
  }
  return undefined;
}

/** Pure so it can be unit tested without a network call. A page without an answer form:
 * a countdown there (the site's own <… class="timer" targettime="seconds">) is taken as the
 * cooldown after a wrong answer, and anything else is shown in the site's own words. */
export function describeMissingForm(html: string, now = Date.now()): SubmitResult {
  const footer = pageFooter(html);
  const target = footer.match(/\btargettime\s*=\s*["']?(\d+)/i)?.[1];
  if (target) {
    const seconds = Math.max(0, Math.ceil(Number(target) - now / 1000));
    return { status: 'rate-limited', message: `FlipFlop Codes isn't taking answers yet: wait ${seconds} s. This one wasn't sent.` };
  }
  const said = plainText(footer).slice(0, 300);
  return {
    status: 'unknown',
    message: `This puzzle's page has no answer form, so nothing was sent.${said ? ` The page says: ${said}` : ''}`,
  };
}

async function request(ctx: PuzzleContext, action: '' | '/input', token: string): Promise<string> {
  return send(ctx, `${SITE}/${ctx.group}/${ctx.index}${action}`, token);
}

async function send(ctx: PuzzleContext, url: string, token: string, init: RequestInit = {}): Promise<string> {
  const response = await fetch(url, {
    ...init,
    redirect: 'manual',
    headers: { Cookie: `PHPSESSID=${token}`, 'User-Agent': 'puzzle-submitter-vscode' },
  });
  if (response.status === 401 || (response.status >= 300 && response.status < 400)) throw new Error(EXPIRED);
  if (response.status === 404) throw new Error(`FlipFlop Codes has no puzzle ${ctx.index} in ${ctx.group}, or it is not open yet.`);
  if (!response.ok) throw new Error(`FlipFlop Codes returned HTTP ${response.status} for puzzle ${ctx.index} of ${ctx.group}.`);
  if (url.endsWith('/input') && !response.headers.get('content-type')?.startsWith('text/plain')) {
    throw new Error(`FlipFlop Codes returned a page instead of puzzle ${ctx.index}'s input.`);
  }
  return response.text();
}

/** The puzzle's page as the logged-in player sees it. */
async function fetchPuzzlePage(ctx: PuzzleContext, token: string): Promise<string> {
  const html = await request(ctx, '', token);
  // Logged out, the page is served all the same, with this link in place of the form.
  if (/You must\s*<a[^>]*>\s*login/i.test(html)) throw new Error(EXPIRED);
  return html;
}

export const flipflopProvider: PuzzleProvider = {
  id: 'flipflop',
  label: 'FlipFlop Codes',
  maxPart: 3,
  itemNoun: 'Puzzle',
  solverInputShape: 'text',
  tokenPrompt: "Value of the 'PHPSESSID' cookie from flipflop.codes — log in, open dev tools → Application/Storage → Cookies.",

  detect(relativeFilePath) {
    const match = /(?:^|\/)year_(\d{4})\/puzzle_(\d{2})\//.exec(relativeFilePath);
    return match ? { group: match[1], index: String(Number(match[2])), part: 1 } : undefined;
  },

  puzzleUrl: (ctx) => `${SITE}/${ctx.group}/${ctx.index}`,

  scaffoldPath(ctx) {
    const puzzle = ctx.index.padStart(2, '0');
    return `year_${ctx.group}/puzzle_${puzzle}/puzzle_${puzzle}.py`;
  },

  async fetchInput(ctx, token) {
    const text = (await request(ctx, '/input', token)).replace(/\r?\n$/, '');
    // Logged out, this is what comes back, as a 200.
    if (/^You must be logged in/i.test(text)) throw new Error(EXPIRED);
    return { '1': text, '2': text, '3': text };
  },

  async fetchRecordedAnswers(ctx, token) {
    return parseFlipflopRecordedAnswers(await fetchPuzzlePage(ctx, token));
  },

  async submit(ctx, token, answer) {
    const html = await fetchPuzzlePage(ctx, token);
    const solved = parseFlipflopRecordedAnswers(html).length;
    // The recorded answer itself is read back through fetchRecordedAnswers (see core/submitRecorder.ts).
    if (ctx.part <= solved) return { status: 'already-solved', message: "You've already solved this part." };
    if (ctx.part > solved + 1) return { status: 'unknown', message: `Solve part ${solved + 1} first. This answer wasn't sent.` };
    const form = readFlipflopForm(html, flipflopProvider.puzzleUrl(ctx), answer);
    if (!form) return describeMissingForm(html);
    return parseFlipflopVerdict(await send(ctx, form.url, token, { method: 'POST', body: form.body }));
  },
};
