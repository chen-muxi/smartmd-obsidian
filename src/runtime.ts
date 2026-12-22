import { localize, localizeMessage, setInterfaceLanguage, type InterfaceLanguage } from "./localization";
import {
    App,
    type Command,
    type Editor,
    type MarkdownFileInfo,
    MarkdownView,
    Menu,
    Modal,
    Notice,
    Platform,
    Plugin,
    PluginSettingTab,
    Setting,
    setIcon,
    setTooltip,
    TFile,
    TFolder,
    WorkspaceLeaf,
} from "obsidian";
import { AIEditorView, AI_VIEW_TYPE, type ChatQuote } from "./ai-editor";
import { AIChatPreview } from "./ai-chat-preview";
import { OrganizeExecutor, fileIdentityKey, type OrganizeChange, type OrganizeRecord } from "./ai-organize-executor";
import { OrganizeChat } from "./ai-organize-chat";
import { MessageUndoStore } from "./ai-message-undo";
import { WindowsOrganizeVault } from "./ai-organize-windows";
import { modelSettings, testModelConnection } from "./ai-model";
import { getDevicePlatformName, MicrosoftAuth, SmartMDStore } from "./core";
import { MicrosoftDeviceCodeModal, openMicrosoftPage } from "./microsoft-device-modal";
import { ExternalSyncService } from "./external-sync";
import { OneDriveSyncService } from "./onedrive";
import { redactOneDriveText, safeOneDriveError } from "./onedrive-error-redaction";
import { getAndroidVaultRoot } from "./onedrive-android-vault";
import { confirmOperation, PublishService } from "./publish";
import { SmartKeepAuth } from "./smartkeep-auth";
import { SyncFailureDiagnostic, SMARTMD_PUBLISH_SITES } from "./types";


import { KeepSync } from "./keep-sync";
import { contains as inKeepRange } from "./keep-vault";
import { LibraryControls, report } from "./keep-ui";

export class SmartMDRuntime {
    private readonly aiPreview = new AIChatPreview();
    readonly app: App;
    plugin!: Plugin;
    store!: SmartMDStore;
    auth!: MicrosoftAuth;
    smartkeepAuth!: SmartKeepAuth;
    keep!: KeepSync;
    libraryControls!: LibraryControls;
    publish!: PublishService;
    oneDrive!: OneDriveSyncService;
    external: ExternalSyncService | null = null;
    statusBarItem: HTMLElement | null = null;
    private microsoftAccountJob: Promise<void> | null = null;
    private smartkeepAccountJob: Promise<void> | null = null;
    private readonly commandIds = new Set<string>();
    private readonly ribbonLabels = new Map<HTMLElement, string>();
    private statusBarText = "";
    private organizeActive = false;
    private organizeUnexpectedReference?: string;
    private readonly organizeChangedPaths = new Set<string>();
    aiMessageUndo?: MessageUndoStore;
    aiMessageVaultKey?: string;
    private organizeExecutor?: OrganizeExecutor;
    private organizeDisk?: WindowsOrganizeVault;
    private organizeChat?: OrganizeChat;
    private organizeHolds?: (() => void)[];

    settingsTab: SmartMDSettingsTab | null = null;
    private feedbackDots = new Set<HTMLElement>();
    private feedbackIndicatorsActive = false;
    private feedbackObserver: MutationObserver | null = null;
    private feedbackDotTimer: number | null = null;

    get supportsOneDrive(): boolean {
        if (Platform.isAndroidApp) {
            return Boolean(getAndroidVaultRoot(this.app.vault.adapter));
        }
        return Platform.isDesktopApp && Platform.isWin;
    }

    get supportsExternalFolderSync(): boolean {
        return Platform.isDesktopApp && Platform.isWin;
    }

    get isDesktop(): boolean {
        return Platform.isDesktopApp;
    }

    constructor(pluginOrApp: Plugin | App, plugin?: Plugin, statusBarItem?: HTMLElement | null) {
        this.plugin = plugin || pluginOrApp as Plugin;
        this.app = plugin ? pluginOrApp as App : this.plugin.app;
        this.statusBarItem = statusBarItem || null;
    }

    updateStatusBar(text: string): void {
        this.statusBarText = text;
        this.updateStatusBarLanguage();
    }

    openSyncStatus(): void {
        this.openSettingsTab(this.keep?.state || this.keep?.connecting || this.keep?.api.pendingSite ? "publish" :
            this.supportsOneDrive && this.store.settings.local.microsoftAccountId ? "onedrive" : "home");
    }

    updateStatusBarLanguage(): void {
        if (!this.statusBarItem) return;
        if (this.keep?.state || this.keep?.connecting || this.keep?.api.pendingSite) {
            const state = this.keep.summary;
            this.statusBarItem.setText("SmartKeep · " + state);
            this.statusBarItem.title = localize("打开云端互联");
            return;
        }
        this.statusBarItem.setText(this.statusBarText ? localizeMessage(this.statusBarText) : localize("SmartMD: 就绪"));
        this.statusBarItem.title = localize("点击打开 SmartMD 设置");
    }

    async changeInterfaceLanguage(language: InterfaceLanguage): Promise<void> {
        const previous = this.store.settings.local.interfaceLanguage;
        if (language === previous) return;
        if (this.store.switchingKeep) throw new Error(localize("正在连接 SmartKeep"));
        if (!this.keep.state && this.keep.api.pendingSite) this.keep.api.cancelAuthorization();
        this.store.settings.local.interfaceLanguage = language;
        try {
            await this.store.save();
        } catch (error) {
            this.store.settings.local.interfaceLanguage = previous;
            throw error;
        }
        setInterfaceLanguage(language);
        this.updateStatusBarLanguage();
        this.registerCommands();
        for (const leaf of this.app.workspace.getLeavesOfType(AI_VIEW_TYPE)) {
            if (leaf.view instanceof AIEditorView) leaf.view.refreshLanguage();
        }
        for (const [icon, label] of this.ribbonLabels) setTooltip(icon, localize(label), { placement: "right" });
    }

    setSettingsTab(tab: SmartMDSettingsTab): void {
        this.settingsTab = tab;
    }

    async syncOneDriveFromShortcut(): Promise<void> {
        if (!this.oneDrive.settings().firstSyncCompleted) {
            this.openSettingsTab("onedrive");
            return;
        }
        if (Platform.isAndroidApp) await this.oneDrive.syncFromAndroidShortcut();
        else await this.oneDrive.manualSync();
    }

    openSettingsTab(page?: "home" | "publish" | "traditional" | "onedrive" | "external" | "ai" | "about"): void {
        const doOpen = () => {
            try {
                const setting = (this.app as any).setting;
                if (setting) {
                    setting.open();
                    if (setting.openTabById) {
                        setting.openTabById(this.plugin.manifest.id);
                    }
                }
                if (page && this.settingsTab) {
                    this.settingsTab.setActivePage(page);
                }
            } catch (e) {
                console.error("Failed to open settings tab", e);
            }
        };
        doOpen();
        window.setTimeout(doOpen, 100);
    }

    private async prepareDeviceIdentity(): Promise<void> {
        if (typeof window === "undefined") return;
        const settings = this.store.settings.local.oneDrive;
        const markerKey = "smartkeep-connect:onedrive-device-id-v2";
        let deviceId = "";
        try {
            deviceId = window.localStorage.getItem(markerKey) || "";
            if (!deviceId) {
                const random = typeof crypto !== "undefined" && "randomUUID" in crypto
                    ? crypto.randomUUID()
                    : Math.random().toString(36).slice(2) + Date.now().toString(36);
                deviceId = `device-${random}`;
                window.localStorage.setItem(markerKey, deviceId);
            }
        } catch {
            deviceId = String(settings.deviceId || "");
        }
        if (!deviceId) return;

        const inheritedHistory = Boolean(settings.deviceId && settings.deviceId !== deviceId);
        const pollutedHistory = Object.keys(settings.fileStates || {}).some((path) => /^\.suite-staging\//i.test(path));
        settings.deviceId = deviceId;
        if (!settings.deviceName) {
            settings.deviceName = getDevicePlatformName();
        }
        if (inheritedHistory || pollutedHistory) {
            // Keep old sync baselines and pending actions as read-only evidence.
            // Never promote a copied/inherited device's history into authority:
            // an explicit new approval must precede any remote/local write.
            settings.confirmed = false;
            settings.runAllowed = false;
            settings.enabled = false;
            settings.firstSyncCompleted = false;
            settings.lastError = this.store.freshSettings && !pollutedHistory ? "" : "设备身份或历史记录发生变化；执行许可已撤销，旧基线和未决项目仅供人工重新核对。";
            settings.status = "paused";
            try {
                window.localStorage.removeItem(`smartkeep-connect:onedrive-delta:${settings.vaultId}`);
            } catch { /* Keep the connection paused even when the old cache is inaccessible. */ }
        }
        await this.store.save();
    }

    async load(): Promise<void> {
        // 双插件运行时互斥哨兵：防止 smartkeep-connect 与 smartmd 同时激活引发脑裂
        const activePlugins = (this.app as any).plugins?.plugins;
        if (activePlugins && activePlugins["smartkeep-connect"] && this.plugin?.manifest?.id === "smartmd") {
            new Notice(localize("【安全警告】检测到旧版 smartkeep-connect 插件仍处于激活状态！为防止数据脑裂冲突，SmartMD 已暂停加载。请在第三方插件列表中禁用旧插件。"), 0);
            console.error("FATAL: Both smartmd and smartkeep-connect are active. Split-brain prevention triggered.");
            return;
        }

        this.store = new SmartMDStore(this.app, this.plugin);
        await this.store.load();
        setInterfaceLanguage(this.store.settings.local.interfaceLanguage);
        const adapter = this.app.vault.adapter as import("obsidian").DataAdapter & { getBasePath?: () => string };
        let location = Platform.isAndroidApp ? getAndroidVaultRoot(adapter) : adapter.getBasePath?.();
        if (!location) {
            try {
                const resource = new URL(adapter.getResourcePath(""));
                if (resource.pathname !== "/") location = resource.origin + resource.pathname;
            } catch { /* A synthetic or unidentified vault cannot safely share undo records. */ }
        }
        if (location) {
            this.aiMessageVaultKey = location;
            this.aiMessageUndo = new MessageUndoStore(Platform.isWin ? location.toLowerCase() : location);
        }
        void this.pruneMessageUndo();
        this.plugin.registerInterval(window.setInterval(() => void this.pruneMessageUndo(), 5 * 60 * 1000));
        this.updateStatusBarLanguage();
        if (this.supportsOneDrive) await this.prepareDeviceIdentity();
        this.auth = new MicrosoftAuth(this.store);
        // Keep the existing Microsoft Entra redirect; also register the new SmartMD alias.
        // Do not switch the outbound OAuth URI without updating the Entra app registration.
        const onOneDriveAuth = (params: Record<string, string>) => {
            void this.auth.completeSignIn(params).then(() => {
                this.openSettingsTab("onedrive");
            });
        };
        if (this.supportsOneDrive) this.plugin.registerObsidianProtocolHandler("smartkeep-connect-onedrive", onOneDriveAuth);
        if (this.supportsOneDrive) this.plugin.registerObsidianProtocolHandler("smartmd-onedrive", onOneDriveAuth);
        this.smartkeepAuth = new SmartKeepAuth(this.store);
        // SmartKeep's identity provider has not yet allowlisted the SmartMD callback.
        const onPublishingAuth = (params: Record<string, string>) => {
            void this.smartkeepAuth.completeSignIn(params).then(() => {
                this.openSettingsTab("traditional");
            });
        };
        this.plugin.registerObsidianProtocolHandler("smartkeep-connect-auth", onPublishingAuth);
        this.plugin.registerObsidianProtocolHandler("smartmd-auth", onPublishingAuth);
        this.publish = new PublishService(this.app, this.store, this.smartkeepAuth);
        this.smartkeepAuth.setPublishLifecycle(
            () => this.publish.stopForSignOut(),
            () => this.publish.resumeAfterSignIn(),
        );
        this.oneDrive = new OneDriveSyncService(this.app, this.store, this.auth);
        this.oneDrive.setStatusCallback((text: string) => {
            this.updateStatusBar(text);
            if (Platform.isAndroidApp) this.settingsTab?.updateOneDriveStatusText();
        });
        if (this.supportsExternalFolderSync) {
            const external = new ExternalSyncService(this.app, this.store);
            this.external = external;
            if (this.supportsOneDrive) {
                this.oneDrive.setDeleteGuard((path, readOnly) =>
                    external.protectRemoteDelete(path, readOnly));
            }
        }

        this.keep = new KeepSync(this.app, this.store, path => this.publish.isAiPending(path),
            async path => this.external ? this.external.protectRemoteDelete(path) : false,
            () => this.oneDrive.isBusy() || this.oneDrive.settings().runAllowed === true,
            () => {
                this.updateStatusBarLanguage();
                this.settingsTab?.refreshKeepView();
                if (this.feedbackIndicatorsActive) this.renderFeedbackDots();
            },
            ()=>this.oneDrive.isBusy(),
            () => { this.updateStatusBarLanguage(); this.settingsTab?.refreshKeepProgress(); });
        this.updateStatusBarLanguage();
        this.libraryControls = new LibraryControls(this.app, this.keep, this.publish, ()=>this.oneDrive.scheduleAfterSave());
        this.plugin.registerObsidianProtocolHandler("smartmd-library", async params => {
            try {
                if (this.keep.api.handleAction(params)) return;
                if (this.keep.busy || this.oneDrive.isBusy() || this.organizeActive) throw new Error(localize("请等待当前同步完成后再连接"));
                if (this.store.switchingKeep) throw new Error(localize("请等待当前同步完成后再连接"));
                const setup = this.libraryControls.setup();
                const unlock = this.publish.lockOrganizerWrites();
                this.store.switchingKeep = true;
                try {
                    this.updateStatusBarLanguage();
                    this.settingsTab?.refreshKeepView();
                    const state = await this.keep.api.connect(params,setup);
                    if (!state) return;
                    if (state.mode === "B") {
                        await this.publish.pauseLegacySpaces();
                        if (this.supportsOneDrive) await this.oneDrive.pause();
                    }
                    this.store.settings.local.keep = state;
                    await this.store.save();
                } finally {
                    this.store.switchingKeep = false;
                    unlock();
                    this.settingsTab?.refreshKeepView();
                }
                this.keep.connectionChanged();
                this.openSettingsTab("publish");
                if (setup.approved) await this.keep.run(async()=>false,undefined,setup.approved);
                else if (this.keep.firstSync && this.keep.state?.paused)
                    new Notice(localize("已连接 SmartKeep。请点「预览并启用」，确认前不会上传笔记。"));
            } catch (error) {
                this.updateStatusBarLanguage();
                this.settingsTab?.refreshKeepView();
                report(error);
            }
        });
        this.plugin.registerInterval(window.setInterval(() => this.keep.background(), 60000));
        const hostDocument = this.app.workspace.containerEl.ownerDocument;
        this.plugin.registerDomEvent(hostDocument, "visibilitychange", () => {
            if (!hostDocument.hidden) this.keep.background();
        });
        await this.applySafeMigration();
        this.plugin.registerEditorExtension(this.aiPreview.extension);
        this.plugin.registerView(AI_VIEW_TYPE, (leaf: WorkspaceLeaf) => new AIEditorView(leaf, this.store, this, this.aiPreview));
        this.registerCommands();
        this.registerRibbonIcons();
        this.registerMenus();
        this.registerVaultFlows();
        await this.restoreOrganizerHold();
        void this.pruneMessageUndo();
        this.plugin.registerInterval(window.setInterval(() => void this.releaseCompletedOrganizerHold(), 10000));
        this.registerSchedulers();
        const publishStartup = (this.smartkeepAuth.isSignedIn() ? this.publish.resumeAfterSignIn() : Promise.resolve()).catch(() => {
            console.warn("[SmartMD] 发布服务启动对账未完成");
        });
        this.app.workspace.onLayoutReady(() => {
            void publishStartup.then(() => this.publish.checkContinuousSync());
        });
        this.plugin.registerInterval(window.setInterval(() => this.publish.checkContinuousSync(), 30000));
        this.registerFeedbackIndicators();
        this.plugin.registerInterval(window.setInterval(() => void this.publish.refreshFeedbackSummary(), 30000));
    }

    unload(): void {
        this.auth?.cancelSignIn();
        this.feedbackIndicatorsActive = false;
        this.feedbackObserver?.disconnect();
        if (this.feedbackDotTimer !== null) window.clearTimeout(this.feedbackDotTimer);
        this.publish.setFeedbackChangeCallback(null);
        for (const dot of this.feedbackDots) dot.remove();
        this.feedbackDots.clear();
        this.app.workspace.containerEl.ownerDocument.querySelectorAll(".smartmd-feedback-dot").forEach(dot => dot.remove());
        this.keep?.dispose();
        this.publish.dispose();
        this.oneDrive.dispose();
        this.external?.dispose();
    }

    private registerCommands(): void {
        for (const id of this.commandIds) this.plugin.removeCommand(id);
        this.commandIds.clear();
        const addCommand = (command: Command) => {
            this.commandIds.add(command.id);
            this.plugin.addCommand(command);
        };
        addCommand({
            id: "suite-open-ai-editor",
            name: localize("打开 AI 编辑器"),
            callback: () => void this.openAI(),
        });
        addCommand({
            id: "suite-quote-selection-in-ai-chat",
            name: localize("用AI编辑选中的文字"),
            editorCallback: (editor, info) => {
                const view = this.findMarkdownEditor(editor, info);
                void this.quoteInAI(view ? AIEditorView.captureQuote(view) : null);
            },
        });
        addCommand({
            id: "suite-publish-current-document",
            name: localize("发布当前文档"),
            checkCallback: (checking: boolean) => {
                const file = this.app.workspace.getActiveFile();
                if (!file || file.extension.toLowerCase() !== "md") return false;
                if (!checking) {
                    if (this.keep.retired) this.openSettingsTab("publish");
                    else if (this.keep.state) this.libraryControls.publish({kind:"note",path:file.path});
                    else if (this.isSmartKeepSignedIn()) void this.publish.publishFile(file);
                    else this.openSettingsTab("traditional");
                }
                return true;
            },
        });
        addCommand({
            id: "suite-open-publish-manager",
            name: localize("管理分享发布"),
            callback: () => this.openSettingsTab("traditional"),
        });
        if (this.supportsOneDrive) {
            addCommand({
                id: "suite-onedrive-sync-now",
                name: localize("立即同步到 OneDrive"),
                callback: () => void this.syncOneDriveFromShortcut(),
            });
        }
        if (this.supportsExternalFolderSync) {
            addCommand({
                id: "suite-open-external-sync",
                name: localize("管理外部文件夹同步"),
                callback: () => this.external?.openManager(),
            });
        }
    }

    private registerRibbonIcons(): void {
        const addIcon = (icon: string, label: string, action: () => void) => {
            const element = this.plugin.addRibbonIcon(icon, localize(label), action);
            this.ribbonLabels.set(element, label);
        };
        addIcon("cloud", localize("云端互联"), () => this.openSettingsTab("publish"));
        addIcon("refresh-cw", localize("SmartMD 云端同步"), () => {
            if (this.keep.state?.mode==="B") {
                if (this.keep.state.paused) this.openSettingsTab("publish");
                else void this.keep.run().catch(report);
            } else if (this.supportsOneDrive && this.oneDrive.settings().runAllowed) void this.syncOneDriveFromShortcut();
            else this.openSettingsTab("publish");
        });
        addIcon("wand-sparkles", "SmartMD AI 编辑器", () => void this.openAI());
    }

    private registerMenus(): void {
        this.plugin.registerEvent(this.app.workspace.on("editor-menu", (menu, editor, info) => {
            const view = this.findMarkdownEditor(editor, info);
            if (!view || view.getMode() !== "source") return;
            if (editor.somethingSelected()) {
                const quote = AIEditorView.captureQuote(view);
                menu.addItem(item => item.setTitle(localize("用AI编辑选中的文字")).setIcon("text-cursor")
                    .onClick(() => void this.quoteInAI(quote)));
            }
            const document = AIEditorView.captureQuote(view, "document");
            if (document) menu.addItem(item => item.setTitle(localize("用AI编辑此文档")).setIcon("file-text")
                .onClick(() => void this.quoteInAI(document)));
        }));
        this.plugin.registerEvent(this.app.workspace.on("file-menu", (menu: Menu, file) => {
            if (this.keep.state && (file instanceof TFolder || (file instanceof TFile && file.extension.toLowerCase() === "md"))) {
                if (this.keep.retired) return;
                const state = this.keep.state;
                const kind = file instanceof TFolder ? "folder" : "note";
                const direct = state.releases.find(r=>r.path===file.path && r.kind===kind);
                const parents = state.releases.filter(r=>r!==direct && inKeepRange(r,file.path));
                if (direct) {
                    menu.addItem(item=>item.setTitle(direct.access==="protected" ? localize("提取码保护 · 复制链接") : localize("已分享 · 复制链接")).setIcon("link")
                        .onClick(()=>void this.libraryControls.copy(direct).catch(report)));
                    if (direct.access) menu.addItem(item=>item.setTitle(direct.access==="protected" ? localize("更换提取码") : localize("设置提取码"))
                        .setIcon("lock").onClick(()=>void this.libraryControls.editAccess(direct,"protected").catch(report)));
                    if (direct.access==="protected") menu.addItem(item=>item.setTitle(localize("解除提取码")).setIcon("unlock")
                        .onClick(()=>void this.libraryControls.editAccess(direct,"public").catch(report)));
                    menu.addItem(item=>item.setTitle(localize("取消此分享")).setIcon("unlink")
                        .onClick(()=>void this.libraryControls.withdraw(direct).catch(report)));
                } else {
                    menu.addItem(item=>item.setTitle(parents.length ? localize("另建独立分享链接") : localize("发布到 SmartKeep")).setIcon("cloud-upload")
                        .onClick(()=>this.libraryControls.publish({kind,path:file.path})));
                }
                for (const range of parents) menu.addItem(item=>item.setTitle(localize("已随「")+(range.path || "整个知识库")+localize("」分享 · 复制该范围链接"))
                    .setIcon("folder").onClick(()=>void this.libraryControls.copy(range).catch(report)));
                const key = state.bindings.find(b=>!b.removed && (state.moves[b.key] || b.path)===file.path)?.key;
                const count = key && state.feedbackCounts?.["note:"+key];
                if (file instanceof TFile) menu.addItem(item => item.setTitle(count ? localize("查看读者意见（")+count+localize(" 条待处理）") : localize("查看读者意见")).setIcon("message-square")
                    .onClick(() => void this.libraryControls.feedback(file.path,undefined,undefined,state,key).catch(report)));
                return;
            }
            if (!this.keep.state &&
                (file instanceof TFolder || (file instanceof TFile && file.extension.toLowerCase()==="md"))) {
                menu.addItem(item => item.setTitle(localize("通过「云端互联」连接 SmartKeep")).setIcon("cloud-upload")
                    .onClick(() => this.openSettingsTab("publish")));
                if (!this.isSmartKeepSignedIn()) {
                    menu.addItem(item => item.setTitle(localize("分享发布")).setIcon("globe")
                        .onClick(() => this.openSettingsTab("traditional")));
                    return;
                }
            }
            if ((file instanceof TFile || file instanceof TFolder) && this.publish.publishedLink(file.path)) {
                this.suppressDuplicatePublishItems(menu);
                menu.addItem((item) => item
                    .setTitle(localize("查看发布链接"))
                    .setIcon("external-link")
                    .onClick(() => this.publish.openPublishedLink(file)));
                if (file instanceof TFile && file.extension.toLowerCase() === "md" && this.publish.feedbackForPath(file.path)) {
                    menu.addItem(item => item.setTitle(localize("处理问题反馈")).setIcon("message-circle")
                        .onClick(() => void this.publish.openDocumentFeedback(file)));
                }
                return;
            }
            if (file instanceof TFile && file.extension.toLowerCase() === "md") {
                menu.addItem((item) => item
                    .setTitle(localize("分享发布"))
                    .setIcon("cloud-upload")
                    .onClick(() => void this.publish.publishFile(file)));
            }
            if (file instanceof TFolder) {
                menu.addItem((item) => item
                    .setTitle(localize("通过「分享发布」发布此文件夹"))
                    .setIcon("cloud-upload")
                    .onClick(() => void this.publish.publishFolder(file)));
            }
        }));
    }

    /** Scope compatibility to this one published object's menu, never global providers. */
    private suppressDuplicatePublishItems(menu: Menu): void {
        // Obsidian exposes no public removeItem API. Guard the actual 1.15 menu shape.
        const target = menu as any;
        if (!Array.isArray(target.items)) return;
        const nativeSource = (this.app as any).internalPlugins?.plugins?.publish?.instance?.onEnable?.toString() || "";
        const prune = () => {
            for (let index = target.items.length - 1; index >= 0; index--) {
                const item = target.items[index];
                const callback = typeof item.callback === "function" ? item.callback.toString() : "";
                const nativePublish = item.section === "action"
                    && Boolean(item.iconEl?.querySelector("svg.lucide-send"))
                    && /\.(?:uploadFile|openPublishChanges)\s*\(/.test(callback)
                    && nativeSource.includes(callback);
                const legacySmartMD = Boolean(item.iconEl?.querySelector("svg.lucide-cloud-upload"))
                    && /\.publish\.(?:publishFile|publishFolder)\s*\(/.test(callback);
                if (!nativePublish && !legacySmartMD) continue;
                target.items.splice(index, 1);
                item.dom?.remove();
            }
        };
        prune();
        // Later providers run synchronously too; filter before native/DOM menu presentation.
        const addItem = target.addItem;
        target.addItem = function (builder: any) {
            const result = addItem.call(this, builder);
            prune();
            return result;
        };
    }

    private renderFeedbackDots(): void {
        const rows = new Map<HTMLElement, string>();
        // Obsidian 1.15 keeps native paths on FileExplorer items, not DOM attributes.
        for (const leaf of this.app.workspace.getLeavesOfType("file-explorer")) {
            const items = (leaf.view as typeof leaf.view & {fileItems?: Record<string, {file?: unknown; selfEl?: HTMLElement}>}).fileItems || {};
            for (const item of Object.values(items)) {
                if (item.file instanceof TFile && item.selfEl?.matches?.(".nav-file-title")) rows.set(item.selfEl, item.file.path);
            }
        }
        // Also support rows exposed with data-path by other explorer versions.
        for (const row of Array.from(this.app.workspace.containerEl.ownerDocument.querySelectorAll<HTMLElement>(".nav-file-title[data-path]"))) {
            if (!rows.has(row)) rows.set(row, row.getAttribute("data-path") || "");
        }
        const activeDots = new Set<HTMLElement>();
        const state = this.keep?.retired ? undefined : this.keep?.state;
        const unavailable = new Set([...(state?.deleted ?? []), ...(state?.movedOut ?? [])]);
        const notes = new Map((state?.bindings ?? []).filter(b=>b.kind==="note" && !b.removed && !unavailable.has(b.key))
            .map(b=>[state!.moves[b.key] || b.path,b]));
        const direct = new Set<string>(), folders = new Set<string>();
        let entire = false;
        for (const range of state?.releases ?? []) {
            if (range.paused) continue;
            if (range.kind==="vault") entire = true;
            else (range.kind==="note" ? direct : folders).add(range.path);
        }
        const inherited = (path:string)=>{
            if (entire) return true;
            for (let i=path.lastIndexOf("/");i>0;i=path.lastIndexOf("/",i-1))
                if (folders.has(path.slice(0,i))) return true;
            return false;
        };
        for (const [row, path] of rows) {
            const file = this.app.vault.getAbstractFileByPath(path);
            const markdown = file instanceof TFile && file.extension.toLowerCase()==="md";
            const note = markdown && notes.get(path);
            const count = note && state?.feedbackCounts?.["note:"+note.key];
            const label = note && !state?.moves[note.key] && (direct.has(path) ? localize("已独立分享")
                : inherited(path) ? localize("已随上级范围分享") : "");
            const title = row.querySelector(".nav-file-title-content");
            const mark = (cls:string, hint:string, icon?:string)=>{
                let badge = row.querySelector<HTMLElement>("."+cls);
                if (!hint || !title) { badge?.remove(); return; }
                if (!badge) {
                    badge = row.ownerDocument.createElement("span");
                    badge.className = cls;
                    badge.setAttribute("role","img");
                    if (icon) setIcon(badge,icon);
                    title.parentElement?.insertBefore(badge,title);
                }
                badge.setAttribute("aria-label",hint);
                badge.title = hint;
                activeDots.add(badge);
            };
            mark("smartmd-keep-shared",label || "","link");
            mark("smartmd-feedback-dot",count ? localize("SmartKeep 有 {0} 条读者意见待处理",count)
                : markdown && Number(this.publish.feedbackForPath(path)?.open || 0)>0 ? localize("有待处理的读者反馈") : "");
        }
        // Includes detached rows in collapsed folders and secondary explorer leaves.
        for (const dot of this.feedbackDots) if (!activeDots.has(dot)) dot.remove();
        this.feedbackDots = activeDots;
    }

    private registerFeedbackIndicators(): void {
        this.feedbackIndicatorsActive = true;
        const schedule = () => {
            if (!this.feedbackIndicatorsActive) return;
            if (this.feedbackDotTimer !== null) window.clearTimeout(this.feedbackDotTimer);
            this.feedbackDotTimer = window.setTimeout(() => { this.feedbackDotTimer = null; if (this.feedbackIndicatorsActive) this.renderFeedbackDots(); }, 30);
        };
        this.publish.setFeedbackChangeCallback(() => this.renderFeedbackDots());
        this.plugin.registerEvent(this.app.workspace.on("layout-change", schedule));
        this.app.workspace.onLayoutReady(() => {
            if (!this.feedbackIndicatorsActive) return;
            this.feedbackObserver = new MutationObserver(records => {
                if (records.some(record => record.type === "attributes" || [...Array.from(record.addedNodes), ...Array.from(record.removedNodes)].some(node =>
                    node.instanceOf(Element) && (node.matches(".nav-file-title,.nav-files-container") || Boolean(node.querySelector(".nav-file-title")))))) schedule();
            });
            this.feedbackObserver.observe(this.app.workspace.containerEl.ownerDocument.body, { subtree: true, childList: true, attributes: true, attributeFilter: ["data-path"] });
            this.renderFeedbackDots();
        });
    }

    private registerVaultFlows(): void {
        this.plugin.registerEvent(this.app.vault.on("modify", (file) => {
            this.keep.record(file.path, "change");
            this.publish.onVaultChange(file);
            if (this.supportsOneDrive) this.oneDrive.scheduleAfterSave();
        }));
        this.plugin.registerEvent(this.app.vault.on("create", (file) => {
            this.keep.record(file.path, "change");
            this.publish.onVaultChange(file);
            if (this.supportsOneDrive) this.oneDrive.scheduleAfterSave();
        }));
        this.plugin.registerEvent(this.app.vault.on("rename", (file, oldPath) => {
            this.keep.record(file.path, "rename", oldPath);
            this.publish.onVaultRename(file, oldPath);
            if (this.supportsOneDrive) this.oneDrive.scheduleAfterSave();
        }));
        this.plugin.registerEvent(this.app.vault.on("delete", (file) => {
            this.keep.record(file.path, "delete");
            this.publish.onVaultDelete(file);
            if (this.supportsOneDrive) this.oneDrive.scheduleAfterSave();
        }));
    }

    private registerSchedulers(): void {
        if (this.external) {
            this.plugin.registerInterval(window.setInterval(() => void this.external?.syncAll(), 3000));
        }
        if (!this.supportsOneDrive) return;
        this.plugin.registerInterval(window.setInterval(() => {
            const settings = this.oneDrive.settings();
            const intervalMinutes = Number(settings.intervalMinutes);
            if (!this.oneDrive.canRun() || !settings.enabled || !Number.isFinite(intervalMinutes) ||
                intervalMinutes <= 0 || !settings.firstSyncCompleted) return;
            const due = Date.now() - Number(settings.lastSuccessAt || 0) >= intervalMinutes * 60 * 1000;
            if (due) void this.oneDrive.requestSync();
        }, 10000));

        const settings = this.oneDrive.settings();
        if (this.oneDrive.canRun() && settings.enabled && settings.onStartup && settings.firstSyncCompleted) {
            window.setTimeout(() => void this.oneDrive.requestSync(), 2500);
        }
    }

    private async applySafeMigration(): Promise<void> {
        if (this.supportsOneDrive) await this.oneDrive.isolateUnconfirmed();
        await this.publish.pauseLegacySpaces();
        if (this.external) await this.external.markLegacyBindingsPaused();
        await this.store.save();
    }

    async messageNoteIdentity(path: string): Promise<string | undefined> {
        if (!this.organizeDisk) return;
        const entry = await this.organizeDisk.inspect(path);
        if (entry?.kind === "file") return fileIdentityKey(entry.identity);
    }

    private async pruneMessageUndo(): Promise<void> {
        await this.aiMessageUndo?.prune().catch(() => undefined);
        if (!this.organizeDisk || this.organizeActive) return;
        const disk = this.organizeDisk;
        try {
            const unlock = await disk.lockHistory();
            try { await disk.pruneExpiredMessageUndo(); }
            finally { await unlock(); }
        } catch {
            // Another window may own the recovery journal. The next sweep retries.
        }
    }

    getOrganizeChat(): OrganizeChat | undefined {
        if (!Platform.isDesktopApp || !Platform.isWin) return;
        if (this.organizeChat) return this.organizeChat;
        try {
            this.organizeDisk ??= new WindowsOrganizeVault(this.app);
            this.organizeExecutor ??= new OrganizeExecutor(this.organizeDisk, this.organizeDisk, (record, mode) => this.checkOrganizerWrite(record, mode));
            return this.organizeChat = new OrganizeChat(this.app, this.store, this.organizeDisk, this.organizeExecutor, this);
        } catch { return undefined; }
    }

    private holdOrganizerWrites(): void {
        if (this.organizeHolds) return;
        const holds: (() => void)[] = [];
        try {
            holds.push(this.oneDrive.lockOrganizerWrites());
            if (this.external) holds.push(this.external.lockOrganizerWrites());
            holds.push(this.publish.lockOrganizerWrites());
            this.organizeHolds = holds;
        } catch (error) {
            for (const release of holds.reverse()) release();
            throw error;
        }
    }

    private async restoreOrganizerHold(): Promise<void> {
        if (!Platform.isDesktopApp || !Platform.isWin) return;
        try {
            this.organizeDisk = new WindowsOrganizeVault(this.app);
            const acquire = () => this.organizeDisk!.lockBackgroundWrites();
            this.oneDrive.acquireOrganizerBackground = acquire;
            if (this.external) this.external.acquireOrganizerBackground = acquire;
            this.publish.acquireOrganizerBackground = acquire;
        } catch {
            return;
        }
        let needsRecovery = true;
        try {
            await this.pruneMessageUndo();
            const records = await this.organizeDisk.list();
            if (records.some(record => record.state === "applying" || record.state === "undoing")) {
                this.holdOrganizerWrites();
                this.organizeExecutor ??= new OrganizeExecutor(this.organizeDisk, this.organizeDisk, (record, mode) => this.checkOrganizerWrite(record, mode));
                const unlock = await this.organizeDisk.lockHistory();
                try {
                    for (const record of await this.organizeDisk.list()) {
                        if (record.state !== "applying" && record.state !== "undoing") continue;
                        try {
                            await this.organizeExecutor.settleInterrupted(record);
                        } catch {
                            // Ambiguous results still need to be reviewed in the local history.
                        }
                    }
                } finally {
                    await unlock();
                }
            }
            needsRecovery = (await this.organizeDisk.list()).some(record => record.state === "applying" || record.state === "undoing");
        } catch {
            // An unreadable journal cannot establish that it is safe to start sync.
        }
        if (needsRecovery) {
            this.holdOrganizerWrites();
            new Notice(localize("上次整理还没处理完。请先打开「整理记录」核对。"));
        } else if (this.organizeHolds) {
            for (const release of this.organizeHolds.reverse()) release();
            this.organizeHolds = undefined;
        }
    }

    private async releaseCompletedOrganizerHold(): Promise<void> {
        if (this.organizeActive || !this.organizeHolds || !this.organizeDisk) return;
        try {
            const release = await this.organizeDisk.lockBackgroundWrites();
            if (!release) return;
            try {
                if ((await this.organizeDisk.list()).some(item => item.state === "applying" || item.state === "undoing")) return;
                if (!this.organizeActive && this.organizeHolds) {
                    for (const unlock of this.organizeHolds.reverse()) unlock();
                    this.organizeHolds = undefined;
                }
            } finally {
                await release();
            }
        } catch (error) {
            console.debug("[SmartMD] 整理状态检查未完成", error);
        }
    }

    async withOrganizeWrite<T>(changes: readonly OrganizeChange[], operation: () => Promise<T>): Promise<T> {
        if (this.organizeActive) throw new Error(localize("另一项整理或撤回仍在执行。"));
        const paths = changes.flatMap(change => change.kind === "move" ? [change.from, change.to] : [change.path]);
        const overlaps = (path: string, root: string) => {
            const left = path.toLowerCase();
            const right = root.toLowerCase();
            return left === right || left.startsWith(right + "/") || right.startsWith(left + "/");
        };
        if (this.external?.bindings().some(binding => paths.some(path => overlaps(path, binding.targetPath)))) {
            throw new Error(localize("整理范围包含外部文件夹同步的文件。"));
        }
        if (this.publish.spaces().some(space => paths.some(path => space.scope.type === "vault" || overlaps(path, space.scope.path)))) {
            throw new Error(localize("整理范围包含已发布的文件。"));
        }
        this.holdOrganizerWrites();
        this.organizeActive = true;
        try {
            const unlock = await this.organizeDisk!.lockHistory();
            const planned = new Set(paths.map(path => path.normalize("NFC").toLowerCase()));
            const watch = (path: string) => {
                if (!/\.(md|canvas|base)$/i.test(path) || path.split("/").some(part => part.startsWith("."))) return;
                if (planned.has(path.normalize("NFC").toLowerCase())) this.organizeChangedPaths.add(path);
                else this.organizeUnexpectedReference ??= path;
            };
            const vault = this.app.vault;
            const refs = changes.some(change => change.kind === "move") ? [
                vault.on("create", file => watch(file.path)),
                vault.on("modify", file => watch(file.path)),
                vault.on("delete", file => watch(file.path)),
                vault.on("rename", (file, path) => { watch(path); watch(file.path); }),
            ] : [];
            try {
                return await operation();
            } finally {
                for (const ref of refs) vault.offref(ref);
                this.organizeUnexpectedReference = undefined;
                this.organizeChangedPaths.clear();
                await unlock();
            }
        } finally {
            try {
                const unfinished = (await this.organizeDisk!.list()).some(record => record.state === "applying" || record.state === "undoing");
                if (!unfinished) {
                    for (const release of this.organizeHolds!.reverse()) release();
                    this.organizeHolds = undefined;
                }
            } finally {
                this.organizeActive = false;
            }
        }
    }

    private async checkOrganizerWrite(record: OrganizeRecord, mode: "apply" | "undo"): Promise<void> {
        if (this.organizeUnexpectedReference) {
            throw new Error(localize("整理期间此文件已变化，请重新检查引用：{0}", this.organizeUnexpectedReference));
        }
        if (!this.organizeChangedPaths.size) return;
        const finished = (mode === "apply" ? record.completed.map(receipt => receipt.step) : record.undoTargets?.slice(0, record.undone) || []).reverse();
        const changed = [...this.organizeChangedPaths];
        this.organizeChangedPaths.clear();
        const same = (a: string, b: string) => a.normalize("NFC").toLowerCase() === b.normalize("NFC").toLowerCase();
        for (const path of changed) {
            const last = finished.find(step => step.kind === "move" ? same(step.to, path) || same(step.from, path) :
                step.kind === "edit" && same(step.path, path));
            const expected = last?.kind === "edit" ? last.after : last?.kind === "move" && same(last.to, path) ? last.text : undefined;
            if (expected === undefined) continue;
            const current = await this.organizeDisk!.inspect(path);
            if (current?.kind !== "file" || current.text !== expected) {
                throw new Error(localize("整理期间此文件已变化，请重新检查引用：{0}", path));
            }
        }
    }

    async openAI(): Promise<void> {
        const existing = this.app.workspace.getLeavesOfType(AI_VIEW_TYPE)[0];
        const leaf = existing || this.app.workspace.getRightLeaf(false);
        if (!leaf) return;
        await leaf.setViewState({ type: AI_VIEW_TYPE, active: true });
        await this.app.workspace.revealLeaf(leaf);
    }

    private findMarkdownEditor(editor: Editor, info: MarkdownFileInfo): MarkdownView | null {
        // editor-menu may supply MarkdownFileInfo instead of the MarkdownView itself.
        if (info instanceof MarkdownView && info.editor === editor) return info;
        for (const { view } of this.app.workspace.getLeavesOfType("markdown")) {
            if (view instanceof MarkdownView && view.editor === editor && view.file === info.file) {
                return view;
            }
        }
        return null;
    }

    private async quoteInAI(quote: ChatQuote | null): Promise<void> {
        if (!quote) {
            new Notice(localize("请选择同一段正文或同一组列表中的文字"));
            return;
        }
        await this.openAI();
        const chat = this.app.workspace.getLeavesOfType(AI_VIEW_TYPE)[0]?.view;
        if (chat instanceof AIEditorView) chat.useQuote(quote);
    }

    isMicrosoftSignedIn(): boolean {
        return this.auth.isSignedIn();
    }

    isMicrosoftSignInPending(): boolean {
        return this.auth.isSignInPending();
    }

    cancelMicrosoftSignIn(): void {
        this.auth.cancelSignIn();
    }

    private async openMicrosoftLoginUrl(url: string): Promise<void> {
        const destination = new URL(url);
        if (destination.protocol !== "https:" || destination.hostname !== "login.microsoftonline.com") {
            throw new Error("微软登录地址无效，已拒绝打开浏览器。");
        }
        await openMicrosoftPage(url);
    }

    async signIn(): Promise<void> {
        if (this.microsoftAccountJob) return await this.microsoftAccountJob;
        const job = (async () => {
            await this.auth.signIn(url => this.openMicrosoftLoginUrl(url));
            new Notice(localize("微软账号登录成功"));
        })();
        this.microsoftAccountJob = job;
        try {
            await job;
        } finally {
            if (this.microsoftAccountJob === job) this.microsoftAccountJob = null;
        }
    }

    async signInWithDeviceCode(): Promise<void> {
        if (this.microsoftAccountJob) return await this.microsoftAccountJob;
        const modal = new MicrosoftDeviceCodeModal(this.app, () => this.cancelMicrosoftSignIn());
        modal.open();
        const job = (async () => {
            try {
                await this.auth.signInWithDeviceCode((challenge) => modal.showChallenge(challenge));
                new Notice(localize("微软账号登录成功。首次 OneDrive 同步仍需单独确认。"));
            } finally {
                modal.dismiss();
            }
        })();
        this.microsoftAccountJob = job;
        try {
            await job;
        } finally {
            if (this.microsoftAccountJob === job) this.microsoftAccountJob = null;
        }
    }

    async signOut(): Promise<void> {
        if (this.microsoftAccountJob) return await this.microsoftAccountJob;
        const job = (async () => {
            await this.oneDrive.pause();
            await this.auth.signOut();
            new Notice(localize("已停止同步并退出微软账号，本地文件未改变"));
        })();
        this.microsoftAccountJob = job;
        try {
            await job;
        } finally {
            if (this.microsoftAccountJob === job) this.microsoftAccountJob = null;
        }
    }

    isSmartKeepSignedIn(): boolean {
        return this.smartkeepAuth.isSignedIn();
    }

    async signInSmartKeep(): Promise<void> {
        if (this.smartkeepAccountJob) return await this.smartkeepAccountJob;
        const job = (async () => {
            await this.smartkeepAuth.signIn((url) => window.open(url, "_blank"));
            new Notice(localize("SmartMD 登录成功"));
        })();
        this.smartkeepAccountJob = job;
        try {
            await job;
        } finally {
            if (this.smartkeepAccountJob === job) this.smartkeepAccountJob = null;
        }
    }

    async signOutSmartKeep(): Promise<void> {
        if (this.smartkeepAccountJob) return await this.smartkeepAccountJob;
        const job = (async () => {
            await this.smartkeepAuth.signOut();
            new Notice(localize("已退出 SmartMD，本地文件和发布内容未改变"));
        })();
        this.smartkeepAccountJob = job;
        try {
            await job;
        } finally {
            if (this.smartkeepAccountJob === job) this.smartkeepAccountJob = null;
        }
    }
}

export class SmartMDSettingsTab extends PluginSettingTab {
    private activePage: "home" | "publish" | "traditional" | "onedrive" | "external" | "ai" | "about" = "home";
    private refreshFrame = 0;
    private stateSignature = "";
    private aiKeySave: Promise<{ address: string; saved: boolean } | null> = Promise.resolve(null);
    private aiRevision = 0;
    private aiTestRunning = false;
    private aiTestController?: AbortController;
    private aiTestTarget?: { aiApiUrl: string; aiModel: string };
    private aiTestMessage = "";
    private refreshAiTest?: () => void;
    private externalRows = new Map<string, { status: HTMLElement; success: HTMLElement; error: HTMLElement; toggle: HTMLButtonElement }>();
    private aiAddressShown?: string;
    private aiModelShown?: string;

    constructor(app: App, plugin: Plugin, private runtime: SmartMDRuntime) {
        super(app, plugin);
        this.runtime.oneDrive.setStatusListener(() => {
            if (this.activePage === "home" || this.activePage === "onedrive") this.scheduleDisplay();
        });
        const unsubscribe = this.runtime.store.subscribe(() => {
            const current = this.runtime.store.settings.shared;
            const target = this.aiTestTarget;
            const refreshAi = this.aiFormNeedsRefresh();
            if (refreshAi || (target && (target.aiApiUrl !== current.aiApiUrl || target.aiModel !== current.aiModel))) {
                this.aiSettingsChanged();
            }
            const next = this.currentStateSignature();
            if (next !== this.stateSignature || refreshAi) this.scheduleDisplay();
            else if (this.activePage === "external" && this.containerEl.isConnected) {
                for (const binding of this.runtime.external?.bindings() || []) this.updateExternalRow(binding);
            }
        });
        plugin.register(unsubscribe);
    }

    setActivePage(page: "home" | "publish" | "traditional" | "onedrive" | "external" | "ai" | "about"): void {
        this.activePage = page;
        if (this.containerEl.isConnected) {
            this.containerEl.scrollTop = 0;
            this.containerEl.closest(".vertical-tab-content")?.scrollTo(0, 0);
            this.update();
        }
    }

    private viewState = { filesOpen: false, recoveriesOpen: false, filesFocused: false, scrollTop: 0 };

    update(): void {
        const { containerEl } = this;
        const pendingDetails = this.activePage === "onedrive"
            ? containerEl.querySelector<HTMLDetailsElement>(".smartmd-onedrive-pending-files")
            : null;
        const filesOpen = pendingDetails?.open ?? false;
        const recoveryDetails = this.activePage === "onedrive"
            ? containerEl.querySelector<HTMLDetailsElement>(".smartmd-onedrive-recoveries")
            : null;
        const filesFocused = pendingDetails?.querySelector("summary") === containerEl.ownerDocument.activeElement;
        this.viewState = {
            filesOpen, recoveriesOpen: recoveryDetails?.open ?? false, filesFocused,
            scrollTop: containerEl.closest(".vertical-tab-content")?.scrollTop ?? 0,
        };
        super.update();
    }

    private renderPage(containerEl: HTMLElement): void {
        const { filesOpen, recoveriesOpen, filesFocused, scrollTop } = this.viewState;
        const scrollContainer = this.containerEl.closest(".vertical-tab-content");
        this.refreshAiTest = undefined;
        this.externalRows.clear();
        containerEl.empty();
        containerEl.addClass("smartmd-settings");
        if (this.activePage === "home") this.renderHeader(containerEl);
        this.renderNavigation(containerEl);

        const content = containerEl.createDiv({ cls: "smartmd-settings-content" });
        if (this.activePage === "home") this.homeSection(content);
        else if (this.activePage === "publish") this.runtime.libraryControls.render(content, () => { this.runtime.updateStatusBarLanguage(); this.refreshKeepView(); });
        else if (this.activePage === "traditional") this.publishSection(content);
        else if (this.activePage === "onedrive" && this.runtime.supportsOneDrive)
            this.oneDriveSection(content, filesOpen, recoveriesOpen);
        else if (this.activePage === "external" && this.runtime.supportsExternalFolderSync) this.externalSection(content);
        else if (this.activePage === "ai") this.aiSection(content);
        else if (this.activePage === "about") this.aboutSection(content);
        else {
            this.activePage = "home";
            this.homeSection(content);
        }
        this.stateSignature = this.currentStateSignature();
        if (filesFocused) containerEl.querySelector<HTMLElement>(".smartmd-onedrive-pending-files summary")
            ?.focus({ preventScroll: true });
        if (scrollContainer && scrollTop !== undefined) scrollContainer.scrollTop = scrollTop;
    }

    private currentStateSignature(): string {
        const local = this.runtime.store.settings.local;
        if (this.activePage === "external") {
            return JSON.stringify([
                local.interfaceLanguage,
                (this.runtime.external?.bindings() || []).map(binding => [binding.id, binding.nickname, binding.externalPath]),
                (this.runtime.external?.recoveryArchives() || []).map(archive => [archive.id, archive.nickname]),
            ]);
        }
        return JSON.stringify({
            externalBindingCount: this.activePage === "home" ? this.runtime.external?.bindings().length : undefined,
            smartkeep: [local.smartkeepAccountId, this.runtime.isSmartKeepSignedIn()],
            microsoft: [local.microsoftAccountId, this.runtime.isMicrosoftSignedIn(), this.runtime.isMicrosoftSignInPending()],
            oneDrive: [
                local.oneDrive.status,
                local.oneDrive.lastSuccessAt,
                local.oneDrive.lastError,
                local.oneDrive.firstSyncCompleted,
                local.oneDrive.enabled,
                local.oneDrive.onStartup,
                local.oneDrive.afterSave,
                local.oneDrive.intervalMinutes,
                Object.keys(local.oneDrive.pendingUploadOperations || {}),
                this.runtime.oneDrive.getPendingOneDriveIncomingSharedSettings()?.expiresAt || 0,
                this.runtime.oneDrive.isBusy(),
            ],
            publish: this.runtime.publish.spaces().map((space) => [
                space.id,
                space.operationStatus,
                space.reconciliationStatus,
                space.statusMessage,
                space.cloudVersion,
            ]),
        });
    }

    private scheduleDisplay(): void {
        if (!this.containerEl.isConnected || this.refreshFrame || (this.activePage === "ai" && !this.aiFormNeedsRefresh())) return;
        this.refreshFrame = window.requestAnimationFrame(() => {
            this.refreshFrame = 0;
            if (!this.containerEl.isConnected) return;
            if (this.activePage === "ai" && !this.aiFormNeedsRefresh()) return;
            this.update();
        });
    }

    private aiFormNeedsRefresh(): boolean {
        const current = this.runtime.store.settings.shared;
        return this.activePage === "ai" && (this.aiAddressShown !== current.aiApiUrl || this.aiModelShown !== current.aiModel);
    }

    private get legacyPaused(): boolean {
        const keep = this.runtime.keep;
        return !!keep.connecting || keep.state?.mode === "B" || !!keep.state?.transition;
    }

    private renderHeader(container: HTMLElement): void {
        const header = container.createDiv({ cls: "smartmd-settings-header" });
        const keep = this.runtime.keep;
        const message = keep.retired
            ? localize("旧版 SmartKeep 连接已停用。请在「云端互联」中核对连接状态。")
            : keep.state
            ? localize("本库已连接 SmartKeep。OneDrive 和分享发布的自动更新已暂停，原分享链接仍有效。")
            : this.runtime.supportsOneDrive
                ? localize("用「云端互联」同步到 SmartKeep，或用「多端同步」连接 OneDrive。只想发链接，可选「分享发布」。")
                : localize("可连接 SmartKeep 双向同步，也可单独使用分享发布。");
        header.createEl("p", { text: message });
    }

    private navigationTabs() {
        const tabs: Array<{ id: typeof this.activePage; label: string }> = [
            { id: "home", label: localize("首页") },
            { id: "publish", label: localize("云端互联") },
            { id: "ai", label: localize("AI 编辑") },
        ];
        if (this.runtime.supportsOneDrive) {
            tabs.push({ id: "onedrive", label: localize("多端同步") });
        }
        tabs.push({ id: "traditional", label: localize("分享发布") });
        if (this.runtime.supportsExternalFolderSync) {
            tabs.push({ id: "external", label: localize("外部文件夹") });
        }
        tabs.push({ id: "about", label: localize("关于") });

        return tabs;
    }

    getSettingDefinitions(): import("obsidian").SettingDefinitionItem[] {
        return [{
            name: "SmartMD",
            aliases: [...this.navigationTabs().map(tab => tab.label), "SmartKeep", "OneDrive"],
            render: setting => {
                setting.settingEl.addClass("smartmd-settings-host");
                this.renderPage(setting.settingEl);
            },
        }];
    }

    private openPage(id: typeof this.activePage): void {
        this.setActivePage(id);
        if (id === "traditional" && this.runtime.isSmartKeepSignedIn()) {
            void this.runtime.publish.refreshSpaces().then(() => {
                if (this.activePage === id && this.containerEl.isConnected) this.update();
            });
        }
    }

    private renderNavigation(container: HTMLElement): void {
        const tabs = this.navigationTabs();
        const navigation = container.createDiv({ cls: "smartmd-settings-tabs" });
        navigation.setAttr("role", "tablist");
        for (const tab of tabs) {
            const button = navigation.createEl("button", {
                cls: "smartmd-settings-tab",
                text: tab.label,
                attr: { type: "button", role: "tab", "aria-selected": String(this.activePage === tab.id) },
            });
            button.classList.toggle("is-active", this.activePage === tab.id);
            button.addEventListener("click", () => this.openPage(tab.id));
        }
    }

    private homeSection(container: HTMLElement): void {
        new Setting(container)
            .setName(localize("语言"))
            .addDropdown(dropdown => dropdown
                .addOption("en", "English")
                .addOption("zh-CN", "简体中文")
                .setValue(this.runtime.store.settings.local.interfaceLanguage)
                .setDisabled(!!this.runtime.store.switchingKeep)
                .onChange(async value => {
                    if (value !== "en" && value !== "zh-CN") return;
                    dropdown.setDisabled(true);
                    try {
                        await this.runtime.changeInterfaceLanguage(value);
                        this.update();
                    } catch {
                        dropdown.setValue(this.runtime.store.settings.local.interfaceLanguage);
                        dropdown.setDisabled(false);
                        new Notice(localize("无法保存语言设置。"));
                    }
                }));
        const shared = this.runtime.store.settings.shared;
        const grid = container.createDiv({ cls: "smartmd-feature-grid" });
        const cards: Array<{ page: typeof this.activePage; title: string; description: string; status: string }> = [
            {
                page: "publish",
                title: localize("云端互联"),
                description: this.runtime.keep.retired
                    ? localize("旧版 SmartKeep 连接已停用。请在「云端互联」中核对连接状态。")
                    : this.runtime.keep.state
                    ? localize("管理 SmartKeep 同步和分享。已分享目录内新增笔记会自动分享。")
                    : localize("用 SmartKeep 在手机、电脑和网页间同步笔记，免费享有 200 MiB 空间。还能分享笔记、接收读者意见。"),
                status: this.runtime.keep.summary,
            },
            {
                page: "ai",
                title: localize("AI 编辑"),
                description: localize("使用自备模型生成修改建议，确认差异后再写入文档。"),
                status: !shared.aiModel.trim() || !/^https?:\/\//i.test(shared.aiApiUrl.trim()) ? localize("等待配置模型")
                    : /^https:/i.test(shared.aiApiUrl.trim()) && !this.runtime.store.getAIKey(shared.aiApiUrl)
                    ? localize("请填写模型密钥") : localizeMessage(this.aiTestMessage || "待测试连接"),
            },
            {
                page: "traditional",
                title: localize("分享发布"),
                description: localize("无需开启同步，可搭配 OneDrive。所有知识库共用 3 个发布空间。"),
                status: this.legacyPaused ? localize("已暂停") : this.runtime.isSmartKeepSignedIn() ? localize("管理") : localize("登录 SmartMD"),
            },
        ];
        if (this.runtime.supportsOneDrive) {
            cards.splice(2, 0, {
                page: "onedrive",
                title: localize("多端同步"),
                description: localize("使用 OneDrive 在设备间同步笔记、附件和非敏感插件设置。"),
                status: this.legacyPaused ? localize("已暂停") : this.driveStatus(),
            });
        }
        if (this.runtime.supportsExternalFolderSync) {
            cards.push({
                page: "external",
                title: localize("外部文件夹同步"),
                description: localize("扫描外部文件夹及子目录中的全部 Markdown，保留原目录结构并在知识库内建立副本；任一端修改都会实时同步。"),
                status: localize("{0} 个同步项", this.runtime.external?.bindings().length || 0),
            });
        }
        cards.push({
            page: "about",
            title: localize("关于 SmartMD"),
            description: localize("了解项目、SmartKeep 主站、联系方式和未来更新计划。"),
            status: localize("公益开源方向"),
        });

        for (const card of cards) {
            const button = grid.createEl("button", {
                cls: "smartmd-feature-card",
                attr: { type: "button" },
            });
            button.createDiv({ cls: card.page === "publish" ? "smartmd-feature-status smartmd-keep-home" : "smartmd-feature-status", text: card.status });
            button.createDiv({ cls: "smartmd-feature-title", text: card.title });
            button.createEl("p", { text: card.description });
            button.createDiv({ cls: "smartmd-home-link", text: card.page === "publish" && !this.runtime.keep.state && !this.runtime.keep.api.pendingSite && !this.runtime.keep.connecting
                ? localize("了解权益并连接 SmartKeep") : localize("进入设置") });
            button.addEventListener("click", () => {
                this.setActivePage(card.page);
            });
        }
    }

    private microsoftAccountSetting(container: HTMLElement): void {
        const settings = this.runtime.store.settings.local;
        const signedIn = this.runtime.isMicrosoftSignedIn();
        const pending = this.runtime.isMicrosoftSignInPending();
        const needsLocalLogin = Boolean(settings.microsoftAccountId && !signedIn);
        new Setting(container)
            .setName(signedIn ? localize("已登录：{0}", settings.microsoftAccountName) : pending ? localize("正在等待微软授权") : needsLocalLogin ? localize("此设备需要重新登录") : localize("尚未登录"))
            .setDesc(
                signedIn
                    ? localize("OneDrive 已获得当前设备授权。该授权只用于 OneDrive 多设备同步。")
                    : pending
                        ? localize("请在微软官网完成授权；如果无法完成，可取消登录后重新尝试。")
                    : needsLocalLogin
                        ? localize("账号信息来自其他设备，授权不会随知识库复制。请在当前设备重新登录。")
                        : localize("登录后才能使用 OneDrive。云端发布使用独立的 SmartKeep 账号。"),
            )
            .addButton((button) => button
                .setButtonText(signedIn ? localize("退出") : pending ? localize("取消登录") : localize("设备码登录"))
                .setCta()
                .onClick(async () => {
                    const wasSignedIn = signedIn;
                    const wasPending = pending;
                    button.setDisabled(true).setButtonText(wasSignedIn ? localize("正在停止…") : wasPending ? localize("正在取消…") : localize("登录中…"));
                    try {
                        if (wasSignedIn) await this.runtime.signOut();
                        else if (wasPending) this.runtime.cancelMicrosoftSignIn();
                        else {
                            // Expose a live cancel action while the browser awaits OAuth.
                            const attempt = this.runtime.signInWithDeviceCode();
                            this.update();
                            await attempt;
                        }
                    } catch (error: unknown) {
                        new Notice(localize("{0}失败：{1}", wasSignedIn ? localize("退出") : localize("登录"), localizeMessage((error instanceof Error ? error.message : String(error)))), 8000);
                    }
                    try {
                        this.update();
                    } catch (error) {
                        console.error("SmartMD settings refresh failed", error);
                        new Notice(localize("账号状态已更新，请重新打开插件设置。"), 8000);
                    }
                }));
    }

    private browserLoginFallbackSetting(container: HTMLElement): void {
        new Setting(container)
            .setName(localize("浏览器授权（备用）"))
            .setDesc(localize("仅在设备码登录不可用时使用，需要浏览器返回 Obsidian。"))
            .addButton((button) => button
                .setButtonText(localize("浏览器登录"))
                .onClick(async () => {
                    const attempt = this.runtime.signIn();
                    this.update();
                    try {
                        await attempt;
                    } catch (error: unknown) {
                        if (!(error instanceof Error ? error.message : String(error)).includes("登录已取消")) {
                            new Notice(localize("微软浏览器授权失败：") + localizeMessage(safeOneDriveError(error)), 8000);
                        }
                    } finally {
                        this.update();
                    }
                }));
    }

    private publishSection(container: HTMLElement): void {
        const local = this.runtime.store.settings.local;
        const signedIn = this.runtime.isSmartKeepSignedIn();
        const auth = this.runtime.smartkeepAuth;
        const region = signedIn ? auth.activeRegion() : auth.preferredRegion();
        const connected = this.legacyPaused;
        new Setting(container).setClass("smartmd-settings-section-title").setName(localize("分享发布")).setHeading();
        container.createEl("p", { text: connected
            ? localize("已连接 SmartKeep，分享发布已暂停。原链接仍有效，可管理和撤回。断开后请重新确认发布范围。")
            : localize("无需开启同步，可搭配 OneDrive。所有知识库共用 3 个发布空间。") });
        container.createEl("p", { text: localize("SmartMD 只保留最新版 Markdown 和问题反馈，不保存本地图片或正文历史版本。公开链接会自动保存到 SmartKeep，密码内容不会生成书签。") });
        new Setting(container)
            .setName(signedIn ? localize("发布账号：{0}", local.smartkeepAccountName) : localize("发布账号：尚未登录"))
            .setDesc(signedIn
                ? localize("该 SmartKeep 账号用于确认发布内容所有者、管理问题反馈和保存公开发布链接。")
                : localize("使用 SmartKeep 账号登录即可分享，无需开启同步。"))
            .addButton((button) => button
                .setButtonText(signedIn ? localize("退出") : localize("登录 SmartMD"))
                .setCta()
                .onClick(async () => {
                    try {
                        if (signedIn) {
                            button.setButtonText(localize("正在停止")).setDisabled(true);
                            await this.runtime.signOutSmartKeep();
                        }
                        else await this.runtime.signInSmartKeep();
                        this.update();
                    } catch (error: unknown) {
                        new Notice(localize("{0}失败：{1}", signedIn ? localize("退出") : localize("登录"), localizeMessage((error instanceof Error ? error.message : String(error)))), 8000);
                    }
                }));
        new Setting(container)
            .setName(localize("发布服务地址"))
            .setDesc(localize("发布站点：{0}", SMARTMD_PUBLISH_SITES[region].publishUrl));
        const spaceSetting = new Setting(container)
            .setName(localize("发布空间"))
            .setDesc(this.runtime.publish.accountSpaceCount() === null
                ? localize("账号空间：待查询。所有知识库共用最多 3 个名额，可点管理查询。")
                : localize("账号空间：{0}/3（所有知识库共用）。持续发布中的文件夹或整库会自动发布新增的 Markdown。", this.runtime.publish.accountSpaceCount()));
        const actions = spaceSetting.infoEl.createDiv({ cls: "smartmd-setting-actions" });
        const pubCurrentBtn = actions.createEl("button", {
            text: localize("发布当前文档"),
            attr: { type: "button" },
        });
        pubCurrentBtn.disabled = connected || !signedIn || this.runtime.publish.hasBlockingFailure();
        pubCurrentBtn.addEventListener("click", () => {
            const file = this.app.workspace.getActiveFile();
            if (file?.extension.toLowerCase() === "md") void this.runtime.publish.publishFile(file);
            else new Notice(localize("请先打开一篇 Markdown 文档"));
        });
        const pubVaultBtn = actions.createEl("button", {
            text: localize("发布整个知识库"),
            attr: { type: "button" },
        });
        pubVaultBtn.disabled = connected || !signedIn || this.runtime.publish.hasBlockingFailure();
        pubVaultBtn.addEventListener("click", () => void this.runtime.publish.publishVault());
        const reconcileBtn = actions.createEl("button", {
            text: localize("重新对账"),
            attr: { type: "button" },
        });
        reconcileBtn.disabled = !signedIn;
        reconcileBtn.addEventListener("click", () => {
            reconcileBtn.disabled = true;
            reconcileBtn.setText(localize("正在对账..."));
            void this.runtime.publish.refreshSpaces()
                .catch(error => new Notice(error instanceof Error ? error.message : localize("操作失败，请重试")))
                .finally(() => this.update());
        });
        spaceSetting.addButton((button) => button.setDisabled(!signedIn).setButtonText(localize("管理")).setCta().onClick(() => this.runtime.publish.openManager()));
    }

    refreshKeepView(): void {
        if (!this.containerEl.isConnected || !["home","publish"].includes(this.activePage)) return;
        const scroller = this.containerEl.closest(".vertical-tab-content") ?? this.containerEl;
        const top = scroller.scrollTop;
        this.update();
        scroller.scrollTop = top;
    }

    refreshKeepProgress(): void {
        if (!this.containerEl.isConnected) return;
        if (this.activePage === "home") {
            this.containerEl.querySelector<HTMLElement>(".smartmd-keep-home")?.setText(this.runtime.keep.summary);
        }
        if (this.activePage !== "publish") return;
        const row = this.containerEl.querySelector<HTMLElement>(".smartmd-keep-state");
        row?.querySelector<HTMLElement>(".setting-item-name")?.setText(this.runtime.keep.summary);
        if (this.runtime.keep.busy) row?.querySelectorAll("button").forEach(button => button.disabled = true);
    }

    private driveStatus(): string {
        const drive = this.runtime.oneDrive;
        if (!drive.isBusy() && !drive.settings().lastError && !this.runtime.isMicrosoftSignedIn()) {
            return localize(this.runtime.isMicrosoftSignInPending() ? "等待浏览器授权" : "请先登录微软账号");
        }
        return localizeMessage(drive.statusText());
    }

    updateOneDriveStatusText(): void {
        if (this.activePage !== "onedrive" || !this.containerEl.isConnected) return;
        const status = this.containerEl.querySelector(".smartmd-onedrive-status-text");
        if (status) status.textContent = this.driveStatus();
    }

    private oneDriveSection(container: HTMLElement, filesOpen: boolean, backupsOpen: boolean): void {
        if (this.legacyPaused) {
            new Setting(container).setName(localize("双向同步")).setDesc(localize("当前库已连接 SmartKeep。请先断开本机，再启用 OneDrive。"));
            return;
        }
        const settings = this.runtime.oneDrive.settings();
        const pendingUploads = Object.keys(settings.pendingUploadOperations || {});
        const autoMode = settings.enabled ? settings.autoMode || "custom" : "manual";
        const intervalMinutes = Number(settings.intervalMinutes || 0);
        const nextCheckAt = settings.enabled && intervalMinutes > 0 && settings.lastSuccessAt
            ? Number(settings.lastSuccessAt) + intervalMinutes * 60 * 1000
            : 0;
        let statusDescription = nextCheckAt
            ? localize("{0}；下次检查：{1}", this.driveStatus(), new Date(Math.max(Date.now(), nextCheckAt)).toLocaleString())
            : this.driveStatus();
        if (!settings.firstSyncCompleted && !this.runtime.oneDrive.isBusy()) {
            statusDescription += " " + localize("第一次使用时，OneDrive 可能会创建 SmartMD 文件夹。");
        }
        new Setting(container).setClass("smartmd-settings-section-title").setName(localize("OneDrive 多设备同步")).setHeading();
        container.createEl("p", { text: Platform.isAndroidApp
            ? localize("用 OneDrive 在手机和电脑之间同步笔记和附件。")
            : localize("使用插件独立空间同步知识库文件与非敏感插件状态。授权、模型密钥、外部路径和设备历史不会跨设备同步。{0}", localizeMessage(this.runtime.store.storageBoundaryText())) });
        const buildInfo = container.createDiv({ cls: "smartmd-build-info" });
        buildInfo.addClass("smartmd-build-info");
        buildInfo.setText(localize("运行实例：v{0}", this.runtime.plugin.manifest.version));
        new Setting(container).setClass("smartmd-settings-subheading").setName(localize("微软账号")).setHeading();
        this.microsoftAccountSetting(container);
        if (!this.runtime.isMicrosoftSignedIn() && !this.runtime.isMicrosoftSignInPending()) {
            this.browserLoginFallbackSetting(container);
        }
        const oneDriveStatus = new Setting(container)
            .setName(localize("同步状态"))
            .setDesc(statusDescription)
            .addButton((button) => {
                const busy = this.runtime.oneDrive.isBusy();
                button
                    .setButtonText(localizeMessage(this.runtime.oneDrive.actionLabel()))
                    .setDisabled(busy || !this.runtime.isMicrosoftSignedIn() || !this.runtime.oneDrive.canStartManualSync())
                    .setCta()
                    .onClick(async () => {
                        if (this.runtime.oneDrive.isBusy()) return;
                        if (!Platform.isAndroidApp) {
                            new Notice(localize("[SmartMD v{0}] 正在检查并启动同步…", this.runtime.plugin.manifest.version), 3000);
                        }
                        button.setDisabled(true).setButtonText(localize("正在检查…"));
                        try {
                            await this.runtime.oneDrive.manualSync();
                        } finally {
                            this.update();
                        }
                    });
            });
        if (Platform.isAndroidApp) oneDriveStatus.descEl.addClass("smartmd-onedrive-status-text");
        if (this.runtime.oneDrive.canCancelFirstUploadInspection()) {
            oneDriveStatus.addButton(button => button
                .setButtonText(localize("取消检查"))
                .onClick(() => this.runtime.oneDrive.cancelFirstUploadInspection()));
        }

        new Setting(container)
            .setName(localize("上次成功同步"))
            .setDesc(settings.lastSuccessAt ? new Date(Number(settings.lastSuccessAt)).toLocaleString() : localize("尚无成功记录"));

        if (settings.identicalRegistrationJournal &&
            (settings.identicalRegistrationJournal.phase !== "COMPLETED" || !settings.firstSyncCompleted)) {
            const registration = settings.identicalRegistrationJournal;
            const scope = registration.snapshot || {};
            new Setting(container).setName(localize("同内容登记原操作待核实"))
                .setDesc(localize("原操作：") + String(registration.operationId || "未知") +
                    localize("；账号：") + String(scope.accountId || "未知") + localize("；本地库：") + String(scope.localVaultId || "未知") +
                    localize("；云库：") + String(scope.cloudVaultId || "未知") +
                    localize("。仅核实实际持久绑定和原历史基线，不表示当前字节仍一致，不授予同步权；当前变化必须另行预览。"))
                .addButton((button) => button.setButtonText(localize("核验原绑定并结算登记")).onClick(async () => {
                    try { await this.runtime.oneDrive.reconcileIdenticalOneDriveRegistration(); }
                    catch (error) { new Notice(localizeMessage(safeOneDriveError(error)), 8000); }
                    this.update();
                }));
            const original = container.createEl("details");
            original.createEl("summary", { text: localize("查看原批准范围与历史版本") });
            for (const file of (Array.isArray(scope.files) ? scope.files : [])) original.createEl("p", { text:
                String(file.path || "未知路径") + localize("；原SHA：") + String(file.localHash || "未知") +
                localize("；远端ID：") + String(file.remoteId || "未知") + "；ETag：" + String(file.remoteEtag || "未知") });
        }

        const identityConflict = this.runtime.oneDrive.getOneDriveRemoteIdentityConflict();
        if (identityConflict) {
            const section = container.createDiv({ cls: "smartmd-onedrive-identity-conflict" });
            new Setting(section).setClass("smartmd-settings-subheading").setName(localize("云端重复身份，已停止同步")).setHeading();
            section.createEl("p", { text: localize("冲突路径：") + identityConflict.path });
            for (const item of identityConflict.items) section.createEl("p", { text:
                localize("路径：") + item.path + "；Item ID：" + item.id + "；ETag：" + item.etag });
            section.createEl("p", { text: localize("双方原文保留；只读检查不批准覆盖、删除或继续传输。") });
            const recheck = section.createEl("button", { text: localize("重新只读核对云端身份") });
            recheck.onclick = async () => {
                recheck.disabled = true;
                try { await this.runtime.oneDrive.recheckOneDriveRemoteIdentities();
                    new Notice(localize("只读核对完成。尚未批准传输。"), 7000);
                } catch (error: unknown) { new Notice(localizeMessage(safeOneDriveError(error)), 8000); }
                finally { this.update(); }
            };
        }

        if (settings.firstSyncCompleted && settings.confirmed && !this.runtime.oneDrive.canStartManualSync()) {
            const section = container.createDiv({ cls: "smartmd-onedrive-resume-review" });
            new Setting(section).setClass("smartmd-settings-subheading").setName(localize("同步已暂停")).setHeading();
            const reviewButton = section.createEl("button", { text: localize("重新只读核对本次文件范围") });
            const openFileReview = async (path?: string) => {
                reviewButton.disabled = true;
                try {
                    const preview = await this.runtime.oneDrive.prepareResumedOneDriveReview(path);
                    const modal = new Modal(this.runtime.app);
                    let chosen = false;
                    modal.onOpen = () => {
                        modal.titleEl.setText(localize("检查要同步的文件"));
                        modal.contentEl.createEl("p", { text:
                            localize("账户：") + preview.accountId + localize("；本地库：") + preview.localVaultId +
                            localize("；云库：") + preview.cloudVaultId + localize("；设备：") + preview.deviceId });
                        modal.contentEl.createEl("p", { text:
                            localize("所有文件、旧基线和来源版本已重新读取。此窗口不会启动后台同步；每次只能批准一项，其他文件必须重新预览。内容不同时采用较新的版本，修改时间相同以 OneDrive 为准。删除需核对方向和当前版本。") });
                        const actions = modal.contentEl.createDiv({ cls: "smartmd-actions" });
                        actions.createEl("button", { text: localize("取消，继续保持暂停") }).onclick = () => modal.close();
                        for (const entry of preview.entries) {
                            const row = modal.contentEl.createDiv({ cls: "smartmd-card" });
                            row.createEl("strong", { text: entry.path });
                            row.createEl("p", { text: localize("处理：") + entry.action + " · " + localizeMessage(entry.reason) });
                            row.createEl("p", { text: localize("本地大小：") + entry.localSize +
                                localize("字节；云端大小：") + entry.remoteSize + localize("字节") });
                            if (entry.localHash) row.createEl("p", { text: localize("本地 SHA-256：") + entry.localHash });
                            if (entry.remoteId) row.createEl("p", { text:
                                localize("远端 Item ID：") + entry.remoteId + "；ETag：" + entry.remoteEtag });
                            if (entry.remoteHash) row.createEl("p", { text:
                                localize("远端当前正文 SHA-256：") + entry.remoteHash });
                            if (entry.requiresSeparateVerification) {
                                row.createEl("button", { text: localize("单独校验并预览此文件") }).onclick = () => {
                                    modal.close();
                                    void openFileReview(entry.path);
                                };
                            }
                            const actionNames: Record<string, string> = {
                                UPLOAD: "上传此文件",
                                DOWNLOAD: "下载此文件",
                                DELETE_CLOUD: "删除云端此版本（先冷备）",
                                DELETE_VAULT: "删除本机文件",
                            };
                            const actionLabel = localizeMessage(actionNames[entry.action]);
                            if (!actionLabel) continue;
                            if (entry.action.startsWith("DELETE_")) row.createEl("p", { text:
                                localize("危险操作：必须再次确认本次删除方向与版本。取消即保留原文。") });
                            const approve = row.createEl("button", {
                                text: localize("明确确认本条：") + actionLabel + localize("（仅本次/仅此路径）"),
                            });
                            approve.onclick = async () => {
                                if (chosen) return;
                                chosen = true;
                                approve.disabled = true;
                                try {
                                    const committed = await this.runtime.oneDrive.confirmResumedOneDriveReview(
                                        preview.ticket, entry.path, true,
                                    );
                                    if (committed) new Notice(localize("本条已按当前版本单独核对；其余范围仍暂停。"), 6000);
                                } catch (error: unknown) {
                                    new Notice(localize("本轮授权未生效：") + localizeMessage(safeOneDriveError(error)), 8000);
                                } finally {
                                    modal.close();
                                    this.update();
                                }
                            };
                        }
                    };
                    modal.onClose = () => {
                        if (!chosen) void this.runtime.oneDrive.confirmResumedOneDriveReview(
                            preview.ticket, "", false,
                        );
                        modal.contentEl.empty();
                    };
                    modal.open();
                } catch (error: unknown) {
                    new Notice(localize("只读重新核对失败：") + localizeMessage(safeOneDriveError(error)), 8000);
                } finally {
                    reviewButton.disabled = false;
                }
            };
            reviewButton.onclick = () => void openFileReview();
        }

        // UNKNOWN uploads are not failed uploads that may be retried.
        // A read-only audit can explain matched original/staging versions,
        // but deliberately has no "release", "retry" or "delete" button.
        const pendingUnknown = Object.entries(settings.pendingUploadOperations || {})
            .filter(([, record]: [string, any]) => record && this.runtime.oneDrive.canAuditUnknownUpload(record));
        const hasUploadReceipt = pendingUploads.some(path => {
            const receipt = settings.pendingUploadOperations?.[path];
            return receipt?.contentAcknowledgedId && receipt.contentAcknowledgedEtag;
        });
        if (pendingUploads.length && (this.runtime.oneDrive.canStartManualSync() || hasUploadReceipt)) {
            const info = new Setting(container)
                .setName(localize("正在核对 {0} 个文件", pendingUploads.length))
                .setDesc(localize("SmartMD 会自动核对上传结果，其他文件照常同步。"));
            const details = info.descEl.createEl("details", { cls: "smartmd-onedrive-pending-files" });
            details.open = filesOpen;
            details.createEl("summary", { text: localize("查看文件") });
            for (const path of pendingUploads) details.createEl("p", { text: path });
        } else if (pendingUnknown.length) {
            const section = container.createDiv({ cls: "smartmd-onedrive-unknown-review" });
            new Setting(section).setClass("smartmd-settings-subheading").setName(localize("OneDrive 上次上传结果未明：") + pendingUnknown.length + localize(" 项")).setHeading();
            section.createEl("p", { text:
                localize("历史上传默认锁定且绝不重传。先独立只读核原操作、云端目标、暂存副本及本机SHA；只有完全匹配时才能对该文件单独二次确认结算，其他范围仍暂停。") });
            const button = section.createEl("button", { text: localize("只读检查上次未知上传（不修改云端）") });
            button.onclick = async () => {
                button.disabled = true;
                try {
                    const audit = await this.runtime.oneDrive.auditPendingUnknownUploadsReadOnly();
                    const modal = new Modal(this.runtime.app);
                    modal.onOpen = () => {
                        modal.titleEl.setText(localize("上次未知上传：只读证据与逐文件结算"));
                        modal.contentEl.createEl("p", { text:
                            localize("账号：") + audit.accountId + localize("；云库：") + audit.vaultId +
                            localize("。只读检查不修改任何文件；完全一致时可另行确认该项结算，不会重传原上传。") });
                        for (const entry of audit.entries) {
                            const row = modal.contentEl.createDiv({ cls: "smartmd-card" });
                            row.createEl("strong", { text: entry.path });
                            row.createEl("p", { text: (entry.status === "VERIFIED_BUT_LOCKED"
                                ? localize("三处字节一致：只读检查仍锁定，可选择单文件确认结算。") : localize("未通过完整核验，继续锁定。")) +
                                " " + entry.reason });
                            if (entry.remoteId && entry.stagingId) {
                                row.createEl("p", { text:
                                    localize("远端原稿ID：") + entry.remoteId + localize("；版本：") + entry.remoteEtag });
                                row.createEl("p", { text:
                                    localize("独立暂存ID：") + entry.stagingId + localize("；版本：") + entry.stagingEtag });
                                row.createEl("p", { text: localize("本机/远端源SHA-256：") + entry.sourceSha256 });
                            }
                            if (entry.status === "VERIFIED_BUT_LOCKED") {
                                const choose = row.createEl("button", {
                                    text: localize("重新核对并准备单文件结算（不重传）"),
                                });
                                choose.onclick = async () => {
                                    choose.disabled = true;
                                    try {
                                        const proof = await this.runtime.oneDrive.prepareUnknownUploadSettlement(entry.path);
                                        const confirm = new Modal(this.runtime.app);
                                        let consumed = false;
                                        confirm.onOpen = () => {
                                            confirm.titleEl.setText(localize("确认结算这一次 UNKNOWN 上传"));
                                            confirm.contentEl.createEl("p", { text:
                                                localize("仅此文件：") + proof.path + localize("；微软账号：") + proof.accountId +
                                                localize("；云库：") + proof.vaultId });
                                            confirm.contentEl.createEl("p", { text:
                                                localize("目标ID：") + proof.remoteId + "；ETag：" + proof.remoteEtag });
                                            confirm.contentEl.createEl("p", { text:
                                                localize("原操作暂存ID：") + proof.stagingId + "；ETag：" + proof.stagingEtag });
                                            confirm.contentEl.createEl("p", { text:
                                                localize("三个版本已核实的SHA-256：") + proof.sourceSha256 });
                                            confirm.contentEl.createEl("p", { text:
                                                localize("确认后先持久记录可信基线，再按精确暂存Item ID/ETag清理该测试文件的暂存副本；不会重传原稿或开启自动同步。失败时保持旧操作锁。") });
                                            const cancel = confirm.contentEl.createEl("button", {
                                                text: localize("取消，保持暂停"),
                                            });
                                            cancel.onclick = () => confirm.close();
                                            const approve = confirm.contentEl.createEl("button", {
                                                text: localize("确认：只结算这一文件"),
                                            });
                                            approve.onclick = async () => {
                                                if (consumed) return;
                                                consumed = true;
                                                approve.disabled = true;
                                                try {
                                                    const settled = await this.runtime.oneDrive.confirmUnknownUploadSettlement(proof.ticket, true);
                                                    if (!settled) throw new Error("本次结算没有生效");
                                                    new Notice(localize("该文件UNKNOWN已核对结算；其他同步仍暂停。"), 7000);
                                                } catch (error: unknown) {
                                                    new Notice(localize("结算未全部确认，保留待处理记录：") +
                                                        localizeMessage(safeOneDriveError(error)), 8000);
                                                } finally {
                                                    confirm.close();
                                                    modal.close();
                                                    this.update();
                                                }
                                            };
                                        };
                                        confirm.onClose = () => {
                                            if (!consumed) {
                                                consumed = true;
                                                void this.runtime.oneDrive.confirmUnknownUploadSettlement(proof.ticket, false);
                                            }
                                        };
                                        confirm.open();
                                    } catch (error: unknown) {
                                        new Notice(localize("结算前核验失败，继续锁定：") +
                                            localizeMessage(safeOneDriveError(error)), 8000);
                                    } finally {
                                        choose.disabled = false;
                                    }
                                };
                            }
                        }
                        modal.contentEl.createEl("button", { text: localize("关闭，保持暂停") }).onclick = () => modal.close();
                    };
                    modal.open();
                } catch (error: unknown) {
                    new Notice(localize("未知上传只读核验未完成，继续保留历史锁：") +
                        localizeMessage(safeOneDriveError(error)), 8000);
                } finally {
                    button.disabled = false;
                }
            };
        }

        const interruptedCleanup = Object.entries(settings.pendingUploadOperations || {})
            .filter(([, record]: [string, any]) =>
                ["FINAL_ACKNOWLEDGED", "CLEANUP_ISSUED", "CLEANUP_VERIFIED"].includes(
                    String(record?.phase || "")));
        if (interruptedCleanup.length) {
            const section = container.createDiv({ cls: "smartmd-onedrive-interrupted-cleanup" });
            new Setting(section).setClass("smartmd-settings-subheading").setName(localize("OneDrive 待结算的上传清理：") + interruptedCleanup.length + localize(" 项")).setHeading();
            section.createEl("p", { text:
                localize("历史可信基线已保存，但原暂存清理的结果可能未知。只有独立核对目标字节、原操作身份及暂存现状后，才能单文件确认恢复；不重传母文件。") });
            for (const [path] of interruptedCleanup) {
                const row = section.createDiv({ cls: "smartmd-card" });
                row.createEl("strong", { text: path });
                const prepareButton = row.createEl("button", {
                    text: localize("只读核对并准备恢复这一文件"),
                });
                prepareButton.onclick = async () => {
                    prepareButton.disabled = true;
                    try {
                        const proof = await this.runtime.oneDrive.prepareInterruptedUploadCleanup(path);
                        const modal = new Modal(this.runtime.app);
                        let consumed = false;
                        modal.onOpen = () => {
                            modal.titleEl.setText(localize("核对原操作后恢复清理"));
                            modal.contentEl.createEl("p", { text:
                                localize("仅此文件：") + proof.path + localize("；账号：") + proof.accountId +
                                localize("；云库：") + proof.vaultId });
                            modal.contentEl.createEl("p", { text:
                                localize("母文件ID：") + proof.remoteId + localize("；版本：") + proof.remoteEtag });
                            modal.contentEl.createEl("p", { text:
                                localize("原暂存ID：") + proof.stageId + localize("；版本：") + proof.stageEtag });
                            modal.contentEl.createEl("p", { text:
                                localize("已核验源SHA：") + proof.sourceSha256 + localize("。暂存状态：") +
                                (proof.stageState === "PRESENT"
                                    ? localize("仍存在（只条件清理原暂存）")
                                    : localize("对原Item ID的GET已确认404（本次仅认可不存在并释放旧锁）")) });
                            modal.contentEl.createEl("p", { text:
                                localize("这不是重新上传，也不允许删除最终母文件；确认只结算本次已核验的历史操作。") });
                            modal.contentEl.createEl("button", {
                                text: localize("取消，继续锁定"),
                            }).onclick = () => modal.close();
                            const approve = modal.contentEl.createEl("button", {
                                text: localize("确认恢复这一次清理"),
                            });
                            approve.onclick = async () => {
                                if (consumed) return;
                                consumed = true;
                                approve.disabled = true;
                                try {
                                    const done = await this.runtime.oneDrive.confirmInterruptedUploadCleanup(proof.ticket, true);
                                    if (!done) throw new Error("原操作仍未结算");
                                    new Notice(localize("这次历史暂存状态已核实结算；其他文件仍暂停。"), 7000);
                                } catch (error: unknown) {
                                    new Notice(localize("中断清理未成功结算，继续保留原记录：") +
                                        localizeMessage(safeOneDriveError(error)), 8000);
                                } finally {
                                    modal.close();
                                    this.update();
                                }
                            };
                        };
                        modal.onClose = () => {
                            if (!consumed) {
                                consumed = true;
                                void this.runtime.oneDrive.confirmInterruptedUploadCleanup(proof.ticket, false);
                            }
                        };
                        modal.open();
                    } catch (error: unknown) {
                        new Notice(localize("清理恢复只读核验失败，继续锁定：") +
                            localizeMessage(safeOneDriveError(error)), 8000);
                    } finally {
                        prepareButton.disabled = false;
                    }
                };
            }
        }

        const recoveries = this.runtime.oneDrive.listOneDriveRecoveries();
        if (recoveries.length) {
            const area = container.createEl("details", { cls: "smartmd-onedrive-recoveries" });
            area.open = backupsOpen;
            area.createEl("summary", { text: localize("恢复备份（{0} 项）", recoveries.length) });
            area.createEl("p", { text: localize("SmartMD 自动核验已另存的备份。需要找回旧内容时，可以在这里另存。") });
            for (const item of recoveries) {
                const row = area.createDiv({ cls: "smartmd-card" });
                row.createEl("strong", { text: String(item.relativePath || "未知文件") });
                if (item.exportPath) row.createEl("p", { text: localize("已另存至 {0}", item.exportPath) });
                if (Platform.isAndroidApp && item.sourceTrashPath) {
                    row.createEl("button", { text: localize("另存安卓回收原件") }).onclick = async () => {
                        try {
                            const path = await this.runtime.oneDrive.exportAndroidTrashedOriginal(item.id);
                            new Notice(localize("安卓回收原件已另存至：") + path);
                        } catch (error: unknown) { new Notice(localizeMessage(safeOneDriveError(error)), 8000); }
                    };
                }
                row.createEl("button", { text: localize("另存备份") }).onclick = async () => {
                    try {
                        const path = await this.runtime.oneDrive.exportOneDriveRecoveryToNewNote(item.id);
                        new Notice(localize("旧版本已核验并另存至：") + path);
                    } catch (error: unknown) {
                        new Notice(localize("导出失败：") + localizeMessage(safeOneDriveError(error)), 8000);
                    }
                    this.update();
                };
            }
        }
        const sharingApproved = this.runtime.oneDrive.hasOneDriveSettingsSharingApproval();
        const sharingError = this.runtime.oneDrive.getSharedSettingsError();
        new Setting(container)
            .setName(localize("OneDrive 插件设置共享（独立授权）"))
            .setDesc(sharingError ? localizeMessage(sharingError) : sharingApproved
                ? localize("已单独许可本次字段版本的一次共享；发送后需重新预览批准")
                : localize("默认关闭；只允许更新时间、批准的模型端点/型号及固定发布服务地址"))
            .addButton((button) => button.setButtonText(
                sharingApproved ? localize("本次已批准") : localize("预览并批准四字段"))
                .setDisabled(sharingApproved)
                .onClick(async () => {
                    const preview = this.runtime.oneDrive.getOneDriveSettingsSharingPreview();
                    const fields = Object.entries(preview.fields).map(([key, value]) => key + "：" + String(value)).join("\n");
                    if (!await confirmOperation(this.app, localize("微软账号：{0}；云库：{1}；本地库：{2}；设备：{3}\n本次仅共享以下已配置字段（一次有效）：\n{4}\n不共享凭据、提示词、发布空间和设备执行许可。确定独立授权吗？", preview.accountId, preview.vaultId, preview.localVaultId, preview.deviceId, fields))) return;
                    try { await this.runtime.oneDrive.approveOneDriveSettingsSharing(true, preview.scope); }
                    catch (error: unknown) { new Notice(localizeMessage(safeOneDriveError(error)), 8000); }
                    this.update();
                }));

        if (settings.pendingSharedUploadOperation) {
            new Setting(container)
                .setName(localize("共享设置原操作待核验"))
                .setDesc(settings.pendingSharedUploadOperation.phase === "FAILED"
                    ? localize("原请求已明确失败；不会自动重试，下一次发送必须重新预览并独立批准。")
                    : localize("原请求结果尚未确认，不会自动重发；只读核验不会清理旧云设置或应用云端字段。"))
                .addButton((button) => button.setButtonText(localize("只读核验原共享操作")).onClick(async () => {
                    try {
                        const verified = await this.runtime.oneDrive.reconcileOneDriveSharedUpload();
                        new Notice(verified ? localize("已核实原共享内容，后续发送需重新独立批准。") :
                            localize("尚不能核实原操作，继续保留记录并禁止重发。"), 8000);
                    } catch (error: unknown) { new Notice(localizeMessage(safeOneDriveError(error)), 8000); }
                    this.update();
                }));
        }

        const pendingShared = this.runtime.oneDrive.getPendingOneDriveIncomingSharedSettings();
        if (pendingShared) {
            const previewLines = Object.entries(pendingShared.fields).map(([key, value]) =>
                key + "：" + String(value)).join("\n");
            new Setting(container)
                .setName(localize("收到云端共享设置变更（等待本机确认）"))
                .setDesc(localize("微软账号：") + pendingShared.accountId + localize("；云端库：") +
                    pendingShared.vaultId + localize("。仅允许四字段白名单，不会自动改写提示词、发布空间或执行任务。"))
                .addButton((button) => button.setButtonText(localize("预览并批准接收"))
                    .onClick(async () => {
                        if (!await confirmOperation(this.app, localize("即将在本机应用以下获准的共享设置：\n{0}\n本操作与上传共享、笔记同步授权相互独立。确认接收？", previewLines))) return;
                        try {
                            await this.runtime.oneDrive.confirmPendingOneDriveIncomingSharedSettings(true);
                        } catch (error: unknown) {
                            new Notice(localize("接收未生效：") + localizeMessage(safeOneDriveError(error)), 8000);
                        }
                        this.update();
                    }))
                .addButton((button) => button.setButtonText(localize("拒绝此远端变更"))
                    .onClick(async () => {
                        await this.runtime.oneDrive.confirmPendingOneDriveIncomingSharedSettings(false);
                        this.update();
                    }));
        }

        const summary = settings.lastSyncSummary;
        const savedDiagnostics: SyncFailureDiagnostic[] = settings.failedDiagnostics || [];
        const checkingPaths = new Set(pendingUploads.map(path => redactOneDriveText(path)));
        const isLegacyRecheck = (diag: SyncFailureDiagnostic) =>
            diag.evidence?.rawErrorMessage?.startsWith("状态复核后再次变化：");
        const diagnostics = savedDiagnostics.filter(diag => !checkingPaths.has(diag.relativePath) && !isLegacyRecheck(diag));

        if (summary) {
            const summaryDiv = container.createDiv({ cls: "smartmd-sync-summary" });
            summaryDiv.addClass("smartmd-sync-summary");

            const summaryTitle = summaryDiv.createDiv();
            summaryTitle.addClass("smartmd-sync-summary-title");

            const hiddenFailures = savedDiagnostics.length - diagnostics.length;
            const failed = Math.max(0, summary.failed - hiddenFailures);
            const outcome = summary.outcome ?? (summary.finishedAt <= settings.lastSuccessAt ? "complete"
                : failed > 0 && summary.success > 0 ? "partial" : "incomplete");
            const legacyRechecks = savedDiagnostics.filter(diag =>
                !checkingPaths.has(diag.relativePath) && isLegacyRecheck(diag),
            ).length;
            const pendingCount = pendingUploads.length + (summary.pendingRechecks ?? legacyRechecks);
            const statusBadge = !failed && pendingCount ? "🟡 正在核对"
                : outcome === "complete" ? "🟢 全部同步成功"
                : outcome === "partial" ? "🟡 部分同步完成 (已隔离失败项)"
                : "🔴 同步未完成";
            summaryTitle.createSpan({ text: localize("上次同步汇报：{0}", localizeMessage(statusBadge)) });
            if (summary.durationMs) {
                summaryTitle.createSpan({
                    text: localize("耗时: {0}s", localizeMessage((summary.durationMs / 1000).toFixed(1))),
                    cls: "smartmd-text-muted",
                });
            }

            const statsRow = summaryDiv.createDiv();
            statsRow.addClass("smartmd-sync-summary-counts");
            const counts: Array<[string, number, string?]> = [
                ["总计", summary.total],
                ["成功", summary.success, "smartmd-sync-count-success"],
                ["失败", failed, failed > 0 ? "smartmd-sync-count-failed" : undefined],
                ["未变更", summary.unchanged],
            ];
            if (pendingCount) counts.push(["正在核对", pendingCount]);
            for (const [label, count, cls] of counts) {
                const item = statsRow.createSpan({ text: localize(label) + ": ", cls });
                item.createEl("b", { text: String(count) });
            }
        }

        if (diagnostics.length > 0) {
            const diagSection = container.createDiv({ cls: "smartmd-diagnostic-center" });

            const diagHeader = diagSection.createDiv();
            diagHeader.addClass("smartmd-diagnostic-header");

            const headerLeft = diagHeader.createDiv();
            new Setting(headerLeft).setClass("smartmd-diag-title").setName(localize("⚠️ 失败文件智能诊断中心 ({0} 项需要调整)", diagnostics.length)).setHeading();
            headerLeft.addClass("smartmd-diagnostic-header-title");

            const retryBtn = diagHeader.createEl("button", { text: localize("仅重试失败项"), cls: "mod-cta" });
            retryBtn.onclick = async () => {
                retryBtn.disabled = true;
                retryBtn.setText(localize("正在重试…"));
                try {
                    await this.runtime.syncOneDriveFromShortcut();
                } finally {
                    this.update();
                }
            };

            for (const diag of diagnostics) {
                const card = diagSection.createDiv({ cls: "smartmd-diag-card" });
                card.addClass("smartmd-diagnostic-card");

                // 标题行
                const cardTitle = card.createDiv();
                cardTitle.addClass("smartmd-diagnostic-card-title");
                cardTitle.createSpan({ text: `📄 ${diag.relativePath}` });
                const badge = cardTitle.createSpan({ text: `[${localizeMessage(diag.remediation?.badgeText || "失败")}]` });
                badge.addClass("smartmd-diagnostic-badge");

                // 凭什么失败（技术证据）
                const evDiv = card.createDiv();
                evDiv.addClass("smartmd-diagnostic-evidence");
                const ev = diag.evidence || {} as any;
                evDiv.createEl("b", { text: localize("【凭什么失败】 ") });
                evDiv.createSpan({ text: ev.httpStatus > 0
                    ? "HTTP " + ev.httpStatus + " (" + (ev.gatewayErrorCode || localize("未知代码")) + ")"
                    : localize("未记录 HTTP 状态码") });
                if (ev.requestId) {
                    evDiv.createSpan({ text: " | Request-ID: " });
                    evDiv.createEl("code", { text: ev.requestId });
                }

                // 为什么这几个会失败（通俗说明）
                const reasonDiv = card.createDiv();
                reasonDiv.addClass("smartmd-diagnostic-reason");
                reasonDiv.createEl("b", { text: localize("【为什么失败】 ") });
                const explanation = !ev.httpStatus && diag.category === "UNKNOWN_ERROR"
                    ? localize("这次同步没有记录到 OneDrive 的 HTTP 响应。")
                    : [localizeMessage(diag.humanReason), localizeMessage(diag.humanExplanation)].join(" · ");
                reasonDiv.createSpan({ text: explanation });

                // 要怎么调整才能不失败（行动指南）
                const remDiv = card.createDiv();
                remDiv.addClass("smartmd-diagnostic-action");
                remDiv.createEl("b", { text: localize("【怎么调整】 ") });
                remDiv.createSpan({ text: localizeMessage(diag.remediation?.actionTitle) || localize("操作指引") });
                const instructList = remDiv.createDiv();
                instructList.addClass("smartmd-diagnostic-instructions");
                for (const line of (diag.remediation?.stepInstructions || [])) {
                    instructList.createDiv({ text: localizeMessage(line) });
                }
                if (diag.remediation?.suggestedNewPath) {
                    const suggestP = remDiv.createDiv();
                    suggestP.addClass("smartmd-diagnostic-suggestion");
                    suggestP.createSpan({ text: localize("建议更名为：") });
                    suggestP.createEl("code", { text: diag.remediation.suggestedNewPath });
                }
            }
        }

        new Setting(container)
            .setName(localize("云端知识库"))
            .setDesc(settings.vaultName
                ? localize("已连接：{0}", settings.vaultName)
                : Platform.isAndroidApp ? localize("尚未连接 OneDrive 知识库")
                : localize("首次同步时选择已有云端知识库，或创建新的独立空间。"));
        new Setting(container)
            .setName(localize("同步方式"))
            .setDesc(settings.firstSyncCompleted
                ? localize("推荐使用智能自动同步；移动端只在 Obsidian 打开期间运行。")
                : localize("首次同步完成后会开启自动同步。"))
            .addDropdown((dropdown) => dropdown
                .addOption("smart", localize("智能自动同步（推荐）"))
                .addOption("manual", localize("仅手动同步"))
                .addOption("custom", localize("自定义"))
                .setValue(autoMode)
                .setDisabled(!settings.firstSyncCompleted)
                .onChange(async (value) => {
                    if (value !== "manual" && !this.runtime.oneDrive.canRun()) {
                        new Notice(localize("请先恢复同步，再开启自动同步。"), 8000);
                        this.update();
                        return;
                    }
                    try {
                        if (value === "manual") {
                            await this.runtime.oneDrive.selectManualSyncMode();
                        } else {
                            if (value !== "smart" && value !== "custom") return;
                            settings.autoMode = value;
                            settings.enabled = true;
                            if (value === "smart") {
                                settings.onStartup = true;
                                settings.afterSave = true;
                                settings.intervalMinutes = Platform.isMobile ? 5 : 1;
                            }
                            await this.runtime.oneDrive.enableAutoSync();
                        }
                        await this.runtime.store.save();
                    } catch (error: unknown) {
                        // A failed mode transition must not leave a misleading
                        // enabled toggle or a latent automatic trigger.
                        settings.enabled = false;
                        settings.autoMode = "manual";
                        settings.onStartup = false;
                        settings.afterSave = false;
                        settings.intervalMinutes = 0;
                        await this.runtime.store.save();
                        new Notice(localize("切换同步模式未成功：") + localizeMessage(safeOneDriveError(error)), 8000);
                    } finally {
                        this.update();
                    }
                }));
        if (autoMode === "smart") {
            new Setting(container)
                .setName(localize("智能自动同步"))
                .setDesc(Platform.isMobile
                    ? localize("打开 Obsidian 后同步；停止编辑 10 秒后同步；每 5 分钟检查一次云端变化。")
                    : localize("打开 Obsidian 后同步；停止编辑 10 秒后同步；每 1 分钟检查一次云端变化。"));
        }
        if (autoMode === "custom") {
            const warning = this.runtime.oneDrive.autoSyncWarning();
            if (warning) container.createEl("p", { cls: "smartmd-warning", text: localizeMessage(warning) });
            new Setting(container)
                .setName(localize("打开 Obsidian 后同步"))
                .addToggle((toggle) => toggle.setValue(Boolean(settings.onStartup)).onChange(async (value) => {
                    settings.onStartup = value;
                    await this.runtime.store.save();
                    this.update();
                }));
            new Setting(container)
                .setName(localize("停止编辑后同步"))
                .setDesc(localize("连续修改会合并处理，停止编辑约 2.5 秒后执行一次。"))
                .addToggle((toggle) => toggle.setValue(Boolean(settings.afterSave)).onChange(async (value) => {
                    settings.afterSave = value;
                    await this.runtime.store.save();
                    this.update();
                }));
            new Setting(container)
                .setName(localize("定时检查云端"))
                .setDesc(localize("用于发现其他设备上传的新变化。"))
                .addDropdown((dropdown) => dropdown
                    .addOption("0", localize("关闭"))
                    .addOption("1", localize("每 1 分钟"))
                    .addOption("5", localize("每 5 分钟"))
                    .addOption("10", localize("每 10 分钟"))
                    .addOption("30", localize("每 30 分钟"))
                    .setValue(String(settings.intervalMinutes || 0))
                    .onChange(async (value) => {
                        settings.intervalMinutes = Number(value);
                        await this.runtime.store.save();
                        this.update();
                    }));
        }
        new Setting(container)
            .setName(localize("设备名称"))
            .setDesc(localize("此名称用于识别当前同步设备。"))
            .addText((text) => text.setValue(settings.deviceName || "").onChange(async (value) => { settings.deviceName = value.trim(); await this.runtime.store.save(); }));
    }

    private externalSection(container: HTMLElement): void {
        new Setting(container).setClass("smartmd-settings-section-title").setName(localize("外部文件夹同步")).setHeading();
        container.createEl("p", {
            text: localize("选择知识库外部的文件夹后，插件会扫描该文件夹及子目录中的全部 Markdown 文档，保留原有目录结构，并在知识库的“外部同步文件夹”中建立副本。之后无论修改知识库内的副本，还是修改外部文件夹中的原文档，另一端都会实时同步更新。图片、代码和附件不会被同步或改动。"),
        });
        new Setting(container)
            .setName(localize("添加外部文件夹"))
            .setDesc(localize("当前有 {0} 个独立同步项。", this.runtime.external?.bindings().length || 0))
            .addButton((button) => button
                .setButtonText(localize("添加同步文件夹"))
                .setCta()
                .onClick(() => this.runtime.external?.openAddBinding(() => this.update())));

        const bindings = this.runtime.external?.bindings() || [];
        const list = container.createDiv({ cls: "smartmd-external-inline-list" });
        if (!bindings.length) {
            list.createEl("p", { cls: "smartmd-external-empty", text: localize("尚未添加外部同步文件夹。") });
        }

        for (const binding of bindings) {
            const item = list.createDiv({ cls: "smartmd-external-inline-item" });
            new Setting(item).setClass("smartmd-settings-subheading").setName(binding.nickname).setHeading();
            const pathRow = item.createDiv({ cls: "smartmd-external-inline-path-row" });
            pathRow.createDiv({ cls: "smartmd-external-inline-path", text: binding.externalPath });
            const actions = pathRow.createDiv({ cls: "smartmd-external-inline-actions" });
            actions.createEl("button", { text: localize("解除绑定") }).onclick = async () => {
                const confirmed = await confirmOperation(this.app,
                    localize("确定解除“{0}”的绑定吗？\n\n只会停止这个文件夹的同步，其他同步文件夹会继续运行。外部原文件夹和知识库内现有副本都会保留。", binding.nickname),
                );
                if (!confirmed) return;
                await this.runtime.external?.remove(binding.id);
                this.update();
            };
            actions.createEl("button", { text: localize("立即同步") }).onclick = async () => {
                await this.runtime.external?.syncBinding(binding);
                this.updateExternalRow(binding);
            };
            actions.createEl("button", { text: localize("⚙️ 筛选规则") }).onclick = () => {
                this.runtime.external?.openFilterModal(binding, () => this.update());
            };
            actions.createEl("button", { text: localize("打开恢复区") }).onclick = () => this.runtime.external?.openRecovery(binding.id);
            const toggle = actions.createEl("button");
            toggle.onclick = async () => {
                if (binding.runAllowed) await this.runtime.external?.pause(binding.id);
                else await this.runtime.external?.resume(binding.id);
                this.updateExternalRow(binding);
            };
            this.externalRows.set(binding.id, {
                toggle,
                status: item.createEl("p", { cls: "setting-item-description smartmd-external-inline-status" }),
                success: item.createEl("p", { cls: "setting-item-description" }),
                error: item.createEl("p", { cls: "setting-item-description" }),
            });
            this.updateExternalRow(binding);
        }
        const archives = this.runtime.external?.recoveryArchives() || [];
        if (archives.length) {
            new Setting(container).setClass("smartmd-settings-subheading").setName(localize("已解绑项目的 7 天恢复区")).setHeading();
            for (const archive of archives) {
                new Setting(container).setName(archive.nickname).addButton(button => button
                    .setButtonText(localize("打开恢复区")).onClick(() => this.runtime.external?.openRecovery(archive.id)));
            }
        }
    }

    private updateExternalRow(binding: any): void {
        const row = this.externalRows.get(binding.id);
        if (!row) return;
        const filter = binding.filterConfig;
        const rules = (filter?.userRules || []).length;
        const filterSummary = filter?.mode === "include" ? `白名单 (${rules}条规则)` : `排除模式 (${rules}条规则)`;
        const status = localize("{0} · 筛选: {1}", localizeMessage(this.runtime.external?.statusLabel(binding.status)), localizeMessage(filterSummary));
        const success = binding.lastSuccessAt
            ? localize("上次成功：{0}", new Date(binding.lastSuccessAt).toLocaleString())
            : "";
        const error = localizeMessage(binding.lastError || "");
        const toggle = binding.runAllowed ? localize("暂停") : localize("恢复同步");
        for (const [element, text] of [[row.status, status], [row.success, success], [row.error, error], [row.toggle, toggle]] as const) {
            if (element.textContent !== text) element.textContent = text;
            if (element.hidden !== !text) element.hidden = !text;
        }
    }

    private aiSettingsChanged(): void {
        this.aiRevision++;
        this.aiTestController?.abort();
        if (!this.aiTestRunning) {
            this.aiTestMessage = "";
            this.refreshAiTest?.();
        }
    }

    private async testAiConnection(): Promise<void> {
        if (this.aiTestRunning) return;
        if (this.aiFormNeedsRefresh()) {
            this.aiSettingsChanged();
            this.aiTestMessage = "模型设置已变化，请重新测试。";
            this.update();
            return;
        }
        const revision = this.aiRevision;
        const controller = new AbortController();
        const { aiApiUrl, aiModel } = this.runtime.store.settings.shared;
        this.aiTestController = controller;
        this.aiTestTarget = { aiApiUrl, aiModel };
        this.aiTestRunning = true;
        this.aiTestMessage = "正在测试模型连接…";
        this.refreshAiTest?.();
        let timer: number | undefined;
        try {
            const test = async () => {
                const stored = await this.aiKeySave;
                if (controller.signal.aborted || revision !== this.aiRevision) return false;
                const settings = modelSettings(this.runtime.store);
                if (settings.aiApiUrl !== aiApiUrl || settings.aiModel !== aiModel) return false;
                if (stored?.address === settings.aiApiUrl && !stored.saved) throw new Error("模型密钥未保存，请重新填写");
                const canContinue = () => {
                    const current = modelSettings(this.runtime.store);
                    return !controller.signal.aborted && settings.aiApiUrl === current.aiApiUrl
                        && settings.aiModel === current.aiModel && settings.secret === current.secret;
                };
                await testModelConnection(settings, canContinue);
                return canContinue();
            };
            const stopped = new Promise<never>((_, reject) => {
                controller.signal.addEventListener("abort", () => {
                    reject(new Error("等待模型响应超过 30 秒，请检查服务状态后重试。"));
                }, { once: true });
                timer = window.setTimeout(() => controller.abort(), 30_000);
            });
            const matches = await Promise.race([test(), stopped]);
            this.aiTestMessage = matches ? "测试通过：模型已返回可应用的改写和润色结果。" : "模型设置已变化，请重新测试。";
        } catch (error) {
            const detail = error instanceof Error ? error.message : "无法连接模型";
            this.aiTestMessage = localize("测试失败：{0}", localizeMessage(detail));
        } finally {
            if (timer !== undefined) window.clearTimeout(timer);
            this.aiTestController = undefined;
            this.aiTestTarget = undefined;
            if (revision !== this.aiRevision) this.aiTestMessage = "模型设置已变化，请重新测试。";
            this.aiTestRunning = false;
            this.refreshAiTest?.();
            if (this.activePage === "home" && this.containerEl.isConnected) this.refreshKeepView();
        }
    }

    private aiSection(container: HTMLElement): void {
        const shared = this.runtime.store.settings.shared;
        this.aiAddressShown = shared.aiApiUrl;
        this.aiModelShown = shared.aiModel;
        let keyInput: HTMLInputElement | undefined;
        new Setting(container).setClass("smartmd-settings-section-title").setName(localize("AI 编辑")).setHeading();
        container.createEl("p", { text: localize("先测试连接，再打开笔记，选中文字让 AI 润色或精简。选区或整篇正文会发给模型服务，确认改稿后才会应用。") });
        container.createEl("p", { text: localize("支持兼容 OpenAI Chat Completions（/chat/completions）的接口。按服务文档填写地址、模型 ID 和所需的 API Key。") });
        container.createEl("p", { text: localize("AI 编辑里的「联网搜索」使用 Responses（/responses）。请选用服务商开放搜索的模型。下方的连接测试检查普通编辑。") });
        container.createEl("p", { text: localizeMessage(this.runtime.store.storageBoundaryText()) });
        const addExample = (input: HTMLInputElement, id: string, example: string) => {
            const field = createDiv({ cls: "smartmd-ai-model-field" });
            input.before(field);
            field.appendChild(input);
            field.createDiv({ cls: "smartmd-ai-model-example", attr: { id } }).createEl("code", { text: example });
            input.setAttribute("aria-describedby", id);
        };
        new Setting(container).setClass("smartmd-ai-model-setting")
            .setName(localize("模型服务地址"))
            .setDesc(localize("支持 HTTP 和 HTTPS。填写 API 基础地址（保留 /v1 等路径）或完整接口地址。公网服务请使用 HTTPS。"))
            .addText((text) => {
                text.setPlaceholder(localize("API 基础地址")).setValue(shared.aiApiUrl || "").onChange(async (value) => {
                    const current = this.runtime.store.settings.shared;
                    current.aiApiUrl = value.trim();
                    this.aiAddressShown = current.aiApiUrl;
                    if (keyInput) keyInput.value = this.runtime.store.getAIKey(current.aiApiUrl);
                    this.aiSettingsChanged();
                    await this.runtime.store.save();
                });
                addExample(text.inputEl, "smartmd-ai-url-example", "本机：http://127.0.0.1:11434/v1　云端：https://api.openai.com/v1");
            });
        new Setting(container).setClass("smartmd-ai-model-setting")
            .setName(localize("模型名称"))
            .setDesc(localize("填写服务商标注的模型 ID，按原样复制。"))
            .addText((text) => {
                text.setPlaceholder(localize("模型 ID")).setValue(shared.aiModel || "").onChange(async (value) => {
                    const current = this.runtime.store.settings.shared;
                    current.aiModel = value.trim();
                    this.aiModelShown = current.aiModel;
                    this.aiSettingsChanged();
                    await this.runtime.store.save();
                });
                addExample(text.inputEl, "smartmd-ai-model-example", "示例：gpt-4o");
            });
        const keySetting = new Setting(container).setClass("smartmd-ai-model-setting")
            .setName(localize("模型密钥"))
            .setDesc(localize("直接覆盖即可更换，删空即可移除。HTTP 服务无需认证时可留空。"));
        const keyError = keySetting.descEl.createDiv({
            cls: "smartmd-ai-key-error",
            attr: { role: "alert" },
        });
        keySetting.addText((text) => {
            keyInput = text.inputEl;
            keyInput.type = "password";
            keyInput.autocomplete = "off";
            text.setPlaceholder(localize("未填写密钥")).setValue(this.runtime.store.getAIKey(shared.aiApiUrl)).onChange((value) => {
                const address = this.runtime.store.settings.shared.aiApiUrl;
                if (this.aiAddressShown !== address) {
                    this.scheduleDisplay();
                    return;
                }
                this.aiSettingsChanged();
                keyError.setText("");
                this.aiKeySave = this.aiKeySave.then(() => this.runtime.store.setAIKey(value.trim(), address)).then(() => ({ address, saved: true }), () => {
                    if (keyInput?.value === value && this.runtime.store.settings.shared.aiApiUrl === address) {
                        keyInput.value = this.runtime.store.getAIKey(address);
                        keyError.setText(localize("模型密钥未能保存至设备安全存储"));
                    }
                    return { address, saved: false };
                });
            });
            addExample(text.inputEl, "smartmd-ai-key-example", "示例：sk-…（服务要求认证时填写）");
        });
        const connection = new Setting(container)
            .setName(localize("模型连接"))
            .setDesc(localize("用内置示例测试选区改写和后续润色。两次请求均只使用示例文字。"));
        const result = connection.descEl.createDiv({ attr: { role: "status", "aria-atomic": "true" } });
        connection.addButton(button => {
            this.refreshAiTest = () => {
                result.setText(localizeMessage(this.aiTestMessage));
                button.setDisabled(this.aiTestRunning).setButtonText(this.aiTestRunning ? localize("正在测试…") : localize("测试连接"));
            };
            this.refreshAiTest();
            button.onClick(() => this.testAiConnection());
        });
        new Setting(container)
            .setName(localize("AI 编辑器"))
            .setDesc(localize("在笔记编辑区右键，选择用 AI 编辑选中文字或整篇文档。"))
            .addButton((button) => button.setButtonText(localize("打开 AI 编辑器")).setCta().onClick(() => {
                (this.app as any).setting?.close();
                void this.runtime.openAI();
            }));
    }

    private aboutSection(container: HTMLElement): void {
        new Setting(container).setClass("smartmd-settings-section-title").setName(localize("关于")).setHeading();
        const project = container.createDiv({ cls: "smartmd-about-section" });
        new Setting(project).setClass("smartmd-settings-subheading").setName(localize("项目介绍")).setHeading();
        project.createEl("p", { text: localize("SmartMD 是一款面向 Obsidian 的本地知识库增强插件，提供 Markdown 发布、多设备同步、桌面外部文件夹同步、AI 辅助编辑能力。各项功能相互隔离，单项功能失败不会触发其他功能删除或回滚。") });
        const principles = project.createEl("ul");
        for (const text of [
            "本地知识库始终由用户掌控。",
            "云端互联支持双向编辑。未分享的笔记默认私密。",
            "AI 修改必须经过用户确认。",
            "OneDrive 同步保留最新文件，同一修改时间以云端为准。",
            "项目将以公益和开源方向持续维护。",
        ]) principles.createEl("li", { text: localizeMessage(text) });

        const mainSite = container.createDiv({ cls: "smartmd-about-section" });
        new Setting(mainSite).setClass("smartmd-settings-subheading").setName(localize("SmartKeep 主站")).setHeading();
        mainSite.createEl("p", { text: localize("SmartKeep 可以管理书签和知识笔记。开启云端互联后，本库与 SmartKeep 双向同步。使用「分享发布」时，发布内容由本地 Markdown 更新。") });
        mainSite.createEl("button", { text: localize("访问 SmartKeep"), cls: "mod-cta" }).onclick = () => window.open(SMARTMD_PUBLISH_SITES[this.runtime.smartkeepAuth.preferredRegion()].mainUrl, "_blank");

        const contact = container.createDiv({ cls: "smartmd-about-section" });
        new Setting(contact).setClass("smartmd-settings-subheading").setName(localize("联系管理员")).setHeading();
        contact.createEl("p", { text: localize("管理员邮箱：support@smartkeep.me。反馈问题时建议附上插件版本、设备类型和问题现象；涉及资料安全时请在标题中注明“数据安全问题”。") });
        contact.createEl("button", { text: localize("发送邮件") }).onclick = () => window.open("mailto:support@smartkeep.me?subject=SmartMD%20问题反馈", "_blank");

        const roadmap = container.createDiv({ cls: "smartmd-about-section" });
        new Setting(roadmap).setClass("smartmd-settings-subheading").setName(localize("未来更新计划")).setHeading();
        roadmap.createEl("p", { text: localize("以下方向仍处于规划阶段，不承诺具体上线时间：") });
        const list = roadmap.createEl("ul");
        for (const text of [
            "根据用户反馈考虑轻量会员服务。",
            "为会员提供限量图片托管。",
            "为会员提供限量官方 AI 编辑额度。",
            "优化大型知识库发布速度。",
            "改进知识图谱和阅读体验。",
            "增加更多兼容模型服务。",
            "根据服务器压力调整免费发布范围。",
        ]) list.createEl("li", { text: localizeMessage(text) });
        roadmap.createEl("p", { cls: "setting-item-description", text: localize("以上功能将根据用户数量、服务器压力和实际反馈决定是否开发。当前版本不会提前收费，也不会限制用户自备模型。") });
    }
}
