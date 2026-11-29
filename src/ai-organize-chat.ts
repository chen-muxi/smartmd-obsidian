
import { App, TFolder } from "obsidian";
import { localize } from "./localization";
import { modelSettings, testOrganizeConnection } from "./ai-model";
import { type OrganizeChange, type OrganizeEditResolution, type OrganizeExecutor, type OrganizeRecord,
    type RestoredDirectory, sameOrganizeRecord, validateOrganizePath } from "./ai-organize-executor";
import { OrganizePlanner, type OrganizeProposal } from "./ai-organize-planner";
import type { WindowsOrganizeVault } from "./ai-organize-windows";
import type { SmartMDStore } from "./core";
import type { SmartMDRuntime } from "./runtime";

type Reversal = Awaited<ReturnType<OrganizeExecutor["previewUndo"]>>;
type Proposal = {
    kind: "apply"; planner: OrganizePlanner; actions: OrganizeProposal[];
    changes: OrganizeChange[]; instruction: string; messageId?: string; scope: string; exclusions: string[]; skipped: Set<string>;
};
export type OrganizeIntent = { scope?: string; intent?: "undo" | "history" | "adjust" };
type ReversalPlan = {
    kind: "undo"; record: OrganizeRecord; reversal: Reversal; partial: boolean;
    alternate: Map<string, string>; resolutions: Map<string, OrganizeEditResolution>;
};
type Rewind = { kind: "rewind"; records: OrganizeRecord[]; reviews: Reversal[] };
type Pending = Proposal | ReversalPlan | Rewind | { kind: "scope"; instruction: string; messageId?: string }
    | { kind: "resume" | "delete"; record: OrganizeRecord };
type Thread = { pending?: Pending; recent?: string; page?: number; ready?: boolean };

const apply = /^(?:确认应用(?:整理)?|确认执行|应用(?:整理)?|就按(?:这个|上面(?:的)?|你说的)(?:方案)?(?:做|执行|应用)|可以(?:开始|执行|应用)(?:了)?|apply(?: changes)?|go ahead)$/i;
const undoConfirm = /^(?:确认撤回(?:整理)?|确认一起撤回|撤回吧|confirm undo)$/i;
const organises = /^(?:整理知识库|整理整个知识库|整理文件夹|organize (?:the )?vault)|^(?:(?:帮我)?(?:把|将)).{1,70}(?:里的?|中文件|文件夹|目录).*(?:归到|分类|归档|移动|移到|整理|改名)/i;
const asksUndo = /^(?:(?:请|帮我)?(?:撤回|撤销)(?:(?:刚才|上一次|上次|这次|那次)(?:的)?(?:改动|操作)?|.*整理.*)|undo (?:the )?(?:last|that|this)(?: organization| task| change)?)(?:吧)?$/i;
const normalize = (text: string) => text.trim().replace(/[。！!]+$/, "").trim();
const acknowledge = /^(?:好[的吧]?|行|可以|同意|确认|yes|okay|ok)(?:[，, ]*(?:就)?(?:按(?:这个|上面的|你说的)(?:方案)?(?:做|执行|应用)|开始吧|执行吧))?$/i;
const entireVaultReply = /^(?:整个知识库|全库|整个库|整库|全部知识库|(?:the )?entire vault|(?:the )?whole vault)$/i;
const advisory = /(?:怎么|如何|有什么(?:方法|办法|建议)|会怎么(?:样|做)|what (?:would|are|is)|how (?:would|does|should|can I))/i;
const exclusionClauses = /(?:不要读取|不读取|不要扫描|不扫描|不要读|别读|不读|排除(?:目录)?|\bexclude\b|\bdo not read\b)\s*(?:[「『"]([^」』"]+)[」』"]|([^，。！？；,\n;]+))/giu;
const indirectExclusions = /(?:不要|别|不必|不需要)(?:从|在)\s*[「『"]?([^」』"，。！？；,\n;]+?)[」』"]?(?:目录|文件夹)?(?:里面|里|中)?\s*(?:读取|扫描|处理|整理)(?=$|[，。！？；,\s]|笔记|文档|内容|文件)/gu;
const blockedPaths = (input: string) => [...input.matchAll(indirectExclusions)].map(match => match[1].trim());
const excludesFolder = (input: string, path: string) => blockedPaths(input).some(value => value && (path === value || path.startsWith(value + "/"))) ||
    [...input.matchAll(exclusionClauses)]
    .some(match => [match[1] || match[2]].flatMap(value => match[1] ? [value] : value.split("、"))
        .map(value => value.trim()).some(value => value && (path === value || path.startsWith(value + "/"))));
const explicitApply = /^(?:确认应用(?:整理)?|确认执行|应用(?:整理)?|apply(?: changes)?)$/i;
const explicitUndo = /^(?:确认撤回(?:整理)?|确认一起撤回|confirm undo)$/i;

export class OrganizeChat {
    private threads = new Map<string, Thread>();

    constructor(private app: App, private store: SmartMDStore, private disk: WindowsOrganizeVault,
        private executor: OrganizeExecutor, private runtime: SmartMDRuntime) {}

    forget(session: string): void {
        this.threads.delete(session);
    }

    suspendAcknowledgment(session: string): void {
        const thread = this.threads.get(session);
        if (thread) thread.ready = false;
    }

    hasDraft(session: string): boolean {
        return this.threads.get(session)?.pending?.kind === "apply";
    }

    handles(session: string, input: string): boolean {
        const command = normalize(input);
        const thread = this.threads.get(session);
        const draft = thread?.pending;
        if (thread?.ready && acknowledge.test(command)) return true;
        if (/^(?:测试整理|测试整理模型|test organization|(?:查看|显示)?整理记录|organization history|继续应用(?:剩余改动)?|核对(?:上次)?中断|继续撤回|清理整理记录|保留待核对目录)(?:\s+.*)?$/i.test(command) ||
            asksUndo.test(command) || (organises.test(command) && !advisory.test(command)) ||
            /^(?:确认(?:撤回|应用整理|一起撤回|清理记录)|查看实际改动(?:\s+.*)?)$/.test(command)) return true;
        if (draft?.kind === "scope" && (entireVaultReply.test(command) || this.exactFolder(command) !== undefined)) return true;
        return !!draft && (explicitApply.test(command) || explicitUndo.test(command) ||
            !!thread?.ready && (apply.test(command) || undoConfirm.test(command)) ||
            /^(?:取消(?:本次)?整理|取消预览|取消|下一页|上一页|查看(?:改动|差异)\s*\d+|保留冲突项|一起撤回|确认清理记录|保留待核对目录)$/i.test(command) ||
            /^(?:跳过|保留|恢复第|撤回到|清理整理记录|改放|把第|另存到|用这版恢复)/.test(command) ||
            /(?:先别|不要)(?:移动|改名|改动|动)/.test(command));
    }

    async respond(session: string, input: string, signal: AbortSignal, routed?: OrganizeIntent, messageId?: string): Promise<string> {
        let thread = this.threads.get(session);
        if (!thread) this.threads.set(session, thread = {});
        const pending = thread.pending;
        const requested = normalize(input);
        const wasReady = thread.ready === true;
        const command = wasReady && acknowledge.test(requested) && pending && pending.kind !== "scope" && pending.kind !== "delete"
            ? pending.kind === "undo" || pending.kind === "rewind" ? "确认撤回" : "确认应用" : requested;
        thread.ready = false;
        if (/^(?:测试整理|测试整理模型|test organization)$/i.test(command)) {
            await testOrganizeConnection(modelSettings(this.store));
            return localize("测试通过：模型已返回示例改名和内链。");
        }
        if (/^(?:取消(?:本次)?整理|取消预览|取消)$/i.test(command)) {
            thread.pending = undefined;
            return localize("已取消预览，文件没有变化。");
        }
        const actual = /^查看实际改动(?:\s+(.+))?$/.exec(command);
        if (actual || (routed?.intent === "history" && /改了|动了|实际|actual changes/i.test(command))) {
            const record = await this.record(actual?.[1], thread.recent);
            return record.label + "\n" + this.list(record.completed.map(receipt => receipt.step), 0);
        }
        if (routed?.intent === "history" || /^(?:查看|显示)?整理记录(?:\s+.*)?$|^organization history$/i.test(command)) return this.history();
        if (pending && /^(?:下一页|上一页)$/.test(command)) {
            thread.page = Math.max(0, (thread.page || 0) + (command === "下一页" ? 1 : -1));
            if (pending.kind === "apply") return this.show(pending, thread);
            if (pending.kind === "undo") return this.show(pending, thread);
        }
        const detail = /^(?:查看改动|查看差异)\s*(\d+)$/.exec(command);
        if (detail && (pending?.kind === "apply" || pending?.kind === "undo")) {
            const steps = pending.kind === "apply" ? pending.changes : pending.reversal.steps;
            const step = steps[Number(detail[1]) - 1];
            if (!step) return localize("找不到这一项改动。");
            return step.kind === "edit" ? this.describe(step) + "\n\n" + localize("修改前") + "\n" + step.before +
                "\n\n" + localize("修改后") + "\n" + step.after : this.describe(step);
        }
        const confirmsApply = explicitApply.test(command) || wasReady && apply.test(command);
        const confirmsUndo = explicitUndo.test(command) || wasReady && (undoConfirm.test(command) || apply.test(command));
        if (pending?.kind === "apply" && confirmsApply) return this.apply(thread, pending, signal);
        if ((pending?.kind === "undo" || pending?.kind === "rewind") && confirmsUndo) {
            return pending.kind === "undo" ? this.undo(thread, pending, signal) : this.rewind(thread, pending, signal);
        }
        if (pending?.kind === "resume" && confirmsApply) return this.resume(thread, pending.record, signal);
        if (pending?.kind === "delete" && command === "确认清理记录") {
            await this.runtime.withOrganizeWrite([], () => this.disk.deleteFinishedRecord(pending.record));
            thread.pending = undefined;
            return localize("已清理这条整理记录。");
        }
        if (/^(?:确认应用整理|确认撤回|确认一起撤回|确认清理记录)$/.test(command)) return localize("当前会话没有可确认的预览。");
        if (pending?.kind === "apply" && /^(?:跳过|保留|改放|把第|恢复第)|(?:先别|不要)(?:移动|改名|改动|动)/.test(command)) {
            return this.adjust(thread, pending, command);
        }
        if (pending?.kind === "undo") {
            if (command === "保留冲突项") return this.undoPreview(thread, pending.record, true, pending.alternate, pending.resolutions);
            const location = /^另存到\s+(.+?)\s+=>\s+(.+)$/u.exec(command);
            if (location) return this.undoPreview(thread, pending.record, pending.partial,
                new Map(pending.alternate).set(location[1], location[2]), pending.resolutions);
            const resolution = /^用这版恢复\s+([^\n]+)\n([\s\S]+)$/u.exec(input);
            if (resolution) {
                const conflict = pending.reversal.editConflicts.find(item => item.path === resolution[1]);
                if (!conflict) return localize("没有找到这篇有冲突的笔记。");
                return this.undoPreview(thread, pending.record, pending.partial, pending.alternate,
                    new Map(pending.resolutions).set(conflict.path, { current: conflict.current, result: resolution[2] }));
            }
            if (command === "一起撤回") {
                const later = await this.related(pending.record);
                const records = [...later.reverse(), pending.record];
                const reviews = await this.executor.previewUndoTogether(records);
                if (reviews.length !== records.length || reviews.some(item => item.conflicts.length)) {
                    return localize("相关整理中有冲突，请逐项查看撤回预览。");
                }
                thread.pending = { kind: "rewind", records, reviews };
                thread.ready = true;
                return records.map((item, index) => item.label + "\n" + reviews[index].steps.map(step => this.describe(step)).join("\n")).join("\n\n")
                    + "\n\n" + localize("回复「确认一起撤回」后才会写入。");
            }
        }
        if (routed?.intent === "undo" || asksUndo.test(command) || /^撤回到\s+/.test(command) || command === "继续撤回") {
            const query = command.startsWith("撤回到 ") ? command.slice(4).trim() : command.startsWith("继续撤回") ? "" :
                /^撤回\s+(.+)$/.exec(command)?.[1] || "";
            const record = await this.record(query, thread.recent, true);
            if (record.messageId) return localize("点你发出的消息，再点撤销按钮。");
            return this.undoPreview(thread, record);
        }
        if (/^(?:继续应用(?:剩余改动)?|核对(?:上次)?中断|保留待核对目录)/.test(command)) {
            const record = (await this.disk.list()).find(item => item.state === "applying" || item.state === "undoing");
            if (!record) return localize("没有中断的整理。");
            if (command.startsWith("核对") || command.startsWith("保留待核对目录")) {
                await this.runtime.withOrganizeWrite([], () => command.startsWith("核对")
                    ? this.executor.settleInterrupted(record) : this.executor.keepUnverifiedFolder(record));
                return localize("已核对整理记录。可以回复「查看整理记录」了解结果。");
            }
            if (record.state === "undoing") return this.undoPreview(thread, record);
            if (record.pending || record.requiresReferenceReview) return localize("这次整理需要先核对。可以回复「核对上次中断」或「撤回上次整理」。");
            thread.pending = { kind: "resume", record };
            thread.ready = true;
            return this.list(record.changes.slice(record.completed.length), 0) + "\n\n" + localize("回复「确认应用」后继续。");
        }
        if (/^清理整理记录\s+/.test(command)) {
            const record = await this.record(command.replace(/^清理整理记录\s+/, ""));
            thread.pending = { kind: "delete", record };
            return record.label + "\n" + localize("清理后将无法再撤回这条整理。回复「确认清理记录」才会清理。");
        }
        if (advisory.test(command) && routed?.intent !== "adjust") {
            return localize("可以先告诉我想怎么分类、移动或建链接，以及允许处理的目录。我会先预览。");
        }
        const continuing = routed?.intent === "adjust" && pending?.kind === "apply";
        const instruction = continuing && pending?.kind === "apply" ? pending.instruction + "\n" + input
            : pending?.kind === "scope" && !routed && (entireVaultReply.test(command) || this.exactFolder(command) !== undefined)
                ? pending.instruction + "\n" + localize("整理范围：{0}", input) : input;
        const scopeReply = pending?.kind === "scope" && !routed;
        const scope = scopeReply ? entireVaultReply.test(command) ? "" : this.exactFolder(command) : undefined;
        const origin = scope !== undefined && pending?.kind === "scope" ? pending.messageId : messageId;
        if (scope === undefined) {
            const suggested = this.sourceFolder(input, routed?.scope) ??
                (continuing && pending?.kind === "apply" && pending.scope && !excludesFolder(input, pending.scope) ? pending.scope : undefined);
            thread.pending = { kind: "scope", instruction, messageId: origin };
            const disclosure = localize("SmartMD 会把选定范围内的笔记片段及相关文件名发给你配置的模型。");
            return suggested
                ? localize("请回复要整理的文件夹路径，比如「{0}」。", suggested) + " " + disclosure
                : localize("你想整理哪个文件夹？回复文件夹路径即可。要整理整个知识库，请回复「整个知识库」。") + " " + disclosure;
        }
        const exclusions = this.readExclusions(instruction);
        const planner = new OrganizePlanner(this.app, this.store, this.disk);
        thread.pending = undefined;
        const actions = await planner.propose(scope, exclusions, instruction, signal, () => {},
            /(?:图片|附件|PDF|images?|attachments?)/i.test(instruction));
        if (signal.aborted) return localize("已取消预览，文件没有变化。");
        const changes = await planner.compile(actions, exclusions);
        if (signal.aborted) return localize("已取消预览，文件没有变化。");
        const proposal: Proposal = { kind: "apply", planner, actions, changes, instruction, messageId: origin, scope, exclusions, skipped: new Set() };
        thread.pending = proposal;
        thread.page = 0;
        return this.show(proposal, thread);
    }

    private exactFolder(input: string): string | undefined {
        const path = input.replace(/^[「『"]|[」』"]$/g, "");
        const folder = this.app.vault.getAbstractFileByPath(path);
        return folder instanceof TFolder && folder.path !== "/" &&
            !folder.path.split("/").some(part => part.startsWith(".")) ? folder.path : undefined;
    }

    private sourceFolder(input: string, supplied?: string): string | undefined {
        const folders = this.app.vault.getAllLoadedFiles().filter((item): item is TFolder =>
            item instanceof TFolder && item.path !== "/" && !item.path.split("/").some(part => part.startsWith(".")));
        const source = folders.filter(folder => !excludesFolder(input, folder.path) && (input.includes(folder.path + "里") || input.includes("从" + folder.path) ||
            (supplied === folder.path || supplied === folder.name) && input.includes(supplied)));
        if (source.length === 1) return source[0].path;
        const explicit = folders.filter(folder => !excludesFolder(input, folder.path) && (input === folder.path || input === folder.name ||
            new RegExp("^(?:整理|归档|分类)\\s*(?:文件夹)?\\s*[「『\\\"]?" +
                folder.path.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "(?:[」』\\\"]|里|中的|[，。！？；,.!?;]|$)").test(input)));
        return explicit.length === 1 ? explicit[0].path : undefined;
    }

    private readExclusions(input: string): string[] {
        const known = new Set(this.app.vault.getAllLoadedFiles().filter(item => item instanceof TFolder).map(item => item.path));
        const results = new Set<string>();
        for (const path of blockedPaths(input)) {
            if (!known.has(path)) throw new Error(localize("请用引号标明要排除的目录路径。"));
            results.add(path);
        }
        for (const match of input.matchAll(exclusionClauses)) {
            const expression = (match[1] || match[2]).trim();
            if (/^(?:整个知识库|全库|整个库|整库|全部知识库|the entire vault|the whole vault)(?:$|\s|[的、])/i.test(expression)) continue;
            const paths = match[1] ? [expression] : expression.split("、").map(path => path.trim());
            for (const path of paths) {
                if (!match[1] && !known.has(path)) throw new Error(localize("请用引号标明要排除的目录路径。"));
                validateOrganizePath(path);
                results.add(path);
            }
        }
        return [...results];
    }

    private async adjust(thread: Thread, proposal: Proposal, command: string): Promise<string> {
        const match = /^(?:跳过|保留|把|恢复)\s*(?:建议|第)?\s*(\d+)(?:项)?(?:\s*(?:移到|放到|改放)\s*(.+))?$/.exec(command);
        const candidates = match ? [proposal.actions[Number(match[1]) - 1]].filter(Boolean) :
            proposal.actions.filter(action => action.kind === "move" && command.includes(action.file.basename));
        const selected = candidates.length === 1 ? candidates[0] : undefined;
        if (!selected) return localize("请用预览里的编号指定改动。");
        let actions = proposal.actions;
        const skipped = new Set(proposal.skipped);
        if (match?.[2]) {
            if (selected.group || (selected.kind !== "move" && selected.kind !== "undecided")) return localize("这项不能单独改目录。");
            const folder = match[2].replace(/^[「『"]|[」』"]$/g, "");
            validateOrganizePath(folder);
            actions = actions.map(action => action === selected ? { ...action, kind: "move", to: folder + "/" + action.file.name } : action);
            skipped.delete(selected.id);
        } else if (/^(?:保留|恢复)/.test(command)) {
            skipped.delete(selected.id);
        } else skipped.add(selected.id);
        const changes = await proposal.planner.compile(actions.filter(action => !skipped.has(action.id)), proposal.exclusions);
        const next: Proposal = { ...proposal, actions, changes, skipped };
        thread.pending = next;
        thread.page = 0;
        return this.show(next, thread);
    }

    private describe(step: OrganizeChange | Reversal["steps"][number]): string {
        if (step.kind === "move") return step.from + " → " + step.to;
        if (step.kind === "edit") return localize("查看改动：{0}", step.path);
        return localize(step.kind === "folder" || step.kind === "mkdir" ? "新建目录：{0}" : "目录为空时移除：{0}", step.path);
    }

    private list(changes: readonly (OrganizeChange | Reversal["steps"][number])[], page: number): string {
        const size = 25;
        const index = Math.min(page, Math.max(0, Math.ceil(changes.length / size) - 1));
        const lines = changes.slice(index * size, (index + 1) * size).map((step, offset) => (index * size + offset + 1) + ". " + this.describe(step));
        if (changes.length > size) lines.push(localize("共 {0} 项，可以回复「下一页」或「上一页」。", changes.length));
        return lines.join("\n");
    }

    private show(draft: Proposal | ReversalPlan, thread: Thread): string {
        if (draft.kind === "apply") {
            const undecided = draft.actions.flatMap((action, index) => action.kind === "undecided"
                ? [(index + 1) + ". " + localize("待定：{0}", action.file.path) + " · " + action.reason] : []);
            const rows = [localize("整理范围：{0}", draft.scope || localize("整个知识库"))];
            const proposals = draft.actions.slice(0, 25).flatMap((action, index) => action.kind === "undecided" ? [] :
                [(index + 1) + ". " + action.file.path + (action.to ? " → " + action.to : action.target ? " → " + action.target.path : "") +
                    (draft.skipped.has(action.id) ? " · " + localize("已跳过") : "")]);
            if (proposals.length) rows.push(localize("建议（可说「跳过建议 2」）") + "\n" + proposals.join("\n"));
            thread.ready = draft.changes.length > 0;
            if (draft.changes.length) rows.push(this.list(draft.changes, thread.page || 0),
                localize("可以回复「查看改动 1」看差异，或回复「确认应用」执行。"));
            if (undecided.length) rows.push(undecided.join("\n"), localize("可回复「把第 1 项移到 项目/分类」，编号以待定列表为准。"));
            if (!draft.changes.length && !undecided.length) rows.push(localize("没有可应用的整理建议。"));
            return rows.join("\n\n");
        }
        const rows = [draft.record.label, this.list(draft.reversal.steps, thread.page || 0)];
        thread.ready = !draft.reversal.conflicts.length || (draft.partial && draft.reversal.steps.length > 0);
        if (draft.reversal.conflicts.length) {
            rows.push(localize("这些路径需要处理：{0}", draft.reversal.conflicts.join("、")));
            if (!draft.partial) rows.push(localize("可回复「保留冲突项」查看能独立撤回的改动。"));
            if (draft.reversal.alternateMoves?.length) rows.push(localize("可回复「另存到 当前路径 => 新路径」预览新的恢复位置。"));
            if (draft.reversal.editConflicts.length) rows.push(localize("可回复「用这版恢复 文件路径」，换行后写要保留的正文。"));
        }
        if (draft.reversal.steps.length || draft.record.state === "undoing") rows.push(localize("回复「确认撤回」后才会写入。"));
        return rows.filter(Boolean).join("\n\n");
    }

    private async apply(thread: Thread, draft: Proposal, signal: AbortSignal): Promise<string> {
        if (!draft.changes.length) return localize("没有可应用的整理建议。");
        const record = await this.runtime.withOrganizeWrite(draft.changes, async () => {
            const fresh = await draft.planner.compile(draft.actions.filter(action => !draft.skipped.has(action.id)), draft.exclusions);
            if (JSON.stringify(fresh) !== JSON.stringify(draft.changes)) {
                draft.changes = fresh;
                throw new Error(localize("整理预览已变化，请重新核对。") + "\n" + this.show(draft, thread));
            }
            return this.executor.apply(draft.instruction, fresh, signal, undefined, draft.messageId);
        });
        thread.pending = undefined;
        thread.recent = record.id;
        return record.state === "applied" ? localize("已应用 {0} 项改动。", record.completed.length) + " " +
            localize("点你发出的消息，再点撤销按钮。") : localize("整理已暂停，可在历史中撤回已执行的改动。");
    }

    private async history(): Promise<string> {
        const records = await this.disk.list();
        if (!records.length) return localize("还没有整理记录。");
        return records.slice(0, 20).map((item, index) => (index + 1) + ". " + item.label + " · " +
            new Date(item.createdAt).toLocaleString() + (item.state === "undone" ? " · " + localize("已撤回") : "")).join("\n") +
            "\n\n" + localize("可以回复「撤回到 2」选择记录。");
    }

    private async record(query = "", recent?: string, available = false): Promise<OrganizeRecord> {
        const history = await this.disk.list();
        const number = /^\d+$/.test(query) ? Number(query) : 0;
        const record = number ? history[number - 1] : query ? history.find(item => item.label.includes(query)) :
            history.find(item => item.id === recent && item.state !== "undone") ||
            history.find(item => !available || item.state !== "undone");
        if (!record) throw new Error(localize("找不到这次整理。"));
        return record;
    }

    private async related(record: OrganizeRecord): Promise<OrganizeRecord[]> {
        const paths = (item: OrganizeRecord) => (item.state === "partiallyUndone" ? item.keptEdits || [] :
            item.completed.flatMap(({ step }) => step.kind === "move" ? [step.from, step.to] : [step.path])).map(path => path.toLowerCase());
        const affected = paths(record);
        return (await this.disk.list()).filter(item => item.createdAt > record.createdAt && item.state !== "undone")
            .reverse().filter(item => {
                const current = paths(item);
                if (!current.some(path => affected.some(other => path === other || path.startsWith(other + "/") || other.startsWith(path + "/")))) return false;
                affected.push(...current);
                return true;
            });
    }

    private async undoPreview(thread: Thread, record: OrganizeRecord, partial = false,
        alternate = new Map<string, string>(), resolutions = new Map<string, OrganizeEditResolution>()): Promise<string> {
        const planner = new OrganizePlanner(this.app, this.store, this.disk);
        const reversal = record.state === "undoing" ? await this.executor.previewResumeUndo(record, resolutions) :
            await this.executor.previewUndo(record, resolutions, partial, [], alternate);
        const links = await planner.checkUndoReferences(reversal);
        if (record.state === "undoing") links.push(...await planner.checkCompletedUndoReferences(record, reversal.steps));
        if (links.length) {
            reversal.steps = [];
            reversal.conflicts = [...new Set([...reversal.conflicts, ...links])];
        }
        const draft: ReversalPlan = { kind: "undo", record, reversal, partial, alternate, resolutions };
        thread.pending = draft;
        thread.page = 0;
        const later = await this.related(record);
        return (later.length ? localize("这些后来的整理也用到相同文件：{0}。可回复「一起撤回」。", later.map(item => item.label).join("、")) + "\n\n" : "") +
            this.show(draft, thread);
    }

    async messageUndoRecord(messageId: string): Promise<OrganizeRecord | undefined> {
        return (await this.disk.list()).find(record => record.messageId === messageId &&
            (record.expiresAt ?? Infinity) > Date.now() && record.completed.length > 0 &&
            (record.state === "applied" || record.state === "partiallyUndone" ||
                (record.state === "applying" || record.state === "undoing") && !record.pending && !record.requiresReferenceReview));
    }

    async previewMessageUndo(messageId: string): Promise<{ draft: ReversalPlan; lines: string[] } | undefined> {
        const record = await this.messageUndoRecord(messageId);
        if (!record) return;
        const thread: Thread = {};
        await this.undoPreview(thread, record);
        const draft = thread.pending as ReversalPlan;
        if (draft.reversal.conflicts.length) {
            const paths = draft.reversal.conflicts.join("、");
            throw new Error(localize("这些文件后来又有改动，已保留当前内容：{0}", paths));
        }
        return { draft, lines: [record.label, ...draft.reversal.steps.map(step => this.describe(step))] };
    }

    async undoMessage(plan: { draft: ReversalPlan }): Promise<string> {
        const { draft } = plan;
        const current = await this.messageUndoRecord(draft.record.messageId!);
        if (!sameOrganizeRecord(current, draft.record)) throw new Error(localize("整理记录已变化，请重新预览。"));
        return this.undo({}, draft, new AbortController().signal, true);
    }

    private async undo(thread: Thread, draft: ReversalPlan, signal: AbortSignal, specificMessage = false): Promise<string> {
        const { record, reversal, partial, alternate, resolutions } = draft;
        if (!specificMessage && (await this.related(record)).some(item => item.state !== "partiallyUndone")) {
            return localize("请先撤回相关的后续整理，或回复「一起撤回」。");
        }
        if (reversal.conflicts.length && (!partial || !reversal.steps.length)) return this.show(draft, thread);
        const planner = new OrganizePlanner(this.app, this.store, this.disk);
        const touched = reversal.steps.flatMap((step): OrganizeChange[] => step.kind === "move" ? [{ ...step, before: step.text }] : []);
        await this.runtime.withOrganizeWrite([...record.changes, ...touched], async () => {
            if ((await planner.checkUndoReferences(reversal)).length) throw new Error(localize("链接发生变化，请重新预览撤回。"));
            if (record.state === "undoing") await this.executor.resumeUndo(record, reversal, signal, partial, resolutions, async () => {
                const current = await this.executor.previewResumeUndo(record, resolutions);
                if ((await planner.checkCompletedUndoReferences(record, current.steps)).length) throw new Error(localize("链接发生变化，请重新预览撤回。"));
            });
            else await this.executor.undo(record, reversal, signal, partial, resolutions, [], alternate);
        });
        thread.pending = undefined;
        return localize(record.state === "undone" ? "已撤回这次整理。" :
            record.state === "partiallyUndone" ? "已撤回部分改动" : "撤回已暂停。");
    }

    private async resume(thread: Thread, record: OrganizeRecord, signal: AbortSignal): Promise<string> {
        const planner = new OrganizePlanner(this.app, this.store, this.disk);
        await this.runtime.withOrganizeWrite(record.changes, () => this.executor.resumeApply(record, signal, async changes => {
            const changed = await planner.checkResumeReferences(changes, record.changes.slice(0, record.completed.length));
            if (changed.length) throw new Error(localize("这些笔记的链接已变化，继续整理前请先处理。") + " " + changed.join(", "));
        }));
        thread.pending = undefined;
        return record.state === "applied" ? localize("已应用 {0} 项改动。", record.completed.length) : localize("整理已暂停，可在历史中撤回已执行的改动。");
    }

    private async rewind(thread: Thread, draft: Rewind, signal: AbortSignal): Promise<string> {
        const { records, reviews } = draft;
        const planner = new OrganizePlanner(this.app, this.store, this.disk);
        await this.runtime.withOrganizeWrite(records.flatMap(record => record.changes), async () => {
            const history = await this.disk.list();
            const related = [...(await this.related(records[records.length - 1])).reverse(), records[records.length - 1]];
            if (JSON.stringify(related.map(record => record.id)) !== JSON.stringify(records.map(record => record.id)) ||
                records.some(record => !sameOrganizeRecord(history.find(item => item.id === record.id), record)) ||
                JSON.stringify(await this.executor.previewUndoTogether(records)) !== JSON.stringify(reviews)) {
                throw new Error(localize("撤回范围有变化，请重新预览。"));
            }
            const restored: RestoredDirectory[] = [];
            for (const [index, record] of records.entries()) {
                if (signal.aborted) break;
                const review = { ...reviews[index], steps: reviews[index].steps.map(step => {
                    if (step.kind !== "rmdir") return step;
                    const identity = restored.find(item => item.path === step.path && item.previous === step.identity)?.current;
                    return identity ? { ...step, identity } : step;
                }) };
                if ((await planner.checkUndoReferences(review)).length) throw new Error(localize("链接发生变化，请重新预览撤回。"));
                await this.executor.undo(record, review, signal, false, undefined, restored);
                for (const alias of record.restoredDirectories || []) {
                    for (const prior of restored) if (prior.path === alias.path && prior.current === alias.previous) prior.current = alias.current;
                    restored.push({ ...alias });
                }
            }
        });
        thread.pending = undefined;
        return localize(signal.aborted ? "撤回已暂停。" : records.some(record => record.state === "partiallyUndone")
            ? "已撤回部分改动" : "已撤回所选整理。");
    }
}
