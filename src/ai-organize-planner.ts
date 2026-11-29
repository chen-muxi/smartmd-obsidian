import { App, getAllTags, parseLinktext, parseYaml, TFile, TFolder, type ReferenceCache } from "obsidian";
import { fileIdentityKey, type OrganizeChange, type OrganizeExecutor, type OrganizeRecord, type OrganizeVault, organizeAttachmentExtensions, validateOrganizePath } from "./ai-organize-executor";
import { modelSettings, requestOrganizeProposal } from "./ai-model";
import { SmartMDStore } from "./core";
import { type WindowsOrganizeVault } from "./ai-organize-windows";

export type OrganizeProposal = {
    id: string;
    kind: "move" | "edit" | "link" | "undecided";
    file: TFile;
    reason: string;
    to?: string;
    before?: string;
    after?: string;
    target?: TFile;
    group?: { source: string; target: string; directories: string[] };
};

const inside = (path: string, root: string) => !root || path === root || path.startsWith(root + "/");
const stem = (path: string) => path.replace(/\.md$/i, "");
const key = (path: string) => path.normalize("NFC").toLowerCase();

function eligible(path: string, exclusions: readonly string[]): boolean {
    return !path.split("/").some(part => part.startsWith(".")) && !exclusions.some(root => inside(key(path), key(root)));
}

function relativeUrl(from: string, to: string): string {
    const base = from.split("/").slice(0, -1);
    const target = to.split("/");
    while (base.length && target.length > 1 && base[0] === target[0]) {
        base.shift();
        target.shift();
    }
    return [...base.map(() => ".."), ...target.map(segment => encodeURIComponent(segment))].join("/");
}

function wiki(to: string, subpath: string, display?: string): string {
    if (/[\[\]|#^]/.test(to)) throw new Error("文件名无法用于 Obsidian 内链：" + to);
    return "[[" + stem(to) + subpath + (display ? "|" + display : "") + "]]";
}

function rewrittenReference(ref: ReferenceCache, from: string, to: string): string {
    const { subpath } = parseLinktext(ref.link);
    if (/^!?\[\[/.test(ref.original)) {
        const display = ref.original.slice(ref.original.indexOf("[[") + 2, -2).split("|").slice(1).join("|");
        const implicit = ref.original.startsWith("!") ? undefined : ref.displayText || ref.link.split(/[\\/]/).at(-1)?.replace(/\.md(?=#|$)/i, "");
        return (ref.original.startsWith("!") ? "!" : "") + wiki(to, subpath, display || implicit);
    }
    const match = /^(?<label>!?\[.*\])\((?:<[^>]*>|[^\s)]+)(?<title>\s+["'][^"']*["'])?\)$/.exec(ref.original);
    if (!match?.groups) throw new Error("有无法自动更新的链接：" + from);
    return match.groups.label + "(" + relativeUrl(from, to) + encodeURI(subpath) + (match.groups.title || "") + ")";
}

function rewriteCanvas(text: string, moves: ReadonlyMap<string, string>): { after: string; dependencies: string[] } {
    type Node = { type?: string; file?: string; background?: string };
    type Canvas = { nodes?: Node[] };
    const original = JSON.parse(text.replace(/^\uFEFF/, "")) as Canvas;
    if (!original || typeof original !== "object" || Array.isArray(original) ||
        (original.nodes !== undefined && !Array.isArray(original.nodes))) throw new Error("无法读取 Canvas 节点。");
    const scan = JSON.parse(JSON.stringify(original)) as Canvas;
    const bySource = new Map([...moves].map(([from, to]) => [key(from), { from, to }]));
    const dependencies = new Set<string>();
    const replacements = new Map<string, string>();
    for (const [index, node] of (original.nodes || []).entries()) {
        if (!node || typeof node !== "object") throw new Error("无法读取 Canvas 节点。");
        const field = node.type === "file" ? "file" : node.type === "group" ? "background" : undefined;
        if (!field || typeof node[field] !== "string") continue;
        const path = node[field]!;
        delete scan.nodes![index][field];
        const move = bySource.get(key(path));
        if (!move) continue;
        replacements.set(field + "\n" + path, move.to);
        node[field] = move.to;
        dependencies.add(move.from);
        dependencies.add(move.to);
    }
    const remaining = JSON.stringify(scan).toLowerCase();
    if ([...moves.keys()].some(path => {
        const name = path.split("/").at(-1)!.toLowerCase();
        return remaining.includes(name) || remaining.includes(encodeURIComponent(name)) ||
            remaining.includes("[[" + stem(name)) || remaining.includes("/" + stem(name));
    })) throw new Error("Canvas 中还有无法自动更新的引用。");
    if (!replacements.size) return { after: text, dependencies: [] };
    const after = text.replace(/("(file|background)"\s*:\s*)("(?:[^"\\]|\\.)*")/g, (token, prefix, field, encoded) => {
        const replacement = replacements.get(field + "\n" + JSON.parse(encoded));
        return replacement === undefined ? token : prefix + JSON.stringify(replacement);
    });
    if (JSON.stringify(JSON.parse(after.replace(/^\uFEFF/, ""))) !== JSON.stringify(original)) {
        throw new Error("无法准确替换 Canvas 中的路径。");
    }
    return { after, dependencies: [...dependencies] };
}

function rewriteBase(text: string, moves: ReadonlyMap<string, string>): { after: string; dependencies: string[] } {
    const source = text.replace(/^\uFEFF/, "");
    const parsed = parseYaml(source);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("无法读取 Bases 配置。");
    const dependencies = new Set<string>();
    const replacements = new Map<string, string>();
    const bySource = new Map([...moves].map(([from, to]) => [key(from), { from, to }]));
    const visit = (value: unknown): unknown => {
        if (Array.isArray(value)) return value.map(visit);
        if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, child]) => [key, visit(child)]));
        if (typeof value !== "string") return value;
        const match = /^(?:(file\.path\s*(?:==|!=)\s*)("[^"\\\r\n]+")|(file\.hasLink|file|link|image)\(("[^"\\\r\n]+")\))$/.exec(value);
        if (!match) return value;
        const literal = match[2] || match[4];
        const entry = bySource.get(key(JSON.parse(literal)));
        if (!entry || /['"\\]/.test(entry.to)) return value;
        const next = value.replace(literal, JSON.stringify(entry.to));
        replacements.set(value, next);
        dependencies.add(entry.from);
        dependencies.add(entry.to);
        return next;
    };
    const expected = { ...parsed };
    for (const field of ["filters", "formulas"]) if (field in expected) expected[field] = visit(expected[field]);
    if (Array.isArray(expected.views)) expected.views = expected.views.map((view: Record<string, unknown>) =>
        view && typeof view === "object" && "filters" in view ? { ...view, filters: visit(view.filters) } : view);
    let remainder = "";
    const after = (text.match(/[^\n]*\n|[^\n]+$/g) ?? []).map(line => {
        const match = /^(\s*(?:[\w.-]+:[ \t]*|-[ \t]+))'([^'\r\n]+)'([ \t]*(?:#.*)?\r?\n?)$/.exec(line);
        const replacement = match && replacements.get(match[2]);
        if (match && replacement) return match[1] + "'" + replacement + "'" + match[3];
        remainder += line;
        return line;
    }).join("");
    const lower = remainder.toLowerCase();
    for (const [path] of moves) {
        const name = path.split("/").at(-1)!.toLowerCase();
        const bare = stem(name);
        const parent = path.includes("/") ? key(path.slice(0, path.lastIndexOf("/"))) : "";
        if (lower.includes(name) || lower.includes(encodeURIComponent(name)) || lower.includes('"' + bare + '"') ||
            lower.includes("'" + bare + "'") || lower.includes("[[" + bare) || lower.includes("/" + bare + '"') ||
            (parent && (lower.includes('"' + parent + '"') || lower.includes("'" + parent + "'")))) {
            throw new Error("Bases 中还有无法自动更新的引用。");
        }
    }
    if (JSON.stringify(parseYaml(after.replace(/^\uFEFF/, ""))) !== JSON.stringify(expected)) {
        throw new Error("无法准确替换 Bases 中的路径。");
    }
    return { after, dependencies: [...dependencies] };
}

function rewriteSpecial(extension: string, source: string, moves: ReadonlyMap<string, string>) {
    return extension === "canvas" ? rewriteCanvas(source, moves) : rewriteBase(source, moves);
}

export class OrganizePlanner {
    private snapshot = new Map<TFile, { path: string; mtime: number; size: number; excerpt: string }>();

    constructor(private app: App, private store: SmartMDStore, private disk: OrganizeVault & Pick<WindowsOrganizeVault, "readReferenceFile" | "listOrganizerChildren">) {}

    private async read(file: TFile): Promise<string> {
        const entry = await this.disk.inspect(file.path);
        if (entry?.kind !== "file") throw new Error("无法读取整理范围内的笔记：" + file.path);
        return entry.text;
    }

    async propose(scope: string, exclusions: string[], instruction: string, signal: AbortSignal,
        onProgress: (done: number, total: number) => void, includeAttachments = false): Promise<OrganizeProposal[]> {
        const files = this.app.vault.getFiles().filter(file => {
            const ext = file.extension.toLowerCase();
            return eligible(file.path, exclusions) && (ext === "md" || (includeAttachments && organizeAttachmentExtensions.has(ext)));
        }).sort((a,b) => a.path.localeCompare(b.path));
        const sources = files.filter(file => inside(file.path, scope));
        if (!sources.length) throw new Error("选定范围没有可整理的文件。");
        const ids = new Map(files.map((file, index) => [file, "note-" + (index + 1)]));
        const byId = new Map([...ids].map(([file,id]) => [id,file]));
        const loaded = this.app.vault.getAllLoadedFiles();
        const folders = loaded.filter((file): file is TFolder => file instanceof TFolder && file.path !== "/" && eligible(file.path, exclusions))
            .map(folder => folder.path);
        const knownFolders = new Set(folders);
        const offeredFolders = folders.filter(folder => inside(folder, scope) || !folder.includes("/")).slice(0, 100);
        const lowerInstruction = instruction.toLowerCase();
        const mentioned = files.filter(file => lowerInstruction.includes(file.basename.toLowerCase()));
        const actions: OrganizeProposal[] = [];
        const snapshot = new Map<TFile, { path: string; mtime: number; size: number; excerpt: string }>();
        const batchSize = 30;
        for (let from = 0; from < sources.length; from += batchSize) {
            if (signal.aborted) throw new Error("已取消整理预览。");
            const batch = sources.slice(from, from + batchSize);
            const input = await Promise.all(batch.map(async file => {
                const cache = this.app.metadataCache.getFileCache(file);
                const { path, stat: { mtime, size } } = file;
                const text = file.extension.toLowerCase() === "md" ? await this.read(file) : "";
                const links = cache?.links?.map(ref => this.app.metadataCache.getFirstLinkpathDest(parseLinktext(ref.link).path, path))
                    .filter((dest): dest is TFile => !!dest && ids.has(dest)).map(dest => ids.get(dest)) || [];
                const excerpt = text.slice(0, 2500);
                snapshot.set(file, { path, mtime, size, excerpt });
                return { id: ids.get(file), path, type: file.extension, heading: cache?.headings?.[0]?.heading, tags: cache ? getAllTags(cache) : [],
                    aliases: cache?.frontmatter?.aliases, excerpt, links };
            }));
            const selected = new Set(batch);
            const related = new Set(input.flatMap(note => note.links));
            for (const reference of mentioned.filter(file => !selected.has(file)).slice(0, 30)) related.add(ids.get(reference));
            const reply = await requestOrganizeProposal(modelSettings(this.store), {
                instruction, scope, notes: input,
                directories: offeredFolders,
                targets: [...related].flatMap(id => id && byId.has(id) ? [{ id, path: byId.get(id)!.path }] : []),
            });
            if (signal.aborted) throw new Error("已取消整理预览。");
            if (!Array.isArray(reply) || reply.length > batchSize * 6) throw new Error("模型没有返回有效的整理方案。");
            for (const item of reply) {
                if (!item || typeof item !== "object") throw new Error("模型返回了无法识别的整理项。");
                const { kind, fileId, reason, to, before, after, targetId, fromPath } = item as Record<string, unknown>;
                if (kind === "moveFolder" && typeof fromPath === "string" && typeof to === "string" && typeof reason === "string") {
                    validateOrganizePath(fromPath);
                    validateOrganizePath(to);
                    if (!knownFolders.has(fromPath) || !inside(fromPath, scope) || !eligible(to, exclusions) || inside(key(to), key(fromPath))) {
                        throw new Error("整目录移动超出有效范围。");
                    }
                    const source = fromPath;
                    const target = to;
                    const contents = loaded.filter(child => child.path.startsWith(source + "/"));
                    const children = contents.filter((child): child is TFile => child instanceof TFile);
                    if (!children.length || children.some(child => !ids.has(child))) {
                        throw new Error("整目录移动包含未选定或暂不支持的文件：" + source);
                    }
                    if (actions.some(action => action.group?.source === source)) {
                        if (!actions.some(action => action.group?.source === source && action.group.target === target)) {
                            throw new Error("同一目录有多个移动目的地：" + source);
                        }
                        continue;
                    }
                    const id = String(actions.length + 1);
                    const group = { source, target, directories: [source, ...contents.filter(child => child instanceof TFolder).map(child => child.path)] };
                    for (const child of children) actions.push({ id, kind: "move", file: child,
                        reason: reason.slice(0, 300), to: target + child.path.slice(source.length), group });
                    continue;
                }
                const file = typeof fileId === "string" ? byId.get(fileId) : undefined;
                if (!file || !selected.has(file) || typeof reason !== "string") throw new Error("模型返回了范围外的整理项。");
                const base = { id: String(actions.length + 1), file, reason: reason.slice(0, 300) };
                if (kind === "move" && typeof to === "string") {
                    validateOrganizePath(to);
                    if (!to.toLowerCase().endsWith("." + file.extension.toLowerCase()) || !eligible(to, exclusions)) throw new Error("模型给出的目标超出整理范围。");
                    if (to !== file.path) actions.push({ ...base, kind, to });
                } else if (kind === "undecided") {
                    actions.push({ ...base, kind });
                } else if (kind === "edit" && file.extension.toLowerCase() === "md" && typeof before === "string" && before.length && typeof after === "string") {
                    if (!snapshot.get(file)!.excerpt.includes(before)) throw new Error("模型给出的原文不在预览素材中。");
                    actions.push({ ...base, kind, before, after });
                } else if (kind === "link" && file.extension.toLowerCase() === "md" && typeof before === "string" && before.length && typeof targetId === "string") {
                    const target = byId.get(targetId);
                    if (!target || !snapshot.get(file)!.excerpt.includes(before) || (!selected.has(target) && !related.has(targetId))) {
                        throw new Error("模型给出的链接或引用位置无法识别。");
                    }
                    actions.push({ ...base, kind, before, target });
                } else throw new Error("模型返回了无法识别的整理动作。");
            }
            onProgress(Math.min(from + batchSize, sources.length), sources.length);
        }
        this.snapshot = snapshot;
        return actions;
    }

    async checkUndoReferences(preview: Awaited<ReturnType<OrganizeExecutor["previewUndo"]>>): Promise<string[]> {
        const routes = new Map<string, { from: string; to: string }>();
        for (const step of preview.steps) {
            if (step.kind !== "move") continue;
            const identity = fileIdentityKey(step.identity);
            const route = routes.get(identity);
            if (route && route.to === step.from) route.to = step.to;
            else routes.set(identity, { from: step.from, to: step.to });
        }
        const moves = new Map([...routes.values()].map(route => [route.from, route.to]));
        const edits = new Map(preview.steps.flatMap(step => step.kind === "edit" ? [[step.path, step] as const] : []));
        return this.checkMoveReferences(moves, edits);
    }

    async checkResumeReferences(changes: readonly OrganizeChange[], committed: readonly OrganizeChange[] = []): Promise<string[]> {
        const moves = new Map(changes.flatMap(change => change.kind === "move" ? [[change.from, change.to] as const] : []));
        const edits = new Map(changes.flatMap(change => change.kind === "edit" ? [[moves.get(change.path) || change.path, change] as const] : []));
        const verifiedEdits = new Map<string, string>();
        for (const change of committed) {
            if (change.kind === "edit") verifiedEdits.set(change.path, change.after);
            else if (change.kind === "move" && verifiedEdits.has(change.from)) {
                verifiedEdits.set(change.to, verifiedEdits.get(change.from)!);
                verifiedEdits.delete(change.from);
            }
        }
        return this.checkMoveReferences(moves, edits, true, verifiedEdits);
    }

    async checkCompletedUndoReferences(record: OrganizeRecord,
        pending: Awaited<ReturnType<OrganizeExecutor["previewUndo"]>>["steps"]): Promise<string[]> {
        if (!record.requiresReferenceReview) return [];
        const moves = new Map<string, string>();
        const confirmed = new Map<string, string>();
        for (const step of record.undoTargets?.slice(0, record.undone) || []) {
            if (step.kind === "edit") confirmed.set(step.path, step.after);
            if (step.kind !== "move") continue;
            if (key(step.from) !== key(step.to)) moves.set(step.from, step.to);
            if (confirmed.has(step.from)) {
                confirmed.set(step.to, confirmed.get(step.from)!);
                confirmed.delete(step.from);
            }
        }
        const names = new Set([...moves.keys()].flatMap(path => {
            const name = path.split("/").at(-1)!;
            return [path, name, stem(path), stem(name)].map(key);
        }));
        const pendingEdits = new Map(pending.flatMap(step => step.kind === "edit" ? [[step.path, step] as const] : []));
        const conflicts = new Set<string>();
        for (const file of this.app.vault.getMarkdownFiles()) {
            const text = await this.read(file);
            if (confirmed.get(file.path) === text) continue;
            const edit = pendingEdits.get(file.path);
            const cache = this.app.metadataCache.getFileCache(file);
            if (!cache) throw new Error("Obsidian 仍在建立链接索引，请稍后再试。");
            for (const ref of [...cache.links || [], ...cache.embeds || [], ...cache.frontmatterLinks || []]) {
                const reference = parseLinktext(ref.link).path.replace(/^\//, "");
                const segments = reference.split("/");
                if (names.has(key(reference)) || (reference.startsWith(".") && names.has(key(segments.at(-1)!)))) {
                    if (edit?.before === text && !edit.after.includes(ref.original)) continue;
                    conflicts.add(file.path);
                }
            }
        }
        for (const config of this.app.vault.getFiles().filter(file => ["canvas", "base"].includes(file.extension.toLowerCase()))) {
            const text = await this.disk.readReferenceFile(config.path);
            if (confirmed.get(config.path) === text) continue;
            try {
                const patch = rewriteSpecial(config.extension.toLowerCase(), text, moves);
                const edit = pendingEdits.get(config.path);
                if (patch.dependencies.length && (edit?.before !== text || edit.after !== patch.after)) conflicts.add(config.path);
            } catch {
                conflicts.add(config.path);
            }
        }
        return [...conflicts].sort();
    }

    private async checkMoveReferences(moves: ReadonlyMap<string, string>,
        edits: ReadonlyMap<string, {before: string; after: string}>, resuming = false,
        verifiedEdits: ReadonlyMap<string, string> = new Map()): Promise<string[]> {
        if (!moves.size) return [];
        const conflicts = new Set<string>();
        const destinations = new Set([...moves.values()].flatMap(path => [key(path), key(stem(path))]));
        for (const config of this.app.vault.getFiles().filter(file => ["canvas", "base"].includes(file.extension.toLowerCase()))) {
            const source = await this.disk.readReferenceFile(config.path);
            if (verifiedEdits.get(config.path) === source) continue;
            try {
                const extension = config.extension.toLowerCase();
                const result = rewriteSpecial(extension, source, moves);
                const edit = edits.get(config.path);
                const parse = (text: string) => (extension === "canvas" ? JSON.parse : parseYaml)(text.replace(/^\uFEFF/, ""));
                if (result.dependencies.length && (!edit || edit.before !== source ||
                    JSON.stringify(parse(edit.after)) !== JSON.stringify(parse(result.after)))) {
                    conflicts.add(config.path);
                }
            } catch {
                conflicts.add(config.path);
            }
        }
        for (const file of this.app.vault.getMarkdownFiles()) {
            if (verifiedEdits.has(file.path) && verifiedEdits.get(file.path) === await this.read(file)) continue;
            const sourceWillMove = moves.get(file.path);
            const cache = this.app.metadataCache.getFileCache(file);
            if (!cache) throw new Error("Obsidian 仍在建立链接索引，请稍后再试。");
            for (const ref of [...cache.links || [], ...cache.embeds || [], ...cache.frontmatterLinks || []]) {
                const referencePath = parseLinktext(ref.link).path;
                if (!referencePath || /^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(referencePath)) continue;
                const target = this.app.metadataCache.getFirstLinkpathDest(referencePath, file.path);
                if (!sourceWillMove && (!target || !moves.has(target.path))) continue;
                if (resuming && /^!?\[\[/.test(ref.original) && destinations.has(key(referencePath)) &&
                    (!target || key(target.path) === key(referencePath) || key(moves.get(target.path) || target.path) === key(referencePath + ".md"))) {
                    continue;
                }
                // A reference introduced after organizing needs a fresh decision.
                const edit = edits.get(sourceWillMove || file.path);
                if (!edit || !edit.before.includes(ref.original) || edit.after.includes(ref.original)) {
                    if (sourceWillMove && target && !moves.has(target.path) &&
                        ref.original.startsWith("[[") && referencePath.includes("/") && !referencePath.startsWith(".")) continue;
                    conflicts.add(file.path);
                }
            }
        }
        return [...conflicts].sort();
    }

    async compile(actions: readonly OrganizeProposal[], exclusions: string[]): Promise<OrganizeChange[]> {
        actions = actions.filter(action => action.kind !== "undecided");
        const moves = new Map<TFile, string>();
        const destinations = new Set<string>();
        const folders = new Set<string>();
        const removeFolders = new Set<string>();
        const loaded = this.app.vault.getAllLoadedFiles();
        const occupied = new Set(loaded.map(file => key(file.path)));
        const groups = new Set(actions.flatMap(action => action.group ? [action.group] : []));
        for (const group of groups) {
            const expectedFiles = this.app.vault.getFiles().filter(file => file.path.startsWith(group.source + "/"));
            const groupedFiles = new Set(actions.filter(action => action.group === group).map(action => action.file));
            if (expectedFiles.length !== groupedFiles.size || expectedFiles.some(file => !groupedFiles.has(file)) ||
                occupied.has(key(group.target))) {
                throw new Error("待移动目录已变化：" + group.source);
            }
            const nestedFolders = loaded.filter(file => file instanceof TFolder
                && (file.path === group.source || file.path.startsWith(group.source + "/")));
            if (nestedFolders.length !== group.directories.length || nestedFolders.some(dir => !group.directories.includes(dir.path))) {
                throw new Error("待移动目录结构已变化：" + group.source);
            }
            const physicalScope = new Set([...group.directories, ...expectedFiles.map(file => file.path)]);
            for (const current of group.directories) {
                const children = await this.disk.listOrganizerChildren(current);
                if (children.some(name => !physicalScope.has(current + "/" + name))) {
                    throw new Error("目录包含预览范围外的文件：" + current);
                }
                removeFolders.add(current);
                const destination = group.target + current.slice(group.source.length);
                validateOrganizePath(destination);
                if (!eligible(destination, exclusions)) throw new Error("待移动目录含排除路径。");
                folders.add(destination);
            }
        }
        const original = new Map<string,string>();
        const result = new Map<string,string>();
        const localPatches = new Map<string, {start: number; end: number; replacement: string}[]>();
        const specialEdits: OrganizeChange[] = [];
        const editDependencies = new Map<string, Set<string>>();
        const addDependency = (source: TFile, target: TFile) => {
            const destination = moves.get(target);
            if (!destination) return;
            const paths = editDependencies.get(source.path) || new Set<string>();
            paths.add(target.path);
            paths.add(destination);
            editDependencies.set(source.path, paths);
        };
        const note = async (file: TFile) => {
            let body = original.get(file.path);
            if (body === undefined) {
                body = await this.read(file);
                original.set(file.path, body);
            }
            return body;
        };
        for (const action of actions) {
            const old = this.snapshot.get(action.file);
            if (!old || old.path !== action.file.path || old.mtime !== action.file.stat.mtime || old.size !== action.file.stat.size) {
                throw new Error("笔记已变化，请重新生成预览：" + action.file.path);
            }
            if (action.kind !== "move") continue;
            const destination = action.to!;
            validateOrganizePath(destination);
            if (!eligible(destination, exclusions)) throw new Error("模型给出的目标超出整理范围。");
            if (moves.get(action.file) === destination) continue;
            if (moves.has(action.file) || destinations.has(key(destination))) {
                throw new Error("有多项改动使用了相同文件或目标：" + destination);
            }
            destinations.add(key(destination));
            moves.set(action.file, destination);
            const parts = destination.split("/").slice(0,-1);
            for (let i=1; i<=parts.length; i++) {
                const parent = parts.slice(0,i).join("/");
                const existing = this.app.vault.getAbstractFileByPath(parent);
                if (existing && !(existing instanceof TFolder)) throw new Error("目录被文件占用：" + parent);
                if (!existing) folders.add(parent);
            }
        }
        const movingSources = new Set([...moves.keys()].map(file => key(file.path)));
        for (const destination of destinations) {
            if (occupied.has(destination) && !movingSources.has(destination)) throw new Error("目标已存在：" + destination);
        }
        if (moves.size) {
            const fileMoves = new Map([...moves].map(([file, to]) => [file.path, to]));
            for (const config of this.app.vault.getFiles().filter(file => ["canvas", "base"].includes(file.extension.toLowerCase()))) {
                if (!eligible(config.path, exclusions)) {
                    throw new Error("排除目录有特殊文件，无法确认移动对引用的影响。");
                }
                const before = await this.disk.readReferenceFile(config.path);
                try {
                    const patch = rewriteSpecial(config.extension.toLowerCase(), before, fileMoves);
                    if (patch.after !== before) specialEdits.push({ kind: "edit", path: config.path, before,
                        after: patch.after, moveDependencies: patch.dependencies });
                } catch {
                    throw new Error("此移动涉及暂无法修复的 Canvas 或 Bases 引用：" + config.path);
                }
            }
            for (const file of this.app.vault.getMarkdownFiles()) {
                const sourceAfter = moves.get(file);
                const cache = this.app.metadataCache.getFileCache(file);
                if (!cache) throw new Error("Obsidian 仍在建立链接索引，请稍后再试。");
                for (const property of cache.frontmatterLinks || []) {
                    const target = this.app.metadataCache.getFirstLinkpathDest(parseLinktext(property.link).path, file.path);
                    if (sourceAfter || target && moves.has(target)) {
                        throw new Error("此移动涉及需先处理的笔记属性链接：" + file.path);
                    }
                }
                for (const ref of [...cache.links || [], ...cache.embeds || []]) {
                    const referencePath = parseLinktext(ref.link).path;
                    if (!referencePath || /^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(referencePath)) continue;
                    const target = this.app.metadataCache.getFirstLinkpathDest(referencePath, file.path);
                    if (!target) {
                        if (sourceAfter) throw new Error("待移动笔记中有无法识别的链接：" + file.path);
                        continue;
                    }
                    const targetAfter = moves.get(target);
                    if (!sourceAfter && !targetAfter) continue;
                    if (!eligible(file.path, exclusions)) throw new Error("排除目录有受影响的链接，请调整移动范围。");
                    const start = ref.position.start.offset;
                    const end = ref.position.end.offset;
                    const body = await note(file);
                    if (body.slice(start, end) !== ref.original) throw new Error("链接索引已变化：" + file.path);
                    const replacement = rewrittenReference(ref, sourceAfter || file.path, targetAfter || target.path);
                    if (replacement === ref.original) continue;
                    addDependency(file, file);
                    addDependency(file, target);
                    const patches = localPatches.get(file.path) || [];
                    patches.push({ start, end, replacement });
                    localPatches.set(file.path, patches);
                }
            }
        }
        for (const action of actions) {
            if (action.kind === "move") continue;
            const body = await note(action.file);
            const phrase = action.before!;
            const start = body.indexOf(phrase);
            if (start < 0 || start !== body.lastIndexOf(phrase)) throw new Error("无法定位唯一的修改位置：" + action.file.path);
            const target = action.target;
            if (action.kind === "link" && (target === action.file || this.app.metadataCache.getFileCache(action.file)?.links?.some(ref =>
                this.app.metadataCache.getFirstLinkpathDest(parseLinktext(ref.link).path, action.file.path) === target))) continue;
            const cache = this.app.metadataCache.getFileCache(action.file);
            const end = start + phrase.length;
            const intersects = (range: {start: {offset: number}; end: {offset: number}}) =>
                start < range.end.offset && end > range.start.offset;
            if (!cache || (cache.frontmatterPosition && intersects(cache.frontmatterPosition)) ||
                cache.sections?.some(section => ["code", "yaml", "math", "comment"].includes(section.type) && intersects(section.position)) ||
                [...cache.links || [], ...cache.embeds || []].some(ref => intersects(ref.position)) ||
                /^\s*---\s*$/m.test(phrase) || /[\[\]`]/.test(phrase)) {
                throw new Error("预览中的改写涉及链接、代码或笔记属性：" + action.file.path);
            }
            const replacement = target ? wiki(moves.get(target) || target.path, "", phrase) : action.after!;
            if (target) addDependency(action.file, target);
            const patches = localPatches.get(action.file.path) || [];
            patches.push({ start, end: start + phrase.length, replacement });
            localPatches.set(action.file.path, patches);
        }
        const changes: OrganizeChange[] = [...folders].sort((a,b) => a.split("/").length-b.split("/").length)
            .map(path => ({ kind: "folder", path }));
        for (const [path, patches] of localPatches) {
            const before = original.get(path)!;
            let previousStart = before.length;
            let after = before;
            for (const {start, end, replacement} of patches.sort((a,b) => b.start-a.start)) {
                if (end > previousStart) throw new Error("有两项建议修改同一处：" + path);
                after = after.slice(0,start) + replacement + after.slice(end);
                previousStart = start;
            }
            if (before === after) continue;
            changes.push({ kind: "edit", path, before, after, moveDependencies: [...editDependencies.get(path) || []] });
            result.set(path, after);
        }
        changes.push(...specialEdits);
        const pending: Extract<OrganizeChange, { kind: "move" }>[] = [];
        for (const [file, to] of moves) pending.push({ kind: "move", from: file.path, to, before: result.get(file.path) ?? await note(file) });
        const reserved = new Set([...occupied, ...destinations, ...[...folders].map(key)]);
        let slot = 0;
        while (pending.length) {
            const sources = new Set(pending.map(change => key(change.from)));
            const ready = pending.filter(change => !sources.has(key(change.to)));
            if (ready.length) {
                changes.push(...ready);
                const advanced = new Set(ready);
                pending.splice(0, pending.length, ...pending.filter(change => !advanced.has(change)));
                continue;
            }
            // Free one name in the cycle. The journal records both moves; links use final paths.
            const first = pending[0];
            const directory = first.from.slice(0, first.from.lastIndexOf("/") + 1);
            const extension = first.from.slice(first.from.lastIndexOf("."));
            let temporary: string;
            do {
                temporary = directory + "SmartMD temporary " + ++slot + extension;
            } while (reserved.has(key(temporary)));
            if (!eligible(temporary, exclusions)) throw new Error("无法为重命名创建中转路径。");
            validateOrganizePath(temporary);
            reserved.add(key(temporary));
            changes.push({ ...first, to: temporary });
            pending[0] = { ...first, from: temporary };
        }
        for (const path of [...removeFolders].sort((a,b) => b.split("/").length - a.split("/").length)) {
            changes.push({ kind: "removeFolder", path });
        }
        return changes;
    }
}
