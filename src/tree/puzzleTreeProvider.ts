import * as fs from 'node:fs';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { editorFileUri } from '../core/editorFile';
import { PuzzleContext, PuzzleProvider } from '../types';
import { providers } from '../providers';
import { peekSite } from '../core/siteResolver';
import { canRunSolver } from '../core/pythonRunner';
import { runSolver } from '../core/solverRunner';
import { EXTERNAL_EXTENSIONS, isExternalSolution } from '../core/externalRunner';
import { getConfiguredRunCommand } from '../core/runCommand';
import { maxPartFor } from '../core/puzzleParts';
import { resolvePythonInterpreter, resolveSolverRunner, resolveSolverTimeoutSeconds } from '../core/pythonInterpreter';
import { ensureLocalInput } from '../core/ensureInput';
import { benchmarkGridosPart, benchmarkPart, PartBenchmark } from '../core/benchmark';
import { isGridosGroup } from '../providers/everybodycodes';
import { inferPathPrefix, planNewEvent, scaffoldFileContent } from '../core/puzzleScaffold';
import { requireToken } from '../core/auth';
import { getRecordedAnswer, getSolvedParts, markSolved } from '../core/progress';
import { getPublishedAnswer, storePublishedAnswers } from '../core/publishedAnswers';
import { fetchAndCacheExamples, needsExampleFetch, readExamples } from '../core/examples';
import { guardSubmit } from '../core/submitGuard';
import { recordSubmitResult, describeSubmitResult } from '../core/submitRecorder';
import { askForSolverInput, log, showSolverError } from '../core/output';
import {
  formatDuration,
  getTimes,
  PuzzleTimes,
  renderScoreboard,
  ScoreboardRow,
  scoreboardFooter,
  setTime,
  writeScoreboard,
} from '../core/scoreboard';

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

interface QuestEntry {
  filePath: string;
}

export type TreeNode =
  | { kind: 'event'; group: string }
  | { kind: 'quest'; group: string; index: string; filePath: string }
  | { kind: 'part'; group: string; index: string; part: number; filePath: string };

function partKey(group: string, index: string, part: number): string {
  return `${group} ${index} ${part}`;
}

function questKey(group: string, index: string): string {
  return `${group} ${index}`;
}

type Tally = { match: number; mismatch: number; other: number };

/** Which parts the tree shows; quests and events appear when any of their parts does. */
export type SolvedFilter = 'all' | 'unsolved' | 'solved';
const FILTER_KEY = 'puzzleSubmitter.tree.filter';
const FILTER_LABELS: Record<SolvedFilter, string> = { all: 'All', unsolved: 'Unsolved', solved: 'Solved' };

/**
 * Browsable event → quest → part tree, populated by scanning the workspace for .py
 * files (and, with a run command set, source files in other languages) the current site's provider recognizes (not from any "list all puzzles" API —
 * none exists uniformly). "Run all" at the quest/event level is a local, offline
 * benchmark against recorded answers (see core/benchmark.ts) — never a submission.
 * Submitting stays a deliberate, per-part action (submitPart below), on purpose: see
 * the plan this was built from for why batch-submitting isn't offered.
 */
export class PuzzleTreeProvider implements vscode.TreeDataProvider<TreeNode> {
  private readonly _onDidChangeTreeData = new vscode.EventEmitter<TreeNode | undefined | void>();
  readonly onDidChangeTreeData = this._onDidChangeTreeData.event;

  private provider: PuzzleProvider | undefined;
  private folder: vscode.WorkspaceFolder | undefined;
  private quests = new Map<string, Map<string, QuestEntry>>(); // group -> index -> entry
  private partResults = new Map<string, PartBenchmark>();
  private questResults = new Map<string, Tally>(); // last "Run All Parts" summary, keyed by questKey
  private times: PuzzleTimes = {}; // how long each puzzle's solution took last time, kept between sessions
  private filter: SolvedFilter;
  private view: vscode.TreeView<TreeNode> | undefined;

  constructor(private readonly extensionContext: vscode.ExtensionContext) {
    this.filter = extensionContext.workspaceState.get<SolvedFilter>(FILTER_KEY, 'all');
  }

  /** The tree view this provider fills — its description shows the active filter. */
  attach(view: vscode.TreeView<TreeNode>): void {
    this.view = view;
    this.showFilter();
  }

  private showFilter(): void {
    if (this.view) this.view.description = this.filter === 'all' ? undefined : FILTER_LABELS[this.filter];
  }

  /** "Filter" toolbar button: all puzzles, only parts still to solve, or only solved ones
   * — solved as recorded by this extension (a submit, a backfill, Sync). */
  async pickFilter(): Promise<void> {
    const options = (['all', 'unsolved', 'solved'] as const).map((filter) => ({
      label: FILTER_LABELS[filter],
      description: filter === this.filter ? '(current)' : undefined,
      detail: { all: 'Every puzzle found in the workspace', unsolved: 'Parts not solved yet', solved: 'Parts already solved' }[filter],
      filter,
    }));
    const picked = await vscode.window.showQuickPick(options, { title: 'Puzzles: show which parts?' });
    if (!picked) return;
    this.filter = picked.filter;
    await this.extensionContext.workspaceState.update(FILTER_KEY, picked.filter);
    this.showFilter();
    this._onDidChangeTreeData.fire();
  }

  private partShown(group: string, index: string, part: number): boolean {
    if (this.filter === 'all' || !this.provider) return true;
    const solved = getSolvedParts(this.extensionContext.workspaceState, this.provider, { group, index, part }).includes(part);
    return this.filter === 'solved' ? solved : !solved;
  }

  private questShown(group: string, index: string): boolean {
    if (this.filter === 'all' || !this.provider) return true;
    const max = maxPartFor(this.provider, { group, index, part: 1 });
    return Array.from({ length: max }, (_, i) => i + 1).some((part) => this.partShown(group, index, part));
  }

  async refresh(): Promise<void> {
    await this.rescan();
    this._onDidChangeTreeData.fire();
  }

  private async rescan(): Promise<void> {
    const editor = vscode.window.activeTextEditor;
    const file = editor && editorFileUri(editor.document);
    this.folder = (file && vscode.workspace.getWorkspaceFolder(file)) ?? vscode.workspace.workspaceFolders?.[0];
    const siteId = this.folder ? peekSite(this.folder) : undefined;
    this.provider = siteId ? providers[siteId] : undefined;
    this.quests.clear();
    // Deliberately not clearing partResults here — a plain refresh (e.g. active editor
    // changed) shouldn't wipe benchmark/submit icons from earlier in the session.
    if (!this.provider || !this.folder) return;
    this.times = getTimes(this.extensionContext.workspaceState, this.provider.id);

    // .rules: Everybody Codes GridOS programs (core/gridos.ts), alongside Python solutions.
    // With a run command set, the sources in other languages too — and a puzzle written in
    // both is run through the command, which is why it was set.
    const withCommand = Boolean(this.runCommand());
    const extensions = ['py', 'rules', ...(withCommand ? EXTERNAL_EXTENSIONS : [])].join(',');
    const files = await vscode.workspace.findFiles(
      new vscode.RelativePattern(this.folder, `**/*.{${extensions}}`),
      new vscode.RelativePattern(this.folder, '**/{.venv,node_modules,__pycache__,target}/**')
    );
    for (const file of files) {
      const relative = vscode.workspace.asRelativePath(file, false);
      const ctx = this.provider.detect(relative);
      if (!ctx) continue;
      if (!this.quests.has(ctx.group)) this.quests.set(ctx.group, new Map());
      const perGroup = this.quests.get(ctx.group);
      const known = perGroup?.get(ctx.index);
      if (perGroup && (!known || (withCommand && isExternalSolution(file.fsPath) && !isExternalSolution(known.filePath)))) {
        perGroup.set(ctx.index, { filePath: file.fsPath });
      }
    }
  }

  /** The configured `puzzleSubmitter.runCommand` of this tree's workspace folder, if any. */
  private runCommand(): string {
    return this.folder ? getConfiguredRunCommand(this.folder) : '';
  }

  getTreeItem(node: TreeNode): vscode.TreeItem {
    if (!this.provider) return new vscode.TreeItem('');

    if (node.kind === 'event') {
      const item = new vscode.TreeItem(this.groupLabel(node.group), vscode.TreeItemCollapsibleState.Collapsed);
      item.contextValue = 'puzzleSubmitter.event';
      const summary = this.eventTally(node.group);
      if (summary) {
        item.description = `${this.describeTally(summary.tally)} · ${summary.ran}/${summary.total} run`;
        item.iconPath = this.iconForTally(summary.tally);
      }
      const total = this.eventSeconds(node.group);
      if (total !== undefined) {
        item.description = [item.description, formatDuration(total)].filter(Boolean).join(' · ');
      }
      return item;
    }

    if (node.kind === 'quest') {
      const item = new vscode.TreeItem(
        `${this.provider.itemNoun} ${node.index}`,
        vscode.TreeItemCollapsibleState.Collapsed
      );
      const ctx: PuzzleContext = { group: node.group, index: node.index, part: 1 };
      const gridos = this.provider.id === 'everybodycodes' && isGridosGroup(node.group);
      item.contextValue = gridos || canRunSolver(this.provider, ctx, node.filePath, this.runCommand())
        ? 'puzzleSubmitter.quest'
        : 'puzzleSubmitter.quest.readonly';
      item.resourceUri = vscode.Uri.file(node.filePath);
      item.command = { command: 'vscode.open', title: 'Open', arguments: [vscode.Uri.file(node.filePath)] };
      const tally = this.questResults.get(questKey(node.group, node.index));
      if (tally) {
        item.description = this.describeTally(tally);
        item.iconPath = this.iconForTally(tally);
      }
      const seconds = this.times[node.group]?.[node.index];
      if (seconds !== undefined) {
        item.description = [item.description, formatDuration(seconds)].filter(Boolean).join(' · ');
      }
      return item;
    }

    const result = this.partResults.get(partKey(node.group, node.index, node.part));
    const item = new vscode.TreeItem(`Part ${node.part}`, vscode.TreeItemCollapsibleState.None);
    item.iconPath = this.iconFor(result);
    item.description = this.descriptionFor(result);
    // Submitting from the tree runs solver() for an answer — not for parts without one
    // (GridOS programs are submitted from the panel, where their scores are shown).
    const runnable = this.provider.supportsRunner?.({ group: node.group, index: node.index, part: node.part }) ?? true;
    item.contextValue = this.provider.submit && runnable ? 'puzzleSubmitter.part' : 'puzzleSubmitter.part.readonly';
    return item;
  }

  getChildren(node?: TreeNode): TreeNode[] {
    if (!this.provider) return [];

    if (!node) {
      return this.sortGroups([...this.quests.keys()])
        .filter((group) => [...(this.quests.get(group)?.keys() ?? [])].some((index) => this.questShown(group, index)))
        .map((group) => ({ kind: 'event', group }) satisfies TreeNode);
    }
    if (node.kind === 'event') {
      const perGroup = this.quests.get(node.group) ?? new Map<string, QuestEntry>();
      return [...perGroup.entries()]
        .filter(([index]) => this.questShown(node.group, index))
        .sort((a, b) => Number(a[0]) - Number(b[0]))
        .map(([index, entry]) => ({ kind: 'quest', group: node.group, index, filePath: entry.filePath }) satisfies TreeNode);
    }
    if (node.kind === 'quest') {
      const max = maxPartFor(this.provider, { group: node.group, index: node.index, part: 1 });
      return Array.from(
        { length: max },
        (_, i) => ({ kind: 'part', group: node.group, index: node.index, part: i + 1, filePath: node.filePath }) satisfies TreeNode
      ).filter((part) => this.partShown(node.group, node.index, part.part));
    }
    return [];
  }

  private groupLabel(group: string): string {
    if (!this.provider) return group;
    if (this.provider.groupLabel) return this.provider.groupLabel(group);
    return group || '(ungrouped)';
  }

  /** Orders groups the way the provider wants (see PuzzleProvider.groupSortKey) — plain
   * string sort otherwise, which is only correct when every group has the same shape. */
  private sortGroups(groups: string[]): string[] {
    const sortKey = this.provider?.groupSortKey;
    if (!sortKey) return groups.sort();
    return groups.sort((a, b) => sortKey(a).localeCompare(sortKey(b)));
  }

  private iconFor(result: PartBenchmark | undefined): vscode.ThemeIcon {
    switch (result?.status) {
      case 'match':
        return new vscode.ThemeIcon('check', new vscode.ThemeColor('testing.iconPassed'));
      case 'mismatch':
        return new vscode.ThemeIcon('error', new vscode.ThemeColor('testing.iconFailed'));
      case 'no-reference':
        return new vscode.ThemeIcon('circle-outline');
      case 'no-input':
        return new vscode.ThemeIcon('circle-slash');
      case 'error':
        return new vscode.ThemeIcon('warning');
      default:
        return new vscode.ThemeIcon('circle-large-outline');
    }
  }

  private descriptionFor(result: PartBenchmark | undefined): string | undefined {
    switch (result?.status) {
      case 'match':
        return result.computed;
      case 'mismatch':
        return `${result.computed} ≠ ${result.recorded}`;
      case 'no-reference':
        return result.computed;
      case 'no-input':
        return 'no local input';
      case 'error':
        return result.message;
      default:
        return undefined;
    }
  }

  /** Total time of the timed puzzles of an event, if any has been timed. */
  private eventSeconds(group: string): number | undefined {
    const timed = Object.values(this.times[group] ?? {});
    return timed.length ? timed.reduce((a, b) => a + b, 0) : undefined;
  }

  /** Sums cached per-quest tallies for an event, so its row shows a result even collapsed. */
  private eventTally(group: string): { tally: Tally; ran: number; total: number } | undefined {
    const perGroup = this.quests.get(group);
    if (!perGroup || perGroup.size === 0) return undefined;
    const tally: Tally = { match: 0, mismatch: 0, other: 0 };
    let ran = 0;
    for (const index of perGroup.keys()) {
      const questTally = this.questResults.get(questKey(group, index));
      if (!questTally) continue;
      ran++;
      tally.match += questTally.match;
      tally.mismatch += questTally.mismatch;
      tally.other += questTally.other;
    }
    return ran > 0 ? { tally, ran, total: perGroup.size } : undefined;
  }

  private describeTally(tally: Tally): string {
    const total = tally.match + tally.mismatch + tally.other;
    if (tally.mismatch > 0) return `${tally.match}/${total} match, ${tally.mismatch} mismatch`;
    if (tally.match === total) return `${total}/${total} match`;
    return `${tally.match}/${total} match, ${tally.other} unverified`;
  }

  private iconForTally(tally: Tally): vscode.ThemeIcon {
    const total = tally.match + tally.mismatch + tally.other;
    if (tally.mismatch > 0) return new vscode.ThemeIcon('error', new vscode.ThemeColor('testing.iconFailed'));
    if (total > 0 && tally.match === total) return new vscode.ThemeIcon('check', new vscode.ThemeColor('testing.iconPassed'));
    return new vscode.ThemeIcon('circle-outline');
  }

  // ---- actions, wired to context-menu commands in extension.ts ----

  /** Benchmarks every part of one quest, locally, no network — see class doc. Runs under
   * a progress notification so clicking the tree's play icon has immediate visible
   * feedback instead of appearing to do nothing until the final summary pops up. */
  async benchmarkQuest(node: Extract<TreeNode, { kind: 'quest' }>): Promise<void> {
    if (!this.provider || !this.folder) return;
    const label = `${this.provider.itemNoun} ${node.index}`;
    const tally = await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: `Puzzle Submitter: benchmarking ${label}…` },
      () => this.benchmarkOneQuest(node.group, node.index, node.filePath)
    );
    this._onDidChangeTreeData.fire();
    this.reportTally(label, tally);
  }

  /** Benchmarks every quest under one event — the tree's "Run all quests" action. */
  async benchmarkEvent(node: Extract<TreeNode, { kind: 'event' }>): Promise<void> {
    if (!this.provider || !this.folder) return;
    const perGroup = this.quests.get(node.group) ?? new Map<string, QuestEntry>();
    const label = this.groupLabel(node.group);
    const totals: Tally = { match: 0, mismatch: 0, other: 0 };
    await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: `Puzzle Submitter: benchmarking ${label}…` },
      async (progress) => {
        let done = 0;
        for (const [index, entry] of perGroup) {
          const tally = await this.benchmarkOneQuest(node.group, index, entry.filePath);
          totals.match += tally.match;
          totals.mismatch += tally.mismatch;
          totals.other += tally.other;
          done++;
          progress.report({ message: `${this.provider!.itemNoun} ${index} (${done}/${perGroup.size})`, increment: 100 / perGroup.size });
        }
      }
    );
    this._onDidChangeTreeData.fire();
    this.reportTally(label, totals);
  }

  /** Reads back confirmed-correct answers straight from the site's own puzzle page (aoc:
   * "Your puzzle answer was ..."), for every quest in this event — including ones solved
   * long before this extension ever recorded anything. Unlike benchmarking, this needs no
   * local solver at all; unlike re-submitting, it actually gets the answer text back,
   * since an "already solved" submit response never repeats it. Only sites that implement
   * fetchRecordedAnswers support this (aoc, i18n-puzzles). */
  async backfillEvent(node: Extract<TreeNode, { kind: 'event' }>): Promise<void> {
    if (!this.provider || !this.folder) return;
    const provider = this.provider;
    const fetchRecordedAnswers = provider.fetchRecordedAnswers;
    const fetchPublishedAnswers = provider.fetchPublishedAnswers;
    if (!fetchRecordedAnswers && !fetchPublishedAnswers) {
      vscode.window.showInformationMessage(
        `${provider.label} has no known way to read back already-solved answers from the site.`
      );
      return;
    }
    const perGroup = this.quests.get(node.group) ?? new Map<string, QuestEntry>();
    if (perGroup.size === 0) return;

    // Published answers (the same for everyone) need no account.
    const token = fetchRecordedAnswers ? await requireToken(this.extensionContext.secrets, provider) : '';
    if (token === undefined || (fetchRecordedAnswers && !token)) return;
    const contact = vscode.workspace.getConfiguration('puzzleSubmitter').get<string>('contact', '');
    const label = this.groupLabel(node.group);
    const indexes = [...perGroup.keys()].sort((a, b) => Number(a) - Number(b));

    let found = 0;
    let filled = 0;
    let aborted = false;

    await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: `Puzzle Submitter: reading recorded answers for ${label} from ${provider.label}…` },
      async (progress) => {
        for (let i = 0; i < indexes.length; i++) {
          const index = indexes[i];
          const ctx: PuzzleContext = { group: node.group, index, part: 1 };
          try {
            if (!fetchRecordedAnswers) {
              const published = await fetchPublishedAnswers!(ctx, contact);
              if (published.length && !getPublishedAnswer(this.extensionContext.workspaceState, provider, ctx, 1)) filled++;
              found += published.length;
              await storePublishedAnswers(this.extensionContext.workspaceState, provider, ctx, published);
              progress.report({ message: `${provider.itemNoun} ${index} (${i + 1}/${indexes.length})`, increment: 100 / indexes.length });
              continue; // one page for all of them — no pause needed
            }
            const answers = await fetchRecordedAnswers(ctx, token, contact);
            for (let p = 0; p < answers.length; p++) {
              const part = p + 1;
              const already = getRecordedAnswer(this.extensionContext.workspaceState, provider, ctx, part);
              if (already === undefined) filled++;
              found++;
              await markSolved(this.extensionContext.workspaceState, provider, { ...ctx, part }, part, answers[p]);
            }
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            log(`Backfill: ${label} ${provider.itemNoun} ${index}: ${message}`);
            // A failure on the very first request is almost certainly a bad/expired
            // token — the rest would just repeat the same error. A later one is more
            // likely puzzle-specific (not unlocked, transient network blip); skip it and
            // keep going rather than losing everything found so far.
            if (i === 0) {
              vscode.window.showErrorMessage(`Puzzle Submitter: ${message}`);
              aborted = true;
              return;
            }
          }
          progress.report({ message: `${provider.itemNoun} ${index} (${i + 1}/${indexes.length})`, increment: 100 / indexes.length });
          if (i < indexes.length - 1) await sleep(300); // be polite to the site — this is 1 GET per quest, not answer submission
        }
      }
    );

    this._onDidChangeTreeData.fire();
    if (!aborted) {
      vscode.window.showInformationMessage(
        fetchRecordedAnswers
          ? `${label}: found ${found} recorded answer(s) on ${provider.label} (${filled} new).`
          : `${label}: found ${found} published answer(s) for ${provider.label} (${filled} new) — Run All Quests checks your solutions against them.`
      );
    }
  }

  /**
   * The one-click "make everything consistent with the site" action, across every event
   * currently in the tree, not just one: for each quest, fetches input if it's missing,
   * fetches reference answers if any part is missing one (see backfillEvent), then runs
   * the solver and compares (see benchmarkOneQuest) — the full pipeline in one pass
   * instead of fetching/backfilling/benchmarking by hand, event by event, year by year.
   * Anything already cached is skipped, so a repeat sync is cheap. Sites with no
   * network API at all (codyssi, i18n-puzzles, coding quest) still get the benchmark
   * pass, across every event at once, without any token prompt.
   */
  /** Every quest of the workspace, in the order the tree displays them. this.quests iterates
   * in whatever order the filesystem handed back findFiles() results, so progress would
   * otherwise jump around or interleave unrelated group categories (e.g. EC years/stories) —
   * see sortGroups/groupSortKey. */
  private sortedQuests(): { group: string; index: string; filePath: string }[] {
    const provider = this.provider;
    const jobs: { group: string; index: string; filePath: string }[] = [];
    for (const [group, perGroup] of this.quests) {
      for (const [index, entry] of perGroup) jobs.push({ group, index, filePath: entry.filePath });
    }
    const groupKey = (g: string) => (provider?.groupSortKey ? provider.groupSortKey(g) : g);
    return jobs.sort((a, b) => groupKey(a.group).localeCompare(groupKey(b.group)) || Number(a.index) - Number(b.index));
  }

  /** The stopwatch button: measure times, set the timeout, write the README scoreboard. */
  async pickTiming(): Promise<void> {
    if (!this.provider || !this.folder) return;
    const timeout = resolveSolverTimeoutSeconds(this.folder);
    const picked = await vscode.window.showQuickPick(
      [
        {
          label: '$(play) Measure times',
          detail: 'Run every solution in the workspace and time it — local, no network, nothing submitted',
          action: 'measure',
        },
        {
          label: '$(watch) Set timeout',
          description: `currently ${timeout} s`,
          detail: 'How long a solution may run before it is killed (and gets no time)',
          action: 'timeout',
        },
        {
          label: '$(markdown) Add scoreboard to README.md',
          detail: 'Write the solved puzzles and their times into the README, between its scoreboard markers',
          action: 'readme',
        },
      ] as const,
      { title: 'Puzzles: times' }
    );
    if (picked?.action === 'measure') await this.measureTimes();
    else if (picked?.action === 'timeout') await this.editTimeout();
    else if (picked?.action === 'readme') await this.addScoreboardToReadme();
  }

  /** Runs and times every quest of the workspace — the offline "Run All Quests" across every
   * event at once. Cancellable; what was timed before the cancel is kept. */
  async measureTimes(): Promise<void> {
    if (!this.provider || !this.folder) return;
    const jobs = this.sortedQuests();
    if (jobs.length === 0) {
      vscode.window.showInformationMessage('Puzzle Submitter: no quests found in this workspace to time.');
      return;
    }
    const totals: Tally = { match: 0, mismatch: 0, other: 0 };
    let done = 0;
    let cancelled = false;
    await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: 'Puzzle Submitter: timing solutions…', cancellable: true },
      async (progress, cancelToken) => {
        for (const { group, index, filePath } of jobs) {
          if (cancelToken.isCancellationRequested) {
            cancelled = true;
            return;
          }
          progress.report({
            message: `${this.groupLabel(group)} ${this.provider!.itemNoun} ${index} (${done + 1}/${jobs.length})`,
            increment: 100 / jobs.length,
          });
          const tally = await this.benchmarkOneQuest(group, index, filePath, cancelToken);
          totals.match += tally.match;
          totals.mismatch += tally.mismatch;
          totals.other += tally.other;
          done++;
        }
        cancelled = cancelToken.isCancellationRequested;
      }
    );
    this._onDidChangeTreeData.fire();
    const timed = jobs.filter((j) => this.times[j.group]?.[j.index] !== undefined).length;
    vscode.window.showInformationMessage(
      `${cancelled ? 'Timing cancelled' : 'Timing done'}: ${timed}/${jobs.length} puzzle(s) timed — ${this.describeTally(totals)}.`
    );
  }

  /** Sets puzzleSubmitter.solverTimeoutSeconds for this workspace. */
  async editTimeout(): Promise<void> {
    if (!this.folder) return;
    const current = resolveSolverTimeoutSeconds(this.folder);
    const answer = await vscode.window.showInputBox({
      title: 'Timeout per solution, in seconds',
      prompt: 'A solution still running after this long is killed and gets no time. Applies to every run, not only timing.',
      value: String(current),
      validateInput: (text) => (/^[1-9]\d*$/.test(text.trim()) ? undefined : 'A whole number of seconds, at least 1'),
    });
    if (answer === undefined) return;
    await vscode.workspace
      .getConfiguration('puzzleSubmitter', this.folder)
      .update('solverTimeoutSeconds', Number(answer.trim()), vscode.ConfigurationTarget.Workspace);
    vscode.window.showInformationMessage(`Puzzle Submitter: timeout set to ${answer.trim()} s for this workspace.`);
  }

  async syncWithSite(): Promise<void> {
    if (!this.provider || !this.folder) return;
    const provider = this.provider;
    const folder = this.folder;
    const state = this.extensionContext.workspaceState;

    const jobs = this.sortedQuests();
    if (jobs.length === 0) {
      vscode.window.showInformationMessage('Puzzle Submitter: no quests found in this workspace to sync.');
      return;
    }

    const needsNetwork = Boolean(provider.fetchInput || provider.fetchRecordedAnswers || provider.fetchExamples);
    let token: string | undefined;
    if (needsNetwork) {
      token = await requireToken(this.extensionContext.secrets, provider);
      if (!token) return;
    }
    const contact = vscode.workspace.getConfiguration('puzzleSubmitter').get<string>('contact', '');

    const totals: Tally = { match: 0, mismatch: 0, other: 0 };
    let aborted = false;
    let userCancelled = false;
    let anyNetworkSucceeded = false;

    await vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: `Puzzle Submitter: syncing ${provider.label} with the site…`,
        cancellable: true,
      },
      async (progress, cancelToken) => {
        for (let i = 0; i < jobs.length; i++) {
          if (cancelToken.isCancellationRequested) {
            aborted = true;
            userCancelled = true;
            return;
          }
          const { group, index, filePath } = jobs[i];
          const ctx: PuzzleContext = { group, index, part: 1 };
          progress.report({
            message: `${this.groupLabel(group)} ${provider.itemNoun} ${index} (${i + 1}/${jobs.length})`,
            increment: 100 / jobs.length,
          });

          if (token && provider.fetchInput) {
            try {
              await ensureLocalInput(provider, ctx, folder, this.extensionContext.secrets);
              anyNetworkSucceeded = true;
            } catch (error) {
              log(`Sync: input fetch failed for ${group} ${index}: ${error instanceof Error ? error.message : String(error)}`);
            }
            await sleep(300);
          }

          if (provider.fetchPublishedAnswers && getPublishedAnswer(state, provider, ctx, 1) === undefined) {
            try {
              await storePublishedAnswers(state, provider, ctx, await provider.fetchPublishedAnswers(ctx, contact));
            } catch (error) {
              log(`Sync: published answers unavailable for ${group} ${index}: ${error instanceof Error ? error.message : String(error)}`);
            }
          }

          if (token && provider.fetchRecordedAnswers) {
            const stillMissing = Array.from({ length: maxPartFor(provider, ctx) }, (_, p) => p + 1).some(
              (part) => getRecordedAnswer(state, provider, ctx, part) === undefined
            );
            if (stillMissing) {
              try {
                const answers = await provider.fetchRecordedAnswers(ctx, token, contact);
                for (let p = 0; p < answers.length; p++) {
                  await markSolved(state, provider, { ...ctx, part: p + 1 }, p + 1, answers[p]);
                }
                anyNetworkSucceeded = true;
              } catch (error) {
                const message = error instanceof Error ? error.message : String(error);
                log(`Sync: reference fetch failed for ${group} ${index}: ${message}`);
                // Same "first failure is probably a bad token" heuristic as backfillEvent
                // — but only before anything has ever succeeded this run, since a prior
                // successful fetch already proves the token is fine.
                if (!anyNetworkSucceeded) {
                  vscode.window.showErrorMessage(`Puzzle Submitter: ${message}`);
                  aborted = true;
                  return;
                }
              }
              await sleep(300);
            }
          }

          // Examples for every part visible on the site — part 1, plus each part whose
          // previous part is now recorded solved (the reference fetch above just filled
          // that in). Cached ones aren't fetched again until another part unlocks.
          if (token && provider.fetchExamples && canRunSolver(provider, ctx, filePath, getConfiguredRunCommand(folder))) {
            const visibleParts = Math.min(maxPartFor(provider, ctx), getSolvedParts(state, provider, ctx).length + 1);
            if (needsExampleFetch(readExamples(folder, provider.id, ctx), visibleParts)) {
              try {
                await fetchAndCacheExamples(provider, ctx, folder, token, contact);
                anyNetworkSucceeded = true;
              } catch (error) {
                log(`Sync: example fetch failed for ${group} ${index}: ${error instanceof Error ? error.message : String(error)}`);
              }
              await sleep(300);
            }
          }

          const tally = await this.benchmarkOneQuest(group, index, filePath, cancelToken);
          totals.match += tally.match;
          totals.mismatch += tally.mismatch;
          totals.other += tally.other;
        }
      }
    );

    this._onDidChangeTreeData.fire();
    if (!aborted) {
      vscode.window.showInformationMessage(
        `Sync complete: ${this.describeTally(totals)} across ${jobs.length} ${provider.itemNoun.toLowerCase()}(s).`
      );
    } else if (userCancelled) {
      vscode.window.showInformationMessage(
        `Sync cancelled — ${this.describeTally(totals)} across ${jobs.length} ${provider.itemNoun.toLowerCase()}(s) so far.`
      );
    }
  }

  /**
   * Scaffolds a brand-new event: prompts for a name (the group — e.g. a year), what to
   * call each sub-puzzle, and how many, then creates a preprocessing()/solver() stub for
   * each — matching the active site's real convention (see core/puzzleScaffold.ts) so
   * the tree picks them up on the next refresh. Never overwrites a file that already
   * exists; existing indexes are just skipped, so this also works to fill in the rest of
   * a partially-scaffolded event.
   */
  async newEvent(): Promise<void> {
    if (!this.provider || !this.folder) return;
    const provider = this.provider;
    const folder = this.folder;

    if (!provider.scaffoldPath) {
      vscode.window.showInformationMessage(
        `${provider.label} has no grouped-event structure to scaffold — create files by hand.`
      );
      return;
    }

    const name = await vscode.window.showInputBox({
      title: `${provider.label}: name for the new event`,
      prompt: 'e.g. a year like 2026',
      ignoreFocusOut: true,
    });
    if (!name?.trim()) return;
    const group = name.trim();

    const kindPick = await vscode.window.showQuickPick(
      [
        { label: provider.itemNoun, description: `matches ${provider.label}`, noun: provider.itemNoun as string | undefined },
        { label: 'Other…', description: "custom name — won't be picked up by the tree automatically", noun: undefined },
      ],
      { title: 'What to call each sub-puzzle?' }
    );
    if (!kindPick) return;

    let noun = kindPick.noun;
    if (!noun) {
      const custom = await vscode.window.showInputBox({ title: 'Custom name for each sub-puzzle', ignoreFocusOut: true });
      if (!custom?.trim()) return;
      noun = custom.trim();
    }

    const countText = await vscode.window.showInputBox({
      title: `How many ${noun.toLowerCase()}(s)?`,
      value: '25',
      validateInput: (v) => {
        const n = Number(v);
        return Number.isInteger(n) && n >= 1 && n <= 100 ? undefined : 'Enter a whole number from 1 to 100.';
      },
      ignoreFocusOut: true,
    });
    if (!countText) return;
    const count = Number(countText);

    if (noun !== provider.itemNoun) {
      const proceed = await vscode.window.showWarningMessage(
        `"${noun}" doesn't match ${provider.label}'s own convention (${provider.itemNoun}) — these files likely won't show up in the Puzzles tree. Create them anyway?`,
        { modal: true },
        'Create Anyway'
      );
      if (proceed !== 'Create Anyway') return;
    }

    // Learn the real on-disk prefix (e.g. a repo nesting everything under
    // "src/everybodycodes/") from any quest already known for this site in this
    // workspace, instead of assuming the site's canonical path sits at the workspace
    // root — see core/puzzleScaffold.ts's inferPathPrefix.
    let prefix = '';
    for (const [existingGroup, perGroup] of this.quests) {
      const first = [...perGroup.entries()][0];
      if (!first) continue;
      const [existingIndex, entry] = first;
      const existingCtx: PuzzleContext = { group: existingGroup, index: existingIndex, part: 1 };
      const relative = vscode.workspace.asRelativePath(entry.filePath, false);
      prefix = inferPathPrefix(provider, existingCtx, relative);
      break;
    }

    const plan = planNewEvent(provider, group, noun, count, prefix);

    let created = 0;
    let skipped = 0;
    for (const { relativePath, ctx } of plan) {
      const absolutePath = path.join(folder.uri.fsPath, relativePath);
      if (fs.existsSync(absolutePath)) {
        skipped++;
        continue;
      }
      fs.mkdirSync(path.dirname(absolutePath), { recursive: true });
      fs.writeFileSync(absolutePath, scaffoldFileContent(provider, ctx), 'utf8');
      created++;
    }

    await this.refresh();
    vscode.window.showInformationMessage(
      `${this.groupLabel(group)}: created ${created} ${noun.toLowerCase()}(s)` +
        (skipped > 0 ? `, skipped ${skipped} (already existed).` : '.')
    );
  }

  private async benchmarkOneQuest(
    group: string,
    index: string,
    filePath: string,
    cancelToken?: vscode.CancellationToken
  ): Promise<Tally> {
    const tally: Tally = { match: 0, mismatch: 0, other: 0 };
    if (!this.provider || !this.folder) return tally;
    const timeoutSeconds = resolveSolverTimeoutSeconds(this.folder);
    const runCommand = this.runCommand();
    const max = maxPartFor(this.provider, { group, index, part: 1 });
    let failed = false;
    let seconds: number | undefined; // of the last part's run, which went through every part
    for (let part = 1; part <= max; part++) {
      if (cancelToken?.isCancellationRequested) break;
      const ctx: PuzzleContext = { group, index, part };
      const gridos = this.provider.id === 'everybodycodes' && isGridosGroup(group);
      const result = gridos
        ? benchmarkGridosPart(this.provider, ctx, filePath, this.folder)
        : canRunSolver(this.provider, ctx, filePath, runCommand)
        ? await benchmarkPart(
            this.provider,
            ctx,
            filePath,
            resolveSolverRunner(this.folder, filePath, ctx),
            timeoutSeconds,
            this.folder,
            this.extensionContext.workspaceState,
            cancelToken,
            (taken) => (seconds = taken)
          )
        : ({ status: 'error', message: `${this.provider.label} has no solver() runner for this quest.` } as PartBenchmark);
      this.partResults.set(partKey(group, index, part), result);
      if (result.status === 'error') failed = true;
      if (result.status === 'match') tally.match++;
      else if (result.status === 'mismatch') tally.mismatch++;
      else tally.other++;
    }
    this.questResults.set(questKey(group, index), tally);
    // A cancelled run is partial, so it says nothing about how long the solution takes. A
    // failed one has no time, and an older time would no longer describe the solution.
    const gridos = this.provider.id === 'everybodycodes' && isGridosGroup(group);
    if (!gridos && !cancelToken?.isCancellationRequested) {
      this.times = await setTime(this.extensionContext.workspaceState, this.provider.id, group, index, failed ? undefined : seconds);
    }
    return tally;
  }

  /** Writes the scoreboard — every event of the workspace, from the solved parts and the
   * times of the last runs — into README.md, between its markers. */
  async addScoreboardToReadme(): Promise<void> {
    if (!this.provider || !this.folder) return;
    const provider = this.provider;
    const state = this.extensionContext.workspaceState;
    const rows: ScoreboardRow[] = this.sortGroups([...this.quests.keys()]).map((group) => ({
      label: this.groupLabel(group),
      days: [...(this.quests.get(group) ?? new Map<string, QuestEntry>()).keys()]
        .sort((a, b) => Number(a) - Number(b))
        .map((index) => {
          const ctx: PuzzleContext = { group, index, part: 1 };
          return {
            index,
            solved: getSolvedParts(state, provider, ctx).length,
            parts: maxPartFor(provider, ctx),
            seconds: this.times[group]?.[index],
          };
        }),
    }));
    if (!rows.length) {
      vscode.window.showInformationMessage('Puzzle Submitter: no puzzle found in this workspace to put on a scoreboard.');
      return;
    }
    if (!rows.some((row) => row.days.some((day) => day.seconds !== undefined))) {
      const go = await vscode.window.showWarningMessage(
        'No solution has been timed yet, so the scoreboard would have no times. Use "Run All Quests" (or Sync with Site) first.',
        'Write it anyway'
      );
      if (go !== 'Write it anyway') return;
    }
    const footer = await scoreboardFooter(resolvePythonInterpreter(this.folder));
    const readme = path.join(this.folder.uri.fsPath, 'README.md');
    const done = writeScoreboard(readme, renderScoreboard(rows, footer), path.basename(this.folder.uri.fsPath));
    const open = await vscode.window.showInformationMessage(
      `Scoreboard ${done === 'replaced' ? 'updated in' : done === 'added' ? 'added to' : 'written to a new'} README.md.`,
      'Open README'
    );
    if (open) await vscode.window.showTextDocument(vscode.Uri.file(readme));
  }

  private reportTally(label: string, tally: Tally): void {
    const summary = `${label}: ${tally.match} match, ${tally.mismatch} mismatch, ${tally.other} unverified.`;
    if (tally.mismatch > 0) {
      vscode.window.showWarningMessage(summary);
    } else {
      vscode.window.showInformationMessage(summary);
    }
  }

  /** The one deliberate way to actually submit from the tree — always a single part,
   * never triggered by benchmarkQuest/benchmarkEvent above. */
  async submitPart(node: Extract<TreeNode, { kind: 'part' }>): Promise<void> {
    if (!this.provider || !this.folder) return;
    const provider = this.provider;
    const submit = provider.submit;
    if (!submit) return;
    const folder = this.folder;
    const ctx: PuzzleContext = { group: node.group, index: node.index, part: node.part };

    const cached = this.partResults.get(partKey(node.group, node.index, node.part));
    let prefill: string | undefined = cached && 'computed' in cached ? cached.computed : undefined;

    if (prefill === undefined && canRunSolver(provider, ctx, node.filePath, getConfiguredRunCommand(folder))) {
      prefill = await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: `Puzzle Submitter: preparing answer for ${provider.itemNoun} ${node.index} part ${node.part}…` },
        async () => {
          const inputParts = await ensureLocalInput(provider, ctx, folder, this.extensionContext.secrets);
          if (!inputParts?.[String(node.part)] || !provider.solverInputShape) return undefined;
          try {
            const { parts } = await runSolver(
              resolveSolverRunner(folder, node.filePath, ctx),
              node.filePath,
              inputParts,
              provider.solverInputShape,
              node.part,
              folder.uri.fsPath,
              resolveSolverTimeoutSeconds(folder),
              undefined,
              undefined,
              askForSolverInput
            );
            return parts[node.part - 1] ?? parts[0];
          } catch (error) {
            showSolverError(error);
            return undefined;
          }
        }
      );
    }

    const answer = await vscode.window.showInputBox({
      title: `Submit — ${provider.itemNoun} ${node.index} part ${node.part}`,
      value: prefill,
      ignoreFocusOut: true,
    });
    if (!answer) return;

    const guard = await guardSubmit(this.extensionContext.workspaceState, provider, ctx, answer);
    if (guard === 'cancelled') return;
    if (guard === 'skip') {
      vscode.window.showInformationMessage(
        `"${answer}" already matches the recorded answer for ${provider.itemNoun} ${node.index} part ${node.part} — not submitting again.`
      );
      return;
    }

    const token = await requireToken(this.extensionContext.secrets, provider);
    if (!token) return;
    const contact = vscode.workspace.getConfiguration('puzzleSubmitter').get<string>('contact', '');

    log(`Submitting ${provider.label} ${node.group} ${node.index} part ${node.part}: ${answer} (from tree)`);
    try {
      const result = await submit(ctx, token, answer, contact);
      log(`Result: ${result.status} — ${result.message}`);
      const recorded = await recordSubmitResult(this.extensionContext.workspaceState, provider, ctx, answer, result, token, contact);
      const message = describeSubmitResult(result, answer, recorded);
      if (result.status === 'correct' || result.status === 'already-solved') {
        vscode.window.showInformationMessage(message);
      } else {
        vscode.window.showWarningMessage(message);
      }
    } catch (error) {
      vscode.window.showErrorMessage(`Puzzle Submitter: ${error instanceof Error ? error.message : String(error)}`);
    }
    this._onDidChangeTreeData.fire();
  }
}
