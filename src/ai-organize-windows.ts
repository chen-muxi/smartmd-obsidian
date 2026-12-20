import { moveWindowsOrganizeFile } from "./ai-organize-native-move";
import { App, FileSystemAdapter, FileView, MarkdownView, Platform, TFile } from "obsidian";
import { matchesOrganizeFile, organizeAttachmentExtensions, sameOrganizeRecord, validateOrganizePath, type OrganizeHistory, type OrganizeRecord, type OrganizeVault, type VaultEntry } from "./ai-organize-executor";

const snapshotKeys = new Set(["before", "after", "text"]);
const recordName = /^[a-f0-9-]{36}\.json$/;
const journalName = /^[a-f0-9-]{36}\.journal$/;
const snapshotName = /^[a-f0-9]{64}\.txt$/;

type JournalCheckpoint = {
    fields: Omit<OrganizeRecord, "changes" | "completed" | "undoTargets">;
    changes?: OrganizeRecord["changes"];
    completed: OrganizeRecord["completed"];
    undoTargets?: OrganizeRecord["undoTargets"];
};

type JournalPosition = { bytes: number; completed: number; undoTargets: OrganizeRecord["undoTargets"] };

export class WindowsOrganizeVault implements OrganizeVault, OrganizeHistory {
    private readonly fs = require("fs") as typeof import("fs");
    private readonly path = require("path") as typeof import("path");
    private readonly root: string;
    private readonly recovery: string;
    private readonly encodedSnapshots = new WeakMap<OrganizeRecord, Map<string, string>>();
    private readonly journalPositions = new WeakMap<OrganizeRecord, JournalPosition>();
    private historyLock?: import("child_process").ChildProcess;

    constructor(private readonly app: App) {
        const adapter = app.vault.adapter;
        if (!Platform.isWin || !(adapter instanceof FileSystemAdapter) || !process.env.LOCALAPPDATA) {
            throw new Error("此版本的整理与撤回需要 Windows 本地知识库。");
        }
        this.root = this.fs.realpathSync.native(adapter.getBasePath());
        const base = this.fs.realpathSync.native(process.env.LOCALAPPDATA);
        const relative = this.path.relative(this.root, base);
        if (!relative || (!this.path.isAbsolute(relative) && relative !== ".." && !relative.startsWith("..\\"))) {
            throw new Error("整理恢复目录必须位于知识库之外。");
        }
        const hash = (require("node:crypto") as typeof import("crypto")).createHash("sha256");
        this.recovery = this.path.join(base, "SmartMD-Organize", hash.update(this.root.toLowerCase()).digest("hex"));
    }

    private async verifiedPath(relative: string): Promise<string> {
        validateOrganizePath(relative);
        let current = this.root;
        for (const part of relative.split("/")) {
            current = this.path.join(current, part);
            try {
                const resolved = await this.fs.promises.realpath(current);
                if (resolved.toLowerCase() !== current.toLowerCase()) throw new Error("不支持链接目录：" + relative);
                if ((await this.fs.promises.lstat(current)).isSymbolicLink()) throw new Error("不支持符号链接：" + relative);
            } catch (error) {
                if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
                // A broken junction must never be mistaken for a missing path.
                const stat = await this.fs.promises.lstat(current).catch((missing: NodeJS.ErrnoException) => {
                    if (missing.code !== "ENOENT") throw missing;
                    return null;
                });
                if (stat) throw error;
            }
        }
        return current;
    }

    private identity(stat: import("fs").BigIntStats): string {
        if (stat.ino === BigInt(0)) throw new Error("文件系统无法识别文件身份。");
        return String(stat.dev) + ":" + String(stat.ino) + ":" + String(stat.birthtimeNs);
    }

    async listOrganizerChildren(relative: string): Promise<string[]> {
        return this.fs.promises.readdir(await this.verifiedPath(relative));
    }

    async readReferenceFile(relative: string): Promise<string> {
        const path = await this.verifiedPath(relative);
        if (!/\.(?:canvas|base)$/i.test(path)) throw new Error("无法读取此类引用。");
        const bytes = await this.fs.promises.readFile(path);
        return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    }

    async inspect(relative: string): Promise<VaultEntry | null> {
        const path = await this.verifiedPath(relative);
        try {
            const stat = await this.fs.promises.lstat(path, { bigint: true });
            const identity = this.identity(stat);
            if (stat.isDirectory()) {
                return { kind: "folder", identity, empty: (await this.fs.promises.readdir(path)).length === 0 };
            }
            if (!stat.isFile()) throw new Error("无法读取整理文件：" + relative);
            const extension = this.path.extname(path).slice(1).toLowerCase();
            if (["md", "canvas", "base"].includes(extension)) {
                const bytes = await this.fs.promises.readFile(path);
                return { kind: "file", identity, text: new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes) };
            }
            if (!organizeAttachmentExtensions.has(extension)) throw new Error("暂不支持整理此文件类型：" + relative);
            const hash = (require("node:crypto") as typeof import("crypto")).createHash("sha256");
            for await (const bytes of this.fs.createReadStream(path)) hash.update(bytes);
            return { kind: "file", identity, text: "sha256:" + hash.digest("hex") };
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
            throw error;
        }
    }

    private requireNoUnsavedEdit(relative: string, text: string): void {
        const extension = this.path.extname(relative).slice(1).toLowerCase();
        if ((extension === "canvas" || extension === "base") && this.app.workspace.getLeavesOfType(extension === "base" ? "bases" : "canvas")
            .some(leaf => leaf.view instanceof FileView && leaf.view.file?.path === relative)) {
            throw new Error("请先关闭正在编辑的文件：" + relative);
        }
        for (const leaf of this.app.workspace.getLeavesOfType("markdown")) {
            const view = leaf.view;
            if (view instanceof MarkdownView && view.file?.path === relative && view.editor.getValue() !== text) {
                throw new Error("请先保存打开的笔记：" + relative);
            }
        }
    }

    async mkdir(relative: string): Promise<void> {
        await this.fs.promises.mkdir(await this.verifiedPath(relative));
    }

    async removeEmpty(relative: string, identity: string): Promise<void> {
        const current = await this.inspect(relative);
        if (current?.kind !== "folder" || current.identity !== identity || !current.empty) throw new Error("目录已变化：" + relative);
        await this.fs.promises.rmdir(await this.verifiedPath(relative));
    }

    async move(from: string, to: string, expected: string, content: string): Promise<void> {
        const source = await this.inspect(from);
        if (!matchesOrganizeFile(source, expected, content)) throw new Error("原文件已变化：" + from);
        this.requireNoUnsavedEdit(from, content);
        const sourcePath = await this.verifiedPath(from);
        const targetPath = await this.verifiedPath(to);
        const hash = (require("node:crypto") as typeof import("crypto")).createHash("sha256");
        const digest = from.toLowerCase().endsWith(".md") ? hash.update(content).digest("hex") : content.slice("sha256:".length);
        try {
            await moveWindowsOrganizeFile(sourcePath, targetPath, expected.split(":")[1], digest);
        } catch {
            throw new Error("Windows 未能安全移动文件：" + from);
        }
    }

    async edit(relative: string, identity: string, before: string, after: string): Promise<void> {
        if (!/\.(md|canvas|base)$/i.test(relative)) throw new Error("只能修改 Markdown 正文或已识别的文件引用。");
        const current = await this.inspect(relative);
        if (!matchesOrganizeFile(current, identity, before)) throw new Error("文件已变化：" + relative);
        this.requireNoUnsavedEdit(relative, before);
        const waitUntil = Date.now() + 4000;
        let file = this.app.vault.getAbstractFileByPath(relative);
        while (!(file instanceof TFile) && Date.now() < waitUntil) {
            await new Promise(resolve => window.setTimeout(resolve, 100));
            file = this.app.vault.getAbstractFileByPath(relative);
        }
        if (!(file instanceof TFile)) throw new Error("Obsidian 仍在刷新文件列表：" + relative);
        const ready = await this.inspect(relative);
        if (!matchesOrganizeFile(ready, identity, before)) {
            throw new Error("文件已变化：" + relative);
        }
        await this.app.vault.process(file, text => {
            this.requireNoUnsavedEdit(relative, before);
            if (text !== before) throw new Error("笔记内容已变化：" + relative);
            return after;
        });
    }

    private async historyRoot(): Promise<string> {
        await this.fs.promises.mkdir(this.recovery, { recursive: true });
        if ((await this.fs.promises.realpath(this.recovery)).toLowerCase() !== this.recovery.toLowerCase()) {
            throw new Error("整理恢复目录的位置已变化。");
        }
        return this.recovery;
    }

    async lockHistory(): Promise<() => Promise<void>> {
        const root = await this.historyRoot();
        const { spawn } = require("child_process") as typeof import("child_process");
        const script = [
            '$ErrorActionPreference = "Stop"',
            '$handle = [IO.File]::Open($env:SMARTMD_ORGANIZER_LOCK_PATH, "OpenOrCreate", "ReadWrite", "None")',
            'try { [Console]::WriteLine("LOCKED"); [void][Console]::In.ReadLine() } finally { $handle.Dispose() }',
        ].join("; ");
        const child = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], {
            windowsHide: true,
            stdio: ["pipe", "pipe", "ignore"],
            env: { ...process.env, SMARTMD_ORGANIZER_LOCK_PATH: this.path.join(root, "writer.lock") },
        });
        const closed = new Promise<void>(resolve => child.once("close", () => resolve()));
        child.stdin.on("error", () => {});
        child.once("close", () => {
            if (this.historyLock === child) this.historyLock = undefined;
        });
        try {
            await new Promise<void>((resolve, reject) => {
                const unavailable = () => reject(new Error("此知识库的整理记录正在使用。"));
                const timer = window.setTimeout(() => {
                    child.kill();
                    unavailable();
                }, 7000);
                let output = "";
                child.once("error", unavailable);
                child.once("close", unavailable);
                child.stdout.on("data", chunk => {
                    output += String(chunk);
                    if (output.trim() === "LOCKED") {
                        window.clearTimeout(timer);
                        resolve();
                    }
                });
                void closed.then(() => window.clearTimeout(timer));
            });
        } catch (error) {
            child.stdin.end();
            await closed;
            throw error;
        }
        this.historyLock = child;
        return async () => {
            if (this.historyLock === child) this.historyLock = undefined;
            child.stdin.end();
            await closed;
        };
    }

    async lockBackgroundWrites(): Promise<(() => Promise<void>) | null> {
        const root = await this.historyRoot();
        const handle = await this.fs.promises.open(this.path.join(root, "writer.lock"), "a+").catch((error: NodeJS.ErrnoException) => {
            if (["EBUSY", "EACCES", "EPERM"].includes(error.code || "")) return null;
            throw error;
        });
        if (!handle) return null;
        try {
            for (const file of await this.fs.promises.readdir(root, { withFileTypes: true })) {
                const journal = journalName.test(file.name);
                if (!journal && !recordName.test(file.name)) continue;
                if (!file.isFile()) throw new Error("无法读取整理记录：" + file.name);
                const filename = this.path.join(root, file.name);
                const head = JSON.parse(journal ? await this.lastCheckpoint(filename) : await this.fs.promises.readFile(filename, "utf8"));
                const state = (journal ? head.fields : head.record || head).state;
                if (!["applied", "undone", "partiallyUndone"].includes(state)) {
                    await handle.close();
                    return null;
                }
            }
            return () => handle.close();
        } catch {
            await handle.close();
            return null;
        }
    }

    private async lastCheckpoint(filename: string): Promise<string> {
        const file = await this.fs.promises.open(filename, "r");
        try {
            const size = (await file.stat()).size;
            let start = size;
            let tail = Buffer.alloc(0);
            while (start > 0) {
                const bytes = Buffer.alloc(Math.min(start, 4096));
                start -= bytes.length;
                if ((await file.read(bytes, 0, bytes.length, start)).bytesRead !== bytes.length) break;
                tail = Buffer.concat([bytes, tail]);
                const end = tail.lastIndexOf(10);
                const prior = end > 0 ? tail.lastIndexOf(10, end - 1) : -1;
                if (end >= 0 && (prior >= 0 || start === 0)) return tail.subarray(prior + 1, end).toString("utf8");
            }
            throw new Error("无法读取整理记录。");
        } finally {
            await file.close();
        }
    }

    private async snapshotRoot(root: string): Promise<string> {
        const snapshots = this.path.join(root, "snapshots");
        await this.fs.promises.mkdir(snapshots, { recursive: true });
        if ((await this.fs.promises.realpath(snapshots)).toLowerCase() !== snapshots.toLowerCase()) {
            throw new Error("整理恢复目录的位置已变化。");
        }
        return snapshots;
    }

    private digest(payload: string): string {
        return (require("node:crypto") as typeof import("crypto")).createHash("sha256").update(payload).digest("hex");
    }

    private async decodeSnapshots(root: string, record: OrganizeRecord, loaded: Map<string, string>): Promise<void> {
        const snapshots = await this.snapshotRoot(root);
        const steps = [
            ...record.changes,
            ...record.completed.map(item => item.step),
            ...(record.undoTargets || []),
            ...(record.pending ? [record.pending] : []),
        ];
        for (const step of steps) {
            for (const key of snapshotKeys) {
                if (!Object.prototype.hasOwnProperty.call(step, key)) continue;
                const fields = step as unknown as Record<string, string>;
                const name = fields[key];
                if (typeof name !== "string" || !snapshotName.test(name)) throw new Error("无法读取整理恢复版本。");
                let text = loaded.get(name);
                if (text === undefined) {
                    const file = this.path.join(snapshots, name);
                    if (!(await this.fs.promises.lstat(file)).isFile()) throw new Error("无法读取整理恢复版本。");
                    const payload = await this.fs.promises.readFile(file, "utf8");
                    if (this.digest(payload) + ".txt" !== name) throw new Error("整理恢复版本校验失败。");
                    text = JSON.parse(payload);
                    if (typeof text !== "string") throw new Error("无法读取整理恢复版本。");
                    loaded.set(name, text);
                }
                fields[key] = text;
            }
        }
    }

    private async readJournal(root: string, name: string, snapshots: Map<string, string>): Promise<OrganizeRecord> {
        const file = await this.fs.promises.readFile(this.path.join(root, name));
        const lastLineEnd = file.lastIndexOf(10);
        if (lastLineEnd < 0) throw new Error("无法读取整理记录：" + name);
        const lines = file.subarray(0, lastLineEnd).toString("utf8").split("\n");
        let record: OrganizeRecord | undefined;
        for (const line of lines) {
            const checkpoint = JSON.parse(line) as JournalCheckpoint;
            if (!record) {
                if (!checkpoint.changes) throw new Error("无法读取整理记录：" + name);
                record = { ...checkpoint.fields, changes: checkpoint.changes, completed: [] };
            } else {
                if (checkpoint.changes || checkpoint.fields.id !== record.id) throw new Error("无法读取整理记录：" + name);
                delete record.pending;
                Object.assign(record, checkpoint.fields);
            }
            for (const receipt of checkpoint.completed) record.completed.push(receipt);
            if (checkpoint.undoTargets) record.undoTargets = checkpoint.undoTargets;
        }
        if (!record) throw new Error("无法读取整理记录：" + name);
        await this.decodeSnapshots(root, record, snapshots);
        this.journalPositions.set(record, { bytes: lastLineEnd + 1, completed: record.completed.length, undoTargets: record.undoTargets });
        return record;
    }

    async list(): Promise<OrganizeRecord[]> {
        const present = await this.fs.promises.lstat(this.recovery).catch((error: NodeJS.ErrnoException) => {
            if (error.code !== "ENOENT") throw error;
            return null;
        });
        if (!present) return [];
        const root = await this.historyRoot();
        const records: OrganizeRecord[] = [];
        const snapshots = new Map<string, string>();
        for (const entry of await this.fs.promises.readdir(root, { withFileTypes: true })) {
            const journal = journalName.test(entry.name);
            if (!journal && !recordName.test(entry.name)) continue;
            if (!entry.isFile()) throw new Error("无法读取整理记录：" + entry.name);
            let record: OrganizeRecord;
            if (journal) record = await this.readJournal(root, entry.name, snapshots);
            else {
                const stored = JSON.parse(await this.fs.promises.readFile(this.path.join(root, entry.name), "utf8"));
                record = stored.storage === 2 ? stored.record : stored;
                if (stored.storage === 2) await this.decodeSnapshots(root, record, snapshots);
            }
            if (record.version !== 1 || record.id + (journal ? ".journal" : ".json") !== entry.name ||
                !Array.isArray(record.completed) || records.some(existing => existing.id === record.id)) {
                throw new Error("无法读取整理记录：" + entry.name);
            }
            records.push(record);
        }
        return records.sort((left, right) => right.createdAt - left.createdAt);
    }

    async save(record: OrganizeRecord): Promise<void> {
        if (!this.historyLock || this.historyLock.exitCode !== null) throw new Error("此知识库的整理记录正在使用。");
        if (!/^[a-f0-9-]{36}$/.test(record.id)) throw new Error("无法识别整理记录。");
        const root = await this.historyRoot();
        const position = this.journalPositions.get(record);
        const journal = this.path.join(root, record.id + ".journal");
        const legacy = !position && this.fs.existsSync(this.path.join(root, record.id + ".json"));
        const { changes, completed, undoTargets, ...fields } = record;
        const checkpoint: JournalCheckpoint = {
            fields, changes: position ? undefined : changes, completed: completed.slice(position?.completed || 0),
            undoTargets: position?.undoTargets === undoTargets ? undefined : undoTargets,
        };
        const names = this.encodedSnapshots.get(record) || new Map<string, string>();
        this.encodedSnapshots.set(record, names);
        const newSnapshots = new Map<string, string>();
        const payload = JSON.stringify(legacy ? { storage: 2, record } : checkpoint, (key, value: unknown) => {
            if (!snapshotKeys.has(key) || typeof value !== "string") return value;
            let name = names.get(value);
            if (!name) {
                const encoded = JSON.stringify(value);
                name = this.digest(encoded) + ".txt";
                names.set(value, name);
                newSnapshots.set(name, encoded);
            }
            return name;
        }) + (legacy ? "" : "\n");
        const statfs = (this.fs.promises as typeof import("fs/promises") & {
            statfs?: (path: string) => Promise<{ bavail: number; bsize: number }>;
        }).statfs;
        try {
            if (statfs) {
                const { bavail, bsize } = await statfs(root);
                const pendingBytes = [...newSnapshots.values()].reduce((bytes, text) => bytes + Buffer.byteLength(text) + bsize, 0);
                if (bavail * bsize < Buffer.byteLength(payload) + pendingBytes + bsize) throw new Error("整理记录剩余空间不足。");
            }
            if (newSnapshots.size) {
                const snapshots = await this.snapshotRoot(root);
                for (const [name, text] of newSnapshots) {
                    const path = this.path.join(snapshots, name);
                    const existing = await this.fs.promises.lstat(path).catch((error: NodeJS.ErrnoException) => {
                        if (error.code !== "ENOENT") throw error;
                        return null;
                    });
                    if (!existing) await this.saveHistoryFile(path, text);
                    else if (!existing.isFile() || this.digest(await this.fs.promises.readFile(path, "utf8")) + ".txt" !== name) {
                        throw new Error("整理恢复版本校验失败。");
                    }
                }
            }
            if (legacy) await this.saveHistoryFile(this.path.join(root, record.id + ".json"), payload);
            else if (!position) {
                if (this.fs.existsSync(journal)) throw new Error("整理记录已变化，请重新预览。");
                await this.saveHistoryFile(journal, payload);
            } else {
                const handle = await this.fs.promises.open(journal, "r+");
                try {
                    const length = (await handle.stat()).size;
                    if (length < position.bytes) throw new Error("整理记录已变化，请重新预览。");
                    if (length > position.bytes) {
                        const tail = Buffer.alloc(length - position.bytes);
                        await handle.read(tail, 0, tail.length, position.bytes);
                        if (tail.includes(10)) throw new Error("整理记录已变化，请重新预览。");
                        await handle.truncate(position.bytes);
                    }
                    const bytes = Buffer.from(payload);
                    if ((await handle.write(bytes, 0, bytes.length, position.bytes)).bytesWritten !== bytes.length) {
                        throw new Error("整理记录剩余空间不足。");
                    }
                    await handle.sync();
                } finally {
                    await handle.close();
                }
            }
            if (!legacy) {
                this.journalPositions.set(record, { bytes: (position?.bytes || 0) + Buffer.byteLength(payload),
                    completed: completed.length, undoTargets });
            }
        } catch (error) {
            this.encodedSnapshots.delete(record);
            this.journalPositions.delete(record);
            throw error;
        }
    }

    private async saveHistoryFile(target: string, payload: string): Promise<void> {
        const temporary = target + "." + crypto.randomUUID() + ".tmp";
        const handle = await this.fs.promises.open(temporary, "wx");
        try {
            try {
                await handle.writeFile(payload, "utf8");
                await handle.sync();
            } finally {
                await handle.close();
            }
            await this.fs.promises.rename(temporary, target);
        } catch (error) {
            await this.fs.promises.unlink(temporary).catch(() => {});
            throw error;
        }
    }

    async historySize(records: readonly OrganizeRecord[]): Promise<number> {
        if (!records.length && !this.fs.existsSync(this.recovery)) return 0;
        const root = await this.historyRoot();
        const folders = [root, await this.snapshotRoot(root)];
        let total = 0;
        for (const folder of folders) {
            for (const file of await this.fs.promises.readdir(folder, { withFileTypes: true })) {
                if (file.isFile() && (snapshotName.test(file.name) || recordName.test(file.name) ||
                    journalName.test(file.name) || file.name.endsWith(".tmp"))) {
                    total += (await this.fs.promises.stat(this.path.join(folder, file.name))).size;
                }
            }
        }
        return total;
    }

    async pruneExpiredMessageUndo(now = Date.now()): Promise<void> {
        if (!this.historyLock || this.historyLock.exitCode !== null) throw new Error("此知识库的整理记录正在使用。");
        const records = await this.list();
        const expired = records.filter(item => item.messageId && item.expiresAt !== undefined && item.expiresAt <= now &&
            !item.pending && !item.requiresReferenceReview);
        if (expired.length || this.fs.existsSync(this.recovery)) await this.removeRecords(expired);
    }

    async deleteFinishedRecord(record: OrganizeRecord): Promise<void> {
        if (!this.historyLock || this.historyLock.exitCode !== null) throw new Error("此知识库的整理记录正在使用。");
        const records = await this.list();
        const current = records.find(item => item.id === record.id);
        if (records.some(item => item.state === "applying" || item.state === "undoing") ||
            !current || (current.state !== "applied" && current.state !== "undone") ||
            !sameOrganizeRecord(current, record)) {
            throw new Error("整理记录已变化或仍需恢复。");
        }
        await this.removeRecords([current]);
    }

    private async removeRecords(records: OrganizeRecord[]): Promise<void> {
        const names = new Set(records.map(record => record.id + (this.journalPositions.has(record) ? ".journal" : ".json")));
        const root = await this.historyRoot();
        const retained = new Set<string>();
        for (const entry of await this.fs.promises.readdir(root, { withFileTypes: true })) {
            const isJournal = journalName.test(entry.name);
            if (!entry.isFile() || (!isJournal && !recordName.test(entry.name))) continue;
            if (names.has(entry.name)) continue;
            const contents = await this.fs.promises.readFile(this.path.join(root, entry.name), "utf8");
            for (const line of isJournal ? contents.slice(0, contents.lastIndexOf("\n")).split("\n") : [contents]) {
                JSON.parse(line, (key, value: unknown) => {
                    if (snapshotKeys.has(key) && typeof value === "string" && snapshotName.test(value)) retained.add(value);
                    return value;
                });
            }
        }
        for (const filename of names) await this.fs.promises.unlink(this.path.join(root, filename));
        const snapshots = await this.snapshotRoot(root);
        for (const entry of await this.fs.promises.readdir(snapshots, { withFileTypes: true })) {
            if (entry.isFile() && snapshotName.test(entry.name) && !retained.has(entry.name)) {
                await this.fs.promises.unlink(this.path.join(snapshots, entry.name));
            }
        }
    }
}
