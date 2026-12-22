import { hasPathControl } from "./filter-matcher";
import { compressPicture, maxPictureInput, pictureMime } from "./keep-image";
import { localize } from "./localization";
import { App, MarkdownView, Platform, TFile, TFolder } from "obsidian";
import { findLocalImages, isRemoteImage, sha256Bytes, sha256Text } from "./core";
import { newId } from "./types";

export class PictureRejected extends Error {}
export type Scope = { path: string; kind: "note" | "folder" | "vault" };
// hash/bytes describe the cloud copy. Only the originating device holds localHash.
export type Item = { localHash?: string; key: string; path: string; hash: string; bytes: number; kind: "note" | "attachment" | "folder" };
export type Binding = Item & { revision: string; removed?: boolean; asset?: string };
export type AccessKind = "protected" | "public";
export type PublishRange = Scope & { access?:AccessKind; id: string; revision: string; url: string; paused: boolean };
export type KeepRecovery = { site:string; library:string; key:string; path:string; hash:string; time:number; source?:"本地"|"SmartKeep" };
export interface KeepLibrary {
    site: "cn" | "me";
    library: string;
    device: string;
    mode: "A" | "B";
    epoch: string;
    cursor: string;
    paused: boolean;
    bindings: Binding[];
    detached?: Binding[];
    releases: PublishRange[];
    archives?: { id:string; path:string }[];
    deleted: string[];
    moves: Record<string, string>;
    pictureCursor?:string;
    pendingImages?:Record<string,{path:string;hash:string;localHash:string;asset:string;base?:string}>;
    pendingKeys: Record<string, string>;
    lastSync?: number;
    conflicts?: string[];
    deferred?: string[];
    movedOut?: string[];
    feedbackCounts?: Record<string,number>;
    publication?: { key:string; access?:AccessKind; changeId?:string; staged:Binding[]; digest?:string; withdrawal?:{id:string;path:string} };
    transition?: { key: string; target: "sync" | "publish_only"; operation?: string; roots?: { key:string; release:string }[]; digest?:string; staged?: Binding[]; recoveryEpoch?:string };
    usage?: { used_bytes: number; reserved_bytes: number; limit_bytes: number };
}

export function contains(scope: Scope, path: string): boolean {
    if (scope.kind === "vault") return true;
    if (scope.kind === "note") return path === scope.path;
    return path.startsWith(scope.path + "/");
}

function readableLegacyAttachment(path: string): boolean {
    return /\.(png|jpe?g|gif|webp|svg|pdf|canvas|bmp|avif|mp3|mp4|wav|ogg|webm)$/i.test(path);
}

export function allowedPath(path: string): boolean {
    return path.length > 0 && !hasPathControl(path) && !/[\\:*?"<>|]/.test(path) &&
        path.split("/").every(part => part && part.trim() === part && !part.startsWith(".") &&
            !part.endsWith(".") && !/^(node_modules|_suite_staging|con|prn|aux|nul|com[1-9]|lpt[1-9])($|\.)/i.test(part) &&
            !part.includes(".conflict-"));
}

export function heldPaths(s:KeepLibrary) {
    const outside = new Set(s.movedOut || []);
    const pending = new Set([...s.deleted,...(s.deferred || []),...outside]);
    if (pending.size===0) return (_path:string)=>false;
    const roots = s.bindings.filter(b=>!b.removed && (b.kind!=="note" || outside.has(b.key)) && pending.has(b.key))
        .flatMap(b=>[b.path,s.moves[b.key] || b.path]);
    return (path:string)=>roots.some(root=>path===root || path.startsWith(root+"/"));
}

export async function inventory(app: App, state: KeepLibrary, scopes: Scope[], held: (path: string) => boolean,
                                publishing?: Scope,
                                normalize?: (content:ArrayBuffer,path:string,sourceHash:string)=>Promise<ArrayBuffer>) {
    const dependencies = new Set<string>();
    const references = new Map<string,string[]>();
    const items: Item[] = [];
    const skipped: string[] = [];
    const reasons = new Map<string,string>();
    const excluded = new Set<string>();
    function skip(path:string,reason:string,onlyLocal=false) {
        skipped.push(path);
        reasons.set(path,reason);
        if (onlyLocal) excluded.add(path);
    }
    const files = app.vault.getFiles();
    const paths = new Set<string>();
    const previous = new Map(state.bindings.filter(b => !b.removed).map(b => [state.moves[b.key] || b.path, b]));
    const blocked = heldPaths(state);
    const include = (path: string) => !blocked(path) && scopes.some(scope => contains(scope, path));
    const append = (path: string, kind: Item["kind"], hash: string, bytes: number, localHash?:string) => {
        const canonical = path.normalize("NFC").toLowerCase();
        if (paths.has(canonical)) throw new Error("存在大小写或 Unicode 同名冲突：" + path);
        paths.add(canonical);
        const old = previous.get(path);
        if (old && state.deleted.includes(old.key)) throw new Error("同名文件的来源已删除：" + path);
        const slot = "path:" + path;
        const key = old?.key || (state.pendingKeys[slot] ||= newId("source"));
        items.push({ path, kind, hash, bytes, key, ...(localHash ? {localHash} : {}) });
    };
    const attachments = new Set<TFile>();
    for (const file of files) {
        if (!include(file.path)) continue;
        if (!allowedPath(file.path)) {
            if (state.mode === "B" && !file.path.split("/").some(part => part.startsWith(".") || /^(node_modules|_suite_staging)$/i.test(part)))
                skipped.push(file.path);
            continue;
        }
        if (file.extension.toLowerCase() !== "md") {
            if (state.mode === "B") attachments.add(file);
            continue;
        }
        if (held(file.path)) {
            skipped.push(file.path);
            continue;
        }
        const text = await app.vault.read(file);
        const decodedText = state.mode==="B" ? text.replace(/%([0-9a-f]{2})/gi,(_,hex)=>String.fromCharCode(parseInt(hex,16)))
            .replace(/&#(x[\da-f]+|\d+);?/gi,(_,n:string)=>String.fromCharCode(/^x/i.test(n)?parseInt(n.slice(1),16):Number(n)))
            .replace(/&colon;/gi,":").replace(/&sol;/gi,"/").replace(/[\r\n\t]/g,"") : "";
        if (state.mode==="B" && (text.includes("\0") || /^%PDF-\d/.test(text) ||
            /data:(?:[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+(?:;[^\s,]*)?|;[^\s,]*base64),/i.test(decodedText))) {
            skip(file.path,"正文含内嵌文件，请改用本地图片引用或公网链接");
            continue;
        }
        if (state.mode==="B") {
            const targets:string[] = [];
            for (const ref of findLocalImages(text)) {
                const target = app.metadataCache.getFirstLinkpathDest(ref,file.path);
                if (target && pictureMime(target.path)) targets.push(target.path);
            }
            if (targets.length) references.set(file.path,targets);
        }
        if (publishing && state.mode==="B" && contains(publishing,file.path)) {
            const cache = app.metadataCache.getFileCache?.(file);
            const refs = new Set([...findLocalImages(text), ...(cache?.embeds || []).map(e=>e.link),
                ...(cache?.links || []).map(e=>e.link)]);
            for (const ref of refs) {
                if (isRemoteImage(ref)) continue;
                const path = ref.split("#")[0];
                if (!path) continue;
                let decoded = path;
                try { decoded = decodeURIComponent(path); } catch { /* Resolve the literal path when percent escapes are malformed. */ }
                const target = app.metadataCache.getFirstLinkpathDest(decoded,file.path)
                    || app.metadataCache.getFirstLinkpathDest(path,file.path);
                if (target) dependencies.add(target.path);
            }
        }
        if (state.mode === "A") {
            for (const ref of findLocalImages(text)) {
                if (isRemoteImage(ref)) continue;
                const target = app.metadataCache.getFirstLinkpathDest(ref, file.path);
                if (!target || blocked(target.path) || !allowedPath(target.path) || target.extension.toLowerCase() === "md") {
                    throw new Error("请检查未解析的嵌入资源：" + file.path);
                }
                attachments.add(target);
            }
        }
        append(file.path, "note", await sha256Text(text), new TextEncoder().encode(text).length);
    }
    const queue = Array.from(attachments);
    if (normalize && state.pictureCursor) {
        const start = queue.findIndex(file=>file.path===state.pictureCursor)+1;
        if (start) queue.push(...queue.splice(0,start));
    }
    for (const file of queue) {
        if (!pictureMime(file.path)) {
            skip(file.path,"仅保留在本机，不支持该文件类型",true);
            continue;
        }
        if (file.stat?.size>maxPictureInput) {
            skip(file.path,"原图过大，请先在本机缩小图片");
            continue;
        }
        const content = await app.vault.readBinary(file);
        const localHash = await sha256Bytes(content);
        const old = previous.get(file.path);
        if (old?.kind==="attachment" && old.path===file.path && (old.localHash || old.hash)===localHash) {
            append(file.path,"attachment",old.hash,old.bytes,old.localHash);
            continue;
        }
        const path = file.path;
        let compressed: ArrayBuffer;
        try {
            compressed = normalize ? await normalize(content,path,localHash) : await compressPicture(content,path);
        } catch (error) {
            if (normalize && !(error instanceof PictureRejected)) throw error;
            skip(path,normalize ? (error as Error).message : "静态图片压缩失败或格式不符，未上传原图");
            continue;
        }
        if (file.path!==path) throw new Error(localize("图片已变化，请重新同步"));
        append(path,"attachment",await sha256Bytes(compressed),compressed.byteLength,localHash);
    }
    // Don't attach an outdated asset to a note while its replacement is queued.
    for (let i=items.length-1;i>=0;i--) {
        const item = items[i];
        if (item.kind==="note" && references.get(item.path)?.some(path=>reasons.has(path))) {
            skip(item.path,"等待引用的图片完成压缩或同步");
            items.splice(i,1);
        }
    }
    for (const folder of app.vault.getAllLoadedFiles()) {
        if (!(folder instanceof TFolder) || !allowedPath(folder.path) || blocked(folder.path)) continue;
        if (include(folder.path) || scopes.some(s => s.kind === "folder" && s.path === folder.path) ||
            items.some(item => item.path.startsWith(folder.path + "/"))) {
            append(folder.path, "folder", "", 0);
        }
    }
    const blocking = publishing && skipped.find(path=>state.mode==="A" || (contains(publishing,path) && !excluded.has(path)) || dependencies.has(path));
    if (blocking) throw new Error(localize("请先处理待确认稿或不支持的附件：") + blocking);
    return { items, skipped, reasons, excluded };
}

export class DivergedNote extends Error {}
export class DivergedAsset extends Error {}

export async function applyRemote(app: App, state: KeepLibrary, entry: Binding,
                                  data: ArrayBuffer | undefined, check: () => void,
                                  protect: (path: string) => Promise<boolean>,
                                  preserve?: (data:ArrayBuffer)=>Promise<void>, verifyRemoval?:()=>Promise<void>) {
    if (state.mode !== "B" || !allowedPath(entry.path)) throw new Error("云端对象超出同步范围");
    const old = state.bindings.find(b => b.key === entry.key);
    if (old && (!allowedPath(old.path) || old.kind !== entry.kind)) throw new Error("文件身份发生变化");
    const vault = app.vault;
    const path = old?.path || entry.path;
    const local = vault.getAbstractFileByPath(path);
    if (entry.removed && old?.removed) return;
    if (entry.kind === "folder") {
        if (entry.removed) {
            if (local) throw new Error("云端目录已删除，请核对本地保留的文件：" + path);
            return;
        }
        const destination = vault.getAbstractFileByPath(entry.path);
        if (old && path === entry.path && local instanceof TFolder) return;
        if (destination || (old && !(local instanceof TFolder)) || state.moves[entry.key]) {
            throw new Error("目录路径冲突，已阻止自动合并：" + entry.path);
        }
        check();
        if (local instanceof TFolder && old) {
            const children = state.bindings.filter(b => b.path.startsWith(path + "/") && !b.removed);
            if (children.some(b => state.moves[b.key] || state.deleted.includes(b.key)) ||
                vault.getFiles().some(file => file.path.startsWith(path + "/") && !children.some(b => b.path === file.path))) {
                throw new Error("目录内有尚未核对的文件：" + path);
            }
            await vault.rename(local, entry.path);
            for (const child of children) child.path = entry.path + child.path.slice(path.length);
        } else await vault.createFolder(entry.path);
        return;
    }
    if ((entry.kind === "note") !== /\.md$/i.test(entry.path) ||
        (entry.kind === "attachment" && !readableLegacyAttachment(entry.path))) throw new Error("笔记或附件类型错误");
    if (local && !(local instanceof TFile)) throw new Error("文件路径冲突：" + path);
    if (entry.removed && (!old || !local)) return;
    if (entry.removed && state.deleted.includes(entry.key)) throw new Error("删除后出现同名文件：" + path);
    if (!entry.removed && (!data || await sha256Bytes(data) !== entry.hash)) throw new Error("下载内容校验失败");
    const restored = !local && old && entry.kind==="note" && !entry.removed &&
        old.revision!==entry.revision && state.deleted.includes(entry.key);
    if (state.moves[entry.key] || (state.deleted.includes(entry.key) && !entry.removed && !restored)) {
        throw new Error("本地移动或删除与云端修改冲突：" + path);
    }
    if (local) {
        if (entry.removed && old && !old.removed) {
            const original = await vault.readBinary(local);
            const hash = await sha256Bytes(original);
            const saved = entry.kind==="note" ? new TextDecoder("utf-8",{fatal:true,ignoreBOM:true}).decode(original) : "";
            const editors = () => app.workspace.getLeavesOfType("markdown").flatMap(({view}) =>
                view instanceof MarkdownView && view.file===local ? [view.editor.getValue()] : []);
            if (entry.kind==="attachment" && old.localHash===hash) throw new DivergedAsset("保留本地原图");
            if (hash!==old.hash) {
                if (!preserve || entry.kind!=="note") throw new Error("保留两端版本，请核对冲突：" + path);
                await preserve(original);
            }
            for (const draft of new Set(editors())) if (draft!==saved) {
                if (!preserve) throw new Error("请先保存编辑中的笔记：" + path);
                await preserve(new TextEncoder().encode(draft).buffer);
                throw new Error("编辑中的笔记已留副本，请先保存再同步：" + path);
            }
            if (await protect(path)) throw new Error("外部映射已暂停，请检查恢复区");
            await verifyRemoval?.();
            if (await sha256Bytes(await vault.readBinary(local))!==hash || local.path!==path ||
                state.deleted.includes(entry.key) || vault.getAbstractFileByPath(path)!==local || editors().some(value=>value!==saved))
                throw new Error("删除前文件已变化");
            check();
            if (Platform.isMobile && typeof vault.trash !== "function") await vault.delete(local);
            else await vault.trash(local,!Platform.isMobile);
            return;
        }
        for (const leaf of app.workspace.getLeavesOfType("markdown")) {
            const view = leaf.view;
            if (view instanceof MarkdownView && view.file === local && view.editor.getValue() !== await vault.read(local)) {
                throw new Error("请先保存编辑中的笔记：" + path);
            }
        }
        const hash = await sha256Bytes(await vault.readBinary(local));
        if (!entry.removed && entry.kind==="attachment" && old && !old.removed &&
            old.localHash===hash && old.hash===entry.hash) {
            // A cloud echo or rename of our compressed copy must not replace the local original.
            entry.localHash = hash;
        } else if (!entry.removed && hash === entry.hash && path === entry.path && old && !old.removed) return;
        if (old && !old.removed && !entry.removed && entry.kind === "note" && path === entry.path && hash !== old.hash)
            throw new DivergedNote("保留两端版本，请核对冲突：" + path);
        if (entry.kind==="attachment" && old && !old.removed && !entry.removed && entry.hash!==hash && entry.localHash!==hash)
            throw new DivergedAsset("附件内容已变化，请保留两端版本：" + path);
        if (!old || old.removed || (hash !== old.hash && entry.localHash!==hash)) throw new Error("保留两端版本，请核对冲突：" + path);
    } else if (old && !old.removed && !restored) throw new Error("原文件暂时缺失：" + path);
    if (!data) throw new Error("缺少文件内容");
    if (entry.path !== path && vault.getAbstractFileByPath(entry.path)) throw new Error("目标位置已有文件");
    const parent = entry.path.split("/").slice(0, -1).join("/");
    check();
    if (parent && !vault.getAbstractFileByPath(parent)) await vault.createFolder(parent);
    check();
    if (!local) {
        await vault.createBinary(entry.path, data);
        return;
    }
    if (local.path !== path || !old) throw new Error("本地文件已移动");
    if (entry.hash !== old.hash) {
        const original = await vault.readBinary(local);
        if (await sha256Bytes(original) !== old.hash) throw new Error("写入前文件已变化");
        check();
        if (entry.kind === "note") {
            const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
            const before = decoder.decode(original);
            const after = decoder.decode(data);
            await vault.process(local, current => {
                check();
                if (current !== before) throw new Error("写入前文件已变化");
                return after;
            });
        } else {
            throw new Error("已有附件的内容发生变化，请先保全本地版本：" + path);
        }
    }
    check();
    if (entry.path !== path) await vault.rename(local, entry.path);
}
