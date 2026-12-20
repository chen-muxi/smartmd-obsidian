import { compressPicture, pictureMime } from "./keep-image";
import { localize } from "./localization";
import { App, MarkdownView, requestUrl, TFile, TFolder } from "obsidian";
import { SmartMDStore, sha256Bytes, sha256Text, findLocalImages, isRemoteImage } from "./core";
import { id, KeepApi, KeepError } from "./keep-api";
import { newId } from "./types";
import { PictureRejected, allowedPath, KeepRecovery, applyRemote, DivergedNote, DivergedAsset, heldPaths, AccessKind, Binding, contains, inventory, Item, KeepLibrary, Scope } from "./keep-vault";

type ConflictPreview = {
    binding: Binding; file:TFile; path:string; local:string; cloud:string; revision:string;
};

type CloudItem = {
    source_key: string; kind: Item["kind"]; name: string; parent_source_key?: string;
    revision: string; state: string; markdown?: string; asset_ids?: string[]; feedback_open?: number; modified_at_ms?:number;
};

function assetUrl(raw: string) {
    const url = new URL(raw);
    if (url.protocol !== "https:" || url.username || url.password) throw new Error("无效的资源地址");
    return url.href;
}

const vaultScope: Scope = { kind: "vault", path: "" };
const parent = (path: string) => path.split("/").slice(0, -1).join("/");
const name = (item: Item) => item.kind === "note" ? item.path.split("/").pop()!.slice(0, -3) : item.path.split("/").pop()!;

export class KeepSync {
    readonly api: KeepApi;
    busy = false;
    status = "";
    private checked = false;
    get connecting() { return this.store.switchingKeep; }
    get firstSync() {
        const s = this.state;
        return !!s && !s.lastSync && !s.cursor && !s.bindings.length;
    }

    private queued = false;
    private incomplete = false;
    private scan?: { state: KeepLibrary } & Awaited<ReturnType<typeof inventory>>;

    lastScan(s: KeepLibrary) {
        return this.scan?.state === s ? this.scan : undefined;
    }
    private failed = false;
    get canRetry() { return this.failed && !this.busy; }
    private phase = "";
    private reportPhase(label: string) {
        this.phase = label;
        this.progress();
    }
    private publishing = false;
    private generation = 0;

    get summary(): string {
        const s = this.state;
        if (this.connecting) return localize("正在连接 SmartKeep");
        if (this.api.pendingSite) return localize("等待浏览器授权");
        if (!s) return localize("连接 SmartKeep");
        if (this.retired) return localize("已暂停");
        if (this.busy) return localize(this.publishing ? "正在处理分享" : "同步处理中") + (this.phase ? " · " + this.phase : "");
        if (s.publication) return localize("分享结果待核对");
        if (this.failed) return (s.paused ? localize("已暂停") + " · " : "") + localize("上次操作未完成");
        if (s.paused) return localize(this.firstSync ? "等待预览" : "已暂停");
        if (s.conflicts?.length) return localize("{0} 篇冲突待处理", s.conflicts.length);
        if (this.incomplete || s.deferred?.length || s.movedOut?.length || s.deleted.length)
            return localize("部分内容待处理");
        if (this.queued || Object.keys(s.moves).length) return localize("等待同步");
        return localize(this.checked && s.lastSync ? "已同步" : this.firstSync ? "等待首次同步" : "等待检查");
    }

    get guidance(): string {
        const s = this.state;
        if (!s || this.retired || this.busy) return "";
        if (s.publication) return localize("点击核对结果，确认上次操作是否生效。请勿重复发布。");
        if (this.failed) return this.status;
        if (s.paused) return localize(!this.firstSync ? "本机已暂停。预览两端变化后可恢复，已有链接仍有效。" :
            "已授权，尚未同步。请先预览并确认，两端的编辑和删除将同步。");
        if (s.conflicts?.length) return localize("两份内容均已保留。请在下方对比版本，其他笔记继续同步。");
        return this.incomplete ? this.status : "";
    }

    notifyView() { this.changed(); }

    connectionChanged() {
        this.scan = undefined;
        this.status = "";
        this.checked = this.queued = this.incomplete = this.failed = false;
        this.changed();
    }

    private stopped = false;
    private applying = new Set<string>();
    private timer?: number;
    private preparing:Item[] = [];
    private restoring?:{path:string;changed:boolean};

    constructor(private app: App, private store: SmartMDStore,
        private held: (path: string) => boolean, private protect: (path: string) => Promise<boolean>,
        private driveBusy: () => boolean, private changed: () => void, private driveRunning:()=>boolean = ()=>false,
        private progress:()=>void = ()=>{}) {
        this.api = new KeepApi(store);
    }

    get state() { return this.store.settings.local.keep; }
    get retired() { return !!this.state && (this.state.mode !== "B" || !!this.state.transition); }

    private guard(s: KeepLibrary) {
        if (this.stopped || this.state !== s || ((s.mode === "B" || this.store.switchingKeep) && this.driveBusy())) {
            throw new Error(localize("同步已停止或 OneDrive 仍在运行"));
        }
    }

    dispose() {
        this.stopped = true;
        this.api.cancelAction();
        this.api.cancelAuthorization();
        window.clearTimeout(this.timer);
    }

    record(path: string, event: "change" | "delete" | "rename", oldPath?: string) {
        const s = this.state;
        const watching = this.restoring;
        if (watching && [path,oldPath].some(p=>p && (p===watching.path || p.startsWith(watching.path+"/") ||
            watching.path.startsWith(p+"/")))) watching.changed = true;
        if (this.retired || !s || this.applying.has(path) || (!allowedPath(path) &&
            !(event==="rename" && oldPath && (allowedPath(oldPath) ||
                Object.values(s.moves).some(p=>p===oldPath || p.startsWith(oldPath+"/")))))) return;
        this.generation++;
        if (!s.paused && !this.queued) {
            this.queued = true;
            this.progress();
        }
        if (event !== "change") {
            if (s.detached) {
                const from = oldPath || path;
                s.detached = s.detached.filter(b=>b.path!==from && !b.path.startsWith(from+"/"));
            }
            for (const b of [...s.bindings,...(s.transition?.staged || []),...(s.publication?.staged || []),...this.preparing]) {
                if ("removed" in b && b.removed) continue;
                const current = s.moves[b.key] || b.path;
                if (event === "rename" && oldPath && (current === oldPath || current.startsWith(oldPath + "/"))) {
                    s.moves[b.key] = path + current.slice(oldPath.length);
                }
                if (event === "delete" && (current === path || current.startsWith(path + "/")) && !("removed" in b && b.removed) &&
                    !s.deleted.includes(b.key)) s.deleted.push(b.key);
            }
            void this.store.save();
        }
        window.clearTimeout(this.timer);
        this.timer = window.setTimeout(() => this.background(), 1800);
    }

    background() {
        if (this.connecting || this.retired || !this.state || this.state.paused || this.busy || this.stopped || this.driveRunning()) return;
        void this.run().catch(() => {});
    }

    private async checkLibrary(s:KeepLibrary) {
        const lib = await this.api.call(s, "");
        if (lib.content_sync_state === "unavailable" || lib.policy?.content_sync_ready === false)
            throw new Error(localize("该站点尚未开放笔记同步和发布，本地文件未上传"));
        if (lib.mode_epoch !== s.epoch || lib.library_id !== s.library ||
            lib.mode !== (s.mode === "B" ? "sync" : "publish_only")) throw new Error("库已变更，请重新授权");
        const usage = lib.usage;
        if (usage && Number.isSafeInteger(usage.used_bytes) && usage.used_bytes >= 0 &&
            Number.isSafeInteger(usage.limit_bytes) && usage.limit_bytes > 0 &&
            Number.isSafeInteger(usage.reserved_bytes ?? 0) && (usage.reserved_bytes ?? 0) >= 0) {
            s.usage = {used_bytes:usage.used_bytes, limit_bytes:usage.limit_bytes, reserved_bytes:usage.reserved_bytes ?? 0};
        }
        return lib;
    }

    private async verifySnapshot(s:KeepLibrary, items:Item[], generation:number, promotion?:Map<string,Item>) {
        const active = promotion || new Map(s.bindings.filter(b=>!b.removed).map(b=>[b.key,b]));
        if (!promotion && s.bindings.some(b=>!b.removed && !b.revision)) throw new Error(localize("请先完成同步"));
        if (active.size !== items.length || new Set(items.map(i=>i.key)).size !== items.length)
            throw new Error("本地和云端文件数量不一致，请先完成同步");
        for (const item of items) {
            const b = active.get(item.key);
            if (!b || item.kind!==b.kind || item.path!==b.path || item.hash!==b.hash || item.bytes!==b.bytes)
                throw new Error("请先同步最新内容：" + item.path);
        }
        const editors = this.app.workspace.getLeavesOfType("markdown").map(leaf=>leaf.view)
            .filter((view):view is MarkdownView=>view instanceof MarkdownView && !!view.file);
        const saved = await Promise.all(editors.map(view=>this.app.vault.read(view.file!)));
        if (editors.some((view,i)=>view.editor.getValue()!==saved[i])) throw new Error(localize("请先保存编辑中的笔记"));
        this.guard(s);
        if (generation!==this.generation || (!promotion && !s.cursor) || this.driveBusy() || s.conflicts?.length || s.movedOut?.length || s.deferred?.length ||
            s.deleted.length || Object.keys(s.moves).length) throw new Error("本地库发生变化，请先完成同步");
    }

    async switchMode(confirm: (message: string) => Promise<boolean>) {
        const s = this.state;
        if (!s || this.busy || this.store.switchingKeep) throw new Error("请等待同步完成");
        this.busy = true;
        this.store.switchingKeep = true;
        try {
            this.guard(s);
            if (s.movedOut?.length) throw new Error("请先将已移出的笔记移回原同步库");
            if (s.deferred?.length) throw new Error("请先核对待处理的目录或附件");
            if (s.conflicts?.length) throw new Error("切换前请先处理冲突笔记");
            if (s.publication) throw new Error("请先核对发布回执");
            if (!s.transition) {
                if (this.driveBusy() || s.deleted.length || Object.keys(s.moves).length) {
                    throw new Error("请先暂停 OneDrive 并完成待处理的变更");
                }
                const target = s.mode === "A" ? "sync" : "publish_only";
                if (target === "publish_only") {
                    if (s.paused || !s.cursor) throw new Error("请先恢复并完成一次双向同步");
                    if ((await this.checkLibrary(s)).content_sync_state==="paused") throw new Error(localize("云端已暂停同步"));
                    await this.pull(s);
                    await this.refreshRanges(s);
                }
                const generation = this.generation;
                const sources = [...(s.detached || []),...s.bindings];
                const local = await inventory(this.app, { ...s, bindings:sources, mode: "B" }, [vaultScope], this.held);
                if (local.skipped.length) throw new Error("请先核对未同步项：" + local.skipped[0]);
                const known = new Map(local.items.map(item => [item.key, item]));
                const promotion = target==="sync" ? known : undefined;
                await this.verifySnapshot(s,local.items,generation,promotion);
                const recheck = async()=>{
                    const latest = await inventory(this.app,{...s,bindings:sources,mode:"B"},[vaultScope],this.held);
                    if (latest.skipped.length) throw new Error("存在未同步项：" + latest.skipped[0]);
                    await this.verifySnapshot(s,latest.items,generation,promotion);
                };
                for (const b of s.bindings) {
                    if (b.removed) continue;
                    const current = known.get(b.key);
                    if (!current || b.hash !== current.hash || b.path !== current.path)
                        throw new Error("请先处理差异：" + b.path);
                }
                if (target === "sync" && !await confirm("向 SmartKeep 提交整库文件名、目录、摘要和大小以检查容量？此步骤不传正文。")) return;
                const keys = new Map(local.items.map(item => [item.path,item.key]));
                await this.store.save();
                if (promotion) await recheck();
                const current = async()=>{
                    this.guard(s);
                    if (generation!==this.generation || local.items.some(i=>this.held(i.path)))
                        throw new Error("本地库发生变化，请先完成同步");
                };
                const manifest = await this.preflight(s, local.items, keys, "mode_transition",current);
                const request = { target_mode: target, expected_mode_epoch: s.epoch, manifest_preflight_id:manifest };
                const check = await this.api.call(s, "/mode-transition/preflight", "POST", request);
                if (!Array.isArray(check.blocking_items)) throw new Error("缺少切换检查结果");
                if (check.blocking_items.length) {
                    const issue = check.blocking_items[0];
                    const path = known.get(issue?.source_key)?.path;
                    const reason = new Map([
                        ["SNAPSHOT_CHANGED","云端有新变化，请先完成同步"],
                        ["SOURCE_MISMATCH","原发布位置已变化，请先核对来源"],
                        ["CONTENT_MISMATCH","已发布内容与本地不同，请先完成更新"],
                        ["LOCAL_SNAPSHOT_MISMATCH","两端版本不同，请先核对本地文件和云端原稿"],
                        ["COLLABORATION_ACTIVE","请先处理分享中的协作或待审批申请"],
                        ["OVERLAPPING_RELEASE","存在重叠分享，请先核对目录和单篇分享范围"],
                        ["EXTERNAL_ATTACHMENT","引用了分享范围外的附件，请先核对附件位置"],
                        ["PRIVATE_SHARE_CHANGED","云端私稿的分享状态已改变，请先核对权限"],
                        ["NOTE_STORAGE_QUOTA_EXCEEDED","SmartKeep 空间不足，请先核对可用容量"]
                    ]).get(issue?.code);
                    throw new Error("暂时无法迁移，" + (reason || "请先核对容量、发布权限和附件") + (path ? " · "+path : ""));
                }
                {
                    const releases = new Map(s.releases.map(r=>[r.id,r]));
                    if (!Array.isArray(check.release_ids) || !Array.isArray(check.source_keys) ||
                        check.release_ids.length!==releases.size || check.source_keys.length!==releases.size ||
                        check.release_ids.some((key:string,i:number)=>{
                            const range = releases.get(key);
                            const root = known.get(check.source_keys[i]);
                            return !range || !root || range.path!==root.path || range.kind!==root.kind || !releases.delete(key);
                        })) throw new Error("分享范围已变更，请重新同步");
                }
                const prompt = target === "sync"
                    ? "切换为 SmartKeep 双向同步，当前库全部受支持文件将上传。已有分享转入同步目录后清理旧副本。"
                    : "停止双向同步，未分享资料保留在云端并保持私有。" + (s.releases.length ? "以下分享改由本地维护，云端只读。已分享目录的新增笔记也会自动发布。\n" + s.releases.map(r=>"• "+(r.path || localize("整个知识库"))).join("\n")+"\n" : "");
                if (!await confirm(prompt + " 本地共 " + local.items.length + " 项，当前分享 " + s.releases.length + " 项。")) return;
                this.guard(s);
                const pending = { key: newId("transition"), target } as NonNullable<KeepLibrary["transition"]>;
                pending.roots = check.source_keys.map((key:string,i:number)=>({
                    key,release:check.release_ids[i]
                }));
                const pre = id(check.preflight_id);
                let staging: string | undefined;
                if (target === "sync") {
                    const route = "/mode-transition/" + pre + "/staging";
                    const stage = await this.api.explicit(s,"mode_transition_stage",request,route,{
                        manifest_preflight_id:manifest, expected_mode_epoch:s.epoch
                    },undefined,recheck);
                    staging = id(stage.staging_id);
                    const rank = { folder:0, attachment:1, note:2 };
                    const assets = new Map<string,string>();
                    pending.staged = [];
                    for (const item of local.items.sort((a,b)=>rank[a.kind]-rank[b.kind] || a.path.length-b.path.length)) {
                        const staged = await this.upload(s,item,keys.get(parent(item.path)) || null,manifest,assets,route+"/"+staging);
                        if (!staged) throw new Error("私有暂存未完成");
                        pending.staged.push(staged);
                    }
                }
                this.guard(s);
                if (s.deleted.length || Object.keys(s.moves).length || this.driveBusy()) throw new Error("本地库发生变化，请重试");
                const body = { preflight_id: pre, staging_id: staging, expected_mode_epoch: s.epoch };
                const wasPaused = s.paused;
                let unsent = false;
                s.paused = true;
                pending.digest = await sha256Text(JSON.stringify(body));
                s.transition = pending;
                await this.store.save();
                try {
                    const receipt = await this.api.explicit(s, "mode_transition", request,
                        "/mode-transition/commit", body, pending.key, async()=>{
                            unsent = true;
                            await recheck();
                            unsent = false;
                        });
                    pending.operation = id(receipt.operation_id);
                    await this.store.save();
                } catch (error) {
                    if (unsent || (error instanceof KeepError && [400,403,409,412,422].includes(error.status))) {
                        s.paused = wasPaused;
                        delete s.transition;
                        await this.store.save();
                    }
                    throw error;
                }
            }
            const pending = s.transition!;
            const receipt = pending.operation ? await this.api.call(s,"/operations/"+id(pending.operation))
                : await this.api.receipt(s,pending.key,"mode_transition",pending.digest);
            if (!pending.operation && receipt.state === "abandoned") {
                delete s.transition;
                await this.store.save();
                throw new Error("切换请求未送达，已阻止迟到请求，请重新预览");
            }
            if (receipt.request_key !== pending.key || receipt.previous_mode_epoch !== s.epoch ||
                (pending.operation && pending.operation !== receipt.operation_id)) throw new Error("迁移回执与请求不符");
            if (receipt.state === "failed") {
                delete s.transition;
                await this.store.save();
                throw new Error("迁移失败，原库已暂停，请核对后恢复");
            }
            if (pending.recoveryEpoch && pending.recoveryEpoch !== receipt.mode_epoch) throw new Error("授权与回执不符");
            if (receipt.state !== "completed" || receipt.mode !== pending.target || receipt.mode_epoch === s.epoch ||
                (pending.operation && pending.operation !== receipt.operation_id)) throw new Error("等待迁移回执，请稍后核对");
            const nextEpoch = id(receipt.mode_epoch);
            if (pending.target==="sync" && pending.roots) {
                const expected = new Set(pending.roots.map(r=>r.release));
                if (!Array.isArray(receipt.inherited_releases) || receipt.inherited_releases.length!==expected.size ||
                    receipt.inherited_releases.some((release:string)=>!expected.delete(release)))
                    throw new Error("迁移回执与已确认的分享范围不符");
            }
            if (pending.target==="publish_only") {
                const roots = pending.roots;
                if (!roots || !Array.isArray(receipt.inherited_releases) || !Array.isArray(receipt.source_keys) ||
                    receipt.inherited_releases.length!==roots.length || receipt.source_keys.length!==roots.length ||
                    roots.some((r,i)=>r.key!==receipt.source_keys[i] || r.release!==receipt.inherited_releases[i]))
                    throw new Error("迁移回执与已确认的分享范围不符");
                const scopes = roots.map(r=>s.bindings.find(b=>b.key===r.key && !b.removed)!);
                if (scopes.some(b=>!b)) throw new Error("缺少迁移前的分享来源");
                const active = (b:Binding)=>scopes.some(root=>b.key===root.key ||
                    (root.kind==="folder" && b.path.startsWith(root.path+"/")));
                s.detached = s.bindings.filter(b=>!b.removed && !active(b) && !s.moves[b.key] && !s.deleted.includes(b.key));
                s.bindings = s.bindings.filter(active);
                const kept = new Set(s.bindings.map(b=>b.key));
                s.deleted = s.deleted.filter(k=>kept.has(k));
                for (const k of Object.keys(s.moves)) if (!kept.has(k)) delete s.moves[k];
                for (const k of Object.keys(s.feedbackCounts || {})) if (!kept.has(k.slice(5))) delete s.feedbackCounts![k];
            } else delete s.detached;
            s.epoch = nextEpoch;
            for (const item of pending.staged || []) this.bind(s, {...item, revision:""});
            s.mode = pending.target === "sync" ? "B" : "A";
            s.cursor = "";
            s.releases = [];
            delete s.transition;
            this.status = "切换完成，请重新授权目标模式并核对文件";
            await this.store.save();
            await this.api.disconnect();
        } finally {
            this.store.switchingKeep = false;
            this.busy = false;
            this.changed();
        }
    }

    async pause() {
        if (this.busy || !this.state) throw new Error("操作正在进行，请稍后暂停");
        this.state.paused = true;
        this.failed = false;
        await this.store.save();
        this.changed();
    }

    async disconnect() {
        if (this.connecting) throw new Error(localize("正在连接 SmartKeep"));
        if (this.state?.publication) throw new Error("请先核对发布回执");
        await this.pause();
        await this.api.disconnect();
        delete this.store.settings.local.keep;
        this.connectionChanged();
        await this.store.save();
    }

    private async downloadOriginal(s:KeepLibrary,asset:string) {
        const ticket = await this.api.call(s,"/assets/"+id(asset)+"/original");
        const data = (await requestUrl({url:assetUrl(ticket.url)})).arrayBuffer;
        if (data.byteLength!==ticket.size_bytes || await sha256Bytes(data)!==ticket.sha256)
            throw new Error("原件校验失败");
        this.guard(s);
        return data;
    }

    async restoreMissing(s:KeepLibrary,root:Binding) {
        if (this.busy || s.mode!=="B" || s.transition || s.publication || !s.bindings.includes(root) ||
            root.kind==="note" || !s.deleted.includes(root.key)) throw new Error("请先刷新待处理项");
        this.busy = true;
        try {
            this.guard(s);
            const affected = s.bindings.filter(b=>!b.removed && (b===root ||
                (root.kind==="folder" && b.path.startsWith(root.path+"/")))).sort((a,b)=>a.path.length-b.path.length);
            const vault = this.app.vault;
            for (const b of affected) {
                if (!allowedPath(b.path) || this.held(b.path) || s.moves[b.key] || !s.deleted.includes(b.key))
                    throw new Error("本地目录已变化，请核对："+b.path);
                const row = await this.api.call(s,"/objects/"+id(b.key));
                if (row.source_key!==b.key || row.revision!==b.revision || row.kind!==b.kind || row.state!=="active")
                    throw new Error("云端版本已变化，请核对："+b.path);
                const existing = vault.getAbstractFileByPath(b.path);
                if (existing) {
                    if (b.kind==="folder" ? !(existing instanceof TFolder) :
                        !(existing instanceof TFile) || ![b.hash,b.localHash].includes(await sha256Bytes(await vault.readBinary(existing))))
                        throw new Error("已有不同内容，已停止恢复："+b.path);
                    continue;
                }
                const data = b.kind==="attachment" ? await this.downloadOriginal(s,row.asset_ids?.[0]) :
                    b.kind==="note" && typeof row.markdown==="string" ? new TextEncoder().encode(row.markdown).buffer : undefined;
                if (b.kind!=="folder" && (!data || await sha256Bytes(data)!==b.hash))
                    throw new Error("云端原件与本地记录不符："+b.path);
                this.guard(s);
                if (vault.getAbstractFileByPath(b.path) || s.moves[b.key] || this.held(b.path))
                    throw new Error("恢复期间文件已变化："+b.path);
                if (b.kind==="folder") await vault.createFolder(b.path);
                else await vault.createBinary(b.path,data!);
            }
            const paths = new Set(affected.map(b=>b.path));
            const watch = this.restoring = {path:root.path,changed:false};
            const checked = new Map<string,TFolder|TFile>();
            const restoredCopies:Binding[] = [];
            for (const b of affected) {
                const file = vault.getAbstractFileByPath(b.path);
                if (s.moves[b.key] || this.held(b.path) || (b.kind==="folder" ? !(file instanceof TFolder) :
                    !(file instanceof TFile) || ![b.hash,b.localHash].includes(await sha256Bytes(await vault.readBinary(file)))))
                    throw new Error("恢复内容已变化："+b.path);
                if (b.localHash && file instanceof TFile && await sha256Bytes(await vault.readBinary(file))===b.hash) restoredCopies.push(b);
                checked.set(b.path,file as TFolder|TFile);
            }
            this.guard(s);
            if (watch.changed || affected.some(b=>vault.getAbstractFileByPath(b.path)!==checked.get(b.path) ||
                    s.moves[b.key] || this.held(b.path) || !s.deleted.includes(b.key)) ||
                (root.kind==="folder" && vault.getAllLoadedFiles().some(file=>
                    file.path.startsWith(root.path+"/") && !paths.has(file.path))))
                throw new Error("恢复核对期间文件发生变化，仍暂停此项同步");
            for (const b of restoredCopies) delete b.localHash;
            const done = new Set(affected.map(b=>b.key));
            s.deleted = s.deleted.filter(key=>!done.has(key));
            this.status = "已从 SmartKeep 恢复到本机："+root.path;
            await this.store.save();
        } finally {
            this.restoring = undefined;
            this.busy = false;
            this.changed();
        }
    }

    async currentLink(range:KeepLibrary["releases"][number]) {
        const s = this.state;
        if (!s || this.busy || s.transition || s.publication || !s.releases.includes(range))
            throw new Error(localize("请先刷新分享状态"));
        this.busy = true;
        try {
            this.guard(s);
            await this.refreshRanges(s);
            this.guard(s);
            const current = s.releases.find(r=>r.id===range.id);
            if (!current || current.path!==range.path || current.kind!==range.kind ||
                current.revision!==range.revision || current.url!==range.url)
                throw new Error("分享已变更，请核对最新状态后再复制");
            return current.url;
        } finally {
            this.busy = false;
            this.changed();
        }
    }

    async refreshSharing() {
        const s = this.state;
        if (!s || this.busy || s.transition || s.publication) throw new Error("请先核对当前操作");
        this.busy = true;
        try {
            this.guard(s);
            const pending = await this.refreshRanges(s);
            this.status = pending ? "已刷新本机分享。另有 "+pending+" 项分享尚未同步到本机，恢复同步后可查看。" : "已刷新分享权限";
        } finally {
            this.busy = false;
            this.changed();
        }
    }

    async refreshRanges(s: KeepLibrary) {
        let pending = 0;
        const ranges: KeepLibrary["releases"] = [];
        let cursor = "";
        do {
            const page = await this.api.call(s, "/releases" + (cursor ? "?cursor=" + encodeURIComponent(cursor) : ""));
            for (const release of page.items) {
                if (release.state !== "active") continue;
                const target = release.target || release.active_sources?.find((v: any) => v.share_id === release.share_id);
                if (!target || !["library", "folder", "note"].includes(target.kind) ||
                    (target.kind === "library" && target.source_key !== s.library)) throw new Error("分享范围缺少来源");
                const binding = s.bindings.find(b => b.key === target.source_key && !b.removed);
                if (s.mode==="B" && s.paused && target.kind!=="library" && !binding) {
                    // While content is paused, never infer an unbound object's identity from its title.
                    id(target.source_key);
                    pending++;
                    continue;
                }
                if (target.kind !== "library" && (!binding || binding.kind !== target.kind || !allowedPath(binding.path))) {
                    throw new Error("分享来源与本机绑定不匹配，请核对原设备");
                }
                ranges.push({ access: ["protected","public"].includes(release.access_kind) ? release.access_kind : undefined,
                    id: id(release.release_id), revision: release.share_revision,
                    url: assetUrl(release.url), kind: target.kind === "library" ? "vault" : target.kind,
                    path: binding ? s.moves[binding.key] || binding.path : "", paused: !!release.paused });
            }
            cursor = page.next_cursor;
        } while (cursor);
        this.guard(s);
        s.releases = ranges;
        await this.store.save();
        return pending;
    }

    async compare(s:KeepLibrary,key:string):Promise<ConflictPreview> {
        this.guard(s);
        const old = s.bindings.find(b=>b.key===key && !b.removed && b.kind==="note");
        if (!old || !s.conflicts?.includes(key) || s.moves[key] || s.deleted.includes(key) ||
            this.held(old.path) || s.mode!=="B") throw new Error("请先重新同步");
        const remote = await this.api.call(s,"/objects/"+id(key));
        this.guard(s);
        const file = this.app.vault.getAbstractFileByPath(old.path);
        if (!(file instanceof TFile) || remote.source_key!==key || remote.kind!=="note" ||
            remote.state!=="active" || typeof remote.markdown!=="string") throw new Error("笔记已变化，请重新同步");
        const local = await this.app.vault.read(file);
        this.guard(s);
        const folder = s.bindings.find(b=>b.kind==="folder" && !b.removed && b.path===parent(old.path));
        if (!remote.revision || remote.name!==name(old) || (parent(old.path) && !folder) ||
            (remote.parent_source_key || null)!==(folder?.key || null)) throw new Error("云端位置已变化，请重新同步");
        return {local,cloud:remote.markdown,revision:remote.revision,binding:old,file,path:old.path};
    }

    async resolveConflict(s:KeepLibrary,preview:ConflictPreview,result:string) {
        const {binding,local,cloud,path,file,revision} = preview;
        const key = binding.key;
        if (this.busy) throw new Error("正在同步，请稍后重试");
        const check = ()=>{
            this.guard(s);
            if (s.mode!=="B" || s.paused || s.publication || s.transition || !s.bindings.includes(binding) ||
                !s.conflicts?.includes(key) || s.moves[key] || s.deleted.includes(key) ||
                this.held(path) || heldPaths(s)(path) || binding.path!==path || file.path!==path ||
                this.app.vault.getAbstractFileByPath(path)!==file) throw new Error("文件状态已改变，请重新对比");
            for (const {view} of this.app.workspace.getLeavesOfType("markdown"))
                if (view instanceof MarkdownView && view.file===file && view.editor.getValue()!==local)
                    throw new Error("请先保存编辑中的笔记，再重新对比");
        };
        this.busy = true;
        try {
            check();
            const baseline = {...binding,revision,hash:await sha256Text(cloud),bytes:new TextEncoder().encode(cloud).length};
            if (local!==result) await this.preserve(s,binding,new TextEncoder().encode(local).buffer,"本地");
            if (cloud!==result) await this.preserve(s,binding,new TextEncoder().encode(cloud).buffer,"SmartKeep");
            check();
            const fresh = await this.compare(s,key);
            check();
            if (fresh.revision!==revision || fresh.cloud!==cloud || fresh.local!==local)
                throw new Error("对比后内容已变化，请重新对比");
            // Even a local choice must compare atomically against the file that was reviewed.
            await this.app.vault.process(file,current=>{
                check();
                if (current!==local) throw new Error("写入前内容已变化，请重新对比");
                return result;
            });
            this.guard(s);
            if (s.deleted.includes(key) || s.moves[key] || file.path!==path ||
                this.app.vault.getAbstractFileByPath(path)!==file) throw new Error("文件已变化，请重新同步");
            // A later cloud edit must conflict with the reviewed revision on the normal conditional upload.
            this.bind(s,baseline);
            await this.store.save();
        } finally { this.busy = false; }
        await this.run();
    }

    async importLegacyFeedback(s:KeepLibrary, release:string, assertion:string, check:()=>Promise<void>) {
        this.guard(s);
        const range = s.releases.find(r=>r.id===release);
        const revision = range?.revision;
        if (!revision || !range || !["note","folder"].includes(range.kind) ||
            !["public","protected"].includes(range.access || "")) throw new Error("请刷新分享状态后重试");
        const access = range.access;
        return this.api.explicit(s,"feedback_import",{release_id:release},"/releases/"+id(release)+"/feedback_import",
            {expected_share_revision:revision,export_assertion:assertion},newId("feedback"),async()=>{
                await check();
                this.guard(s);
                if (!s.releases.includes(range) || range.revision!==revision || range.access!==access) throw new Error("分享已变化，请重新预览");
            });
    }

    async feedback(s:KeepLibrary,key:string,before?:number) {
        this.guard(s);
        const subject = s.bindings.find(b=>b.key===key && b.kind==="note" && !b.removed);
        if (!subject || s.movedOut?.includes(key)) throw new Error("该笔记尚未同步或已移除");
        const page = await this.api.call(s,"/objects/"+id(key)+"/feedback"+(before ? "?before="+encodeURIComponent(before) : ""));
        this.guard(s);
        if (!Number.isSafeInteger(page.open) || page.open<0 || !Array.isArray(page.items))
            throw new Error("读者意见响应异常");
        (s.feedbackCounts ||= {})["note:"+key] = page.open;
        await this.store.save();
        this.changed();
        return page;
    }

    async resolveFeedback(s:KeepLibrary,key:string,item:{id:number;revision:string}) {
        this.guard(s);
        if (!item.revision || s.movedOut?.includes(key) || !s.bindings.some(b=>b.key===key && !b.removed && b.kind==="note"))
            throw new Error("请刷新读者意见后重试");
        const response = await this.api.call(s,"/objects/"+id(key)+"/feedback/"+id(String(item.id))+"/resolve","POST",{},item.revision);
        if (response.resolved !== true) throw new Error("意见状态尚未确认");
    }

    private async snapshot(s:KeepLibrary) {
        const items:CloudItem[] = [];
        const seen = new Set<string>();
        let token = "";
        for (;;) {
            const page = await this.api.call(s,"/snapshot"+(token?"?page_token="+encodeURIComponent(token):""));
            this.guard(s);
            if ((page.mode_epoch && page.mode_epoch!==s.epoch) || !Array.isArray(page.items))
                throw new Error(localize("两端内容已变化，请重新预览"));
            items.push(...page.items);
            token = page.next_page_token;
            if (!token && page.changes_cursor) return {items,changes_cursor:page.changes_cursor};
            if (!token || seen.has(token)) throw new Error(localize("云端目录信息不完整，请重新预览"));
            seen.add(token);
        }
    }

    private async pull(s: KeepLibrary, firstPage?:{items:CloudItem[]; changes_cursor:string}) {
        for (const key of new Set([...(s.conflicts || []),...(s.deferred || [])])) {
            const current = await this.api.call(s,"/objects/"+id(key));
            if (current.source_key!==key) throw new Error("冲突对象不匹配");
            await this.receive(s,current);
        }
        let pageToken = "";
        // A copy may be withdrawn before this device reads its create event, even across pages.
        const pendingCopies = new Set<string>();
        const feedbackKeys = new Set<string>();
        let cursor = s.cursor;
        let more = true;
        while (more) {
            this.guard(s);
            const snapshot = !cursor;
            const url = snapshot ? "/snapshot" + (pageToken ? "?page_token=" + encodeURIComponent(pageToken) : "")
                : "/changes?cursor=" + encodeURIComponent(cursor);
            let page;
            try {
                page = snapshot && firstPage ? firstPage : await this.api.call(s, url);
                firstPage = undefined;
            }
            catch (e) {
                if (!snapshot && e instanceof KeepError && e.status === 410) { cursor = ""; pendingCopies.clear(); feedbackKeys.clear(); continue; }
                throw e;
            }
            if (page.mode_epoch && page.mode_epoch !== s.epoch) throw new Error("同步模式已改变");
            const rows: CloudItem[] = [];
            if (snapshot) {
                if (s.mode === "B") rows.push(...page.items);
                else for (const item of page.items) {
                    const old = s.bindings.find(b => b.key === item.source_key);
                    if (!old || old.revision !== item.revision) throw new Error("本地缺少对应发布版本，请先核对原设备");
                    if (old.kind==="note" && !old.removed && Number.isSafeInteger(item.feedback_open) && item.feedback_open>=0)
                        (s.feedbackCounts ||= {})["note:"+old.key] = item.feedback_open;
                }
            }
            else for (const event of page.events) {
                if (event.mode_epoch !== s.epoch) throw new Error("旧设备事件已停止");
                if (s.mode === "A" && event.type === "release.copy_removed") {
                    const old = s.bindings.find(b => b.key === event.source_key);
                    if (event.data?.state === "removed") {
                        pendingCopies.delete(event.source_key);
                        if (old) this.bind(s, { ...old, removed:true, revision:event.revision });
                    }
                    continue;
                }
                if (event.type.startsWith("feedback.")) {
                    feedbackKeys.add(id(event.source_key));
                    continue;
                }
                if (!/^(note|folder|attachment)\./.test(event.type)) continue;
                if (s.mode==="A") { pendingCopies.add(id(event.source_key)); continue; }
                const current = await this.api.call(s, "/objects/" + id(event.source_key));
                if (current.source_key !== event.source_key) throw new Error("事件与对象不匹配");
                rows.push(current);
            }
            if (s.mode==="A" && !snapshot) {
                if (page.has_more) {
                    if (!page.next_cursor || cursor===page.next_cursor) throw new Error("缺少有效的同步进度");
                    cursor = page.next_cursor;
                    continue;
                }
                for (const key of pendingCopies) {
                    const current = await this.api.call(s,"/objects/"+key);
                    if (current.source_key!==key) throw new Error("事件与对象不匹配");
                    rows.push(current);
                }
            }
            for (const row of rows) await this.receive(s, row);
            for (const key of feedbackKeys) {
                if (s.movedOut?.includes(key)) continue;
                if (!s.bindings.some(b=>b.key===key && !b.removed && b.kind==="note")) continue;
                try { await this.feedback(s,key); }
                catch (e) {
                    if (!(e instanceof KeepError && e.status===404)) throw e;
                    if (s.feedbackCounts) delete s.feedbackCounts["note:"+key];
                }
            }
            feedbackKeys.clear();
            pageToken = page.next_page_token;
            more = snapshot ? !!pageToken : !!page.has_more;
            if (!pageToken) {
                const next = snapshot ? page.changes_cursor : page.next_cursor;
                if (!next || (more && next === cursor)) throw new Error("缺少有效的同步进度");
                s.cursor = cursor = next;
            }
            await this.store.save();
        }
    }

    private defer(s:KeepLibrary,key:string) {
        if (!(s.deferred ||= []).includes(key)) s.deferred.push(key);
    }

    recoveries(s:KeepLibrary) {
        return (this.store.settings.local.keepRecoveries || []).filter(r=>r.site===s.site && r.library===s.library);
    }

    private async recoveryBytes(hash:string) {
        if (!/^[a-f0-9]{64}$/.test(hash)) throw new Error("恢复标识无效");
        const bytes = await this.app.vault.adapter.readBinary(".suite-recovery/smartmd-keep/"+hash+".bin");
        if (await sha256Bytes(bytes)!==hash) throw new Error("本机恢复副本校验失败");
        return bytes;
    }

    async readRecovery(s:KeepLibrary,r:KeepRecovery) {
        if (this.state!==s || !this.recoveries(s).includes(r)) throw new Error("请刷新本机恢复记录");
        const bytes = await this.recoveryBytes(r.hash);
        if (this.state!==s) throw new Error(localize("库已切换"));
        return new TextDecoder("utf-8",{fatal:true,ignoreBOM:true}).decode(bytes);
    }

    private async preserve(s:KeepLibrary,b:Binding,data:ArrayBuffer,source?:KeepRecovery["source"]) {
        const hash = await sha256Bytes(data);
        const adapter = this.app.vault.adapter;
        const dir = ".suite-recovery/smartmd-keep";
        for (const name of [".suite-recovery",dir]) if (!await adapter.exists(name)) await adapter.mkdir(name);
        const file = dir+"/"+hash+".bin";
        if (!await adapter.exists(file)) await adapter.writeBinary(file,data);
        await this.recoveryBytes(hash);
        this.guard(s);
        if (!this.recoveries(s).some(r=>r.key===b.key && r.path===b.path && r.hash===hash))
            (this.store.settings.local.keepRecoveries ||= []).push({
                site:s.site,library:s.library,key:b.key,path:b.path,hash,time:Date.now(),source
            });
        await this.store.save();
    }

    private async receive(s: KeepLibrary, row: CloudItem, ancestors = new Set<string>()) {
        const key = id(row.source_key);
        const old = s.bindings.find(b => b.key === key);
        const removed = row.state === "trashed" || row.state === "purged";
        if (row.state==="moved_out" && row.kind==="note" && row.revision && s.mode==="B") {
            if (!old || old.removed) return;
            if (old.kind!=="note") throw new Error("移出对象类型不符");
            if (!(s.movedOut ||= []).includes(key)) s.movedOut.push(key);
            if (s.feedbackCounts) delete s.feedbackCounts["note:"+key];
            s.conflicts = s.conflicts?.filter(k=>k!==key);
            s.deferred = s.deferred?.filter(k=>k!==key);
            await this.store.save();
            return;
        }
        if (!row.revision || !["note","attachment","folder"].includes(row.kind) ||
            !["active","trashed","purged"].includes(row.state)) throw new Error("云端对象异常");
        if (row.kind==="note" && !removed && typeof row.feedback_open==="number" &&
            Number.isSafeInteger(row.feedback_open) && row.feedback_open>=0)
            (s.feedbackCounts ||= {})["note:"+key] = row.feedback_open;
        if (old?.revision === row.revision || (removed && !old)) {
            if (s.deferred) s.deferred = s.deferred.filter(k=>k!==key);
            return;
        }
        const verifyRemoval = async()=>{
            const latest = await this.api.call(s, "/objects/" + key);
            if (latest.source_key !== key || latest.state !== row.state || latest.revision !== row.revision) {
                throw new Error("云端删除状态已改变，正在等待重新核对");
            }
        };
        if (removed && old && !old.removed && s.mode==="B") await verifyRemoval();
        if (s.mode === "A") {
            if (old && !removed) throw new Error("其他设备更新了发布稿，请核对本地版本：" + old.path);
            if (old) old.removed = true;
            return;
        }
        const findParent = ()=>s.bindings.find(b => b.key === row.parent_source_key && b.kind === "folder" && !b.removed);
        if (!removed && row.parent_source_key && !findParent()) {
            const parentKey = id(row.parent_source_key);
            ancestors.add(key);
            if (ancestors.has(parentKey)) throw new Error("云端目录存在循环");
            const folder = await this.api.call(s,"/objects/"+parentKey);
            if (folder.source_key!==parentKey || folder.kind!=="folder" || folder.state!=="active")
                throw new Error("无法确认上级目录");
            await this.receive(s,folder,ancestors);
            if (s.deferred?.includes(parentKey)) { this.defer(s,key); return; }
        }
        const directory = findParent();
        if (!removed && row.parent_source_key && !directory) throw new Error("等待上级目录同步");
        if (!removed && (!row.name || row.name.includes("/") || !allowedPath(row.name))) throw new Error("云端文件名无效");
        const path = removed ? old!.path : (directory ? directory.path + "/" : "") + row.name + (row.kind === "note" ? ".md" : "");
        if (!allowedPath(path) || this.held(path) || (old && this.held(old.path))) throw new Error("笔记尚待确认：" + path);
        const blocked = heldPaths({...s,movedOut:s.movedOut?.filter(k=>k!==key),deferred:s.deferred?.filter(k=>k!==key)});
        if (blocked(path) || (old && blocked(old.path))) {
            this.defer(s,key);
            return;
        }
        let data: ArrayBuffer | undefined;
        if (!removed && row.kind === "note") {
            if (typeof row.markdown !== "string") throw new Error("云端正文不完整");
            data = new TextEncoder().encode(row.markdown).buffer;
        } else if (!removed && row.kind === "attachment") {
            data = await this.downloadOriginal(s,row.asset_ids?.[0] || "");
        }
        if (!removed && s.bindings.some(b => b.key !== key && !b.removed && b.path === path)) {
            throw new Error("目标路径仍属于另一篇笔记：" + path);
        }
        const next: Binding = { key, kind: row.kind, path, revision: row.revision, removed,
            hash: data ? await sha256Bytes(data) : "", bytes: data?.byteLength || 0, asset: row.kind==="attachment" ? row.asset_ids?.[0] : undefined };
        this.applying.add(path);
        try {
            this.guard(s);
            const receipt = s.pendingImages?.["image:"+key];
            if (receipt && !removed && next.kind==="attachment" && next.asset===receipt.asset &&
                next.path===receipt.path && next.hash===receipt.hash && next.hash!==receipt.localHash &&
                old?.revision===receipt.base && (old ? !old.removed && old.kind==="attachment" : s.pendingKeys["path:"+path]===key)) {
                const file = this.app.vault.getAbstractFileByPath(path);
                if (file instanceof TFile) {
                    const digest = await sha256Bytes(await this.app.vault.readBinary(file));
                    this.guard(s);
                    if (digest!==receipt.localHash || file.path!==path || this.app.vault.getAbstractFileByPath(path)!==file ||
                        s.deleted.includes(key) || s.moves[key] || this.held(path))
                        throw new DivergedAsset("保留本地原图");
                    next.localHash = digest;
                    this.bind(s,next);
                    await this.store.save();
                    return;
                }
            }
            const pendingDelete = !removed && old && old.kind==="note" && s.deleted.includes(key);
            await applyRemote(this.app, s, next, data, () => {
                this.guard(s);
                if (this.held(path) || s.moves[key]) throw new Error("文件状态已变化：" + path);
            }, this.protect, bytes=>this.preserve(s,old!,bytes), verifyRemoval);
            if (pendingDelete) s.deleted = s.deleted.filter(k=>k!==key);
            this.bind(s, next);
            await this.store.save();
        } catch (error) {
            if (error instanceof DivergedAsset) {
                this.defer(s,key);
                await this.store.save();
                return;
            }
            if (!(error instanceof DivergedNote)) throw error;
            if (!(s.conflicts ||= []).includes(key)) s.conflicts.push(key);
            await this.store.save();
        } finally { this.applying.delete(path); }
    }

    private bind(s: KeepLibrary, next: Binding) {
        if (s.movedOut) s.movedOut = s.movedOut.filter(k=>k!==next.key);
        s.bindings = s.bindings.filter(b => b.key !== next.key);
        s.bindings.push(next);
        if (s.deferred) s.deferred = s.deferred.filter(key=>key!==next.key);
        if (s.conflicts) s.conflicts = s.conflicts.filter(key=>key!==next.key);
        if (next.removed || s.moves[next.key] === next.path) delete s.moves[next.key];
        if (s.pendingImages) delete s.pendingImages["image:"+next.key];
        delete s.pendingKeys["path:" + next.path];
        if (next.removed && s.feedbackCounts) delete s.feedbackCounts["note:"+next.key];
        if (next.removed) s.deleted = s.deleted.filter(k => k !== next.key);
    }

    private async preflight(s: KeepLibrary, changed: Item[], keys: Map<string,string>, purpose: string, beforeSend?:()=>Promise<void>) {
        const revisions = purpose==="mode_transition" && s.mode==="B" ? new Map(s.bindings.map(b=>[b.key,b.revision])) : undefined;
        let preflight = "";
        for (let start = 0; start < Math.max(1,changed.length); start += 200) {
            const page = await this.api.call(s, "/preflight", "POST", {
                purpose, preflight_id: preflight || undefined,
                batch_index: start / 200, final_batch: start + 200 >= changed.length, base_cursor: s.cursor,
                manifest: changed.slice(start, start + 200).map(item => ({
                    source_key: item.key, kind: item.kind, parent_source_key: keys.get(parent(item.path)) || null,
                    name: name(item), size_bytes: item.bytes, sha256: item.hash, revision: revisions?.get(item.key)
                }))
            },undefined,undefined,undefined,undefined,beforeSend);
            preflight = id(page.preflight_id);
            if (page.complete === false && start + 200 >= changed.length) throw new Error("预检未完成");
            const usage = page.usage;
            s.usage = usage;
            if (page.items.some((v: any) => v.status === "blocked") ||
                (usage.estimated_additional_bytes > 0 &&
                    usage.used_bytes + (usage.reserved_bytes ?? 0) + usage.estimated_additional_bytes > usage.limit_bytes)) {
                throw new Error(localize("空间或文件超出限制。请检查可用容量和附件大小后重试。"));
            }
        }
        return preflight;
    }

    private async normalizePicture(s:KeepLibrary,bytes:ArrayBuffer,path:string,sourceHash:string,retryPng=false) {
        this.guard(s);
        const mime = pictureMime(path);
        if (!mime || s.paused || s.mode!=="B" || await sha256Bytes(bytes)===sourceHash)
            throw new PictureRejected("静态图片压缩失败或格式不符，未上传原图");
        let result;
        try {
            result = await this.api.call(s,"/images/normalize","POST",{bytes,mime});
        } catch (error) {
            if (retryPng && mime==="image/png" && error instanceof KeepError && error.status===422) return null;
            if (error instanceof KeepError && [413,415,422].includes(error.status))
                throw new PictureRejected("静态图片压缩失败或格式不符，未上传原图");
            throw error;
        }
        this.guard(s);
        if (result.mime!==mime || !(result.bytes instanceof ArrayBuffer) || !result.bytes.byteLength ||
            result.bytes.byteLength>2*1024*1024 || typeof result.proof!=="string" || !/^[a-f0-9]{64}$/.test(result.proof) ||
            await sha256Bytes(result.bytes)!==result.sha256)
            throw new Error(localize("图片压缩回执校验失败"));
        if (result.sha256===sourceHash) throw new PictureRejected("静态图片压缩失败或格式不符，未上传原图");
        return {bytes:result.bytes as ArrayBuffer, proof:result.proof as string};
    }

    private async upload(s: KeepLibrary, item: Item, parentKey: string | null, preflight: string,
                         assets: Map<string,string>, prefix = "", preparation?:string, cached?:{bytes:ArrayBuffer;proof:string}) {
        this.guard(s);
        const old = prefix ? undefined : s.bindings.find(b => b.key === item.key);
        if (s.deleted.includes(item.key)) throw new Error("本地来源已删除，不能复用原发布身份：" + item.path);
        if (old && old.path === item.path && old.hash === item.hash) return;
        const body: Record<string,unknown> = { name: name(item), parent_source_key: parentKey };
        if (!old) Object.assign(body, { kind: item.kind, preflight_id: preflight });
        let asset: string | undefined;
        if (item.kind !== "folder") {
            const file = this.app.vault.getAbstractFileByPath(item.path);
            if (!(file instanceof TFile) || this.held(item.path)) throw new Error("文件已变化，请重新检查");
            if (item.kind === "note") {
                const text = await this.app.vault.read(file);
                if (await sha256Text(text) !== item.hash) throw new Error("笔记已变化，稍后重试");
                body.markdown = text;
                const refs = new Set<string>();
                for (const ref of findLocalImages(text)) {
                    if (isRemoteImage(ref)) continue;
                    const target = this.app.metadataCache.getFirstLinkpathDest(ref, file.path);
                    if (target && assets.has(target.path)) refs.add(assets.get(target.path)!);
                }
                body.asset_ids = Array.from(refs);
            } else {
                const source = await this.app.vault.readBinary(file);
                const mime = pictureMime(item.path);
                if (!mime || !item.localHash || await sha256Bytes(source)!==item.localHash || file.path!==item.path)
                    throw new Error(localize("图片已变化，请重新同步"));
                if (!cached || item.hash===item.localHash) throw new Error(localize("图片压缩回执校验失败"));
                const {bytes,proof} = cached;
                if (await sha256Bytes(bytes)!==item.hash || bytes.byteLength!==item.bytes)
                    throw new Error(localize("图片压缩回执校验失败"));
                const ticket = await this.api.call(s, prefix + "/uploads", "POST", {
                    source_key: item.key, size_bytes: item.bytes, sha256: item.hash, mime_type: mime, image_proof: proof,
                    ...(s.mode==="A" && !prefix && !preparation ? {preflight_id:preflight} : {})
                }, undefined, undefined, undefined, preparation);
                this.guard(s);
                const result = await requestUrl({ url: assetUrl(ticket.url), headers: ticket.headers, method: ticket.method, body: bytes });
                const receipt = await this.api.call(s, prefix + "/uploads/" + id(ticket.upload_id) + "/complete", "POST", { etag: result.headers.etag }, undefined, undefined, undefined, preparation);
                if (receipt.sha256 !== item.hash || receipt.size_bytes !== item.bytes) throw new Error("上传回执不一致");
                asset = id(receipt.asset_id);
                assets.set(item.path, asset);
                body.asset_ids = [asset];
            }
        }
        this.guard(s);
        const request = await sha256Text(JSON.stringify([item.key, old?.revision, body, preparation, prefix]));
        if (s.deleted.includes(item.key) || this.held(item.path) || heldPaths(s)(item.path)) throw new Error("文件身份或发布许可已变化");
        if (!prefix && !preparation && asset && item.localHash && s.mode==="B") {
            (s.pendingImages ||= {})["image:"+item.key] = {
                path:item.path,hash:item.hash,localHash:item.localHash,asset,base:old?.revision
            };
            await this.store.save();
            this.guard(s);
            if (s.deleted.includes(item.key) || this.held(item.path) || heldPaths(s)(item.path))
                throw new Error("文件身份或发布许可已变化");
        }
        const row = await this.api.call(s, prefix + "/objects/" + id(item.key), old ? "PATCH" : "PUT", body, old?.revision, undefined, request, preparation, s.mode==="A" ? async()=>{
            this.guard(s);
            if (this.driveRunning() || this.held(item.path) || s.deleted.includes(item.key))
                throw new Error("文件正在同步或等待确认，已暂停上传");
        } : undefined);
        if (row.source_key !== item.key || !row.revision) throw new Error("写入回执与笔记不匹配");
        if (prefix || preparation) return { ...item, revision:row.revision, asset };
        this.bind(s, { ...item, revision: row.revision, asset });
        await this.store.save();
    }

    private markRemoved(s:KeepLibrary,keys:unknown,required?:string) {
        if (!Array.isArray(keys)) throw new Error("未收到发布副本清单，请刷新状态");
        const removed = new Set<string>(keys.map(id));
        if (required && !removed.has(required)) throw new Error("未确认子笔记已移出分享");
        for (const b of s.bindings) if (removed.has(b.key)) this.bind(s,{...b,removed:true});
    }

    private async removeMovedMembers(s:KeepLibrary) {
        for (const b of s.bindings) {
            const destination = s.moves[b.key];
            if (!destination || b.kind!=="note" || b.removed || s.deleted.includes(b.key)) continue;
            const folders = s.releases.filter(r=>r.kind==="folder" && contains(r,b.path));
            if (!folders.length || folders.some(r=>contains(r,destination))) continue;
            if (folders.length!==1 || s.releases.some(r=>r.kind==="note" && r.path===destination))
                throw new Error("存在重叠分享，请核对移出范围：" + b.path);
            const range = folders[0];
            const route = "/releases/"+id(range.id)+"/members/"+id(b.key);
            const request = await sha256Text(JSON.stringify([s.epoch,route,b.revision]));
            const check = async()=>{
                this.guard(s);
                if (s.moves[b.key]!==destination || s.deleted.includes(b.key) || !b.revision ||
                    !s.releases.includes(range) || !s.bindings.includes(b)) throw new Error("移出位置已变化，请刷新分享");
            };
            await check();
            const receipt = await this.api.call(s,route,"DELETE",undefined,b.revision,undefined,request,undefined,check);
            this.guard(s);
            if (receipt.state!=="removed" || receipt.source_key!==b.key) throw new Error("移出分享尚未确认");
            this.markRemoved(s,receipt.removed_source_keys,b.key);
            await this.store.save();
        }
    }

    async changeAccess(range:KeepLibrary["releases"][number], access:AccessKind) {
        const s = this.state;
        if (!s || this.busy || s.transition || s.publication || !s.releases.includes(range) || !range.revision)
            throw new Error("请刷新分享状态后重试");
        this.busy = true;
        try {
            this.guard(s);
            const body = {expected_share_revision:range.revision};
            const key = newId("access");
            const digest = await sha256Text(JSON.stringify(body));
            const result = await this.api.explicit(s,"access",{release_id:range.id},
                "/releases/"+id(range.id)+"/access",body,key,async()=>{
                    this.guard(s);
                    if (!s.releases.includes(range) || s.transition || s.publication) throw new Error("分享状态已变化");
                    s.publication = {key,digest,staged:[],changeId:range.id,access};
                    await this.store.save();
                },access);
            await this.acceptPublication(s,result);
            await this.refreshRanges(s);
            if (!s.releases.some(r=>r.id===range.id && r.access===access && r.revision===result.share_revision))
                throw new Error("分享权限已再次变化，请核对当前状态");
        } finally {
            this.busy = false;
            this.changed();
        }
    }

    async withdraw(s:KeepLibrary, range:KeepLibrary["releases"][number]) {
        this.guard(s);
        if (s.publication || s.transition) throw new Error("请先核对上次操作结果");
        const body = {expected_share_revision:range.revision};
        const digest = await sha256Text(JSON.stringify(body));
        const key = newId("unpublish");
        const result = await this.api.explicit(s,"unpublish",{release_id:range.id},
            "/releases/"+id(range.id)+"/unpublish",body,key,async()=>{
                this.guard(s);
                s.publication = {key,digest,staged:[],withdrawal:{id:range.id,path:range.path}};
                await this.store.save();
            });
        await this.acceptPublication(s,result);
        await this.refreshRanges(s);
    }

    private async acceptPublication(s:KeepLibrary, result:any) {
        const prior = s.publication?.withdrawal;
        if (prior) {
            if (result?.release_id !== prior.id || result.url !== null || result.state !== "unpublished")
                throw new Error("取消发布尚未确认，请核对回执");
            s.releases = s.releases.filter(r=>r.id !== prior.id);
            if (s.mode === "A") {
                // Only drop objects actually removed. Other links can still own the same folder or image.
                this.markRemoved(s,result.removed_source_keys ?? []);
                s.archives = [prior,...(s.archives || []).filter(a=>a.id !== prior.id)];
            }
            delete s.publication;
            await this.store.save();
            return;
        }
        if (!s.publication || result?.state !== "active" || !result.release_id)
            throw new Error("尚未确认发布成功，请核对回执");
        if ((s.publication.changeId && result.release_id!==s.publication.changeId) ||
            (s.publication.access && result.access_kind!==s.publication.access))
            throw new Error("分享权限与预期不符，请核对回执");
        for (const draft of s.publication.staged) this.bind(s,draft);
        delete s.publication;
        await this.store.save();
    }

    async run(confirm?: (summary: string) => Promise<boolean>, publish?: Scope & {access?:AccessKind}, approved?:string) {
        if (this.connecting) throw new Error(localize("正在连接 SmartKeep"));
        if (this.retired) throw new Error(localize("此旧连接已停止同步，原有数据和链接保留。若有未完成的操作，请联系支持人员核对。"));
        const original = this.state;
        try {
            return await this.runPass(confirm,publish,approved);
        } catch (error) {
            // A previous note in the batch may have released the last reference to this image.
            // Refresh events and rebuild the manifest once, without replaying any share action.
            if (publish || !original || original !== this.state || original.mode!=="A" || original.paused ||
                original.transition || original.publication || this.stopped || !(error instanceof KeepError) ||
                error.status!==409 || error.code!=="ATTACHMENT_NOT_READY") throw error;
            await this.runPass();
        }
    }

    async setupPreview(site:KeepLibrary["site"], rows:unknown[]) {
        const empty:KeepLibrary = {site, mode:"B", library:"", device:"", epoch:"", cursor:"", paused:true,
            bindings:[], releases:[], pendingKeys:{}, moves:{}, deleted:[]};
        const scan = await inventory(this.app,empty,[vaultScope],this.held);
        return this.firstSyncPreview(scan.items,scan.skipped,rows as CloudItem[]);
    }

    private async firstSyncPreview(local:Item[], skipped:string[], remote:CloudItem[]) {
        const matches:{item:Item; binding:Binding; markdown:string; winner:"local"|"cloud"|"same"}[] = [];
        const localWins:string[]=[], cloudWins:string[]=[], folders:string[]=[], pictures:string[]=[];
        const invalid = ()=>new Error(localize("云端目录信息不完整，请重新预览"));
        if (new Set(remote.map(r=>id(r.source_key))).size!==remote.length) throw invalid();
        const active = new Map(remote.filter(r=>r.state==="active").map(r=>[r.source_key,r]));
        const uploads = new Set(local.map(item=>item.path));
        const byPath = new Map(local.map(item=>[item.path,item]));
        const downloads:string[] = [], same:string[] = [], conflicts:string[] = [];
        // Keep the preview digest bounded by the number of entries. Serializing the
        // combined Markdown twice can exceed a mobile WebView's memory limit.
        const stamps:string[] = [];
        const hashes = new Map<string,string>();
        for (const row of remote) {
            if (row.state==="active" && row.kind==="note") {
                if (typeof row.markdown!=="string") throw invalid();
                hashes.set(row.source_key,await sha256Text(row.markdown));
            }
            stamps.push(JSON.stringify([row.source_key,row.kind,row.name,row.parent_source_key,row.state,
                row.revision,row.modified_at_ms,hashes.get(row.source_key),row.asset_ids]));
        }
        const seen = new Set<string>();
        const canonical = (path:string)=>path.normalize("NFC").toLowerCase();
        const occupied = new Map(this.app.vault.getAllLoadedFiles().map(file=>[canonical(file.path),file.path]));
        for (const row of active.values()) {
            if (!row.revision || !["note","folder","attachment"].includes(row.kind) ||
                !row.name || row.name.includes("/") || !allowedPath(row.name)) throw invalid();
            const parts = [row.name+(row.kind==="note" ? ".md" : "")];
            let parent = row.parent_source_key;
            const ancestors = new Set<string>();
            while (parent) {
                const folder = active.get(parent);
                if (!folder || folder.kind!=="folder" || ancestors.has(parent))
                    throw new Error(localize("云端目录信息不完整，请重新预览"));
                ancestors.add(parent);
                parts.unshift(folder.name);
                parent = folder.parent_source_key;
            }
            const path = parts.join("/");
            const normalized = canonical(path);
            if (!allowedPath(path) || seen.has(normalized) || (occupied.has(normalized) && occupied.get(normalized)!==path))
                throw new Error(localize("请核对云端路径：")+path);
            seen.add(normalized);
            const item = byPath.get(path);
            uploads.delete(path);
            const file = this.app.vault.getAbstractFileByPath(path);
            if (!item && !file) { downloads.push(path); continue; }
            if (!item || item.kind!==row.kind || this.held(path)) { conflicts.push(path); continue; }
            let winner:"local"|"cloud"|"same"="same";
            const markdown = row.markdown || "";
            let hash = "";
            if (row.kind==="folder" && file instanceof TFolder) folders.push(path);
            else if (row.kind==="attachment" && pictureMime(path) && file instanceof TFile && row.asset_ids?.length===1) {
                pictures.push(path);
                matches.push({item,markdown,winner,binding:{...item,key:row.source_key,revision:row.revision,asset:id(row.asset_ids[0])}});
                continue;
            }
            else if (row.kind==="note" && file instanceof TFile && typeof row.markdown==="string") {
                hash = hashes.get(row.source_key)!;
                if (hash===item.hash) same.push(path);
                else if (typeof row.modified_at_ms==="number" && Number.isSafeInteger(row.modified_at_ms) &&
                    row.modified_at_ms>0 && file.stat.mtime>0) {
                    winner = file.stat.mtime>row.modified_at_ms ? "local" : "cloud";
                    (winner==="local" ? localWins : cloudWins).push(path);
                } else { conflicts.push(path); continue; }
            } else { conflicts.push(path); continue; }
            matches.push({item,markdown,winner,binding:{kind:row.kind,key:row.source_key,path,
                revision:row.revision,hash,bytes:new TextEncoder().encode(markdown).byteLength}});
        }
        const fingerprint = await sha256Text(JSON.stringify([
            local.map(i=>JSON.stringify([i.path,i.kind,i.localHash||i.hash])).sort(),[...skipped].sort(),
            stamps.sort(),localWins.sort(),cloudWins.sort()
        ]));
        const list = (label:string, paths:string[])=>[label+" "+paths.length+localize(" 项"),...paths.map(p=>"  "+p)].join("\n");
        return { matches, fingerprint, blocked:conflicts.length>0, summary: [
            localize("首次同步不会删除文件。同名笔记保留较新版本，时间相同以 SmartKeep 为准。覆盖前会把旧版保存到本机恢复区。"),
            list(localize("用本地版本更新 SmartKeep"),localWins),list(localize("用 SmartKeep 版本更新本地"),cloudWins),
            list(localize("合并同名文件夹"),folders),
            ...(pictures.length ? [list(localize("同名图片，连接后校验。相同则跳过，不同则暂停并保留两端图片"),pictures)] : []),
            list(localize("本地新增，将上传"),[...uploads]),list(localize("云端新增，将下载"),downloads),
            list(localize("同路径同正文"),same),list(localize("同名冲突或待核对"),conflicts),list(localize("本地跳过"),skipped)
        ].join("\n") };
    }

    private async adoptFirstMatches(s:KeepLibrary, plan:Awaited<ReturnType<KeepSync["firstSyncPreview"]>>, generation:number) {
        const check = ()=>{
            this.guard(s);
            if (!s.paused || generation!==this.generation || !this.firstSync)
                throw new Error(localize("本地内容已变化，请重新预览"));
        };
        check();
        // The setup grant deliberately cannot access image bytes. Check metadata
        // with the confirmed library credential before touching any notes.
        for (const {item,binding} of plan.matches) {
            if (item.kind!=="attachment") continue;
            const ticket = await this.api.call(s,"/assets/"+id(binding.asset!)+"/original");
            check();
            if ((ticket.sha256!==item.localHash && ticket.sha256!==item.hash) ||
                !Number.isSafeInteger(ticket.size_bytes) || ticket.size_bytes<=0)
                throw new Error(localize("同名图片内容不同，已暂停。请保留两份并核对：")+item.path);
            binding.hash=ticket.sha256;
            binding.bytes=ticket.size_bytes;
        }
        for (const {item,binding,markdown,winner} of plan.matches) {
            const file = this.app.vault.getAbstractFileByPath(item.path);
            if (item.kind==="folder") {
                if (!(file instanceof TFolder)) throw new Error(localize("本地内容已变化，请重新预览"));
                continue;
            }
            if (!(file instanceof TFile) || this.held(item.path)) throw new Error(localize("本地内容已变化，请重新预览"));
            const original = await this.app.vault.readBinary(file);
            if (await sha256Bytes(original)!==(item.localHash || item.hash)) throw new Error(localize("本地内容已变化，请重新预览"));
            check();
            if (winner==="local") await this.preserve(s,binding,new TextEncoder().encode(markdown).buffer,"SmartKeep");
            if (winner==="cloud") {
                await this.preserve(s,binding,original,"本地");
                check();
                this.applying.add(item.path);
                try {
                    await applyRemote(this.app,{...s,bindings:[{...binding,hash:item.hash}]},binding,new TextEncoder().encode(markdown).buffer,check,this.protect);
                } finally { this.applying.delete(item.path); }
            }
        }
        check();
        for (const {binding} of plan.matches) this.bind(s,binding);
    }

    private async runPass(confirm?: (summary: string) => Promise<boolean>, publish?: Scope & {access?:AccessKind}, approved?:string) {
        const s = this.state;
        if (!s || this.busy || (s.paused && !confirm)) return;
        if (s.transition) throw new Error(localize("请先核对切换结果"));
        if (s.mode==="A" && this.driveRunning()) throw new Error(localize("OneDrive 正在同步，请在完成后更新发布"));
        window.clearTimeout(this.timer);
        this.busy = true;
        this.publishing = !!publish;
        this.failed = false;
        const generation = this.generation;
        try {
            this.reportPhase(localize("检查同步范围"));
            this.guard(s);
            if (s.publication) {
                const key = s.publication.key;
                const verb = s.publication.changeId ? localize("修改提取码") : s.publication.withdrawal ? localize("取消发布") : localize("发布");
                const receipt = await this.api.receipt(s,key,s.publication.changeId ? "access" : s.publication.withdrawal ? "unpublish" : "publish",s.publication.digest);
                if (receipt.request_key !== key || receipt.mode_epoch !== s.epoch)
                    throw new Error(localize("发布回执与当前库不匹配"));
                if (receipt.state === "failed" || receipt.state === "abandoned") {
                    delete s.publication;
                    await this.store.save();
                    try { await this.refreshRanges(s); }
                    catch { throw new Error(localize("上次")+verb+localize("未完成，当前分享状态待核对")); }
                    throw new Error(localize("上次")+verb+localize("未完成，已刷新当前分享状态"));
                }
                if (receipt.state !== "completed") throw new Error(localize("正在确认上次发布结果"));
                await this.acceptPublication(s,receipt.result);
                await this.refreshRanges(s);
                this.status = localize("已恢复上次")+verb+localize("结果");
                return;
            }
            let publishedId: string | undefined;
            const isolated = heldPaths(s);
            for (const key of s.deleted) {
                const old = s.bindings.find(b=>b.key === key);
                if (old && isolated(old.path)) continue;
                if (old && this.app.vault.getAbstractFileByPath(s.moves[key] || old.path))
                    throw new Error(localize("删除后出现同名文件，请核对来源：") + old.path);

            }
            const lib = await this.checkLibrary(s);
            if (lib.content_sync_state === "paused") throw new Error(localize("云端已暂停同步"));
            let firstPage:Awaited<ReturnType<KeepSync["snapshot"]>>|undefined;
            if (s.paused && confirm) {
                const previewGeneration = this.generation;
                let plan:Awaited<ReturnType<KeepSync["firstSyncPreview"]>>|undefined;
                const initial = await inventory(this.app, s, s.mode === "B" ? [vaultScope] : [], this.held);
                let summary = localize("当前库 ") + this.app.vault.getName() + " · smartkeep." + s.site;
                if (s.mode === "B") {
                    this.scan = {state:s, ...initial};
                    const bytes = initial.items.reduce((total, item) => total + item.bytes, 0);
                    const first = this.firstSync;
                    const snapshot = await this.snapshot(s);
                    const remote = snapshot.items;
                    if (first) firstPage = snapshot;
                    summary += localize("。本地 ") + initial.items.length + localize(" 项，共 ") + bytes + localize(" 字节，云端 ") +
                        remote.length + localize(" 项，跳过 ") + initial.skipped.length + localize(" 项。启用双向同步后，本地和云端同步编辑和删除，已分享目录内新增笔记自动公开。");
                    summary += "\n" + localize("原图留在本机，其他设备只收到压缩图片。视频、音频、文档附件等不上传。");
                    if (first) {
                        const preview = plan = await this.firstSyncPreview(initial.items,initial.skipped,remote);
                        summary += "\n\n"+preview.summary;
                        if (preview.blocked) {
                            await confirm(localize("存在无法自动合并的项目。请先核对清单，暂未同步。\n")+preview.summary);
                            return;
                        }
                    }
                } else summary += localize("。启用纯发布，仅自动更新已选范围。");
                if (approved) {
                    if (!plan || plan.fingerprint!==approved) throw new Error(localize("两端内容已变化，请重新预览"));
                } else if (!await confirm(summary)) return;
                if (plan) {
                    if (!approved) firstPage = await this.snapshot(s);
                    const current = await this.setupPreview(s.site,firstPage!.items);
                    if (current.fingerprint!==plan.fingerprint) throw new Error(localize("两端内容已变化，请重新预览"));
                    await this.adoptFirstMatches(s,plan,previewGeneration);
                }
                this.guard(s);
                if (s.mode==="B" && previewGeneration!==this.generation) throw new Error(localize("本地内容已变化，请重新预览"));
                s.paused = false;
                await this.store.save();
            }
            this.reportPhase(localize("接收云端更新"));
            await this.pull(s,firstPage);
            await this.refreshRanges(s);
            if (s.mode==="A") await this.removeMovedMembers(s);
            if (publish && s.releases.some(r=>r.kind===publish.kind && r.path===publish.path))
                throw new Error(localize("已分享此范围，请在分享管理中复制链接或修改提取码"));
            if (publish && s.mode==="A") {
                const overlap = s.releases.find(r=>contains(r,publish.path) || contains(publish,r.path));
                if (overlap) throw new Error(localize("纯发布范围与「")+(overlap.path || localize("整个知识库"))+
                    localize("」重叠。请在分享管理中查看已有链接，或选择其他范围。"));
            }
            if (publish && s.conflicts?.some(key=>s.bindings.some(b=>b.key===key && contains(publish,b.path))))
                throw new Error(localize("发布范围内有冲突笔记，请先核对"));
            const blocked = heldPaths(s);
            const held = s.bindings.filter(b=>!b.removed && blocked(b.path));
            if (publish && (held.length || s.deferred?.length)) throw new Error(localize("发布前请核对待处理的文件或目录"));
            const scopes = s.mode === "B" ? [vaultScope] : s.releases.filter(r => !r.paused);
            this.reportPhase(localize("检查本地文件"));
            // Limit decoded data per pass. The regular background pass picks up the remainder.
            const pictures = new Map<string,{bytes:ArrayBuffer;proof:string}>();
            let cached = 0, requests = 0;
            const normalize = async(source:ArrayBuffer,path:string,sourceHash:string) => {
                if (lib.image_policy!=="compressed-v1")
                    throw new PictureRejected("云端尚未启用图片压缩，暂不上传图片");
                if (requests>=48 || cached>=12*1024*1024) throw new PictureRejected("等待下一批图片同步");
                this.reportPhase(localize("正在压缩图片 {0}",requests+1));
                let bytes;
                try { bytes = await compressPicture(source,path); }
                catch { throw new PictureRejected("静态图片压缩失败或格式不符，未上传原图"); }
                requests++;
                s.pictureCursor=path;
                try {
                    let normalized = await this.normalizePicture(s,bytes,path,sourceHash,requests<48);
                    if (!normalized) {
                        // Server PNG filters can expand a compact canvas encoding. Bound worst-case RGBA plus scanlines.
                        this.guard(s);
                        let smaller;
                        try { smaller = await compressPicture(source,path,500_000); }
                        catch { throw new PictureRejected("静态图片压缩失败或格式不符，未上传原图"); }
                        requests++;
                        normalized = await this.normalizePicture(s,smaller,path,sourceHash);
                        if (!normalized) throw new PictureRejected("静态图片压缩失败或格式不符，未上传原图");
                    }
                    cached+=normalized.bytes.byteLength;
                    pictures.set(path,normalized);
                    return normalized.bytes;
                } catch (error) {
                    if (!(error instanceof KeepError) || error.status!==429) throw error;
                    requests=48;
                    throw new PictureRejected("等待下一批图片同步");
                }
            };
            const scan = await inventory(this.app, s, publish && s.mode === "A" ? [publish] : scopes, this.held, publish,normalize);
            const {items} = scan;
            const skipped = scan.skipped.filter(path=>!scan.excluded.has(path));
            await this.store.save();
            if (s.mode === "B") this.scan = {state:s,...scan};
            const verifyPublication = async()=>{
                if (!publish || s.mode!=="A") return;
                const generation = this.generation;
                const latest = await inventory(this.app,s,[publish],this.held);
                this.guard(s);
                const compared = new Map(latest.items.map(item=>[item.key,item]));
                if (latest.skipped.length || compared.size!==items.length || this.generation!==generation ||
                    items.some(item=>{
                        const current = compared.get(item.key);
                        return !current || current.hash!==item.hash || current.path!==item.path || current.kind!==item.kind;
                    })) throw new Error(localize("发布内容已变化，请重新预览"));
            };
            if (publish && s.mode === "A") {
                this.preparing = items;
                const selected = items.filter(item => item.kind === "note" && contains(publish, item.path));
                if (!selected.length) throw new Error(localize("该范围内没有可发布笔记"));
                const attachments = items.filter(item=>item.kind==="attachment");
                const size = items.reduce((total,item)=>total+item.bytes,0);
                const listing = [...selected,...attachments].map(item=>"• "+item.path).join("\n");
                if (!await confirm?.(localize("将上传 ") + selected.length + localize(" 篇笔记和 ") + attachments.length +
                    localize(" 个本地附件，共 ") + size.toLocaleString() + localize(" 字节。公网链接保持原样。下一步确认分享方式。\n") + listing)) return;
                await verifyPublication();
            }
            for (const key of s.deleted) {
                const previous = s.bindings.find(b => b.key === key);
                if (previous && blocked(previous.path)) continue;
                if (previous && this.app.vault.getAbstractFileByPath(s.moves[key] || previous.path)) {
                    throw new Error(localize("删除后出现同名文件，请核对来源：") + previous.path);
                }
            }
            const keys = new Map(items.map(item => [item.path, item.key]));
            // Replacing metadata alone may produce the same compressed picture.
            const byKey = new Map(s.bindings.map(b=>[b.key,b]));
            for (const item of items) {
                const b = byKey.get(item.key);
                if (item.localHash && b && !b.removed && b.path===item.path && b.hash===item.hash)
                    b.localHash = item.localHash;
            }
            const changed = items.filter(item => !s.conflicts?.includes(item.key) && !s.deferred?.includes(item.key) && !(byKey.get(item.key)?.path === item.path && byKey.get(item.key)?.hash === item.hash));
            const target = !publish ? undefined : publish.kind === "vault" ? {kind:"library",source_key:s.library}
                : {kind:publish.kind,source_key:id(keys.get(publish.path) || "")};
            const prepare = s.mode === "A" && !!target;
            if (prepare && changed.some(item=>s.bindings.some(b=>!b.removed && b.key===item.key)))
                throw new Error(localize("已有发布内容或共用资源发生变化，请先更新原发布再重试"));
            const manifest = prepare ? items : changed;
            if (manifest.length) this.reportPhase(localize("核对可用容量"));
            const preflight = manifest.length ? await this.preflight(s, manifest, keys, prepare ? "publish" : "sync") : "";
            let preparation:string|undefined;
            const staged:Binding[] = [];
            if (prepare && target) {
                const permit = await this.api.explicit(s,"publish_prepare",target,"/releases/prepare",{
                    manifest_preflight_id:preflight,target,expected_mode_epoch:s.epoch
                });
                preparation = id(permit.preparation_id);
            }
            const rank = { folder: 0, attachment: 1, note: 2 };
            const assets = new Map<string,string>();
            for (const b of s.bindings) if (b.asset && !b.removed && pictureMime(b.path) && !scan.reasons.has(b.path)) assets.set(b.path, b.asset);
            changed.sort((a,b) => rank[a.kind] - rank[b.kind] || a.path.length - b.path.length);
            let index = 0;
            for (const item of changed) {
                this.reportPhase(localize("正在上传第 {0}/{1} 项", ++index, changed.length));
                const draft = await this.upload(s,item,keys.get(parent(item.path)) || null,preflight,assets,"",preparation,pictures.get(item.path));
                pictures.delete(item.path);
                if (draft) staged.push(draft);
            }
            this.reportPhase(localize("核对同步结果"));
            for (const key of firstPage ? [] : [...s.deleted]) {
                const old = s.bindings.find(b => b.key === key);
                if (!old || old.removed || s.mode !== "B" || old.kind!=="note" || heldPaths(s)(old.path)) continue;
                if (this.app.vault.getAbstractFileByPath(old.path)) throw new Error(localize("删除位置已重新出现文件：") + old.path);
                this.guard(s);
                const row = await this.api.call(s, "/objects/" + id(key), "DELETE", undefined, old.revision,
                    undefined, await sha256Text(JSON.stringify([s.epoch,key,old.revision,"delete"])), undefined, async()=>{
                        this.guard(s);
                        if (!s.bindings.includes(old) || !s.deleted.includes(key) || this.held(old.path) ||
                            s.moves[key] || this.app.vault.getAbstractFileByPath(old.path))
                            throw new Error(localize("删除前文件状态已变化：") + old.path);
                    });
                if (row.source_key!==key || row.state !== "trashed" || !row.revision) throw new Error(localize("删除结果未确认"));
                this.bind(s, { ...old, removed: true, revision: row.revision });
                await this.store.save();
            }
            if (publish && target) {
                const access = publish.access ?? "public";
                const expected_revision = [...staged,...s.bindings].find(b => b.key === target.source_key)?.revision;
                const preview = await this.api.call(s, "/releases/preflight", "POST", {
                    target, access: { kind: access }, expected_revision
                },undefined,undefined,undefined,preparation);
                if (preview.blocking_items.length) throw new Error(localize("发布范围存在未完成项目"));
                const related = s.releases.filter(r=>contains(r,publish.path) || contains(publish,r.path));
                const warning = related.length ? localize("\n这条链接独立生效。已有分享仍按各自权限访问，包括 ") +
                    related.map(r=>r.path || localize("整个知识库")).join("、") + "。" : "";
                if (!await confirm?.((access==="protected" ? localize("使用提取码分享 ") : localize("公开分享 ")) + (publish.path || localize("整个知识库")) +
                    (publish.kind === "note" ? "" : localize("，以后新增笔记自动沿用此分享权限")) + warning)) return;
                this.guard(s);
                if (items.some(item => this.held(item.path) || s.deleted.includes(item.key) || s.moves[item.key])) {
                    throw new Error(localize("发布范围已发生变化，请重新预览"));
                }
                const requestKey = newId("publish");
                const body = {preflight_id:preview.preflight_id,expected_share_revision:preview.expected_share_revision};
                const digest = await sha256Text(JSON.stringify(body));
                const published = await this.api.explicit(s, "publish", target, "/releases",body,requestKey,async()=>{
                    this.guard(s);
                    if (items.some(item=>this.held(item.path) || s.deleted.includes(item.key) || s.moves[item.key]))
                        throw new Error(localize("发布确认期间文件已变化，请重新预览"));
                    s.publication = {key:requestKey,staged,digest,access:publish.access};
                    await this.store.save();
                    try {
                        await verifyPublication();
                    } catch (error) {
                        // Authorization returned but the publication request has not left this device.
                        delete s.publication;
                        await this.store.save();
                        throw error;
                    }
                },access);
                await this.acceptPublication(s,published);
                await this.refreshRanges(s);
                publishedId = published.release_id;
            }
            this.checked = true;
            this.queued = generation !== this.generation;
            this.incomplete = !!(held.length || skipped.length || s.deferred?.length || s.movedOut?.length || s.deleted.length);
            if (!this.incomplete && !this.queued && !s.conflicts?.length && !Object.keys(s.moves).length)
                s.lastSync = Date.now();
            const deletedSource = s.mode==="A" && s.bindings.find(b=>!b.removed && b.kind==="note" && s.deleted.includes(b.key));
            this.status = deletedSource ? localize("本地来源已删除，线上仍可访问，请核对发布范围：")+deletedSource.path :
                s.movedOut?.length ? localize("有 ")+s.movedOut.length+localize(" 篇已移出云端同步库，本机保留并暂停这些笔记的同步") :
                held.length ? localize("已保留云端内容，待核对本机文件或目录：")+held[0].path :
                s.deferred?.length ? localize("有待处理的云端变更") : s.conflicts?.length ? s.conflicts.length+localize(" 篇笔记冲突，已保留两端内容") : skipped.length ? localize("待处理 ") + skipped.length + localize(" 项：") + skipped[0]
                : s.mode === "A" && !s.releases.length ? localize("等待选择发布范围") : localize("已同步");
            await this.store.save();
            if (publishedId) return s.releases.find(r=>r.id===publishedId);
        } catch (e) {
            this.failed = true;
            this.status = e instanceof KeepError && e.status === 401
                ? localize("授权已失效。请在知识库连接中重新授权，选择原站点和知识库。")
                : e instanceof KeepError && e.status === 507
                ? localize("空间不足，请清理云端空间后重试。本地文件仍保留。")
                : e instanceof Error && /net::ERR_|Failed to fetch|NetworkError|ENOTFOUND|ECONNRESET|ETIMEDOUT/i.test(e.message)
                ? localize("无法连接 SmartKeep。请检查网络后重试。")
                : e instanceof Error ? e.message : localize("同步失败");
            throw e;
        } finally {
            this.preparing = [];
            this.phase = "";
            this.busy = false;
            this.changed();
        }
    }
}
