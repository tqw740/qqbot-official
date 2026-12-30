/**
 * Coo's Persona: Cortico's Cormini with five changes for the desktop pet.
 *
 * - `PARTNER.md` in the workspace goes into the system prefix whole (Cormini's partner segment), after a
 *   standing line asking Coo to keep it short and put details under `partner/`, and cannot be deleted with
 *   `delete_file`, as `CONSTITUTION.md` cannot.
 * - The prefix says how Coo keeps its workspace (`MEMORY_NOTE`, Cormini's memory segment, before the workspace
 *   listing): files named for what they hold, duplicates merged when found, promises and unfinished things in
 *   `todo.md`, dated when tied to a time, older parts moved into `archive/`, which the listing shows as one line.
 * - Every write Coo makes to its workspace is committed to the workspace's Git repository, one commit
 *   per tool call, so the workspace has a history to look back on and go back to. `blobs/` is left out
 *   of the repository. Without Git (`gitInstalled`) the files are written all the same.
 * - Each delivered batch opens with a line counting its events and giving their date and time span, so the date
 *   is in the context after a handoff too.
 * - The lines the Persona itself puts into the context (a session opening, new events, a World
 *   switched, context pressure, the handoff, the round cap, stalls) and its workspace listing are in
 *   English whatever the app language; Coo is told which language to talk in by the desktop-pet World.
 *
 * Cortico is staged at build time and the bots are not part of its module paths, so the base class is
 * passed in: the app loads it from the staged Cortico (`companion.ts`), the tests from vendor/cortico.
 */
import { execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readdirSync, renameSync, rmdirSync, statSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import type { CoreApi, EventEnvelope, SessionOpeningReason, ToolDef, WorldLifecycleEvent } from 'cortico/core/types.ts';
import { readTextFile } from 'cortico/core/util.ts';
import type { Cormini } from '../vendor/cortico/bots/cormini/persona/persona.ts';
import type { GitAuthor, WorkspaceGit } from '../vendor/cortico/bots/cormini/persona/workspaceGit.ts';
import { ALARM_TOOL_DECLS, AlarmManager, type AlarmManagerOptions } from './alarms.ts';

/** The workspace file that goes into the prefix as Coo's notes on the person. */
export const PARTNER_FILE = 'PARTNER.md';
/** The workspace directory for details about the person that PARTNER.md leaves out; Coo reads them when needed. */
export const PARTNER_DIR = 'partner';
/** Heads the partner segment: the segment is the whole file on every request, so its length is paid each time. */
export const PARTNER_NOTE = `下面附带的是你工作区里的 ${PARTNER_FILE}，每次请求都会全文读入。请保持它精炼，只记关于朋友的核心印象和重要偏好，过时的及时合并或删掉；细节故事和较长记录放进 ${PARTNER_DIR}/ 目录里按需查阅。`;
/** The workspace file for what Coo promised and what it left unfinished. */
export const TODO_FILE = 'todo.md';
/** The workspace directory for what Coo has set aside; the prefix listing shows it as one line. */
export const ARCHIVE_DIR = 'archive';
/** Goes into the prefix right before the workspace listing, where the file names are all Coo sees of its files. */
export const MEMORY_NOTE = [
  '工作区记忆整理约定：',
  '- 一个主题一个文件，文件名要一眼看出里面装了什么（比如 partner/food-likes.md，不要叫 notes2.md）。',
  '- 新建文件前先用 glob_files 或 grep_files 找找有没有同主题的旧文件，优先原地更新；事实变了直接改掉或删掉旧的。',
  '- 发现两份文件记的是同一件事时，顺手合并并删掉多余的那份。',
  `- 答应朋友的事或还没做完的事记在 ${TODO_FILE}，写上提出日期；有明确提醒时间的（如“半小时后叫我”或“明天十六点有实验”），同时调用 schedule_wake 定好闹钟，做完了就删掉。`,
  '- 跟时间相关的记录把日期写进文件名（比如 log/2026-12.md）；文件内容里写具体日期（如 2026-12-30），不要写“今天”“明天”，因为隔天再读会乱。每批新事件都会自带日期。',
  `- 文件变长时用 move_file（带 offset 和 limit）把旧内容挪进 ${ARCHIVE_DIR}/；完结的文件或文件夹可整份挪过去。前缀清单里 ${ARCHIVE_DIR}/ 只折成一行，grep_files 依然能搜到它。`,
].join('\n');
/** Commits of Coo's own writes. */
export const AUTHOR_COO: GitAuthor = { name: 'coo', email: 'coo@persona.local' };
/** Commits the app makes on its own: the snapshot at start. */
export const AUTHOR_APP: GitAuthor = { name: 'coopanion', email: 'app@persona.local' };
/** What the workspace's `.gitignore` holds besides Cormini's own line: the binaries Coo saves stay out of the history. */
const IGNORED = 'blobs/';
/** Tags made by `snapshot`: the workspace as each version of the app first found it. */
export const SNAPSHOT_TAG = (version: string) => `start-${version}`;

/** Write tools and the receipt each starts with when it succeeded (Cormini's workspaceTools.ts and blobs.ts). */
const WRITES: Record<string, { ok: string; verb: string }> = {
  write_file: { ok: '[written] ', verb: 'wrote' },
  edit_file: { ok: '[edited] ', verb: 'edited' },
  append_file: { ok: '[appended] ', verb: 'appended to' },
  delete_file: { ok: '[deleted] ', verb: 'deleted' },
  move_file: { ok: '[moved] ', verb: 'moved' },
  save_blob: { ok: '[saved] ', verb: 'saved' },
};

/**
 * Takes `path` out of the repository at `dir` and leaves the files: a workspace may have committed `blobs/`
 * before it was ignored. Git variables that would point the call at another repository are dropped, as
 * WorkspaceGit drops them.
 */
function untrack(dir: string, path: string): void {
  const env = Object.fromEntries(Object.entries(process.env)
    .filter(([k]) => !/^GIT_(DIR|WORK_TREE|INDEX_FILE|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|COMMON_DIR|PREFIX)$/i.test(k)));
  execFileSync('git', ['-C', dir, '-c', 'safe.directory=*', 'rm', '-r', '--cached', '--quiet', '--ignore-unmatch', '--', path], { cwd: dir, env, stdio: 'ignore' });
}

/**
 * Puts the partner notes where this Persona reads them. Top-level entries whose names differ from `PARTNER.md` or
 * `partner/` only in letter case (possible on a case-sensitive file system) are merged in: such a file is renamed to
 * PARTNER.md, or appended to it under a line naming it when PARTNER.md exists; such a directory's entries move into
 * partner/. A file named `partner` moves into the directory as `partner/partner`. partner/ exists afterwards.
 * Returns whether anything moved.
 */
export function arrangePartner(dir: string): boolean {
  let moved = false;
  const names = () => readdirSync(dir);
  for (const name of names()) {
    if (name === PARTNER_FILE || name.toLowerCase() !== PARTNER_FILE.toLowerCase() || !statSync(join(dir, name)).isFile()) continue;
    if (names().includes(PARTNER_FILE)) {
      appendFileSync(join(dir, PARTNER_FILE), `

--- merged from ${name} ---
${readTextFile(join(dir, name))}`, 'utf8');
      unlinkSync(join(dir, name));
    } else {
      renameSync(join(dir, name), join(dir, PARTNER_FILE));
    }
    moved = true;
  }
  const target = join(dir, PARTNER_DIR);
  if (names().includes(PARTNER_DIR) && statSync(target).isFile()) {
    const held = join(dir, `${PARTNER_DIR}.moving`);
    renameSync(target, held);
    mkdirSync(target);
    renameSync(held, join(target, PARTNER_DIR));
    moved = true;
  }
  for (const name of names()) {
    if (name === PARTNER_DIR || name.toLowerCase() !== PARTNER_DIR || !statSync(join(dir, name)).isDirectory()) continue;
    if (!names().includes(PARTNER_DIR)) {
      renameSync(join(dir, name), target);
    } else {
      for (const entry of readdirSync(join(dir, name))) {
        const free = existsSync(join(target, entry)) ? `${name}-${entry}` : entry;
        renameSync(join(dir, name, entry), join(target, free));
      }
      rmdirSync(join(dir, name));
    }
    moved = true;
  }
  mkdirSync(target, { recursive: true });
  return moved;
}

const WEEKDAYS = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];

/** `YYYY-MM-DD 周X` and `HH:MM` of an event's `ts`, in the offset it carries: the deployment's local time. */
function wallClock(ts: string): { day: string; time: string } {
  const day = ts.slice(0, 10);
  const [y, m, d] = day.split('-').map(Number);
  return { day: `${day} ${WEEKDAYS[new Date(Date.UTC(y!, m! - 1, d!)).getUTCDay()]}`, time: ts.slice(11, 16) };
}

/**
 * The line that opens a delivered batch: how many external events it holds and when they happened, from the
 * earliest to the latest `ts` (delivery order is not time order), with the date on every batch.
 * Keeps Cormini's `[system] <n> 条新事件,<when>。` shape (ASCII comma + Chinese period) so `handoffNote.ts`
 * strips delivery-count notices during context handoff.
 */
export function deliveryLine(events: readonly EventEnvelope[]): string {
  const times = events.map((e) => e.ts).sort((a, b) => Date.parse(a) - Date.parse(b));
  const first = wallClock(times[0]!);
  const last = wallClock(times[times.length - 1]!);
  const when = first.day !== last.day ? `${first.day} ${first.time} – ${last.day} ${last.time}`
    : first.time === last.time ? `${first.day} ${first.time}` : `${first.day} ${first.time}–${last.time}`;
  return `[system] ${events.length} 条新事件,${when}。`;
}

/** Coo's Persona class on `Base`, Cormini as the staged Cortico has it. */
export function coopanionPersona(Base: typeof Cormini) {
  return class CoopanionPersona extends Base {
    /** Commits wait for the one before: Git's index takes one writer, and a turn often writes several files. */
    private commits: Promise<unknown> = Promise.resolve();
    private alarmOpts: AlarmManagerOptions = {};
    private alarms: AlarmManager | null = null;

    /** Configures timezone and QQ delivery inspection for persisted `schedule_wake` alarms. */
    configureAlarms(opts: AlarmManagerOptions): void {
      this.alarmOpts = opts;
    }

    override attach(core: CoreApi): void {
      super.attach(core);
      this.alarms = new AlarmManager(core, this.alarmOpts);
    }

    protected override mainTailTools(): ToolDef[] {
      const alarmTools: ToolDef[] = this.alarms
        ? this.alarms.tools()
        : ALARM_TOOL_DECLS.map((decl) => ({
            ...decl,
            handler: async () => '[alarm unavailable] 定时器尚未初始化',
          }));
      return [...alarmTools, ...super.mainTailTools()];
    }

    private get git(): WorkspaceGit {
      return this.memory.git;
    }

    /** Whether Git runs here, so the workspace has a history. */
    gitAvailable(): boolean {
      return this.git.available();
    }

    protected override partnerDocFile(): string {
      return join(this.memoryDir, PARTNER_FILE);
    }

    protected override partnerDoc(): string {
      return `${PARTNER_NOTE}

${super.partnerDoc() || `(${PARTNER_FILE} 目前为空。)`}`;
    }

    protected override prefixWorkspaceListing(): string {
      const base = super.prefixWorkspaceListing();
      if (base === 'Your workspace is empty.') return '你的工作区目前为空。';
      return base.replace(/^Files in your workspace:\n/, '工作区现有文件：\n');
    }

    protected override memoryNote(): string {
      return MEMORY_NOTE;
    }

    /**
     * Brings the repository in line with this Persona: `blobs/` ignored and untracked, then whatever is
     * not committed yet committed and tagged `start-<version>` the first time `version` runs; then the partner
     * notes are arranged (`arrangePartner`) and that is committed on its own, so the tag holds the workspace as it
     * was. Run once at start, before Coo writes anything; without Git only the arranging runs. A failure is logged
     * and the app starts without that step.
     */
    snapshot(version: string): void {
      const git = this.git;
      git.ensureRepo();
      const repo = git.status().repo;
      if (repo) this.tagStart(version);
      try {
        if (arrangePartner(this.memoryDir) && repo) git.commitAll('Move partner notes into PARTNER.md and partner/', AUTHOR_APP);
      } catch (err) {
        console.warn('[persona] arranging the partner notes failed', err);
      }
    }

    /** `blobs/` ignored and untracked, then the start commit or tag; a Git failure is logged. */
    private tagStart(version: string): void {
      const git = this.git;
      try {
        const ignore = join(this.memoryDir, '.gitignore');
        const lines = existsSync(ignore) ? readTextFile(ignore).split(/\r?\n/) : [];
        if (!lines.includes(IGNORED)) appendFileSync(ignore, `${lines.length && lines.at(-1) !== '' ? '\n' : ''}${IGNORED}\n`, 'utf8');
        untrack(this.memoryDir, IGNORED);
        const tag = SNAPSHOT_TAG(version);
        if (git.listTags().some((t) => t.name === tag)) git.commitAll('Changes from before this start', AUTHOR_APP);
        else git.tag(tag, `The workspace as version ${version} found it`, AUTHOR_APP);
      } catch (err) {
        // runs at build time, before the Core exists; Cormini's Git warnings fall back to the console the same way
        console.warn('[workspaceGit] snapshot failed', err);
      }
    }

    protected override tools(): ToolDef[] {
      return super.tools().map((t) => (WRITES[t.name] ? this.committed(t, WRITES[t.name]!) : t));
    }

    /** The tool, committing the workspace after each call that succeeded. */
    private committed(base: ToolDef, { ok, verb }: { ok: string; verb: string }): ToolDef {
      return {
        ...base,
        handler: async (args, ctx) => {
          // the repository exists before the first write, so its first commit (checkpoint0) holds the workspace as it was
          this.git.ensureRepo();
          const out = await base.handler(args, ctx);
          if (typeof out === 'string' && out.startsWith(ok)) {
            const message = `Coo ${verb} ${String(args.path ?? args.from ?? '')}`.trim();
            const run = () => this.git.commitAllAsync(message, AUTHOR_COO);
            this.commits = this.commits.then(run, run);
            await this.commits;
          }
          return out;
        },
      };
    }

    protected override openingNotice(reason: SessionOpeningReason): string {
      return reason === 'restarted' ? '[system] 进程重启，session 已续上。' : '[system] session 已开始。';
    }

    protected override worldLifecycleNotice(event: WorldLifecycleEvent): string {
      if (event.kind === 'start-failed') return `[system] 模块「${event.label}」启动失败，本次运行暂不可用：${event.reason}`;
      if (event.kind === 'failed') return `[system] 模块「${event.label}」运行中出错并已停用，本次运行暂不可用：${event.reason}`;
      const what = event.kind === 'visibility'
        ? (event.visible ? '重新对你可见' : '已对你隐藏，它的事件暂不再送到你这里')
        : event.kind === 'mounted' ? '已启用' : event.kind === 'unmounted' ? '已停用' : '已重启';
      return `[system] 模块「${event.label}」${what}。`;
    }

    protected override deliveryNotice(externals: EventEnvelope[]): string {
      return deliveryLine(externals);
    }

    protected override pressureNote(): string {
      return '[system] 很快要进行上下文交接，上面较早的对话记录会被清空，最近的一段会整理成交接笔记带进新会话。'
        + '如果还有前面聊到但没落盘的重要事项，请现在顺手写进工作区文件。';
    }

    override onStallsRecovered({ count, quietMs }: { count: number; quietMs: number }): string | null {
      if (count < 2) return null;
      const span = quietMs >= 60_000 ? `约 ${Math.round(quietMs / 60_000)} 分钟` : `约 ${Math.round(quietMs / 1000)} 秒`;
      return `[system] 刚刚连续卡顿了 ${count} 次，有 ${span} 没能正常发言（不是你的问题），现在已经恢复。`;
    }

    protected override handoffNoteLines(): string[] {
      return [
        '[system] 上下文交接已完成，之前的对话已清空，工作区里的文件都还在。',
        `交接前的对话整理成了交接笔记，随本批一起送达并保存在 ${this.lastHandoffFile ?? 'handoffs/'}：`,
        '笔记按时间分成「最近的一段」和「更早的一段」，只发送非空部分；「最近的一段」紧接当下，「更早的一段」仅作参考。',
        '只有「最近的一段」保留了发言工具的调用参数和回执；对方是否真正看到以回执和后续事件为准。',
        '请直接自然延续当前话题，不需要提及清空、暂停或交接；旧行和折叠片段不是措辞或长度的示范。',
        '不要用空内容调用发言工具。要说话就直接写进工具参数；这轮没啥要说就调用 end_turn。',
      ];
    }

    protected override softCapHint(): string | null {
      return '[system] 这一轮连续操作已经比较多步了，收尾后请调用 end_turn。';
    }

    protected override prefixFolds(): Array<{ prefix: string; line: (n: number) => string }> {
      return [
        { prefix: 'handoffs/', line: (n) => `handoffs/（${n} 份交接笔记；list_files 指定 dir="handoffs" 可列全）` },
        { prefix: 'blobs/', line: (n) => `blobs/（${n} 份二进制文件；list_files 指定 dir="blobs" 可列全，read_file 可看图）` },
        { prefix: `${ARCHIVE_DIR}/`, line: (n) => `${ARCHIVE_DIR}/（${n} 份归档文件；list_files 指定 dir="${ARCHIVE_DIR}" 可列全）` },
      ];
    }
  };
}

export type CoopanionPersona = InstanceType<ReturnType<typeof coopanionPersona>>;
