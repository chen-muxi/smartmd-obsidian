import { hasPathControl } from "./filter-matcher";
import { undoLifetime } from "./ai-message-undo";

export const organizeAttachmentExtensions = new Set(["png", "jpg", "jpeg", "webp", "gif", "svg", "pdf"]);

export type OrganizeChange =
    | { kind: "folder"; path: string }
    | { kind: "removeFolder"; path: string }
    | { kind: "move"; from: string; to: string; before: string }
    | { kind: "edit"; path: string; before: string; after: string; moveDependencies?: string[] };

export type VaultEntry = { kind: "folder"; identity: string; empty: boolean }
    | { kind: "file"; identity: string; text: string };

export interface OrganizeVault {
    inspect(path: string): Promise<VaultEntry | null>;
    mkdir(path: string): Promise<void>;
    removeEmpty(path: string, identity: string): Promise<void>;
    move(from: string, to: string, identity: string, content: string): Promise<void>;
    edit(path: string, identity: string, before: string, after: string): Promise<void>;
}

type Step =
    | { kind: "mkdir"; path: string }
    | { kind: "rmdir"; path: string; identity: string }
    | { kind: "move"; from: string; to: string; identity: string; text: string }
    | { kind: "edit"; path: string; identity: string; before: string; after: string };

type AppliedStep = { step: Step; resultIdentity?: string };
export type OrganizeEditResolution = { current: string; result: string };
type EditConflict = { path: string; before: string; after: string; current: string };
type UndoPreview = { steps: Step[]; conflicts: string[]; editConflicts: EditConflict[]; unownedDirectories?: string[];
    keptReceipts?: number[]; alternateMoves?: { path: string; original: string }[] };
export type RestoredDirectory = { path: string; previous: string; current: string };

export type OrganizeRecord = {
    version: 1;
    id: string;
    label: string;
    createdAt: number;
    messageId?: string;
    expiresAt?: number;
    state: "applying" | "applied" | "undoing" | "undone" | "partiallyUndone";
    changes: OrganizeChange[];
    completed: AppliedStep[];
    pending?: Step;
    undoTargets?: Step[];
    keptDirectories?: string[];
    keptEdits?: string[];
    restoredDirectories?: RestoredDirectory[];
    remainingUndo?: number[];
    requiresReferenceReview?: boolean;
    undone: number;
};

export interface OrganizeHistory {
    list(): Promise<OrganizeRecord[]>;
    save(record: OrganizeRecord): Promise<void>;
}

export function sameOrganizeRecord(left: OrganizeRecord | undefined, right: OrganizeRecord): boolean {
    const values = (item: OrganizeRecord) => [item.version, item.id, item.label, item.createdAt, item.messageId, item.expiresAt, item.state, item.changes,
        item.completed, item.pending, item.undoTargets, item.undone, item.keptDirectories, item.keptEdits, item.restoredDirectories,
        item.remainingUndo, item.requiresReferenceReview];
    return !!left && JSON.stringify(values(left)) === JSON.stringify(values(right));
}

function entryPath(step: Step): string {
    return step.kind === "move" ? step.from : step.path;
}

function outputPath(step: Step): string {
    return step.kind === "move" ? step.to : step.path;
}

function pathKey(path: string): string {
    return path.normalize("NFC").toLowerCase();
}

function overlaps(left: string, right: string): boolean {
    const a = left.normalize("NFC").toLowerCase();
    const b = right.normalize("NFC").toLowerCase();
    return a === b || a.startsWith(b + "/") || b.startsWith(a + "/");
}

export function fileIdentityKey(identity: string): string {
    // NTFS can copy the previous name's creation time to the renamed file.
    return identity.replace(/^(\d+:\d+):-?\d+$/, "$1");
}

export function matchesOrganizeFile(entry: VaultEntry | null, identity: string | undefined, contents?: string): entry is Extract<VaultEntry, { kind: "file" }> {
    return entry?.kind === "file" && identity !== undefined && fileIdentityKey(entry.identity) === fileIdentityKey(identity) &&
        (contents === undefined || entry.text === contents);
}

export function validateOrganizePath(path: string): void {
    if (typeof path !== "string" || path.length > 240 || path !== path.normalize("NFC") ||
        path.split("/").some(part => !part || part.startsWith(".") || hasPathControl(part) || /[\\<>:"|?*]|[. ]$/.test(part)
            || /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(part))) {
        throw new Error("无法安全使用路径：" + path);
    }
}

/** Undo a change surrounded by text which still identifies a unique location in the current note. */
export function reverseOrganizeEdit(before: string, after: string, current: string): string | null {
    if (current === after) return before;
    if (before === after) return current;
    let start = 0;
    while (start < before.length && start < after.length && before[start] === after[start]) start++;
    let oldEnd = before.length;
    let newEnd = after.length;
    while (oldEnd > start && newEnd > start && before[oldEnd - 1] === after[newEnd - 1]) {
        oldEnd--;
        newEnd--;
    }
    const changed = after.slice(start, newEnd);
    const left = after.slice(Math.max(0, start - 40), start).split("\n").at(-1) || "";
    const right = after.slice(newEnd, newEnd + 40).split("\n")[0];
    if (!left && !right) return null;
    const context = left + changed + right;
    if (after.indexOf(context) !== after.lastIndexOf(context)) return null;
    const position = current.indexOf(context);
    if (position < 0 || position !== current.lastIndexOf(context)) return null;
    const replaceAt = position + left.length;
    return current.slice(0, replaceAt) + before.slice(start, oldEnd) + current.slice(replaceAt + changed.length);
}

export class OrganizeExecutor {
    private busy = false;

    constructor(private vault: OrganizeVault, private history: OrganizeHistory,
        private beforeMove: (record: OrganizeRecord, mode: "apply" | "undo") => void | Promise<void> = () => {}) {}

    private async locked<T>(operation: () => Promise<T>): Promise<T> {
        if (this.busy) throw new Error("另一项整理或撤回仍在执行。");
        this.busy = true;
        try {
            return await operation();
        } finally {
            this.busy = false;
        }
    }

    apply(label: string, changes: OrganizeChange[], signal?: AbortSignal,
        onProgress?: (done: number, total: number) => void, messageId?: string): Promise<OrganizeRecord> {
        return this.locked(async () => {
            if (!changes.length) throw new Error("没有要应用的改动。");
            const entries = await this.history.list();
            if (entries.some(record => record.state === "applying" || record.state === "undoing")) {
                throw new Error("请先处理上次中断的整理。");
            }
            const record: OrganizeRecord = {
                version: 1, id: crypto.randomUUID(), label, createdAt: Date.now(), messageId,
                expiresAt: messageId ? Date.now() + undoLifetime : undefined,
                state: "applying", changes, completed: [], undone: 0,
            };
            await this.planApply(record);
            await this.history.save(record);
            for (const change of changes) {
                if (signal?.aborted) break;
                await this.dispatch(record, await this.prepare(change), "apply");
                onProgress?.(record.completed.length, changes.length);
            }
            if (!record.completed.length || record.completed.length === changes.length) this.finishApply(record);
            await this.history.save(record);
            return record;
        });
    }

    private finishApply(record: OrganizeRecord): void {
        record.state = "applied";
        if (record.messageId) record.expiresAt = Date.now() + undoLifetime;
    }

    private async planApply(record: OrganizeRecord): Promise<void> {
        const staged = new Map<string, VaultEntry | null>();
        const entry = async (path: string) => staged.has(pathKey(path)) ? staged.get(pathKey(path))! : await this.vault.inspect(path);
        const requireParent = async (path: string) => {
            const parent = path.slice(0, path.lastIndexOf("/") + 1).replace(/\/$/, "");
            if (parent && (await entry(parent))?.kind !== "folder") throw new Error("上级目录不存在：" + parent);
        };
        for (const change of record.changes) {
            if (change.kind === "removeFolder") {
                validateOrganizePath(change.path);
                if ((await entry(change.path))?.kind !== "folder") throw new Error("目录已变化：" + change.path);
                staged.set(pathKey(change.path), null);
                continue;
            }
            if (change.kind === "folder") {
                validateOrganizePath(change.path);
                await requireParent(change.path);
                if (await entry(change.path)) throw new Error("目录已存在：" + change.path);
                staged.set(pathKey(change.path), { kind: "folder", identity: "", empty: true });
                continue;
            }
            const path = change.kind === "move" ? change.from : change.path;
            validateOrganizePath(path);
            const current = await entry(path);
            if (current?.kind !== "file" || current.text !== change.before) throw new Error("文件已变化：" + path);
            if (change.kind === "move") {
                validateOrganizePath(change.to);
                await requireParent(change.to);
                if (await entry(change.to)) throw new Error("目标已存在：" + change.to);
                staged.set(pathKey(change.from), null);
                staged.set(pathKey(change.to), current);
            } else {
                staged.set(pathKey(path), { ...current, text: change.after });
            }
        }
    }

    private async prepare(change: OrganizeChange): Promise<Step> {
        if (change.kind === "folder") return { kind: "mkdir", path: change.path };
        if (change.kind === "removeFolder") {
            const folder = await this.vault.inspect(change.path);
            if (folder?.kind !== "folder" || !folder.empty) throw new Error("目录不为空：" + change.path);
            return { kind: "rmdir", path: change.path, identity: folder.identity };
        }
        const path = change.kind === "move" ? change.from : change.path;
        const current = await this.vault.inspect(path);
        if (current?.kind !== "file" || current.text !== change.before) throw new Error("文件已变化：" + path);
        return change.kind === "edit" ? { ...change, identity: current.identity }
            : { kind: "move", from: change.from, to: change.to, identity: current.identity, text: current.text };
    }

    private async dispatch(record: OrganizeRecord, step: Step, mode: "apply" | "undo"): Promise<void> {
        if (step.kind === "move") await this.beforeMove(record, mode);
        const current = await this.vault.inspect(entryPath(step));
        if (!await this.isBefore(step, current)) throw new Error("文件或目录已变化：" + entryPath(step));
        record.pending = step;
        if (step.kind === "move") record.requiresReferenceReview = true;
        await this.history.save(record);
        if (step.kind === "mkdir") await this.vault.mkdir(step.path);
        else if (step.kind === "rmdir") await this.vault.removeEmpty(step.path, step.identity);
        else if (step.kind === "move") {
            await this.beforeMove(record, mode);
            await this.vault.move(step.from, step.to, step.identity, step.text);
        }
        else await this.vault.edit(step.path, step.identity, step.before, step.after);
        const after = await this.observeAfter(step, true);
        this.complete(record, mode, step, after?.identity);
        await this.history.save(record);
        if (step.kind === "move") {
            await this.beforeMove(record, mode);
            record.requiresReferenceReview = false;
            await this.history.save(record);
        }
    }

    private async isBefore(step: Step, current: VaultEntry | null): Promise<boolean> {
        if (step.kind === "mkdir") return !current;
        if (step.kind === "rmdir") return current?.kind === "folder" && current.identity === step.identity && current.empty;
        if (step.kind === "edit") return matchesOrganizeFile(current, step.identity, step.before);
        return matchesOrganizeFile(current, step.identity, step.text) && !await this.vault.inspect(step.to);
    }

    private async observeAfter(step: Step, dispatched: boolean): Promise<VaultEntry | null> {
        const result = await this.vault.inspect(outputPath(step));
        if (step.kind === "mkdir" && dispatched && result?.kind === "folder" && result.empty) return result;
        if (step.kind === "rmdir" && !result) return result;
        if (step.kind === "move" && matchesOrganizeFile(result, step.identity, step.text) && !await this.vault.inspect(step.from)) return result;
        if (step.kind === "edit" && result?.kind === "file" && result.text === step.after &&
            (dispatched || matchesOrganizeFile(result, step.identity))) return result;
        throw new Error("无法确认上次操作结果：" + outputPath(step));
    }

    private complete(record: OrganizeRecord, mode: "apply" | "undo", step: Step, identity?: string): void {
        if (mode === "apply") record.completed.push({ step, resultIdentity: identity });
        else {
            record.undone++;
            if (step.kind === "mkdir" && identity) {
                const removed = record.completed.find(receipt => receipt.step.kind === "rmdir" && receipt.step.path === step.path)?.step;
                if (removed?.kind === "rmdir") {
                    (record.restoredDirectories ??= []).push({ path: step.path, previous: removed.identity, current: identity });
                }
            }
        }
        delete record.pending;
    }

    settleInterrupted(record: OrganizeRecord): Promise<void> {
        return this.locked(async () => {
            if (record.state !== "applying" && record.state !== "undoing") return;
            const pending = record.pending;
            if (pending) {
                if (await this.isBefore(pending, await this.vault.inspect(entryPath(pending)))) {
                    delete record.pending;
                    if (pending.kind === "move") record.requiresReferenceReview = false;
                }
                else {
                    const after = await this.observeAfter(pending, false);
                    this.complete(record, record.state === "applying" ? "apply" : "undo", pending, after?.identity);
                    if (pending.kind === "move") record.requiresReferenceReview = true;
                }
            }
            if (record.state === "applying" && !record.requiresReferenceReview &&
                (!record.completed.length || record.completed.length === record.changes.length)) {
                this.finishApply(record);
            } else if (record.state === "undoing" && !record.requiresReferenceReview && record.undone === record.undoTargets?.length) {
                record.state = this.undoState(record);
            }
            await this.history.save(record);
        });
    }

    resumeApply(record: OrganizeRecord, signal?: AbortSignal,
        validateRemaining?: (changes: readonly OrganizeChange[]) => Promise<void>): Promise<void> {
        return this.locked(async () => {
            const saved = (await this.history.list()).find(item => item.id === record.id);
            if (!sameOrganizeRecord(saved, record) || record.state !== "applying" || record.pending || record.requiresReferenceReview) {
                throw new Error("整理记录已变化，请重新预览。");
            }
            const remaining = record.changes.slice(record.completed.length);
            if (!validateRemaining && remaining.some(change => change.kind !== "edit")) throw new Error("请重新预览剩余改动。");
            await this.planApply({ ...record, changes: remaining });
            await validateRemaining?.(remaining);
            for (const change of remaining) {
                if (signal?.aborted) return;
                await this.dispatch(record, await this.prepare(change), "apply");
            }
            this.finishApply(record);
            await this.history.save(record);
        });
    }

    keepUnverifiedFolder(record: OrganizeRecord): Promise<void> {
        return this.locked(async () => {
            const pending = record.pending;
            if (pending?.kind !== "mkdir" || (await this.vault.inspect(pending.path))?.kind !== "folder") {
                throw new Error("无法确认上次创建目录的状态。");
            }
            // Preserve the existing directory when its prior creation receipt is unavailable.
            // A completed prefix can still be undone without claiming this directory.
            delete record.pending;
            (record.keptDirectories ??= []).push(pending.path);
            if (record.state === "applying" && !record.completed.length) this.finishApply(record);
            else if (record.state === "undoing") record.undone++;
            await this.history.save(record);
        });
    }

    async previewUndo(record: OrganizeRecord, resolutions: ReadonlyMap<string, OrganizeEditResolution> = new Map(),
        keepConflicts = false, restored: readonly RestoredDirectory[] = [], alternatePaths: ReadonlyMap<string, string> = new Map()): Promise<UndoPreview> {
        const inspect = (path: string) => this.vault.inspect(path);
        const receipts = record.state === "partiallyUndone" ? record.remainingUndo?.map(index => record.completed[index]) || [] : record.completed;
        const full = await this.planUndo(record, resolutions, inspect, receipts, restored, alternatePaths);
        if (!keepConflicts || !full.conflicts.length) return full;
        if (receipts.every(({ step }) => step.kind === "edit")) {
            const conflicts = new Set(full.conflicts);
            return { ...full, keptReceipts: receipts.flatMap(receipt =>
                conflicts.has(entryPath(receipt.step)) ? [record.completed.indexOf(receipt)] : []) };
        }
        const blocked = new Set(full.conflicts);
        const legacy = record.changes.some(change => change.kind === "edit" && change.moveDependencies === undefined);
        const movePaths = record.changes.flatMap(change => change.kind === "move" ? [change.from, change.to] : []);
        const dependencies = (step: Step) => {
            if (step.kind !== "edit") return [entryPath(step), outputPath(step)];
            const change = record.changes.find(item => item.kind === "edit" && item.path === step.path);
            return [step.path, ...(change?.kind === "edit" && change.moveDependencies ? change.moveDependencies : legacy ? movePaths : [])];
        };
        const pending = receipts.map(receipt => ({ receipt, paths: dependencies(receipt.step) }));
        let changed = true;
        while (changed) {
            changed = false;
            for (const { paths } of pending) {
                if (!paths.some(path => [...blocked].some(conflict => overlaps(path, conflict)))) continue;
                for (const path of paths) {
                    if (blocked.has(path)) continue;
                    blocked.add(path);
                    changed = true;
                }
            }
        }
        const kept = pending.filter(({ paths }) => paths.some(path => [...blocked].some(conflict => overlaps(path, conflict))));
        const skipped = new Set(kept.map(item => item.receipt));
        const partial = await this.planUndo(record, resolutions, inspect, receipts.filter(receipt => !skipped.has(receipt)), restored, alternatePaths);
        if (partial.conflicts.length) return { ...full, steps: [] };
        return { ...partial, conflicts: [...new Set(kept.map(({ receipt }) => outputPath(receipt.step)))],
            editConflicts: full.editConflicts, keptReceipts: kept.map(({ receipt }) => record.completed.indexOf(receipt)) };
    }

    private async planUndo(record: OrganizeRecord, resolutions: ReadonlyMap<string, OrganizeEditResolution>,
        inspect: (path: string) => Promise<VaultEntry | null>, completed = record.completed,
        restored: readonly RestoredDirectory[] = [], alternatePaths: ReadonlyMap<string, string> = new Map()): Promise<UndoPreview> {
        if (record.state !== "applied" && !(record.state === "applying" && !record.pending && record.completed.length) &&
            !(record.state === "partiallyUndone" && record.remainingUndo?.length)) {
            throw new Error("这条记录当前无法预览撤回。");
        }
        const staged = new Map<string, VaultEntry | null>();
        const steps: Step[] = [];
        const conflicts: string[] = [];
        const editConflicts: EditConflict[] = [];
        const unownedDirectories: string[] = [];
        const alternateMoves: NonNullable<UndoPreview["alternateMoves"]> = [];
        const entry = async (path: string) => staged.has(pathKey(path)) ? staged.get(pathKey(path))! : await inspect(path);
        const parentExists = async (path: string) => {
            const slash = path.lastIndexOf("/");
            return slash < 0 || (await entry(path.slice(0, slash)))?.kind === "folder";
        };
        for (const { step, resultIdentity } of [...completed].reverse()) {
            if (step.kind === "rmdir") {
                if (await entry(step.path) || !await parentExists(step.path)) conflicts.push(step.path);
                else {
                    steps.push({ kind: "mkdir", path: step.path });
                    staged.set(pathKey(step.path), { kind: "folder", identity: "", empty: true });
                }
            } else if (step.kind === "mkdir") {
                const folder = await entry(step.path);
                if (folder?.kind === "folder" && (folder.identity === resultIdentity || restored.some(item =>
                    item.path === step.path && item.previous === resultIdentity && item.current === folder.identity))) {
                    steps.push({ kind: "rmdir", path: step.path, identity: folder.identity });
                } else if (folder) unownedDirectories.push(step.path);
            } else if (step.kind === "edit") {
                const current = await entry(step.path);
                if (matchesOrganizeFile(current, resultIdentity)) {
                    const resolution = resolutions.get(step.path);
                    const merge = resolution?.current === current.text ? resolution.result
                        : reverseOrganizeEdit(step.before, step.after, current.text);
                    if (merge === null) {
                        conflicts.push(step.path);
                        editConflicts.push({ path: step.path, before: step.before, after: step.after, current: current.text });
                        continue;
                    }
                    steps.push({ kind: "edit", path: step.path, identity: fileIdentityKey(current.identity), before: current.text, after: merge });
                    staged.set(pathKey(step.path), { ...current, text: merge });
                } else conflicts.push(step.path);
            } else if (step.kind === "move") {
                const current = await entry(step.to);
                const originalOccupied = !!await entry(step.from) || !await parentExists(step.from);
                const eligible = originalOccupied && matchesOrganizeFile(current, resultIdentity) &&
                    !record.completed.some(({step: sibling}) => sibling !== step && (sibling.kind === "edit" ||
                        [entryPath(sibling), outputPath(sibling)].some(path => overlaps(path, step.from) || overlaps(path, step.to))));
                const alternate = eligible ? alternatePaths.get(step.to) : undefined;
                if (alternate) {
                    validateOrganizePath(alternate);
                    const extension = step.from.slice(step.from.lastIndexOf(".")).toLowerCase();
                    if (!alternate.toLowerCase().endsWith(extension) || await entry(alternate) || !await parentExists(alternate)) {
                        throw new Error("恢复位置不可用：" + alternate);
                    }
                } else if (eligible) alternateMoves.push({ path: step.to, original: step.from });
                if (!matchesOrganizeFile(current, resultIdentity) || (originalOccupied && !alternate)) conflicts.push(step.to);
                else {
                    const to = alternate || step.from;
                    steps.push({ kind: "move", from: step.to, to, identity: fileIdentityKey(current.identity), text: current.text });
                    staged.set(pathKey(step.to), null);
                    staged.set(pathKey(to), current);
                }
            }
        }
        return { steps, conflicts, editConflicts, ...(unownedDirectories.length ? { unownedDirectories } : {}),
            ...(alternateMoves.length ? { alternateMoves } : {}) };
    }

    async previewUndoTogether(records: readonly OrganizeRecord[]): Promise<UndoPreview[]> {
        const projected = new Map<string, VaultEntry | null>();
        const results: UndoPreview[] = [];
        for (const record of records) {
            if (record.state !== "applied") {
                throw new Error("只有已经完成的整理支持一起撤回。");
            }
            const preview = await this.planUndo(record, new Map(), path => projected.has(pathKey(path)) ? Promise.resolve(projected.get(pathKey(path))!) : this.vault.inspect(path));
            results.push(preview);
            if (preview.conflicts.length) break;
            for (const step of preview.steps) {
                if (step.kind === "edit") projected.set(pathKey(step.path), { kind: "file", identity: step.identity, text: step.after });
                else if (step.kind === "move") {
                    projected.set(pathKey(step.from), null);
                    projected.set(pathKey(step.to), { kind: "file", identity: step.identity, text: step.text });
                } else if (step.kind === "mkdir") {
                    const removed = record.completed.find(receipt => receipt.step.kind === "rmdir" && receipt.step.path === step.path)?.step;
                    projected.set(pathKey(step.path), { kind: "folder", identity: removed?.kind === "rmdir" ? removed.identity : "", empty: true });
                }
                // A created directory is conditionally removed. Do not assume it disappears.
            }
        }
        return results;
    }

    undo(record: OrganizeRecord, reviewed: Awaited<ReturnType<OrganizeExecutor["previewUndo"]>>,
        signal?: AbortSignal, keepCurrentEdits = false, resolutions?: ReadonlyMap<string, OrganizeEditResolution>,
        restored: readonly RestoredDirectory[] = [], alternatePaths?: ReadonlyMap<string, string>): Promise<void> {
        return this.locked(async () => {
            const saved = (await this.history.list()).find(item => item.id === record.id);
            if (!sameOrganizeRecord(saved, record)) throw new Error("整理记录已变化，请重新预览。");
            const current = await this.previewUndo(record, resolutions, keepCurrentEdits, restored, alternatePaths);
            const allowPartialUndo = keepCurrentEdits &&
                (current.steps.length > 0 || record.completed.every(({ step }) => step.kind === "edit"));
            const { keptReceipts: _, ...observed } = current;
            const { keptReceipts: __, ...confirmed } = reviewed;
            if ((current.conflicts.length && !allowPartialUndo) || JSON.stringify(observed) !== JSON.stringify(confirmed)) {
                throw new Error("撤回范围有变化，请重新预览。");
            }
            record.state = "undoing";
            record.undoTargets = current.steps;
            record.undone = 0;
            record.keptEdits = current.conflicts;
            record.remainingUndo = current.keptReceipts || [];
            if (current.unownedDirectories?.length) record.keptDirectories = [...new Set([...(record.keptDirectories || []), ...current.unownedDirectories])];
            await this.history.save(record);
            await this.executeUndo(record, signal);
        });
    }

    async previewResumeUndo(record: OrganizeRecord, resolutions: ReadonlyMap<string, OrganizeEditResolution> = new Map()): Promise<UndoPreview> {
        if (record.state !== "undoing" || record.pending || !record.undoTargets) throw new Error("请先核对上次中断的操作。");
        const steps: Step[] = [];
        const conflicts: string[] = [];
        const editConflicts: EditConflict[] = [];
        const staged = new Map<string, VaultEntry | null>();
        const currentAt = async (path: string) => staged.has(pathKey(path)) ? staged.get(pathKey(path))! : await this.vault.inspect(path);
        for (const step of record.undoTargets.slice(record.undone)) {
            const path = entryPath(step);
            const current = await currentAt(path);
            if (step.kind === "edit" && matchesOrganizeFile(current, step.identity)) {
                const resolution = resolutions.get(path);
                const after = resolution?.current === current.text ? resolution.result : reverseOrganizeEdit(step.after, step.before, current.text);
                if (after === null) {
                    conflicts.push(path);
                    editConflicts.push({ path, before: step.after, after: step.before, current: current.text });
                } else {
                    steps.push({ ...step, before: current.text, after });
                    staged.set(pathKey(path), { ...current, text: after });
                }
            } else if (step.kind === "move" && matchesOrganizeFile(current, step.identity) &&
                !await currentAt(step.to)) {
                steps.push({ ...step, text: current.text });
                staged.set(pathKey(step.from), null);
                staged.set(pathKey(step.to), current);
            } else if (step.kind === "mkdir" && !current) {
                steps.push(step);
                staged.set(pathKey(path), { kind: "folder", identity: "", empty: true });
            } else if (step.kind === "rmdir" && current?.kind === "folder" && current.identity === step.identity) {
                steps.push(step);
                staged.set(pathKey(path), null);
            } else conflicts.push(path);
        }
        return { steps, conflicts, editConflicts };
    }

    resumeUndo(record: OrganizeRecord, reviewed: Awaited<ReturnType<OrganizeExecutor["previewUndo"]>>,
        signal?: AbortSignal, keepCurrentEdits = false, resolutions?: ReadonlyMap<string, OrganizeEditResolution>,
        validateReviewedMoves?: () => Promise<void>): Promise<void> {
        return this.locked(async () => {
            if (record.state !== "undoing" || record.pending || !record.undoTargets) throw new Error("请先核对上次中断的操作。");
            const saved = (await this.history.list()).find(item => item.id === record.id);
            if (!sameOrganizeRecord(saved, record)) throw new Error("整理记录已变化，请重新预览。");
            const current = await this.previewResumeUndo(record, resolutions);
            const allowPartialUndo = keepCurrentEdits &&
                record.completed.every(({ step }) => step.kind === "edit");
            if ((current.conflicts.length && !allowPartialUndo) || JSON.stringify(current) !== JSON.stringify(reviewed)) {
                throw new Error("撤回范围有变化，请重新预览。");
            }
            if (record.requiresReferenceReview) {
                if (!validateReviewedMoves) throw new Error("撤回范围有变化，请重新预览。");
                await validateReviewedMoves();
                record.requiresReferenceReview = false;
            }
            record.undoTargets = [...record.undoTargets.slice(0, record.undone), ...current.steps];
            if (current.conflicts.length) {
                record.keptEdits = [...new Set([...(record.keptEdits || []), ...current.conflicts])];
                const newReceipts = record.completed.flatMap(({ step }, index) => step.kind === "edit" && current.conflicts.includes(step.path) ? [index] : []);
                record.remainingUndo = [...new Set([...(record.remainingUndo || []), ...newReceipts])];
            }
            await this.history.save(record);
            await this.executeUndo(record, signal);
        });
    }

    private async executeUndo(record: OrganizeRecord, signal?: AbortSignal): Promise<void> {
        for (const step of (record.undoTargets || []).slice(record.undone)) {
            if (signal?.aborted) return;
            // Keep a newly created directory if it has acquired other contents.
            if (step.kind === "rmdir") {
                const current = await this.vault.inspect(step.path);
                if (current?.kind === "folder" && current.identity === step.identity && !current.empty) {
                    (record.keptDirectories ??= []).push(step.path);
                    record.undone++;
                    await this.history.save(record);
                    continue;
                }
            }
            await this.dispatch(record, step, "undo");
        }
        record.state = this.undoState(record);
        await this.history.save(record);
    }

    private undoState(record: OrganizeRecord): "partiallyUndone" | "undone" {
        return record.keptEdits?.length || record.keptDirectories?.length ? "partiallyUndone" : "undone";
    }
}
