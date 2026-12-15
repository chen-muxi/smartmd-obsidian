import { localize } from "./localization";
import { App, Modal, Notice, Setting, setIcon } from "obsidian";
import { ConfirmModal, PublishService } from "./publish";
import { KeepSync } from "./keep-sync";
import { AccessKind, PublishRange, Scope, contains } from "./keep-vault";
import { id } from "./keep-api";

export function report(error: unknown) {
    new Notice(error instanceof Error ? error.message : localize("操作失败，请重试"), 7000);
}

export class LibraryControls {
    constructor(private app: App, private sync: KeepSync, private drafts?:PublishService, private resumeDrive?:()=>void) {}

    private confirm(message: string) {
        return new Promise<boolean>(resolve =>
            new ConfirmModal(this.app, localize("SmartKeep 知识笔记"), message, localize("确认"), resolve).open());
    }

    publish(scope: Scope) {
        const state = this.sync.state;
        if (!state || this.sync.busy) return new Notice(localize("请先连接知识库并等待同步完成"));
        const dialog = new Modal(this.app);
        dialog.titleEl.setText(localize("分享方式 · ")+(scope.path || localize("整个知识库")));
        const select = (access:AccessKind)=>{
            dialog.close();
            if (state!==this.sync.state) return new Notice(localize("知识库已切换，请重新选择"));
            void this.sync.run(message=>this.confirm(message),{...scope,access}).then(range=>{
                if (!range || this.sync.state!==state) return;
                const result = new Modal(this.app);
                result.titleEl.setText(localize("已发布 · ")+(range.path || localize("整个知识库")));
                new Setting(result.contentEl).setName(range.access==="protected" ? localize("提取码保护") : localize("公开链接"))
                    .setDesc(range.url).addButton(b=>b.setButtonText(localize("复制链接")).setCta()
                        .onClick(()=>void this.copy(range).then(()=>result.close()).catch(report)));
                result.open();
            }).catch(report);
        };
        new Setting(dialog.contentEl).setName(localize("使用提取码")).setDesc(localize("在 SmartKeep 确认页设置 6 至 32 位英文字母或数字。"))
            .addButton(b=>b.setButtonText(localize("设置提取码")).setCta().onClick(()=>select("protected")));
        new Setting(dialog.contentEl).setName(localize("公开链接")).setDesc(localize("任何获得链接的人都能阅读。"))
            .addButton(b=>b.setButtonText(localize("公开分享")).onClick(()=>select("public")));
        dialog.open();
    }

    async editAccess(range:PublishRange, access:AccessKind) {
        const action = access==="public" ? localize("解除提取码") : range.access==="protected" ? localize("更换提取码") : localize("设置提取码");
        const impact = access==="public" ? localize("任何获得链接的人都能阅读。") :
            localize("请在 SmartKeep 确认页输入新提取码。已解锁的访客需要重新验证，已有订阅保留。");
        const others = this.sync.state?.releases.filter(r=>r.id!==range.id &&
            (contains(r,range.path) || contains(range,r.path))) || [];
        const warning = others.length ? localize("\n以下分享仍沿用各自的访问权限。\n") +
            others.map(r=>(r.path || localize("整个知识库")) + (r.access==="protected" ? localize("（提取码保护）") :
                r.access==="public" ? localize("（公开）") : localize("（待核对）"))).join("\n") : "";
        if (!await this.confirm(action+" · "+(range.path || localize("整个知识库"))+"\n"+impact+warning)) return;
        await this.sync.changeAccess(range,access);
        new Notice(localize("已")+action);
    }

    async feedback(path: string, before?: number, archive?: string) {
        const s = this.sync.state;
        const note = s?.bindings.find(b => !b.removed && b.path === path);
        if (!s || (!note && !archive)) throw new Error(localize("请先同步或发布这篇笔记"));
        const page = archive ? await this.sync.api.call(s,"/releases/"+id(archive)+"/feedback/archive"+
            (before ? "?before="+encodeURIComponent(before) : "")) : await this.sync.feedback(s,note!.key,before);
        const modal = new Modal(this.app);
        modal.titleEl.setText(archive ? localize("历史意见 · 只读") : localize("读者意见 · ") + page.open + localize(" 条待处理"));
        if (!page.items.length) modal.contentEl.createEl("p", { text: localize("还没有读者意见") });
        for (const item of page.items) {
            if (item.quote) {
                modal.contentEl.createEl("blockquote", { text: item.quote });
                const editor = this.app.workspace.activeEditor;
                if (editor?.file?.path === path && editor.editor) {
                    const ed = editor.editor;
                    modal.contentEl.createEl("button", { text: localize("定位引用") }).onclick = () => {
                        const value = ed.getValue();
                        const index = value.indexOf(item.quote);
                        if (index < 0 || index !== value.lastIndexOf(item.quote)) {
                            new Notice(index < 0 ? localize("原文已变化") : localize("引用匹配多个位置"));
                            return;
                        }
                        modal.close();
                        ed.setSelection(ed.offsetToPos(index), ed.offsetToPos(index + item.quote.length));
                        ed.focus();
                    };
                }
            }
            const old = item.legacy;
            const status = old?.status==="rejected" ? localize("已驳回") : item.resolved ? localize("已解决") : localize("待处理");
            const created = old?.created_at || item.created_at;
            const time = created && Number.isFinite(Date.parse(created)) ? new Date(created).toLocaleString() : created;
            const detail = [old ? localize("Smart MD 旧站") : "SmartKeep", status, old?.author_name, time,
                old?.status==="open" && item.resolved ? localize("迁入时待处理") : "", old?.resolution].filter(Boolean).join(" · ");
            const row = new Setting(modal.contentEl).setName(item.body).setDesc(detail);
            if (!archive && !item.resolved) row.addButton(button => button.setButtonText(localize("标记已解决")).onClick(async () => {
                try {
                    await this.sync.resolveFeedback(s,note!.key,item);
                    modal.close();
                    await this.feedback(path, before);
                } catch (error) { report(error); }
            }));
        }
        if (page.next_before) modal.contentEl.createEl("button", { text: localize("下一页") }).onclick = () => {
            modal.close();
            void this.feedback(path, page.next_before, archive).catch(report);
        };
        modal.open();
    }

    async copy(range:PublishRange) {
        const url = await this.sync.currentLink(range);
        await navigator.clipboard.writeText(url);
        new Notice(localize("已复制分享链接"));
    }

    async withdraw(range: PublishRange) {
        const s = this.sync.state;
        if (!s || this.sync.busy || !s.releases.includes(range)) throw new Error(localize("请先刷新分享状态"));
        const text = s.mode === "A" ? localize("关闭分享并停止上传。没有其他发布关系的只读副本和空发布目录将被删除。本地原稿保留。")
            : localize("关闭此分享，继续私有同步。其他有效分享仍可访问。");
        const via = s.releases.filter(other=>other.id!==range.id && contains(other,range.path));
        const nested = s.releases.filter(other=>other.id!==range.id && contains(range,other.path));
        const warning = (via.length ? localize(" 该内容仍可通过「")+via.map(r=>r.path || localize("整个知识库")).join("、")+localize("」访问。") : "") +
            (nested.length ? localize("\n以下项目还有独立分享链接，将继续有效。\n")+nested.map(r=>r.path).join("\n") : "");
        if (!await this.confirm((range.path || localize("整个知识库")) + " · " + text + warning)) return;
        if (this.sync.state!==s || !s.releases.includes(range) || !range.revision || this.sync.busy) throw new Error(localize("请刷新后重试"));
        this.sync.busy = true;
        try {
            await this.sync.withdraw(s,range);
        } finally { this.sync.busy = false; }
    }

    render(container: HTMLElement, refresh: () => void) {
        const sync = this.sync;
        const s = sync.state;
        const action = (fn: () => Promise<unknown>) => () => void fn().catch(report).finally(refresh);
        if (s || sync.connecting || sync.api.pendingSite) {
            container.createEl("h2", { text: localize("SmartKeep 知识笔记") });
        }
        if (s && sync.retired) {
            const warning = new Setting(container).setName(localize("已暂停")).setDesc(localize("此旧连接已停止同步，原有数据和链接保留。若有未完成的操作，请联系支持人员核对。"));
            if (!s.transition && !s.publication) warning.addButton(b=>b.setButtonText(localize("断开本机"))
                .onClick(action(async()=>{
                    if (await this.confirm(localize("断开本机") + " · smartkeep." + s.site)) await sync.disconnect();
                })));
            return;
        }
        if (sync.connecting) {
            new Setting(container).setName(localize("正在连接 SmartKeep"));
            return;
        }
        const expired = () => {
            new Notice(localize("等待授权已超时，请重新登录。"));
            refresh();
        };
        const waiting = sync.api.pendingSite;
        if (waiting) {
            new Setting(container).setName(localize("等待浏览器授权") + " · smartkeep." + waiting)
                .setDesc(localize("在浏览器中选择知识库并允许连接，然后返回 Obsidian。浏览器未打开时，取消等待后再试。"))
                .addButton(b=>b.setButtonText(localize("取消等待")).onClick(()=>{
                    sync.api.cancelAuthorization();
                    refresh();
                }));
        }
        if (!s && !waiting) {
            const intro = container.createDiv({ cls: "smartmd-connect" });
            intro.createEl("h2", { text: localize("在手机上记，回到电脑接着写") });
            intro.createEl("p", { text: localize("云端互联会把本地知识库和 SmartKeep 的「知识笔记」双向同步。在 Obsidian 或 SmartKeep 网页上修改，其他已连接的设备也会更新。") });
            const benefits = intro.createEl("ul");
            for (const [icon, title, detail] of [
                ["cloud", localize("免费使用 200 MiB 云空间"), localize("笔记正文、图片和附件共用账号额度。公网图片只保留链接，不会另存一份。")],
                ["link", localize("分享链接，按需设置提取码"), localize("可分享单篇笔记或整个文件夹，不受「分享发布」3 个空间的限制。")],
                ["message-circle", localize("读者订阅更新，你在两端查看意见"), localize("更新笔记后，读者用原链接就能看新版。你可以在 Obsidian 和 SmartKeep 查看读者意见。")],
            ]) {
                const row = benefits.createEl("li");
                const glyph = row.createSpan();
                glyph.setAttribute("aria-hidden", "true");
                setIcon(glyph, icon);
                const body = row.createDiv();
                body.createEl("strong", { text: title });
                body.createDiv({ text: detail });
            }
            const privacy = intro.createDiv({ cls: "smartmd-connect-privacy" });
            privacy.createDiv({ text: localize("同步默认私密。已分享目录内的新笔记会继承该目录的权限。") });
            privacy.createDiv({ text: localize("授权后，本库的 OneDrive 和「分享发布」自动更新会暂停，原链接仍有效。预览并确认后才会同步修改和删除。") });
            const login = intro.createEl("button", { cls: "mod-cta", text: localize("登录 SmartKeep") });
            login.type = "button";
            login.addEventListener("click", action(() => sync.api.authorize(sync.api.preferredSite(),expired)));
            intro.createEl("p", { cls: "smartmd-connect-hint", text: localize("登录后可新建云端库。连接已有云端库时，建议从空的本地库开始。") });
        }
        if (s) {
            const info = new Setting(container).setClass("smartmd-keep-state").setName(sync.summary);
            info.nameEl.setAttribute("role", "status");
            const meta = info.descEl.createDiv();
            meta.setText(["smartkeep." + s.site, s.lastSync ? localize("上次完整同步 {0}",new Date(s.lastSync).toLocaleString()) : ""].filter(Boolean).join(" · "));
            if (sync.guidance) info.descEl.createDiv({text:sync.guidance,cls:"smartmd-keep-guide"});
            const label = s.publication ? localize("核对结果") : s.paused
                ? localize(sync.firstSync ? "预览并启用" : "预览并恢复") : localize(sync.canRetry ? "重试同步" : "立即更新");
            info.addButton(b => b.setButtonText(label).setCta().setDisabled(sync.busy)
                .onClick(action(() => sync.run(message => this.confirm(message)))));
            if (s.paused && !s.publication) info.addButton(b=>b.setButtonText(localize("仅刷新分享"))
                .setDisabled(sync.busy).onClick(action(()=>sync.refreshSharing())));
            if (!s.paused) info.addButton(b => b.setButtonText(localize("暂停")).setDisabled(sync.busy).onClick(action(() => sync.pause())));
            if (s.usage && s.usage.limit_bytes > 0) {
                const size = (bytes:number) => bytes < 1024 ? bytes + " B" : bytes < 1048576 ?
                    (bytes/1024).toFixed(1) + " KiB" : +(bytes/1048576).toFixed(2) + " MiB";
                const reserved = s.usage.reserved_bytes || 0;
                const available = Math.max(0, s.usage.limit_bytes - s.usage.used_bytes - reserved);
                const usage = new Setting(container).setName(localize("笔记、图片及附件"))
                    .setDesc(localize("上次预检已用 ") + size(s.usage.used_bytes) + " / " + size(s.usage.limit_bytes) +
                        (reserved ? localize(" · 预留 {0}", size(reserved)) : "") + localize(" · 可用 {0}", size(available)));
                const bar = usage.controlEl.createEl("progress", {cls:"smartmd-keep-usage"});
                bar.max = s.usage.limit_bytes;
                bar.value = s.usage.used_bytes + reserved;
                bar.setAttribute("aria-label",usage.descEl.textContent || "");
            }
        }
        for (const path of this.drafts?.getAiPendingPaths() || []) {
            if (!this.app.vault.getAbstractFileByPath(path)) continue;
            new Setting(container).setName(path).setDesc(localize("AI 改稿待确认，已暂停这篇笔记的同步和自动发布。"))
                .addButton(b=>b.setButtonText(localize("核对正文")).setDisabled(sync.busy).onClick(action(async()=>{
                    if (await this.drafts!.confirmAiDraft(path,message=>this.confirm(message))) {
                        sync.record(path,"change");
                        this.resumeDrive?.();
                    }
                })));
        }
        if (!s) return;
        for (const r of sync.recoveries(s)) {
            new Setting(container).setName(r.path).setDesc(localize("本机恢复副本 · ") + new Date(r.time).toLocaleString() +
                (r.source ? localize(" · 解决冲突前的")+localize(r.source)+localize("版本") : localize(" · 云端删除时保留的修改"))+localize("，不会自动发布。"))
                .addButton(b=>b.setButtonText(localize("查看副本")).onClick(action(async()=>{
                    const text = await sync.readRecovery(s,r);
                    const modal = new Modal(this.app);
                    modal.titleEl.setText(r.path);
                    new Setting(modal.contentEl).addButton(btn=>btn.setButtonText(localize("复制正文"))
                        .onClick(()=>void navigator.clipboard.writeText(text).catch(report)));
                    modal.contentEl.createEl("pre",{text}).style.whiteSpace = "pre-wrap";
                    modal.open();
                })));
        }
        if (s.mode==="B" && !s.transition) {
            for (const note of s.bindings.filter(b=>s.movedOut?.includes(b.key))) {
                new Setting(container).setName(s.moves[note.key] || note.path)
                    .setDesc(localize("已移出 SmartKeep 同步库，本机文件保留。将云端笔记移回原库后再同步。"));
            }
            const missing = s.bindings.filter(b=>!b.removed && b.kind!=="note" && s.deleted.includes(b.key));
            for (const root of missing.filter(b=>!missing.some(dir=>b.path.startsWith(dir.path+"/")))) {
                new Setting(container).setName(root.path).setDesc(localize("本机已删除，SmartKeep 仍保留。此项暂停同步。"))
                    .addButton(b=>b.setButtonText(localize("恢复到本机")).setDisabled(sync.busy).onClick(action(async()=>{
                        if (await this.confirm(localize("恢复 ")+root.path+localize(" 及其已绑定内容，核对成功后继续同步。已有不同内容时停止。")))
                            await sync.restoreMissing(s,root);
                    })));
            }
        }
        for (const note of s.bindings) {
            const count = s.feedbackCounts?.["note:"+note.key];
            if (!count || note.removed) continue;
            new Setting(container).setName(note.path).setDesc(count+localize(" 条读者意见待处理"))
                .addButton(b=>b.setButtonText(localize("查看意见")).onClick(action(()=>this.feedback(note.path))));
        }
        for (const key of s.conflicts || []) {
            const path = s.bindings.find(b=>b.key===key)?.path;
            if (!path) continue;
            new Setting(container).setName(path).setDesc(localize(s.paused ? "两份内容均已保留。恢复同步后可对比版本。" : "本地和云端都已修改。其他笔记继续同步。"))
                .addButton(b=>b.setButtonText(localize("对比版本")).setDisabled(sync.busy || s.paused).onClick(action(async()=>{
                    const preview = await sync.compare(s,key);
                    const {local,cloud} = preview;
                    const modal = new Modal(this.app);
                    modal.titleEl.setText(path);
                    modal.contentEl.createEl("p",{text:localize("选择要同步的正文。被替换的版本会留在本机恢复副本中。")});
                    for (const [label,body] of [[localize("本地"),local],["SmartKeep",cloud]]) {
                        new Setting(modal.contentEl).setName(label).addButton(button=>button.setButtonText(localize("复制正文"))
                            .onClick(()=>void navigator.clipboard.writeText(body).catch(report)));
                        modal.contentEl.createEl("pre",{text:body,cls:"smartmd-conflict-version",attr:{tabindex:"0","aria-label":label}});
                    }
                    const merge = modal.contentEl.createEl("textarea");
                    merge.value = local;
                    merge.rows = 10;
                    merge.style.width = "100%";
                    merge.setAttribute("aria-label",localize("手动合并正文"));
                    merge.hidden = true;
                    const submit = (label:string,body:string)=>action(async()=>{
                        if (!await this.confirm(path+" · "+label+localize("？同步后其他设备和已有分享会收到更新。"))) return;
                        await sync.resolveConflict(s,preview,body);
                        modal.close();
                    })();
                    new Setting(modal.contentEl)
                        .addButton(b=>b.setButtonText(localize("采用本地")).onClick(()=>submit(localize("采用本地版本"),local)))
                        .addButton(b=>b.setButtonText(localize("采用云端")).onClick(()=>submit(localize("采用云端版本"),cloud)))
                        .addButton(b=>b.setButtonText(localize("手动合并")).onClick(()=>{
                            if (merge.hidden) {
                                merge.hidden = false;
                                merge.focus();
                                merge.scrollIntoView({block:"nearest"});
                                b.setButtonText(localize("同步合并稿"));
                            } else submit(localize("同步合并稿"),merge.value);
                        }));
                    modal.open();
                })));
        }
        new Setting(container).setName(localize("发布到 SmartKeep")).setDesc(localize("笔记默认私有。已分享目录内的新笔记会沿用该目录的访问权限。"))
            .addButton(b => b.setButtonText(localize("当前笔记")).onClick(() => {
                const file = this.app.workspace.getActiveFile();
                if (file?.extension.toLowerCase() === "md") this.publish({ kind:"note", path:file.path });
                else new Notice(localize("请先打开一篇 Markdown 笔记"));
            }))
            .addButton(b => b.setButtonText(localize("整个库")).onClick(() => this.publish({ kind:"vault", path:"" })));
        new Setting(container).setName(localize("设备连接")).setDesc(localize("重新授权时请选择同一站点和知识库。"))
            .addButton(b => b.setButtonText(localize("重新授权")).setDisabled(sync.busy || !!waiting).onClick(action(() => sync.api.authorize(s.site,expired))))
            .addButton(b => b.setButtonText(localize("断开本机")).setDisabled(sync.busy).onClick(action(async () => {
                if (await this.confirm(localize("停止本机连接并清除设备凭据，保留现有分享及本地文件。OneDrive 和分享发布需手动确认恢复。"))) await sync.disconnect();
            })));
        for (const range of s.releases) {
            const label = range.access==="protected" ? localize("提取码保护") : range.access==="public" ? localize("公开链接") : localize("权限待刷新");
            const row = new Setting(container).setName(range.path || localize("整个库")).setDesc(label+" · "+range.url)
                .addButton(b => b.setButtonText(localize("复制链接")).onClick(action(() => this.copy(range))))
                .addButton(b => b.setButtonText(localize("取消发布")).setDisabled(sync.busy).onClick(action(() => this.withdraw(range))));
            if (range.access) {
                const access = new Setting(container).setName(localize("访问权限 · ")+(range.path || localize("整个库")));
                access.addButton(b=>b.setButtonText(range.access==="protected" ? localize("更换提取码") : localize("设置提取码"))
                    .setDisabled(sync.busy).onClick(action(()=>this.editAccess(range,"protected"))));
                if (range.access==="protected") access.addButton(b=>b.setButtonText(localize("解除提取码"))
                    .setDisabled(sync.busy).onClick(action(()=>this.editAccess(range,"public"))));
            }
        }
        for (const entry of s.archives || []) {
            new Setting(container).setName(entry.path || localize("整个库")).setDesc(localize("已取消发布"))
                .addButton(b => b.setButtonText(localize("历史意见")).onClick(action(() => this.feedback(entry.path,undefined,entry.id))));
        }
    }
}
