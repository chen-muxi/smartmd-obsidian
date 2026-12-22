import { confirmOperation } from "./publish";
import { localize, localizeMessage } from "./localization";
import {
    App,
    Modal,
    Notice,
    normalizePath,
    Platform,
    TFile,
    TFolder,
} from "obsidian";
import { SmartMDStore } from "./core";
import { OperationAuthority, RunTicket, withStagingCleanup } from "./operation-authority";
import { ExternalFilterConfig, FilterRuleItem, ExternalFolderBinding } from "./types";
import { FilterMatcher } from "./filter-matcher";

declare const require: any;

class RecoveryCapacityError extends Error {}
class ExternalVersionChangedError extends Error {
    constructor(message: string, readonly committedContent?: string) {
        super(message);
    }
}

const legacyReadbackFailure = "同步失败，原版本已保留：双端读回版本不一致，已保留备份";
const legacyMissingPause = /^检测到外部 \d+ 篇文档批量缺失（疑似整目录移动或批量误操作），已触发防误删风暴熔断保护，同步已暂停。请在设置面板确认后再恢复。$/u;

type ScannedFile = {
    relativePath: string;
    absolutePath: string;
    content: string;
    hash: string;
    mtimeMs?: number;
    size?: number;
};

type BindingPreview = {
    rootName: string;
    paths: string[];
    markdownCount: number;
    targetPath: string;
    conflicts: string[];
    filterSummary?: string;
};

class FirstImportPausedError extends Error {}

type BindingProgress = (completed: number, total: number) => void;
type PreviewFolder = { name: string; count: number; folders: Map<string, PreviewFolder>; files: string[] };

function previewFolder(name: string): PreviewFolder {
    return { name, count: 0, folders: new Map(), files: [] };
}

function previewTree(name: string, paths: string[]): PreviewFolder {
    const root = previewFolder(name);
    for (const path of paths) {
        const parts = path.split("/");
        const file = parts.pop()!;
        let folder = root;
        folder.count++;
        for (const part of parts) {
            let child = folder.folders.get(part);
            if (!child) {
                child = previewFolder(part);
                folder.folders.set(part, child);
            }
            folder = child;
            folder.count++;
        }
        folder.files.push(file);
    }
    return root;
}

function renderPreviewFolder(container: HTMLElement, folder: PreviewFolder): void {
    const details = container.createEl("details");
    details.createEl("summary", { text: localize("{0} · {1} 篇", folder.name, folder.count) });
    details.addEventListener("toggle", () => {
        if (!details.open || details.childElementCount > 1) return;
        const children = details.createDiv({ cls: "smartmd-binding-tree-children" });
        const compare = (a: string, b: string) => a.localeCompare(b, undefined, { numeric: true });
        for (const child of Array.from(folder.folders.values()).sort((a, b) => compare(a.name, b.name))) {
            renderPreviewFolder(children, child);
        }
        for (const file of folder.files.sort(compare)) children.createDiv({ text: file });
    });
}

/** Obsidian excludes dot paths from its note index. */
function isHiddenNotePath(relativePath: string): boolean {
    return relativePath.split(/[\\/]/).some(part => part.startsWith("."));
}

function uid(prefix: string): string {
    return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 9)}`;
}

async function digest(content: string): Promise<string> {
    const bytes = new TextEncoder().encode(content);
    const result = await crypto.subtle.digest("SHA-256", bytes);
    return Array.from(new Uint8Array(result)).map((value) => value.toString(16).padStart(2, "0")).join("");
}

function safeName(value: string): string {
    return value.replace(/[\\/:*?"<>|]/g, "-").trim().replace(/^[. ]+|[. ]+$/g, "") || "外部文件夹";
}

function inside(parent: string, child: string, pathApi: any): boolean {
    const relative = pathApi.relative(pathApi.resolve(parent), pathApi.resolve(child));
    return relative === "" || (!relative.startsWith("..") && !pathApi.isAbsolute(relative));
}

class ExternalBindingModal extends Modal {
    private folderPath = "";
    private nickname = "";

    constructor(app: App, private service: ExternalSyncService, private onAdded?: () => void) {
        super(app);
    }

    onOpen(): void {
        this.modalEl.addClass("smartmd-external-modal");
        this.contentEl.addClass("smartmd-external-add-modal");
        this.titleEl.setText(localize("添加外部同步文件夹"));
        this.contentEl.createEl("p", {
            text: localize("插件会扫描所选文件夹及子目录中的全部 Markdown，保留原目录结构并在知识库内建立副本。知识库副本与外部原文档的修改会实时双向同步；图片、代码和附件不会被同步或改动。"),
        });

        const pathField = this.contentEl.createDiv({ cls: "smartmd-external-field" });
        pathField.createEl("label", { text: localize("外部文件夹路径") });
        const pathRow = pathField.createDiv({ cls: "smartmd-external-path-row" });
        const input = pathRow.createEl("input", { type: "text", cls: "smartmd-external-path-input" });
        input.placeholder = localize("外部文件夹完整路径");
        input.oninput = () => this.folderPath = input.value.trim();
        pathRow.createEl("button", { text: localize("浏览…") }).onclick = async () => {
            const selected = await this.service.chooseFolder();
            if (selected) { this.folderPath = selected; input.value = selected; }
        };

        const nameField = this.contentEl.createDiv({ cls: "smartmd-external-field" });
        nameField.createEl("label", { text: localize("知识库内名称（可选）") });
        const nickname = nameField.createEl("input", { type: "text", cls: "smartmd-external-name-input" });
        nickname.placeholder = localize("默认使用外部文件夹名称");
        nickname.oninput = () => this.nickname = nickname.value.trim();
        nameField.createEl("p", {
            cls: "setting-item-description smartmd-external-help",
            text: localize("只用于知识库内显示和区分同名文件夹，不会修改外部文件夹名称。"),
        });

        // 筛选规则设置折叠区
        const filterDetails = this.contentEl.createEl("details", { cls: "smartmd-external-filter-details" });
        filterDetails.addClass("smartmd-external-filter-details");

        const filterSummary = filterDetails.createEl("summary", { text: localize("⚙️ 筛选规则设置（默认已自动排除 node_modules 等构建依赖）") });
        filterSummary.addClass("smartmd-external-filter-summary");

        const filterContent = filterDetails.createDiv();
        filterContent.addClass("smartmd-external-filter-content");

        // 模式选择
        const modeRow = filterContent.createDiv({ cls: "smartmd-external-field" });
        modeRow.createEl("label", { text: localize("筛选模式") });
        const modeSelect = modeRow.createEl("select");
        modeSelect.createEl("option", { text: localize("排除模式 (黑名单，推荐) - 排除指定目录与文件"), value: "exclude" });
        modeSelect.createEl("option", { text: localize("仅包含模式 (白名单) - 仅同步指定目录与文件"), value: "include" });

        // 开箱即用推荐项
        const presetBuildRow = filterContent.createDiv();
        presetBuildRow.addClass("smartmd-external-preset-row");
        const presetBuildCheck = presetBuildRow.createEl("input", { type: "checkbox" });
        presetBuildCheck.checked = true;
        presetBuildCheck.id = "preset-build-new";
        const presetBuildLabel = presetBuildRow.createEl("label", { text: localize(" 自动排除常用构建缓存 (node_modules, dist, build, target 等)") });
        presetBuildLabel.htmlFor = "preset-build-new";

        const presetIDERow = filterContent.createDiv();
        presetIDERow.addClass("smartmd-external-preset-row");
        const presetIDECheck = presetIDERow.createEl("input", { type: "checkbox" });
        presetIDECheck.checked = true;
        presetIDECheck.id = "preset-ide-new";
        const presetIDELabel = presetIDERow.createEl("label", { text: localize(" 自动排除 IDE 与系统隐藏配置 (.vscode, .idea, .git, .obsidian 等)") });
        presetIDELabel.htmlFor = "preset-ide-new";

        // 自定义规则文本框
        const rulesField = filterContent.createDiv({ cls: "smartmd-external-field" });
        rulesField.addClass("smartmd-external-rules-field");
        rulesField.createEl("label", { text: localize("自定义规则（每行一条通配符或精确名称，例如 archive/** 或 *draft*）") });
        const rulesTextarea = rulesField.createEl("textarea");
        rulesTextarea.rows = 3;
        rulesTextarea.placeholder = localize("例如：\narchive/**\n*draft*\nREADME.md");
        rulesTextarea.addClass("smartmd-external-rules-textarea");

        const actions = this.contentEl.createDiv({ cls: "smartmd-external-actions" });
        actions.createEl("button", { text: localize("取消") }).onclick = () => this.close();
        const preview = actions.createEl("button", { text: localize("预览并添加"), cls: "mod-cta" });
        preview.onclick = async () => {
            preview.disabled = true;
            try {
                const userRules: FilterRuleItem[] = [];
                const lines = rulesTextarea.value.split("\n").map((l) => l.trim()).filter(Boolean);
                for (const line of lines) {
                    const isWildcard = line.includes("*") || line.includes("?");
                    const isFolder = line.endsWith("/") || line.includes("/**");
                    userRules.push({
                        id: uid("rule"),
                        pattern: line,
                        target: isFolder ? "folder" : "all",
                        syntax: isWildcard ? "glob" : "exact",
                        enabled: true,
                    });
                }
                const filterConfig: ExternalFilterConfig = {
                    mode: modeSelect.value as any,
                    builtinPresets: {
                        ignoreBuildArtifacts: presetBuildCheck.checked,
                        ignoreIDEConfig: presetIDECheck.checked,
                    },
                    userRules,
                    filterHash: "",
                };
                filterConfig.filterHash = FilterMatcher.computeFilterHash(filterConfig);

                await this.service.previewAndAdd(this.folderPath, this.nickname, filterConfig, this.onAdded);
                this.close();
            } catch (error: any) {
                new Notice(localize("无法添加：{0}", localizeMessage(String(error.message || error))), 7000);
            } finally {
                preview.disabled = false;
            }
        };
    }

    onClose(): void {
        this.contentEl.empty();
    }
}

class BindingPreviewModal extends Modal {
    constructor(
        app: App,
        private preview: BindingPreview,
        private confirmAdd: (progress: BindingProgress) => Promise<void>,
    ) {
        super(app);
    }

    onOpen(): void {
        this.titleEl.setText(localize("首次绑定预览"));
        this.contentEl.createEl("p", { text: localize("发现 {0} 篇 Markdown。", this.preview.markdownCount) });
        const tree = this.contentEl.createDiv({ cls: "smartmd-binding-tree" });
        renderPreviewFolder(tree, previewTree(this.preview.rootName, this.preview.paths));
        this.contentEl.createEl("p", { text: localize("隐藏文件和文件夹不参与同步。"), cls: "setting-item-description" });
        if (this.preview.filterSummary) {
            this.contentEl.createEl("p", { text: localize("筛选设定：{0}", localizeMessage(this.preview.filterSummary)), cls: "setting-item-description" });
        }
        this.contentEl.createEl("p", { text: localize("知识库位置：{0}", this.preview.targetPath) });
        if (this.preview.conflicts.length) {
            this.contentEl.createEl("p", { text: localize("有 {0} 个潜在冲突。绑定后会暂停这些文档，不会自动覆盖。", this.preview.conflicts.length) });
            for (const path of this.preview.conflicts.slice(0, 10)) this.contentEl.createDiv({ text: path });
        }
        this.contentEl.createEl("p", { text: localize("首次绑定只从外部导入，不会删除或覆盖任何已有内容。") });
        const actions = this.contentEl.createDiv({ cls: "smartmd-actions" });
        const cancel = actions.createEl("button", { text: localize("取消") });
        cancel.onclick = () => this.close();
        const confirm = actions.createEl("button", { text: localize("确认绑定"), cls: "mod-cta" });
        const status = this.contentEl.createEl("p", { cls: "smartmd-binding-status", attr: { role: "status" } });
        const progress = this.contentEl.createEl("progress", { cls: "smartmd-binding-progress",
            attr: { "aria-label": localize("导入进度") } });
        progress.hidden = true;
        confirm.onclick = async () => {
            if (confirm.disabled) return;
            confirm.disabled = cancel.disabled = true;
            confirm.setText(localize("正在绑定…"));
            status.setText(localize("正在重新检查文件清单…"));
            progress.hidden = true;
            let paused = false;
            try {
                await this.confirmAdd((completed, total) => {
                    status.setText(localize("正在导入 {0} / {1} 篇文档…", completed, total));
                    progress.hidden = total === 0;
                    progress.max = total || 1;
                    progress.value = completed;
                });
                this.close();
            } catch (error) {
                paused = error instanceof FirstImportPausedError;
                const message = localize("绑定未完成：{0}", localizeMessage(error instanceof Error ? error.message : String(error)));
                status.setText(message);
                if (!status.isConnected) new Notice(message, 8000);
            } finally {
                cancel.disabled = false;
                confirm.disabled = paused;
                confirm.setText(localize("确认绑定"));
                if (paused) cancel.setText(localize("关闭"));
            }
        };
    }

    onClose(): void {
        this.contentEl.empty();
    }
}

export class ExternalFilterModal extends Modal {
    private filterConfig: ExternalFilterConfig;

    constructor(
        app: App,
        private service: ExternalSyncService,
        private binding: ExternalFolderBinding,
        private onSaved?: () => void,
    ) {
        super(app);
        const existing = binding.filterConfig || {
            mode: "exclude",
            builtinPresets: { ignoreBuildArtifacts: true, ignoreIDEConfig: true },
            userRules: [],
            filterHash: "",
        };
        this.filterConfig = JSON.parse(JSON.stringify(existing));
        if (!this.filterConfig.builtinPresets) {
            this.filterConfig.builtinPresets = { ignoreBuildArtifacts: true, ignoreIDEConfig: true };
        }
        if (!Array.isArray(this.filterConfig.userRules)) {
            this.filterConfig.userRules = [];
        }
    }

    onOpen(): void {
        this.modalEl.addClass("smartmd-external-modal");
        this.render();
    }

    onClose(): void {
        this.contentEl.empty();
    }

    private render(): void {
        this.contentEl.empty();
        this.titleEl.setText(localize("【{0}】筛选与排除规则", this.binding.nickname));

        const intro = this.contentEl.createEl("p", {
            text: localize("配置此文件夹同步时的过滤规则。修改规则后系统会自动重校准同步基线；受排除的已同步镜像会移入 Obsidian 回收站；外部源目录绝不删除，未同步创作必须先冷备成功。"),
        });
        intro.addClass("smartmd-external-filter-intro");

        // 1. 模式选择
        const modeField = this.contentEl.createDiv({ cls: "smartmd-external-field" });
        modeField.createEl("label", { text: localize("筛选模式") });
        const modeSelect = modeField.createEl("select");
        modeSelect.createEl("option", { text: localize("排除模式 (黑名单，推荐) - 排除指定目录与文件"), value: "exclude" });
        modeSelect.createEl("option", { text: localize("仅包含模式 (白名单) - 仅同步指定目录与文件"), value: "include" });
        modeSelect.value = this.filterConfig.mode || "exclude";
        modeSelect.onchange = () => {
            this.filterConfig.mode = modeSelect.value as any;
        };

        // 2. 开箱即用推荐预设
        const presetsBox = this.contentEl.createDiv({ cls: "smartmd-card" });
        presetsBox.createEl("h4", { text: localize("开箱即用推荐预设"), attr: { style: "margin: 0 0 8px;" } });

        const presetBuildRow = presetsBox.createDiv();
        presetBuildRow.addClass("smartmd-external-preset-row");
        const buildCheck = presetBuildRow.createEl("input", { type: "checkbox" });
        buildCheck.id = "modal-preset-build";
        buildCheck.checked = this.filterConfig.builtinPresets.ignoreBuildArtifacts !== false;
        buildCheck.onchange = () => {
            this.filterConfig.builtinPresets.ignoreBuildArtifacts = buildCheck.checked;
        };
        const buildLabel = presetBuildRow.createEl("label", { text: localize(" 自动排除常用构建依赖与缓存 (node_modules, dist, build, target 等)") });
        buildLabel.htmlFor = "modal-preset-build";

        const presetIDERow = presetsBox.createDiv();
        presetIDERow.addClass("smartmd-external-preset-row");
        const ideCheck = presetIDERow.createEl("input", { type: "checkbox" });
        ideCheck.id = "modal-preset-ide";
        ideCheck.checked = this.filterConfig.builtinPresets.ignoreIDEConfig !== false;
        ideCheck.onchange = () => {
            this.filterConfig.builtinPresets.ignoreIDEConfig = ideCheck.checked;
        };
        const ideLabel = presetIDERow.createEl("label", { text: localize(" 自动排除 IDE 与系统隐藏配置 (.vscode, .idea, .git, .obsidian 等)") });
        ideLabel.htmlFor = "modal-preset-ide";

        // 3. 用户自定义规则列表
        const rulesHeader = this.contentEl.createDiv();
        rulesHeader.addClass("smartmd-external-rules-header");
        rulesHeader.createEl("label", { text: localize("自定义规则 ({0} 条)", this.filterConfig.userRules.length), attr: { style: "font-weight: bold;" } });

        const ruleListContainer = this.contentEl.createDiv();
        ruleListContainer.addClass("smartmd-external-rule-list");

        if (this.filterConfig.userRules.length === 0) {
            ruleListContainer.createEl("p", {
                text: localize("暂无自定义规则。下方可快速添加通配符或精确匹配规则。"),
                attr: { style: "margin: 6px; color: var(--text-muted); font-size: 13px;" },
            });
        } else {
            for (let i = 0; i < this.filterConfig.userRules.length; i++) {
                const rule = this.filterConfig.userRules[i];
                const row = ruleListContainer.createDiv();
                row.addClass("smartmd-external-rule");

                // 类型徽章
                const syntaxBadge = row.createSpan({
                    text: rule.syntax === "exact" ? localize("精确") : rule.syntax === "regex" ? localize("正则") : localize("通配符"),
                });
                syntaxBadge.addClass("smartmd-external-rule-syntax");

                syntaxBadge.toggleClass("smartmd-external-rule-exact", rule.syntax === "exact");

                // 维度徽章
                const targetBadge = row.createSpan({
                    text: rule.target === "folder" ? localize("文件夹") : rule.target === "file" ? localize("文件") : localize("全部"),
                });
                targetBadge.addClass("smartmd-external-rule-target");

                // 模式内容
                const patText = row.createSpan({ text: rule.pattern });
                patText.addClass("smartmd-external-rule-pattern");

                // 删除按钮
                const delBtn = row.createEl("button", { text: localize("删除") });
                delBtn.addClass("smartmd-external-rule-delete");
                delBtn.onclick = () => {
                    this.filterConfig.userRules.splice(i, 1);
                    this.render();
                };
            }
        }

        // 4. 添加新规则输入栏
        const addCard = this.contentEl.createDiv({ cls: "smartmd-card" });
        addCard.addClass("smartmd-external-rule-form");
        addCard.createEl("h4", { text: localize("添加规则"), attr: { style: "margin: 0 0 8px;" } });

        const addRow = addCard.createDiv();
        addRow.addClass("smartmd-external-rule-fields");

        const patternInput = addRow.createEl("input", { type: "text" });
        patternInput.placeholder = localize("例如 archive/** 或 *draft* 或 README.md");

        const targetSelect = addRow.createEl("select");
        targetSelect.createEl("option", { text: localize("全维度匹配"), value: "all" });
        targetSelect.createEl("option", { text: localize("仅文件夹"), value: "folder" });
        targetSelect.createEl("option", { text: localize("仅文件"), value: "file" });

        const syntaxSelect = addRow.createEl("select");
        syntaxSelect.createEl("option", { text: localize("通配符 (* / ** / ?)"), value: "glob" });
        syntaxSelect.createEl("option", { text: localize("精确匹配 (完全一致)"), value: "exact" });
        syntaxSelect.createEl("option", { text: localize("正则表达式 (高级)"), value: "regex" });

        patternInput.oninput = () => {
            const val = patternInput.value.trim();
            if (val.includes("*") || val.includes("?")) {
                syntaxSelect.value = "glob";
            } else if (!val.includes("/") && val.length > 0) {
                syntaxSelect.value = "exact";
            }
        };

        const addBtn = addRow.createEl("button", { text: localize("添加"), cls: "mod-cta" });
        addBtn.onclick = () => {
            const pat = patternInput.value.trim();
            if (!pat) {
                new Notice(localize("请输入规则表达式"));
                return;
            }
            this.filterConfig.userRules.push({
                id: uid("rule"),
                pattern: pat,
                target: targetSelect.value as any,
                syntax: syntaxSelect.value as any,
                enabled: true,
            });
            this.render();
        };

        // 5. 提示说明
        const tips = this.contentEl.createDiv();
        tips.addClass("smartmd-external-rule-tips");
        tips.createEl("p", {
            text: localize("💡 提示：支持零门槛通配符（* 匹配任意单层字符，** 匹配多级目录，? 匹配单个字符）与精确完全匹配。修改规则会将已同步的受排除知识库镜像移至回收站，不会删除外部源。"),
            attr: { style: "margin: 4px 0;" },
        });

        // 6. 底部操作栏
        const actions = this.contentEl.createDiv({ cls: "smartmd-external-actions" });
        actions.createEl("button", { text: localize("取消") }).onclick = () => this.close();
        const saveBtn = actions.createEl("button", { text: localize("保存规则"), cls: "mod-cta" });
        saveBtn.onclick = async () => {
            saveBtn.disabled = true;
            saveBtn.setText(localize("正在保存规则…"));
            try {
                await this.service.updateFilterConfig(this.binding.id, this.filterConfig);
                new Notice(localize("已保存“{0}”的筛选规则，将在同步时应用。", this.binding.nickname), 5000);
                this.close();
                this.onSaved?.();
            } catch (err: any) {
                new Notice(localize("保存失败：{0}", localizeMessage(String(err.message || err))), 8000);
            } finally {
                saveBtn.disabled = false;
                saveBtn.setText(localize("保存规则"));
            }
        };
    }
}

export class ExternalSyncManagerModal extends Modal {
    private unsubscribe: (() => void) | null = null;

    constructor(app: App, private service: ExternalSyncService, private recoveryBinding?: any) {
        super(app);
    }

    onOpen(): void {
        this.titleEl.setText(localize("外部文件夹同步"));
        if (this.recoveryBinding) this.openRecovery(this.recoveryBinding);
        else {
            this.render();
            this.unsubscribe = this.service.subscribeStatus(() => this.render());
        }
    }

    onClose(): void {
        this.unsubscribe?.();
        this.unsubscribe = null;
        this.contentEl.empty();
    }

    private render(): void {
        this.contentEl.empty();
        this.contentEl.createEl("p", {
            text: localize("每个外部文件夹都是独立同步项，可以分别暂停、立即同步或解除绑定。对其中一个文件夹执行操作，不会影响其他同步文件夹。"),
        });
        this.contentEl.createEl("button", { text: localize("添加同步文件夹"), cls: "mod-cta" }).onclick = () => {
            new ExternalBindingModal(this.app, this.service).open();
        };
        const bindings = this.service.bindings();
        if (!bindings.length) this.contentEl.createEl("p", { text: localize("暂无外部同步文件夹。") });
        for (const binding of bindings) {
            const card = this.contentEl.createDiv({ cls: "smartmd-card" });
            card.createEl("h3", { text: binding.nickname });
            card.createEl("p", { text: binding.externalPath });
            const filterSummary = binding.filterConfig?.mode === "include"
                ? `白名单模式 (${(binding.filterConfig.userRules || []).length} 条规则)`
                : `排除模式 (${(binding.filterConfig?.userRules || []).length} 条规则)`;
            card.createEl("p", {
                text: localize("{0} · 筛选: {1}", localizeMessage(this.service.statusLabel(binding.status)), localizeMessage(filterSummary)),
            });
            if (binding.lastSuccessAt) card.createEl("p", { text: localize("上次成功：{0}", new Date(binding.lastSuccessAt).toLocaleString()) });
            if (binding.lastError) card.createEl("p", { text: localizeMessage(binding.lastError), cls: "smartmd-warning" });
            const actions = card.createDiv({ cls: "smartmd-actions" });
            if (binding.status === "active") {
                actions.createEl("button", { text: localize("暂停") }).onclick = async () => { await this.service.pause(binding.id); this.render(); };
            } else {
                actions.createEl("button", { text: localize("恢复并重新比对") }).onclick = async () => { await this.service.resume(binding.id); this.render(); };
            }
            actions.createEl("button", { text: localize("立即同步") }).onclick = async () => { await this.service.syncBinding(binding); this.render(); };
            actions.createEl("button", { text: localize("⚙️ 筛选规则") }).onclick = () => {
                new ExternalFilterModal(this.app, this.service, binding, () => this.render()).open();
            };
            if ((binding.conflicts || []).length) {
                actions.createEl("button", { text: localize("查看冲突") }).onclick = () => this.openConflicts(binding);
            }
            const pendingDeletes = this.service.listPendingDeletions(binding.id);
            if (pendingDeletes.length) {
                actions.createEl("button", { text: localize("待人工确认的删除 ") + pendingDeletes.length + localize(" 篇") }).onclick =
                    () => this.openPendingDeletions(binding);
            }
            const pendingExports = this.service.listPendingExports(binding.id);
            if (pendingExports.length) {
                actions.createEl("button", { text: localize("待确认外写 ") + pendingExports.length + localize(" 篇") }).onclick =
                    () => this.openPendingExports(binding);
            }
            actions.createEl("button", { text: localize("打开恢复区") }).onclick = () => this.service.openRecovery(binding.id);
            actions.createEl("button", { text: localize("解除此文件夹绑定") }).onclick = async () => {
                const confirmed = await confirmOperation(this.app,
                    localize("确定解除“{0}”的绑定吗？\n\n只会停止这个文件夹的同步，其他同步文件夹会继续运行。外部原文件夹和知识库内现有副本都会保留。", binding.nickname),
                );
                if (confirmed) {
                    await this.service.remove(binding.id);
                    this.render();
                }
            };
        }
        const detached = this.service.recoveryArchives().filter((item: any) =>
            item.detached === true && Array.isArray(item.recoveryItems) && item.recoveryItems.length > 0,
        );
        if (detached.length) this.contentEl.createEl("h3", { text: localize("已解绑的恢复档案") });
        for (const archive of detached) {
            const card = this.contentEl.createDiv({ cls: "smartmd-card" });
            card.createEl("strong", { text: archive.nickname || localize("已解绑文件夹") });
            card.createEl("p", {
                text: localize("保留 {0} 条恢复记录；仅能独立另存，不会重新授权外部同步。", archive.recoveryItems.length),
            });
            card.createEl("button", { text: localize("查看解绑恢复档案") }).onclick =
                () => this.service.openRecovery(archive.id);
        }
    }

    private openConflicts(binding: ExternalFolderBinding): void {
        this.contentEl.empty();
        this.contentEl.createEl("h3", { text: localize("{0} · 冲突中心", binding.nickname) });
        for (const conflict of binding.conflicts || []) {
            const card = this.contentEl.createDiv({ cls: "smartmd-card" });
            card.createEl("strong", { text: conflict.relativePath });
            card.createEl("p", { text: localize("两端内容均已完整保留，解决前不会互相覆盖。") });
            if (conflict.externalExists === false) card.createEl("p", { text: localize("外部版本：已删除"), cls: "smartmd-warning" });
            if (conflict.vaultExists === false) card.createEl("p", { text: localize("知识库版本：已删除"), cls: "smartmd-warning" });
            const actions = card.createDiv({ cls: "smartmd-actions" });
            actions.createEl("button", { text: localize("保留外部") }).onclick = async () => {
                try { await this.service.resolveConflict(binding.id, conflict.id, "external"); }
                catch (e: any) { new Notice(localizeMessage(String(e.message || e)), 8000); }
                this.render();
            };
            actions.createEl("button", { text: localize("保留知识库") }).onclick = async () => {
                try { await this.service.resolveConflict(binding.id, conflict.id, "vault"); }
                catch (e: any) { new Notice(localizeMessage(String(e.message || e)), 8000); }
                this.render();
            };
            actions.createEl("button", { text: localize("保留两份"), cls: "mod-cta" }).onclick = async () => {
                try { await this.service.resolveConflict(binding.id, conflict.id, "both"); }
                catch (e: any) { new Notice(localizeMessage(String(e.message || e)), 8000); }
                this.render();
            };
        }
        this.contentEl.createEl("button", { text: localize("返回") }).onclick = () => this.render();
    }

    private openPendingDeletions(binding: ExternalFolderBinding): void {
        this.contentEl.empty();
        this.contentEl.createEl("h3", { text: binding.nickname + localize(" · 待确认删除") });
        this.contentEl.createEl("p", { text: localize("单端文件缺失不等于允许删除另一端。只有本批次用户明确选择的当前版本才会执行；外部原件移入隐藏恢复备份，知识库副本移入回收站，并保留独立恢复档案。") });
        const entries = this.service.listPendingDeletions(binding.id);
        const selected = new Set<string>();
        for (const entry of entries) {
            const row = this.contentEl.createDiv({ cls: "smartmd-card" });
            const input = row.createEl("input", { type: "checkbox" });
            input.onchange = () => {
                if (input.checked) selected.add(entry.relativePath);
                else selected.delete(entry.relativePath);
            };
            row.createEl("strong", { text: entry.relativePath });
            row.createEl("p", { text: entry.direction === "vault" ?
                localize("将把外部原文件移到可恢复档案") : localize("将把知识库映射笔记移至Obsidian回收站") });
            row.createEl("p", { text: localize("当前版本SHA256前缀：") + entry.hash.slice(0, 16) });
        }
        this.contentEl.createEl("button", { text: localize("确认本批删除范围"), cls: "mod-cta" }).onclick = async () => {
            const chosen = [...selected];
            if (!chosen.length) { new Notice(localize("请先勾选本批目标")); return; }
            if (!await confirmOperation(this.app, localize("将按勾选清单移走另一端的真实文件：{0}。操作前会建立恢复档案；确定本次版本与范围吗？", chosen.join("\n")))) return;
            try {
                await this.service.confirmPendingDeletions(binding.id, chosen, true);
                new Notice(localize("已按确认清单完成处理，恢复记录已保留"));
            } catch (error: any) {
                new Notice(localize("删除处理已停止：") + localizeMessage(String(error.message || error)), 8000);
            }
            this.render();
        };
        this.contentEl.createEl("button", { text: localize("取消返回") }).onclick = () => this.render();
    }

    private openPendingExports(binding: ExternalFolderBinding): void {
        this.contentEl.empty();
        this.contentEl.createEl("h3", { text: binding.nickname + localize(" · 审核待写出新稿") });
        this.contentEl.createEl("p", { text: localize("只有本次勾选并确认的版本才会写往外部源目录。外部已有文件、内容变化或磁盘身份改变一律拒绝覆盖。") });
        const items = this.service.listPendingExports(binding.id);
        const selected = new Set<string>();
        for (const item of items) {
            const row = this.contentEl.createDiv({ cls: "smartmd-card" });
            const toggle = row.createEl("input", { type: "checkbox" });
            toggle.onchange = () => { if (toggle.checked) selected.add(item.relativePath); else selected.delete(item.relativePath); };
            row.createEl("strong", { text: localize("本地：") + item.vaultPath });
            row.createEl("p", { text: localize("外写位置：") + item.externalPath });
            row.createEl("p", { text: localize("本地版本摘要：") + item.hash.slice(0, 16) });
        }
        this.contentEl.createEl("button", { text: localize("确认所选文件外写"), cls: "mod-cta" }).onclick = async () => {
            const chosen = [...selected];
            if (!chosen.length) { new Notice(localize("请先勾选文件")); return; }
            if (!await confirmOperation(this.app, localize("仅本次批准向外部目录新建下列 {0} 篇 Markdown（不会覆盖已有文件）：\n{1}\n确认本次写出？", chosen.length, chosen.join("\n")))) return;
            try {
                await this.service.confirmPendingExports(binding.id, chosen, true);
                new Notice(localize("本批外写已执行，已核对写回内容"));
            } catch (error: any) {
                new Notice(localize("写出停止：") + localizeMessage(String(error.message || error)), 8000);
            }
            this.render();
        };
        this.contentEl.createEl("button", { text: localize("取消并返回") }).onclick = () => this.render();
    }

    private openRecovery(binding: ExternalFolderBinding): void {
        this.contentEl.empty();
        this.contentEl.createEl("h3", { text: localize("{0} · 恢复区", binding.nickname) });
        if (binding.detached === true) {
            this.contentEl.createEl("p", {
                text: localize("已解绑：只允许将恢复记录另存为独立笔记，不会恢复原外部路径的写入或同步权限。"),
                cls: "smartmd-warning",
            });
        }
        const items = [...(binding.recoveryItems || [])].sort((a, b) => b.deletedAt - a.deletedAt);
        if (!items.length) this.contentEl.createEl("p", { text: localize("此文件夹暂无恢复版本。") });
        for (const item of items) {
            const card = this.contentEl.createDiv({ cls: "smartmd-card" });
            card.createEl("strong", { text: item.relativePath });
            const source = localize(item.source === "external" ? "外部来源" : "知识库来源");
            card.createEl("p", { text: source + " · " + new Date(item.deletedAt).toLocaleString() +
                (item.storage === "local-v1" ? "" : " · " + localize("旧版档案")) });
            const preview = card.createEl("pre", { attr: { hidden: "" } });
            card.createEl("button", { text: localize("预览版本") }).onclick = async () => {
                if (!preview.hidden) { preview.hidden = true; return; }
                try {
                    preview.setText(await this.service.previewRecovery(binding.id, item.id));
                    preview.hidden = false;
                } catch (e: any) { new Notice(localizeMessage(String(e.message || e)), 8000); }
            };
            if (!item.exportedAt) {
                card.createEl("button", { text: localize("另存恢复副本（不覆盖）"), cls: "mod-cta" }).onclick = async () => {
                    try {
                        const location = await this.service.exportRecoveryToNewNote(binding.id, item.id);
                        new Notice(localize("已安全另存到：") + location);
                        this.openRecovery(binding);
                    } catch (e: any) { new Notice(localizeMessage(String(e.message || e)), 8000); }
                };
            }
            if (binding.detached !== true) {
                card.createEl("button", { text: localize("恢复到原位置") }).onclick = async () => {
                    try { await this.service.restore(binding.id, item.id); this.openRecovery(binding); }
                    catch (e: any) { new Notice(localizeMessage(String(e.message || e)), 8000); }
                };
            } else if (item.restoredAt || item.exportedAt) {
                card.createEl("p", { text: item.resolvedAt ? localize("已确认解决；缓冲保留 7 天") :
                    (item.exportedAt ? localize("已安全导出独立笔记；待确认解决") : localize("已恢复并核验；待确认解决")) });
                if (!item.resolvedAt) {
                    card.createEl("button", { text: localize("确认恢复问题已解决") }).onclick = async () => {
                        if (!await confirmOperation(this.app, localize("已逐项核验外部和知识库两端内容？确认后仍保留 7 天安全缓冲。"))) return;
                        try { await this.service.confirmRecoveryResolved(binding.id, item.id); this.openRecovery(binding); }
                        catch (e: any) { new Notice(localizeMessage(String(e.message || e)), 8000); }
                    };
                }
            }
        }
        this.contentEl.createEl("button", { text: localize("关闭") }).onclick = () => this.close();
    }
}

export class ExternalSyncService {
    private fs!: typeof import("fs");
    private path!: typeof import("path");
    private running = new Set<string>();
    private addingBinding = false;
    private firstImportTicket?: RunTicket;
    private syncJobs = new Map<string, Promise<void>>();
    private authority = new OperationAuthority();
    private recoveryQueue = Promise.resolve();
    private pinnedRecoveries = new Set<any>();
    private recoveryTickets = new WeakSet<RunTicket>();

    constructor(private app: App, private store: SmartMDStore) {
        if (!Platform.isDesktopApp) return;
        this.fs = require("fs") as typeof import("fs");
        this.path = require("path") as typeof import("path");
    }

    bindings(): ExternalFolderBinding[] {
        return this.store.settings.local.externalBindings || [];
    }

    recoveryArchives(): any[] {
        const local = this.store.settings.local;
        local.externalRecoveryArchives = Array.isArray(local.externalRecoveryArchives)
            ? local.externalRecoveryArchives
            : [];
        return local.externalRecoveryArchives;
    }

    subscribeStatus(listener: () => void): () => void {
        return this.store.subscribe?.(listener) || (() => {});
    }

    private knownBindings(): any[] {
        return [...this.bindings(), ...this.recoveryArchives()];
    }

    openManager(): void {
        if (!Platform.isDesktopApp) return;
        new ExternalSyncManagerModal(this.app, this).open();
    }

    openRecovery(bindingId: string): void {
        const binding = this.knownBindings().find(entry => entry.id === bindingId);
        if (binding) new ExternalSyncManagerModal(this.app, this, binding).open();
    }

    openAddBinding(onAdded?: () => void): void {
        if (!Platform.isDesktopApp) return;
        new ExternalBindingModal(this.app, this, onAdded).open();
    }

    openFilterModal(binding: ExternalFolderBinding, onSaved?: () => void): void {
        if (!Platform.isDesktopApp) return;
        new ExternalFilterModal(this.app, this, binding, onSaved).open();
    }

    async updateFilterConfig(id: string, filterConfig: ExternalFilterConfig): Promise<void> {
        const binding = this.bindings().find((item) => item.id === id);
        if (!binding) throw new Error(localize("同步文件夹已解除绑定。"));
        const issues = FilterMatcher.validateConfig(filterConfig);
        if (issues.length) throw new Error("筛选规则不安全：" + issues.join("；"));

        const next: ExternalFilterConfig = JSON.parse(JSON.stringify(filterConfig));
        next.filterHash = FilterMatcher.computeFilterHash(next);

        const active = this.syncJobs.get(id);
        if (active) {
            let timeout: number | undefined;
            try {
                await Promise.race([
                    active.catch(() => undefined),
                    new Promise<void>((_, reject) => {
                        timeout = window.setTimeout(() => reject(new Error(localize("这次同步还没结束，规则尚未保存。稍后可再次保存。"))), 4000);
                    }),
                ]);
            } finally {
                window.clearTimeout(timeout);
            }
        }
        if (!this.bindings().includes(binding)) throw new Error(localize("同步文件夹已解除绑定。"));
        if (this.syncJobs.has(id) || this.running.has(id)) {
            throw new Error(localize("这次同步还没结束，规则尚未保存。稍后可再次保存。"));
        }

        const assertBound = () => {
            if (!this.bindings().includes(binding)) throw new Error(localize("同步文件夹已解除绑定。"));
        };
        const saveJob = this.store.saveWithIdentityGuard(assertBound, () => {
            const previous = binding.filterConfig;
            binding.filterConfig = next;
            return () => { binding.filterConfig = previous; };
        });
        const trackedSave = saveJob.catch(() => undefined);
        this.syncJobs.set(id, trackedSave);
        try {
            await saveJob;
        } finally {
            if (this.syncJobs.get(id) === trackedSave) this.syncJobs.delete(id);
        }

        assertBound();
        // Reconciliation owns its status and can take much longer than saving.
        if (this.bindings().includes(binding)) {
            void this.syncBinding(binding).catch((error) => {
                new Notice(localize("规则已保存，同步未完成：{0}", localizeMessage(String(error?.message || error))), 8000);
            });
        }
    }

    listPendingDeletions(bindingId: string): Array<{
        relativePath: string; direction: "vault" | "external"; hash: string;
    }> {
        const binding = this.bindings().find((b: any) => b.id === bindingId);
        if (!binding) return [];
        return Object.entries(binding.fileStates || {})
            .filter(([path, entry]) => {
                const state: any = entry;
                return !isHiddenNotePath(path) && (state?.pendingDeletion === "vault" || state?.protectedDelete === "external");
            })
            .map(([relativePath, entry]) => {
                const state: any = entry;
                return {
                    relativePath,
                    direction: state.pendingDeletion === "vault" ? "vault" : "external",
                    hash: String(state.pendingDeletion === "vault" ? state.externalHash : state.vaultHash),
                };
            });
    }

    async confirmPendingDeletions(bindingId: string, relativePaths: string[], approved = false): Promise<void> {
        if (!approved) throw new Error("缺少针对本次目标文件与版本的明确删除确认");
        const binding = this.bindings().find((b: any) => b.id === bindingId);
        if (!binding || !this.canRun(binding)) throw new Error("绑定未获有效的删除确认许可");
        const chosen = [...new Set(relativePaths)];
        if (!chosen.length || chosen.length > 100) throw new Error("请选择1至100篇逐批处理");
        const existing = this.syncJobs.get(binding.id);
        if (existing) await existing;
        const job = this.performPendingDeletions(binding, chosen);
        this.syncJobs.set(binding.id, job);
        try {
            await job;
        } finally {
            if (this.syncJobs.get(binding.id) === job) this.syncJobs.delete(binding.id);
        }
    }

    private async performPendingDeletions(binding: ExternalFolderBinding, relativePaths: string[]): Promise<void> {
        await this.assertBindingRoot(binding);
        const ticket = this.authority.start(binding, binding.externalPath + "|" + binding.targetPath);
        try {
            for (const relativePath of relativePaths) {
                this.authority.require(ticket);
                await this.assertSafeExternalRelativePath(binding, relativePath);
                const item = binding.fileStates?.[relativePath];
                if (!item || (!item.pendingDeletion && !item.protectedDelete)) {
                    throw new Error("文件不再属于本次删除清单，请重新预览：" + relativePath);
                }
                const current = await this.currentPair(binding, relativePath);
                if (item.pendingDeletion === "vault") {
                    if (!current.external || current.vault ||
                        current.external.hash !== item.externalHash) {
                        throw new Error("外部原稿身份、版本或删除意图已变化：" + relativePath);
                    }
                    const backup = await this.createRecovery(binding, relativePath, current.external.content, "external");
                    const archived = await this.stageExternalDelete(binding, relativePath,
                        current.external.absolutePath,
                        () => this.isCurrent(binding, ticket),
                        () => this.authority.beginFinal(ticket),
                        current.external.hash,
                    );
                    if (await digest(await this.fs.promises.readFile(archived, "utf8")) !== current.external.hash) {
                        throw new Error("外部原稿归档后读回不匹配，原备份已保留待人工核查");
                    }
                    backup.externalBackupPath = archived;
                    delete binding.fileStates?.[relativePath];
                } else if (item.protectedDelete === "external") {
                    if (current.external || !current.vault || current.vault.hash !== item.vaultHash) {
                        throw new Error("知识库原稿在删除确认前变化：" + relativePath);
                    }
                    await this.createRecovery(binding, relativePath, current.vault.content, "vault");
                    if (typeof this.app.vault.trash !== "function") {
                        throw new Error("Obsidian回收站不可用，拒绝确认删除");
                    }
                    this.authority.beginFinal(ticket);
                    const recheck = await this.app.vault.cachedRead(current.vault.file);
                    if (await digest(recheck) !== current.vault.hash) {
                        throw new Error("知识库正文再次变化，保留原稿");
                    }
                    await this.app.vault.trash(current.vault.file, false);
                    delete binding.fileStates?.[relativePath];
                } else {
                    throw new Error("未知的待确认删除方向");
                }
                await this.store.save();
            }
        } finally {
            this.authority.finishFinal(ticket);
        }
    }

    listPendingExports(bindingId: string): Array<{ relativePath: string; vaultPath: string; externalPath: string; hash: string }> {
        const binding = this.bindings().find((b: any) => b.id === bindingId);
        if (!binding) return [];
        return Object.entries(binding.fileStates || {})
            .filter(([path, state]) => !isHiddenNotePath(path) && (state as any)?.pendingExport === true)
            .map(([relativePath, state]) => ({
                relativePath,
                vaultPath: normalizePath(binding.targetPath + "/" + relativePath),
                externalPath: this.path.join(binding.externalPath, ...relativePath.split("/")),
                hash: String((state as any).vaultHash || ""),
            }));
    }

    async confirmPendingExports(bindingId: string, relativePaths: string[], approved = false): Promise<void> {
        if (!approved) throw new Error("必须经用户审阅并明确确认本次文件清单");
        const binding = this.bindings().find((b: any) => b.id === bindingId);
        if (!binding || !this.canRun(binding)) throw new Error("同步绑定尚未获得写入许可");
        const chosen = [...new Set(relativePaths)];
        if (!chosen.length || chosen.length > 100) throw new Error("请选择 1 至 100 篇文件逐批确认");
        const active = this.syncJobs.get(binding.id);
        if (active) await active;
        // Serialize an approval transaction with the poller and manual sync.
        const job = this.performPendingExports(binding, chosen);
        this.syncJobs.set(binding.id, job);
        try {
            await job;
        } finally {
            if (this.syncJobs.get(binding.id) === job) this.syncJobs.delete(binding.id);
        }
    }

    private async performPendingExports(binding: ExternalFolderBinding, paths: string[]): Promise<void> {
        await this.assertBindingRoot(binding);
        const ticket = this.authority.start(binding, binding.externalPath + "|" + binding.targetPath);
        try {
            for (const relativePath of paths) {
                const expected = binding.fileStates?.[relativePath];
                if (!expected?.pendingExport || !FilterMatcher.isFileAccepted(relativePath, binding.filterConfig)) {
                    throw new Error("文件不在本次待写出清单中：" + relativePath);
                }
                await this.assertSafeExternalRelativePath(binding, relativePath);
                const fresh = await this.currentPair(binding, relativePath);
                if (fresh.external || !fresh.vault || fresh.vault.hash !== expected.vaultHash) {
                    throw new Error("目标已存在或本地稿变化，请重新预览：" + relativePath);
                }
                const dest = this.path.join(binding.externalPath, ...relativePath.split("/"));
                await this.atomicWrite(
                    dest,
                    fresh.vault.content,
                    () => this.isCurrent(binding, ticket),
                    async () => {
                        const current = await this.currentPair(binding, relativePath);
                        return !current.external && current.vault?.hash === expected.vaultHash;
                    },
                    () => this.authority.beginFinal(ticket),
                );
                const readBack = await this.fs.promises.readFile(dest, "utf8");
                if (await digest(readBack) !== expected.vaultHash) {
                    throw new Error("外写读回校验失败，需人工核查：" + relativePath);
                }
                const stat = await this.fs.promises.stat(dest);
                (binding.fileStates ??= {})[relativePath] = {
                    externalHash: expected.vaultHash,
                    vaultHash: expected.vaultHash,
                    externalMtimeMs: Math.floor(stat.mtimeMs),
                    externalSize: stat.size,
                    vaultMtime: fresh.vault.file.stat?.mtime,
                    vaultSize: fresh.vault.file.stat?.size,
                };
                await this.store.save();
            }
        } finally {
            this.authority.finishFinal(ticket);
        }
    }

    statusLabel(status: string): string {
        return ({
            pending: "待确认",
            recovery_full: "部分文件待同步",
            scanning: "首次扫描",
            active: "同步正常",
            paused: "已暂停",
            offline: "外部文件夹离线",
            conflict: "存在冲突",
            failed: "同步失败",
            stopping: "正在停止",
        } as Record<string, string>)[status] || status;
    }

    async chooseFolder(): Promise<string> {
        if (!Platform.isDesktopApp) return "";
        // Level 1: 原生对话框探测
        try {
            const electron = require("electron");
            const dialog = electron.remote?.dialog || electron.dialog;
            if (dialog?.showOpenDialog) {
                const result = await dialog.showOpenDialog({ properties: ["openDirectory"] });
                if (!result?.canceled && result?.filePaths?.[0]) return result.filePaths[0];
            }
        } catch { /* Use directory selection in the web view when the native picker is unavailable. */ }

        // Level 2: HTML5 WebkitDirectory 隐式选择器
        try {
            return await new Promise<string>((resolve) => {
                const input = createEl("input");
                input.type = "file";
                input.webkitdirectory = true;
                input.hidden = true;
                input.ownerDocument.body.appendChild(input);
                input.onchange = () => {
                    const files = input.files;
                    input.remove();
                    if (!files || files.length === 0) return resolve("");
                    const firstFile = files[0] as File & { path?: string };
                    const fullPath: string = firstFile.path || "";
                    const relativePath: string = firstFile.webkitRelativePath || "";
                    if (fullPath && relativePath) {
                        const parts = relativePath.split(/[/\\]/).filter(Boolean);
                        let root = this.path.resolve(fullPath);
                        for (let i = 1; i < parts.length; i++) root = this.path.dirname(root);
                        // The directory picker must never guess the root using
                        // an ancestor folder with an identical name.
                        const expected = this.path.join(root, ...parts.slice(1));
                        const same = (a: string, b: string) =>
                            this.pathKey(a) === this.pathKey(b);
                        if (parts.length >= 2 &&
                            same(this.path.basename(root), parts[0]) &&
                            same(expected, fullPath)) {
                            return resolve(root);
                        }
                    }
                    // An unreliable selection requires a manual absolute path.
                    resolve("");
                };
                input.oncancel = () => {
                    input.remove();
                    resolve("");
                };
                input.click();
            });
        } catch {
            return "";
        }
    }

    async addBindingConfirmed(externalPath: string, nickname?: string, filterConfig?: ExternalFilterConfig): Promise<any> {
        if (!externalPath) throw new Error("请选择外部文件夹");
        const absolute = await this.validatePath(externalPath);
        filterConfig = await this.resolveRootFolderRules(absolute, filterConfig);
        const files = await this.scanExternal(absolute, filterConfig);
        const display = safeName(nickname || this.path.basename(absolute));
        const target = await this.uniqueTarget(`外部同步文件夹/${display}`);
        const conflicts: string[] = [];
        for (const file of files) {
            const targetFile = this.app.vault.getAbstractFileByPath(normalizePath(`${target}/${file.relativePath}`));
            if (targetFile instanceof TFile && await this.app.vault.cachedRead(targetFile) !== file.content) conflicts.push(file.relativePath);
        }
        await this.addBinding(absolute, display, target, files, conflicts, filterConfig);
        return this.bindings().find((b: any) => b.externalPath === absolute);
    }

    async previewAndAdd(folderPath: string, nickname: string, filterConfig?: ExternalFilterConfig, onAdded?: () => void): Promise<void> {
        if (!folderPath) throw new Error("请选择外部文件夹");
        const absolute = await this.validatePath(folderPath);
        filterConfig = await this.resolveRootFolderRules(absolute, filterConfig);
        const files = await this.scanExternal(absolute, filterConfig);
        const display = safeName(nickname || this.path.basename(absolute));
        const target = await this.uniqueTarget(`外部同步文件夹/${display}`);
        await this.openImportPreview(absolute, display, target, files, filterConfig, onAdded);
    }

    private async openImportPreview(
        absolute: string, display: string, target: string, files: ScannedFile[],
        filterConfig?: ExternalFilterConfig, onAdded?: () => void, existing?: any,
    ): Promise<void> {
        const conflicts: string[] = [];
        for (const file of files) {
            const targetFile = this.app.vault.getAbstractFileByPath(normalizePath(`${target}/${file.relativePath}`));
            if (targetFile instanceof TFile && await this.app.vault.cachedRead(targetFile) !== file.content) conflicts.push(file.relativePath);
        }
        const filterSummary = filterConfig?.mode === "include"
            ? `白名单模式 (规则数: ${(filterConfig.userRules || []).length})`
            : `排除模式 (规则数: ${(filterConfig?.userRules || []).length}，已自动排除构建与IDE项)`;
        const preview = { rootName: display, paths: files.map(file => file.relativePath),
            markdownCount: files.length, targetPath: target, conflicts, filterSummary };
        new BindingPreviewModal(this.app, preview, async progress => {
            await this.addBinding(absolute, display, target, files, conflicts, filterConfig, progress, existing);
            onAdded?.();
        }).open();
    }

    private async addBinding(
        externalPath: string,
        nickname: string,
        targetPath: string,
        files: ScannedFile[],
        conflicts: string[],
        filterConfig?: ExternalFilterConfig,
        progress?: BindingProgress,
        existing?: any,
    ): Promise<void> {
        if (this.addingBinding) throw new Error("已有外部文件夹正在绑定，请等待完成");
        this.addingBinding = true;
        try {
            await this.withOrganizerBackground(
                () => this.importBinding(externalPath, nickname, targetPath, files, conflicts, filterConfig, progress, existing), true);
        } finally {
            this.addingBinding = false;
        }
    }

    private async importBinding(
        externalPath: string, nickname: string, targetPath: string, files: ScannedFile[],
        conflicts: string[], filterConfig?: ExternalFilterConfig, progress?: BindingProgress, existing?: any,
    ): Promise<void> {
        const assertResumeScope = () => {
            if (!existing) return;
            if (!this.bindings().includes(existing) || !existing.firstImportPending || existing.recoveryInProgress
                || existing.confirmed !== true || existing.confirmationScope !== `${externalPath}|${targetPath}`
                || existing.externalPath !== externalPath || existing.targetPath !== targetPath
                || this.syncJobs.has(existing.id)
                || FilterMatcher.computeFilterHash(existing.filterConfig) !== FilterMatcher.computeFilterHash(filterConfig)) {
                throw new Error("首次预览后绑定范围已变化，请重新预览");
            }
        };
        assertResumeScope();
        if (existing) await this.assertBindingRoot(existing);
        if (this.bindings().some(binding => binding !== existing && this.pathKey(binding.targetPath) === this.pathKey(targetPath))) {
            throw new Error("知识库位置已被其他绑定占用，请重新预览");
        }
        const canonical = existing ? externalPath : await this.validatePath(externalPath);
        if (this.pathKey(canonical) !== this.pathKey(externalPath)) {
            throw new Error("首次预览后源目录身份变化，请重新预览");
        }
        const freshFiles = await this.scanExternal(canonical, filterConfig);
        const oldVersions = new Map(files.map((file) => [file.relativePath, file.hash]));
        if (freshFiles.length !== files.length ||
            freshFiles.some((file) => oldVersions.get(file.relativePath) !== file.hash)) {
            throw new Error("首次预览后源文件已变化，请重新预览");
        }
        const rootIdentity = await this.fs.promises.stat(canonical);
        const initialFilterConfig: ExternalFilterConfig = filterConfig || {
            mode: "exclude",
            builtinPresets: { ignoreBuildArtifacts: true, ignoreIDEConfig: true },
            userRules: [],
            filterHash: "default_filter_hash",
        };
        initialFilterConfig.filterHash = FilterMatcher.computeFilterHash(initialFilterConfig);

        const binding: ExternalFolderBinding = existing || {
            id: uid("external"),
            nickname,
            externalPath,
            canonicalExternalPath: externalPath,
            rootDev: rootIdentity.dev,
            rootIno: rootIdentity.ino,
            targetPath,
            status: "paused",
            lastSuccessAt: 0,
            lastError: "",
            pendingCount: files.length,
            firstImportPending: true,
            fileStates: {},
            conflicts: [],
            recoveryItems: [],
            legacy: false,
            confirmed: true,
            runAllowed: false,
            confirmationScope: `${externalPath}|${targetPath}`,
            filterConfig: initialFilterConfig,
            appliedFilterHash: initialFilterConfig.filterHash,
        };
        assertResumeScope();
        this.running.add(binding.id);
        if (!existing) this.bindings().push(binding);
        let ticket: RunTicket | undefined;
        let completed = 0;
        try {
            await this.store.save();
            if (!this.bindings().includes(binding) || binding.status === "stopping") {
                throw new Error("同步文件夹已解除绑定。");
            }
            assertResumeScope();
            this.authority.confirm(binding);
            const importTicket = this.authority.start(binding);
            ticket = this.firstImportTicket = importTicket;
            progress?.(0, files.length);
            for (const item of files) {
                // Per-file CAS: the source may change after the batch preview.
                const freshContent = await this.fs.promises.readFile(item.absolutePath, "utf8");
                if (await digest(freshContent) !== item.hash) {
                    throw new Error("首次导入源文件在确认后变化，请重新预览：" + item.relativePath);
                }
                const vaultPath = normalizePath(`${targetPath}/${item.relativePath}`);
                const current = this.app.vault.getAbstractFileByPath(vaultPath);
                if (current instanceof TFile) {
                    const vaultContent = await this.app.vault.cachedRead(current);
                    if (vaultContent !== item.content) {
                        const vaultHash = await digest(vaultContent);
                        const alreadyRecorded = (binding.conflicts ??= []).some((conflict: any) =>
                            conflict.relativePath === item.relativePath && conflict.externalHash === item.hash && conflict.vaultHash === vaultHash);
                        if (!alreadyRecorded) {
                            (binding.conflicts ??= []).push(await this.makeConflict(binding, item.relativePath, item.content, vaultContent, importTicket));
                        }
                        progress?.(++completed, files.length);
                        continue;
                    }
                } else {
                    await this.stageVaultWrite(binding, item.relativePath, item.content, importTicket,
                        async () => {
                            const currentText = await this.fs.promises.readFile(item.absolutePath, "utf8");
                            return await digest(currentText) === item.hash;
                        }, true);
                }
                const stored = this.app.vault.getAbstractFileByPath(vaultPath);
                if (!(stored instanceof TFile)) throw new Error(localize("知识库提交后无法找到目标文件"));
                (binding.fileStates ??= {})[item.relativePath] = {
                    externalHash: item.hash,
                    vaultHash: item.hash,
                    externalMtimeMs: item.mtimeMs,
                    externalSize: item.size,
                    vaultMtime: stored.stat.mtime,
                    vaultSize: stored.stat.size,
                    lastDeepHashAt: Date.now(),
                };
                progress?.(++completed, files.length);
            }
            this.authority.require(importTicket);
            binding.status = (binding.conflicts ??= []).length || conflicts.length ? "conflict" : "active";
            binding.lastSuccessAt = Date.now();
            binding.lastError = "";
            binding.pendingCount = 0;
            binding.firstImportPending = false;
            await this.store.save();
        } catch (error) {
            const stopping = this.authority.stop(binding);
            if (ticket) this.authority.finishFinal(ticket);
            await stopping;
            binding.status = "paused";
            binding.pendingCount = files.length - completed;
            binding.firstImportPending = true;
            const reason = error instanceof Error ? error.message : String(error);
            binding.lastError = localize("首次导入已暂停，已处理 {0} / {1} 篇。{2}。请在外部文件夹中查看此绑定。", completed, files.length, reason);
            try { await this.store.save(); }
            catch (saveError) {
                throw new FirstImportPausedError(localize("已暂停导入，但无法保存状态：{0}", String(saveError)));
            }
            throw new FirstImportPausedError(binding.lastError);
        } finally {
            if (ticket) this.authority.finishFinal(ticket);
            this.firstImportTicket = undefined;
            this.running.delete(binding.id);
        }
        new Notice(localize("已绑定 {0}，首次导入未覆盖或删除任何内容", nickname));
    }

    private pathKey(value: string): string {
        const normalized = this.path.normalize(this.path.resolve(value)).replace(/[\\/]+$/, "");
        return process.platform === "win32" ? normalized.toLocaleLowerCase() : normalized;
    }

    private async canonicalPath(value: string): Promise<string> {
        return this.path.normalize(await this.fs.promises.realpath(this.path.resolve(value)));
    }

    private async validatePath(externalPath: string): Promise<string> {
        const canonical = await this.canonicalPath(externalPath).catch(() => "");
        const stat = canonical ? await this.fs.promises.stat(canonical).catch(() => null) : null;
        if (!stat?.isDirectory()) throw new Error("路径不存在、不可访问或不是文件夹");
        const rawVaultRoot = this.path.resolve((this.app.vault.adapter as any).basePath || "");
        const vaultRoot = await this.canonicalPath(rawVaultRoot).catch(() => rawVaultRoot);
        if (inside(vaultRoot, canonical, this.path) || inside(canonical, vaultRoot, this.path)) throw new Error("外部文件夹不能位于知识库内，也不能包含知识库");
        for (const binding of this.bindings()) {
            const existing = await this.canonicalPath(binding.externalPath).catch(() =>
                binding.canonicalExternalPath || this.path.resolve(binding.externalPath));
            if (
                this.pathKey(existing) === this.pathKey(canonical)
                || inside(existing, canonical, this.path)
                || inside(canonical, existing, this.path)
            ) {
                throw new Error(`该范围与“${binding.nickname}”重复或上下级重叠`);
            }
        }
        return canonical;
    }

    private async uniqueTarget(base: string): Promise<string> {
        let candidate = normalizePath(base);
        let number = 2;
        while (this.bindings().some((item) => item.targetPath === candidate)) candidate = `${normalizePath(base)} (${number++})`;
        return candidate;
    }

    private async assertBindingRoot(binding: ExternalFolderBinding): Promise<void> {
        if (isHiddenNotePath(binding.targetPath)) throw new Error(localize("知识库目标位于隐藏文件夹中，已停止同步。"));
        const actual = await this.canonicalPath(binding.externalPath);
        const stat = await this.fs.promises.stat(actual);
        if (!stat.isDirectory() ||
            this.pathKey(actual) !== this.pathKey(binding.canonicalExternalPath || binding.externalPath) ||
            (binding.rootDev !== undefined && binding.rootDev !== stat.dev) ||
            (binding.rootIno !== undefined && binding.rootIno !== stat.ino)) {
            throw new Error("外部目录身份或挂载设备变化，停止同步与清理");
        }
    }

    private async resolveRootFolderRules(root: string, config?: ExternalFilterConfig): Promise<ExternalFilterConfig | undefined> {
        if (config?.mode !== "include") return config;
        // Preserve recursive basename rules unless the input names a direct child folder.
        const folderName = (rule: FilterRuleItem) => rule.pattern.trim().replace(/[/\\]$/, "");
        const isBareFolder = (rule: FilterRuleItem) => rule.enabled !== false && rule.target !== "file"
            && rule.syntax === "exact" && /^[^/\\]+$/.test(folderName(rule));
        if (!config.userRules?.some(isBareFolder)) return config;
        const entries = await this.readExternalDirectory(root);
        const rootFolders = new Set(entries.filter(entry => entry.isDirectory())
            .map(entry => entry.name.toLowerCase()));
        const userRules = config.userRules.map(rule => {
            const name = folderName(rule);
            return isBareFolder(rule) && rootFolders.has(name.toLowerCase())
                ? { ...rule, target: "folder" as const, pattern: `/${name}`, rootRelative: true }
                : rule;
        });
        const resolved = { ...config, userRules };
        resolved.filterHash = FilterMatcher.computeFilterHash(resolved);
        return resolved;
    }

    private async readExternalDirectory(path: string): Promise<import("fs").Dirent[]> {
        try {
            return await this.fs.promises.readdir(path, { withFileTypes: true });
        } catch (error) {
            const code = (error as NodeJS.ErrnoException).code;
            if (code !== "EACCES" && code !== "EPERM") throw error;
            throw new Error(localize("无法读取文件夹「{0}」，请检查访问权限。", path));
        }
    }

    private async scanExternal(
        root: string, filterConfig?: ExternalFilterConfig, metadataOnly = false, unstablePaths?: Set<string>,
    ): Promise<ScannedFile[]> {
        const output: ScannedFile[] = [];
        const walk = async (current: string): Promise<void> => {
            const entries = await this.readExternalDirectory(current);
            for (const entry of entries) {
                const absolutePath = this.path.join(current, entry.name);
                if (entry.isSymbolicLink() || entry.name.startsWith(".")) continue;
                if (entry.isDirectory()) {
                    const dirRel = normalizePath(this.path.relative(root, absolutePath));
                    // 目录级早期剪枝（Directory Pruning）：命中系统不可逾越黑名单或排除规则直接短路 O(1) 跳过子树
                    if (FilterMatcher.shouldPruneDirectory(dirRel, entry.name, filterConfig)) {
                        continue;
                    }
                    await walk(absolutePath);
                } else if (entry.isFile() && entry.name.toLowerCase().endsWith(".md")) {
                    const relPath = normalizePath(this.path.relative(root, absolutePath));
                    // 文件级复合判定（含全祖先目录校验）
                    if (!FilterMatcher.isFileAccepted(relPath, filterConfig)) {
                        continue;
                    }
                    const stat = await this.fs.promises.stat(absolutePath).catch((error: NodeJS.ErrnoException) => {
                        if (error.code !== "ENOENT" || !unstablePaths) throw error;
                        unstablePaths.add(relPath);
                        return null;
                    });
                    if (!stat) continue;
                    if (!stat.isFile()) throw new Error("外部文件类型变化，取消本轮扫描");
                    if (stat.size > 16 * 1024 * 1024) {
                        throw new Error("单篇 Markdown 超过 16MiB 安全扫描上限：" + relPath);
                    }
                    if (output.length >= 20000) throw new Error("外部 Markdown 数量超过 20000，暂停扩大扫描");
                    const content = metadataOnly ? "" : await this.fs.promises.readFile(absolutePath, "utf8");
                    output.push({
                        relativePath: relPath,
                        absolutePath,
                        content,
                        hash: metadataOnly ? "" : await digest(content),
                        mtimeMs: Math.floor(stat.mtimeMs),
                        size: stat.size,
                    });
                }
            }
        };
        await walk(root);
        return output;
    }

    private async scanVault(binding: ExternalFolderBinding, metadataOnly = false): Promise<Map<string, { file: TFile; content: string; hash: string; mtime?: number; size?: number }>> {
        const result = new Map<string, { file: TFile; content: string; hash: string; mtime?: number; size?: number }>();
        const prefix = `${normalizePath(binding.targetPath)}/`;
        for (const file of this.app.vault.getMarkdownFiles()) {
            if (!file.path.startsWith(prefix)) continue;
            const relPath = file.path.slice(prefix.length);
            if (isHiddenNotePath(relPath)) continue;
            // 双向对称性网关拦截：受排除路径下的本地文件不参与双向对账
            if (!FilterMatcher.isFileAccepted(relPath, binding.filterConfig)) {
                continue;
            }
            const content = metadataOnly ? "" : await this.app.vault.cachedRead(file);
            result.set(relPath, {
                file,
                content,
                hash: metadataOnly ? "" : await digest(content),
                mtime: file.stat?.mtime,
                size: file.stat?.size,
            });
        }
        return result;
    }

    async syncAll(): Promise<void> {
        if (!Platform.isDesktopApp) return;
        for (const binding of this.bindings()) {
            if (this.canRun(binding) || this.shouldRetryLegacyPause(binding)) await this.syncBinding(binding);
        }
    }

    private organizeHold = false;
    acquireOrganizerBackground?: () => Promise<(() => Promise<void>) | null>;

    lockOrganizerWrites(): () => void {
        if (this.syncJobs.size) throw new Error("外部文件夹正在同步，请稍后整理。");
        this.organizeHold = true;
        return () => { this.organizeHold = false; };
    }

    async syncBinding(binding: ExternalFolderBinding): Promise<void> {
        if (binding.firstImportPending || this.organizeHold) return;
        const existing = this.syncJobs.get(binding.id);
        if (existing) return await existing;
        const job = this.withOrganizerBackground(() => this.performSyncBinding(binding));
        this.syncJobs.set(binding.id, job);
        try {
            await job;
        } finally {
            if (this.syncJobs.get(binding.id) === job) this.syncJobs.delete(binding.id);
        }
    }

    private async withOrganizerBackground(operation: () => Promise<void>, reportBlocked = false): Promise<void> {
        const release = await this.acquireOrganizerBackground?.();
        if (release === null) {
            if (reportBlocked) throw new Error(localize("知识库正在整理，完成后可继续。"));
            return;
        }
        try {
            await operation();
        } finally {
            await release?.();
        }
    }

    private shouldRetryLegacyPause(binding: ExternalFolderBinding): boolean {
        const readbackFailed = binding.status === "failed" && binding.lastError === legacyReadbackFailure;
        const batchPaused = binding.status === "paused" && legacyMissingPause.test(binding.lastError || "");
        return (readbackFailed || batchPaused)
            && binding.confirmed === true
            && binding.runAllowed !== true
            && !!binding.canonicalExternalPath
            && Number.isFinite(binding.rootDev) && Number.isFinite(binding.rootIno)
            && !binding.recoveryInProgress
            && binding.confirmationScope === `${binding.externalPath}|${binding.targetPath}`;
    }

    private async performSyncBinding(binding: ExternalFolderBinding): Promise<void> {
        if (Platform.isDesktopApp && this.shouldRetryLegacyPause(binding)) {
            try {
                await this.assertBindingRoot(binding);
            } catch {
                return;
            }
            if (!this.bindings().includes(binding) || !this.shouldRetryLegacyPause(binding)) return;
            this.authority.confirm(binding);
        }
        if (
            !Platform.isDesktopApp
            || this.running.has(binding.id)
            || !this.canRun(binding)
        ) return;
        const ticket = this.authority.start(binding, `${binding.externalPath}|${binding.targetPath}`);
        const partial: Record<string, any> = {};
        this.running.add(binding.id);
        try {
            // Revalidate persisted rules before any pruning or file reads.
            // An unsafe legacy regex must not silently become "no match" and
            // broaden the set of files eligible for synchronization.
            if (binding.filterConfig) {
                const filterIssues = FilterMatcher.validateConfig(binding.filterConfig);
                if (filterIssues.length) {
                    throw new Error("筛选规则不安全，已停止同步：" + filterIssues.join("；"));
                }
            }
            // Validate the original device before ANY filter pruning.
            await this.assertBindingRoot(binding);
            // 规则漂移感知与基线安全脱钩（Filter Reconciliation Pipeline）
            const currentFilterHash = binding.filterConfig?.filterHash || (binding.filterConfig ? FilterMatcher.computeFilterHash(binding.filterConfig) : "");
            if (binding.filterConfig) {
                binding.filterConfig.filterHash = currentFilterHash;
            }
            if ((binding.appliedFilterHash || "") !== currentFilterHash) {
                await this.reconcileBaseline(binding, ticket);
                if (!this.isCurrent(binding, ticket)) return;
            }

            const stat = await this.fs.promises.stat(binding.externalPath).catch(() => null);
            if (!stat?.isDirectory()) {
                await this.authority.stop(binding);
                binding.status = "offline";
                binding.lastError = "外部文件夹不可访问。已暂停同步，不会将离线解释为删除。";
                await this.store.save();
                return;
            }
            let externalFiles: ScannedFile[];
            const unstablePaths = new Set<string>();
            try {
                externalFiles = await this.scanExternal(binding.externalPath, binding.filterConfig, true, unstablePaths);
                const completedRoot = await this.fs.promises.stat(binding.externalPath);
                if (!completedRoot.isDirectory()) throw new Error("外部同步根目录不可用");
            } catch (error) {
                await this.authority.stop(binding);
                binding.status = "offline";
                binding.lastError = error instanceof Error
                    ? error.message
                    : "外部同步根目录不可用。已暂停同步，不会将离线解释为删除。";
                await this.store.save();
                return;
            }
            const external = new Map(externalFiles.map((item) => [item.relativePath, item]));
            const vault = await this.scanVault(binding, true);
            const previous = binding.fileStates || {};
            const allPaths = new Set([...external.keys(), ...vault.keys(), ...Object.keys(previous), ...unstablePaths]);
            const next: Record<string, any> = partial;
            binding.pendingCount = allPaths.size;
            let protectedDeletes = 0;
            let blockedByCapacity = 0;
            let filesChangedDuringScan = 0;
            let copiedFiles = 0;
            let trashedFiles = 0;
            let trashFailures = 0;
            let preservedMirrors = 0;

            for (const relativePath of [...allPaths].sort()) {
                if (!this.isCurrent(binding, ticket)) return;
                const waitingConflict = (binding.conflicts || []).find((item: any) => item.relativePath === relativePath);
                const ext = external.get(relativePath);
                const local = vault.get(relativePath);
                const old = previous[relativePath];
                // The Vault index cannot prove whether a hidden mirror is present.
                if (isHiddenNotePath(relativePath)) {
                    if (old) next[relativePath] = old;
                    continue;
                }
                if (unstablePaths.has(relativePath)) {
                    if (old) next[relativePath] = old;
                    filesChangedDuringScan++;
                    continue;
                }

                // Quick stat-based skip MUST happen before any content read or hashing.
                if (!waitingConflict && ext && local && old && !old.systemRecycleStarted && old.externalHash && old.vaultHash && old.externalHash === old.vaultHash) {
                    const externalStable = old.externalMtimeMs !== undefined &&
                        old.externalMtimeMs === ext.mtimeMs && old.externalSize === ext.size;
                    const localStable = old.vaultMtime !== undefined &&
                        old.vaultMtime === local.mtime && old.vaultSize === local.size;
                    // Stat-only validation is unsafe for writes within a filesystem
                    // timestamp tick or when a file was changed without updating mtime.
                    // Require quiescent metadata and periodically rehash all files.
                    const now = Date.now();
                    const aged = Number.isFinite(ext.mtimeMs) && Number.isFinite(local.mtime)
                        && now - Number(ext.mtimeMs) > 4000
                        && now - Number(local.mtime) > 4000;
                    const recentDeepCheck = Number(old.lastDeepHashAt || 0) > 0
                        && now - Number(old.lastDeepHashAt) < 30000;
                    if (externalStable && localStable && aged && recentDeepCheck) {
                        next[relativePath] = old;
                        binding.pendingCount = Math.max(0, binding.pendingCount - 1);
                        continue;
                    }
                }
                let appliedHash: string | undefined;
                try {
                    if (ext) {
                        const beforeRead = await this.fs.promises.stat(ext.absolutePath).catch(this.externalObservationError);
                        if (Math.floor(beforeRead.mtimeMs) !== ext.mtimeMs || beforeRead.size !== ext.size) {
                            throw new ExternalVersionChangedError("外部文件在扫描期间发生变化");
                        }
                        ext.content = await this.readExternalMarkdown(ext.absolutePath).catch(this.externalObservationError);
                        ext.hash = await digest(ext.content);
                    }
                    if (local) {
                        local.content = await this.app.vault.read(local.file).catch(this.externalObservationError);
                        local.hash = await digest(local.content);
                    }
                    const fresh = await this.currentPair(binding, relativePath);
                    if (!this.isCurrent(binding, ticket)) return;
                    if (!this.samePair(ext, local, fresh)) {
                        throw new ExternalVersionChangedError("文件在扫描期间发生变化");
                    }
                    if (ext && local) {
                        let winnerHash = ext.hash;
                        if (ext.hash !== local.hash) {
                            const externalChanged = !old || old.externalHash !== ext.hash;
                            const vaultChanged = !old || old.vaultHash !== local.hash;
                            const externalWins = externalChanged === vaultChanged
                                ? Number(ext.mtimeMs || 0) >= Number(local.mtime || 0)
                                : externalChanged;
                            const validate = async () => {
                                const latest = await this.currentPair(binding, relativePath);
                                return this.samePair(ext, local, latest) && latest.external?.mtimeMs === ext.mtimeMs &&
                                    latest.vault?.file.stat.mtime === local.mtime;
                            };
                            if (externalWins) {
                                await this.stageVaultWrite(binding, relativePath, ext.content, ticket, validate);
                            } else {
                                winnerHash = local.hash;
                                await this.atomicWrite(ext.absolutePath, local.content, () => this.isCurrent(binding, ticket),
                                    validate, () => this.authority.beginFinal(ticket), { binding, relativePath });
                            }
                            appliedHash = winnerHash;
                        }
                        const verified = appliedHash ? await this.currentPair(binding, relativePath) : fresh;
                        if (verified.external?.hash !== winnerHash || verified.vault?.hash !== winnerHash) {
                            throw new ExternalVersionChangedError("文件在同步后再次发生变化");
                        }
                        if (appliedHash) copiedFiles++;
                        next[relativePath] = { externalHash: winnerHash, vaultHash: winnerHash,
                            externalMtimeMs: verified.external.mtimeMs, externalSize: verified.external.size,
                            vaultMtime: verified.vault.file.stat.mtime, vaultSize: verified.vault.file.stat.size };
                        if (waitingConflict) {
                            (binding.legacyResolvedConflicts ||= []).push(waitingConflict);
                            binding.conflicts = (binding.conflicts || []).filter((item: any) => item !== waitingConflict);
                        }
                    } else if (ext && !local) {
                        if (old?.pendingDeletion === "vault") {
                            next[relativePath] = { ...old, externalHash: ext.hash };
                            protectedDeletes++;
                        } else if (
                            old?.externalExists === true
                            && old?.vaultExists === false
                            && old.externalHash === ext.hash
                        ) {
                            next[relativePath] = old;
                        } else if (old?.vaultHash) {
                            // Missing a mirror never authorizes moving the external source.
                            next[relativePath] = {
                                ...old,
                                externalHash: ext.hash,
                                vaultHash: "",
                                pendingDeletion: "vault",
                            };
                            protectedDeletes++;
                        } else {
                            await this.stageVaultWrite(
                                binding,
                                relativePath,
                                ext.content,
                                ticket,
                                async () => this.samePair(ext, local, await this.currentPair(binding, relativePath)),
                            );
                            copiedFiles++;
                            next[relativePath] = {
                                externalHash: ext.hash,
                                vaultHash: ext.hash,
                                externalMtimeMs: ext.mtimeMs,
                                externalSize: ext.size,
                            };
                        }
                    } else if (!ext && local) {
                        if (
                            old?.externalExists === false
                            && old?.vaultExists === true
                            && old.vaultHash === local.hash
                        ) {
                            next[relativePath] = old;
                        } else if (old?.externalHash || old?.protectedDelete === "external") {
                            // The external file is gone. Only an unchanged mirror is obsolete.
                            if (old.systemRecycleStarted || !old.externalHash ||
                                old.externalHash !== old.vaultHash || old.vaultHash !== local.hash) {
                                next[relativePath] = old;
                                preservedMirrors++;
                            } else if (await this.recycleMissingExternalMirror(binding, relativePath, old, fresh, ticket)) {
                                trashedFiles++;
                            } else {
                                next[relativePath] = binding.fileStates?.[relativePath] ?? old;
                                trashFailures++;
                            }
                        } else {
                            // 落实 P1-DEC-05: 知识库新建无基线 Markdown 必须挂起为 pendingExport，严禁静默外写
                            // 但若该文件已被规则排除（!FilterMatcher.isFileAccepted），则是 UNTRACKED_LOCAL，严禁标记 pendingExport！
                            if (FilterMatcher.isFileAccepted(relativePath, binding.filterConfig)) {
                                next[relativePath] = {
                                    externalHash: "",
                                    vaultHash: local.hash,
                                    pendingExport: true,
                                    vaultMtime: local.mtime,
                                    vaultSize: local.size,
                                };
                            }
                        }
                    }
                } catch (error) {
                    if (error instanceof ExternalVersionChangedError) {
                        await this.assertBindingRoot(binding);
                        const committedHash = appliedHash ?? (error.committedContent === undefined
                            ? undefined : await digest(error.committedContent));
                        if (committedHash && ext && local) {
                            // Compare later edits to the committed version, independent of
                            // the timestamp assigned by SmartMD's own replacement.
                            next[relativePath] = { externalHash: committedHash, vaultHash: committedHash };
                        }
                        filesChangedDuringScan++;
                    } else if (error instanceof RecoveryCapacityError) {
                        blockedByCapacity++;
                    } else {
                        throw error;
                    }
                    if (!next[relativePath] && old) next[relativePath] = old;
                    continue;
                }
                if (next[relativePath] && next[relativePath] !== old) {
                    next[relativePath].lastDeepHashAt = Date.now();
                } else if (next[relativePath] === old && ext && local) {
                    next[relativePath].lastDeepHashAt = Date.now();
                }
                binding.pendingCount = Math.max(0, binding.pendingCount - 1);
            }
            if (!this.isCurrent(binding, ticket)) return;
            binding.fileStates = next;
            binding.pendingCount = blockedByCapacity + filesChangedDuringScan + trashFailures;
            if (copiedFiles || trashedFiles || (!binding.lastSuccessAt && !binding.pendingCount)) binding.lastSuccessAt = Date.now();
            binding.lastError = trashFailures
                ? localize("有 {0} 篇文档暂时无法移到系统回收站，会自动重试。", trashFailures)
                : blockedByCapacity ? localize("恢复区没有可清理的旧备份，已保留 {0} 个待同步文件的原件。", blockedByCapacity)
                : filesChangedDuringScan ? localize("有 {0} 个文件在同步时发生了变化，会自动重试。", filesChangedDuringScan)
                : preservedMirrors
                ? localize("已保留 {0} 篇无法确认是旧副本的知识库文档。", preservedMirrors)
                : protectedDeletes
                ? localize("已保留 {0} 篇外部原稿。", protectedDeletes)
                : "";
            binding.status = blockedByCapacity ? "recovery_full" : (binding.conflicts || []).length ? "conflict" : "active";
            await this.store.save();
        } catch (error: any) {
            if (!this.isCurrent(binding, ticket)) return;
            // Any failed source identity / read / sync pass must revoke the
            // current run generation. In particular, a disconnected/replaced
            // source must not auto-sync when the same path reappears.
            // Do not await stop here: an in-flight final commit is released
            // only by this method's finally block.
            void this.authority.stop(binding);
            const stat = await this.fs.promises.stat(binding.externalPath).catch(() => null);
            binding.status = stat?.isDirectory() ? "failed" : "offline";
            binding.lastError = stat?.isDirectory()
                ? `同步失败，原版本已保留：${String(error.message || error)}`
                : "外部文件夹不可访问。已暂停同步，不会将离线解释为删除。";
            await this.store.save();
            new Notice(localize("{0} 已暂停：{1}", binding.nickname, localizeMessage(binding.lastError)), 8000);
        } finally {
            try {
                if (this.authority.isFinalizing(ticket) && this.bindings().includes(binding)) {
                    binding.fileStates = { ...(binding.fileStates || {}), ...partial };
                    await this.store.save();
                }
            } finally {
                this.running.delete(binding.id);
                this.authority.finishFinal(ticket);
            }
        }
    }

    private async reconcileBaseline(binding: ExternalFolderBinding, ticket: RunTicket): Promise<void> {
        // Never prune a Vault mirror while the source directory identity is
        // unknown, even if a filter rule changed.
        await this.assertBindingRoot(binding);
        const config = binding.filterConfig;
        const currentFilterHash = config?.filterHash || (config ? FilterMatcher.computeFilterHash(config) : "");
        const targetPrefix = `${normalizePath(binding.targetPath)}/`;
        let prunedCount = 0;
        const affectedFolderPaths = new Set<string>();

        if (!this.isCurrent(binding, ticket)) return;

        // 1. 扫描 Vault 中该 binding 目标目录下的所有 Markdown 文件
        const vaultFiles = typeof this.app.vault.getMarkdownFiles === "function"
            ? this.app.vault.getMarkdownFiles()
            : [];

        // A partial Vault index is not evidence that a conflict, deletion
        // request or unapproved export has vanished. Fail closed before
        // applying any destructive filter updates.
        if ((binding.conflicts || []).some((c: any) =>
            c.relativePath && !FilterMatcher.isFileAccepted(c.relativePath, config))) {
            throw new Error("筛选变更涉及尚未解决的冲突，保留双方版本等待处理");
        }
        for (const [relPath, state] of Object.entries(binding.fileStates || {})) {
            if (FilterMatcher.isFileAccepted(relPath, config)) continue;
            const tracked: any = state;
            if (tracked?.pendingDeletion || tracked?.protectedDelete || tracked?.pendingExport) {
                throw new Error("筛选变更涉及待确认的文件操作，保留旧基线等待处理");
            }
        }

        for (const file of vaultFiles) {
            if (!file.path.startsWith(targetPrefix)) continue;
            const relPath = file.path.slice(targetPrefix.length);
            if (isHiddenNotePath(relPath)) continue;

            // 判定是否不符合新筛选规则
            if (!FilterMatcher.isFileAccepted(relPath, config)) {
                // A path under the target is not proof it belongs to this
                // binding. Only a trusted two-sided baseline is prunable.
                const tracked = binding.fileStates?.[relPath];
                if (!tracked?.externalHash) continue;
                if (!tracked.vaultHash) {
                    throw new Error("缺少可信双端同步基线，筛选收敛已暂停并保留原稿");
                }
                // An unresolved conflict owns both versions; filter changes
                // cannot silently erase the conflict or its recovery copies.
                if (binding.conflicts?.some((c: any) => c.relativePath === relPath)) {
                    throw new Error("冲突尚未解决，筛选收敛已暂停并保留双方版本");
                }
                // 收集其所有父目录路径，供后续自底向上清理空目录
                const segments = relPath.split("/");
                let curDir = normalizePath(binding.targetPath);
                for (let i = 0; i < segments.length - 1; i++) {
                    curDir = `${curDir}/${segments[i]}`;
                    affectedFolderPaths.add(curDir);
                }

                // 2. 比对是否为本地未同步脏创作（Dirty Check）
                let isDirty = false;
                // Read actual current bytes, not a potentially stale cached
                // snapshot. Failure to read either side is NOT delete consent.
                const localContent = await this.app.vault.read(file);
                let extContent: string;
                try {
                    const extFilePath = this.path.join(binding.externalPath, ...relPath.split("/"));
                    extContent = await this.fs.promises.readFile(extFilePath, "utf8");
                } catch {
                    throw new Error("外部原文无法可信读取，筛选收敛已停止并保留知识库镜像");
                }
                isDirty = localContent !== extContent;

                if (!this.isCurrent(binding, ticket)) return;
                if (isDirty) {
                    await this.createRecovery(binding, relPath, localContent, "vault");
                }
                if (typeof this.app.vault.trash !== "function") {
                    throw new Error("宿主回收站不可用，已停止规则收敛");
                }
                await this.assertBindingRoot(binding);
                // The external file may change after the initial dirty check.
                // Verify both live sides again before disposing of a mirror.
                const latestExternal = await this.fs.promises.readFile(
                    this.path.join(binding.externalPath, ...relPath.split("/")), "utf8");
                if (latestExternal !== extContent) {
                    throw new Error("外部原文在筛选收敛前发生变化，保留知识库镜像");
                }
                if (binding.conflicts?.some((c: any) => c.relativePath === relPath) ||
                    await this.app.vault.read(file) !== localContent) {
                    throw new Error("镜像版本或冲突状态在移除前发生变化，安全停止");
                }
                if (!this.isCurrent(binding, ticket)) return;
                this.authority.beginFinal(ticket);
                try {
                    await this.app.vault.trash(file, false);
                    prunedCount++;
                    delete binding.fileStates?.[relPath];
                } finally {
                    this.authority.finishFinal(ticket);
                }


                // A filter update never destroys unresolved conflict records
                // or their independently recoverable snapshots.
            }
        }

        // 6. 自底向上清理空目录（Bottom-up Empty Folder Pruning）
        const sortedDirs = Array.from(affectedFolderPaths).sort((a, b) => b.length - a.length);
        const normalizedTarget = normalizePath(binding.targetPath);

        for (const dirPath of sortedDirs) {
            if (dirPath === normalizedTarget) continue; // 坚决不删除 targetPath 自身

            const folder = this.app.vault.getAbstractFileByPath(dirPath);
            if (!(folder instanceof TFolder) || folder.children.length !== 0) continue;
            const contents = await this.app.vault.adapter.list(dirPath);
            if (contents.files.length || contents.folders.length) continue;
            if (!this.isCurrent(binding, ticket)) return;
            if (this.app.vault.getAbstractFileByPath(dirPath) !== folder || folder.children.length) continue;
            this.authority.beginFinal(ticket);
            try {
                await this.app.vault.trash(folder, false);
            } finally {
                this.authority.finishFinal(ticket);
            }
        }

        if (!this.isCurrent(binding, ticket)) return;

        // 7. 处理之前不在 vault 中但记录在 fileStates 中的死项
        if (binding.fileStates) {
            for (const relativePath of Object.keys(binding.fileStates)) {
                if (!FilterMatcher.isFileAccepted(relativePath, config)) {
                    delete binding.fileStates[relativePath];
                }
            }
        }

        // 8. 更新已生效指纹并落盘
        binding.appliedFilterHash = currentFilterHash;
        await this.store.save();

        // 9. 明确的用户反馈提示
        if (prunedCount > 0 && typeof Notice !== "undefined") {
            new Notice(localize("[SmartMD] 筛选规则已生效，已从知识库移出 {0} 篇受排除文档", prunedCount));
        }
    }

    async pause(id: string): Promise<void> {
        const binding = this.bindings().find((item) => item.id === id);
        if (!binding) return;
        const stopped = this.authority.stop(binding);
        binding.status = "stopping";
        await this.store.save();
        await stopped;
        binding.status = "paused";
        await this.store.save();
    }

    async resume(id: string): Promise<void> {
        const binding = this.bindings().find((item) => item.id === id);
        if (!binding || this.running.has(binding.id)) return;
        if (binding.recoveryInProgress) {
            new Notice(localize("请在恢复区继续上次未完成的恢复。"));
            return;
        }
        // A resume button is not an authorization grant for an unconfirmed
        // legacy binding or a source/target scope that changed.
        const approvedScope = `${binding.externalPath}|${binding.targetPath}`;
        if (binding.confirmed !== true || binding.confirmationScope !== approvedScope) {
            await this.authority.isolate(binding);
            binding.status = "paused";
            binding.lastError = "绑定未获可信授权或同步范围已改变；保持暂停。请重新核查并明确确认绑定范围，不能复用旧许可。";
            await this.store.save();
            return;
        }
        try {
            await this.assertBindingRoot(binding);
            if (binding.firstImportPending) {
                const files = await this.scanExternal(binding.externalPath, binding.filterConfig);
                await this.openImportPreview(binding.externalPath, binding.nickname, binding.targetPath, files,
                    binding.filterConfig, undefined, binding);
                return;
            }
            await this.scanExternal(binding.externalPath, binding.filterConfig, true);
            const completedRoot = await this.fs.promises.stat(binding.externalPath);
            if (!completedRoot.isDirectory()) throw new Error("外部同步根目录不可用");
        } catch (error) {
            await this.authority.stop(binding);
            binding.status = "offline";
            binding.lastError = error instanceof Error
                ? error.message
                : "外部同步根目录不可用。完整重扫前不会恢复。";
            await this.store.save();
            return;
        }
        this.authority.confirm(binding);
        binding.confirmationScope = `${binding.externalPath}|${binding.targetPath}`;
        binding.status = "active";
        binding.lastError = "";
        await this.store.save();
        await this.syncBinding(binding);
    }

    async remove(id: string): Promise<void> {
        const binding = this.bindings().find((item) => item.id === id);
        if (!binding) return;
        const stopped = this.authority.stop(binding);
        binding.status = "stopping";
        await this.store.save();
        await stopped;
        if ((binding.recoveryItems || []).length) {
            this.recoveryArchives().push({
                ...binding,
                id: uid("detached"),
                bindingId: binding.id,
                detached: true,
                detachedAt: Date.now(),
                status: "detached",
                confirmed: false,
                runAllowed: false,
                recoveryItems: [...(binding.recoveryItems || [])],
            });
        }
        const index = this.bindings().findIndex((item) => item.id === id);
        if (index >= 0) this.bindings().splice(index, 1);
        await this.store.save();
        new Notice(localize("已解除“{0}”的绑定。其他同步项未受影响，外部原文件夹和知识库副本均已保留", binding.nickname));
    }

    private validatedHiddenMarkdown(pathValue: string): string {
        const path = normalizePath(pathValue);
        if ((!path.startsWith(".suite-recovery/") && !path.startsWith(".suite-staging/")) ||
            !path.endsWith(".md") || path.split("/").some((part) =>
                !part || part === "." || part === ".." || part.includes("\\\\"))) {
            throw new Error("拒绝访问非同步范围的隐藏备份路径");
        }
        return path;
    }

    private async readHiddenMarkdown(pathValue: string): Promise<string> {
        const path = this.validatedHiddenMarkdown(pathValue);
        const indexed = this.app.vault.getAbstractFileByPath(path);
        if (indexed instanceof TFile) return this.app.vault.read(indexed);
        const adapter: any = this.app.vault.adapter;
        if (typeof adapter.read !== "function" || !(await adapter.exists(path))) {
            throw new Error("隐藏恢复正文缺失或不可读取");
        }
        return adapter.read(path);
    }

    private async createHiddenMarkdown(pathValue: string, content: string): Promise<void> {
        const path = this.validatedHiddenMarkdown(pathValue);
        await this.ensureVaultFolder(path);
        if (await this.app.vault.adapter.exists(path)) throw new Error("隐藏恢复目标已存在，不覆盖");
        await this.app.vault.create(path, content);
        if (await digest(await this.readHiddenMarkdown(path)) !== await digest(content)) {
            throw new Error("隐藏恢复内容物理读回失败，禁止正式覆盖");
        }
    }

    private async removeHiddenMarkdown(pathValue: string): Promise<void> {
        const path = this.validatedHiddenMarkdown(pathValue);
        const indexed = this.app.vault.getAbstractFileByPath(path);
        if (indexed instanceof TFile) {
            if (path.startsWith(".suite-recovery/deletions/") && this.app.fileManager?.trashFile) {
                await this.app.fileManager.trashFile(indexed);
            } else {
                await this.app.vault.delete(indexed, true);
            }
        } else if (await this.app.vault.adapter.exists(path)) {
            await this.app.vault.adapter.remove(path);
        }
        if (await this.app.vault.adapter.exists(path)) throw new Error("隐藏文件磁盘清理失败");
    }

    private async makeConflict(
        binding: ExternalFolderBinding,
        relativePath: string,
        externalContent: string | null,
        vaultContent: string | null,
        ticket: RunTicket,
    ): Promise<any> {
        const conflictId = uid("conflict");
        const stagingRoot = normalizePath(`.suite-staging/conflicts/${binding.id}/${ticket.id}/${conflictId}`);
        const root = normalizePath(`.suite-recovery/conflicts/${binding.id}/${conflictId}`);
        const stagedExternal = stagingRoot + "/external.md";
        const stagedVault = stagingRoot + "/vault.md";
        await this.createHiddenMarkdown(stagedExternal, externalContent || "");
        await this.createHiddenMarkdown(stagedVault, vaultContent || "");
        if (!this.isCurrent(binding, ticket)) {
            throw new Error("同步已停止，冲突内容仅保留在隔离暂存区");
        }
        const fresh = await this.currentPair(binding, relativePath);
        if ((fresh.external?.content ?? null) !== externalContent || (fresh.vault?.content ?? null) !== vaultContent) {
            throw new Error("冲突内容已变化，需要重新确认");
        }
        this.authority.beginFinal(ticket);
        const created: string[] = [];
        try {
            const first = root + "/external.md";
            created.push(first);
            await this.createHiddenMarkdown(first, externalContent || "");
            const second = root + "/vault.md";
            created.push(second);
            await this.createHiddenMarkdown(second, vaultContent || "");
            if (!this.isCurrent(binding, ticket)) {
                throw new Error("同步已停止，未生成新的冲突副本");
            }
            await this.removeHiddenMarkdown(stagedExternal);
            await this.removeHiddenMarkdown(stagedVault);
        } catch (error) {
            for (const path of created) await this.removeHiddenMarkdown(path).catch(() => {});
            throw error;
        }
        return {
            id: conflictId,
            relativePath,
            externalCopy: `${root}/external.md`,
            vaultCopy: `${root}/vault.md`,
            externalExists: externalContent !== null,
            vaultExists: vaultContent !== null,
            externalHash: externalContent === null ? "" : await digest(externalContent),
            vaultHash: vaultContent === null ? "" : await digest(vaultContent),
            createdAt: Date.now(),
        };
    }

    private conflictMatches(conflict: any, pair: {
        external: ScannedFile | null;
        vault: { file: TFile; content: string; hash: string } | null;
    }): boolean {
        const expectedExternalExists = conflict.externalExists !== false;
        const expectedVaultExists = conflict.vaultExists !== false;
        return Boolean(pair.external) === expectedExternalExists
            && Boolean(pair.vault) === expectedVaultExists
            && (!pair.external || pair.external.hash === conflict.externalHash)
            && (!pair.vault || pair.vault.hash === conflict.vaultHash);
    }

    private async cleanupConflictCopies(conflict: any): Promise<void> {
        for (const path of [conflict.externalCopy, conflict.vaultCopy]) {
            await this.removeHiddenMarkdown(path);
        }
    }

    private siblingPath(relativePath: string, label: string): string {
        const slash = relativePath.lastIndexOf("/");
        const dot = relativePath.lastIndexOf(".");
        const hasExtension = dot > slash;
        const stem = hasExtension ? relativePath.slice(0, dot) : relativePath;
        const extension = hasExtension ? relativePath.slice(dot) : ".md";
        return `${stem} (${label})${extension}`;
    }

    private async keepBoth(
        binding: ExternalFolderBinding,
        conflict: any,
        externalContent: string,
        vaultContent: string,
        ticket: RunTicket,
    ): Promise<void> {
        const stagingRoot = normalizePath(
            `.suite-staging/conflicts/${binding.id}/${ticket.id}/${conflict.id}/keep-both`,
        );
        const stagedForVault = stagingRoot + "/to-vault.md";
        const stagedForExternal = stagingRoot + "/to-external.md";
        // Preflight failures (name collisions, stale decisions) and later
        // partial commits must not leave untracked hidden staging copies.
        return withStagingCleanup(async () => {
            await this.createHiddenMarkdown(stagedForVault, externalContent);
            await this.createHiddenMarkdown(stagedForExternal, vaultContent);
            const vaultRelativePath = this.siblingPath(conflict.relativePath, "外部版本");
            const externalRelativePath = this.siblingPath(conflict.relativePath, "知识库版本");
            const vaultVisiblePath = normalizePath(`${binding.targetPath}/${vaultRelativePath}`);
            const externalVisiblePath = this.path.join(
                binding.externalPath,
                ...externalRelativePath.split("/"),
            );
            const stillBound = async (): Promise<boolean> => {
                if (!this.isCurrent(binding, ticket)) return false;
                const pair = await this.currentPair(binding, conflict.relativePath);
                return pair.external?.hash === conflict.externalHash
                    && pair.vault?.hash === conflict.vaultHash;
            };
            if (!await stillBound()) {
                throw new Error("冲突内容或运行许可已变化，保留双方未执行");
            }
            if (
                this.app.vault.getAbstractFileByPath(vaultVisiblePath)
                || await this.fs.promises.stat(externalVisiblePath).then(() => true).catch(() => false)
            ) {
                throw new Error("保留双方的目标副本已存在，未覆盖任何内容");
            }

            binding.status = "syncing";
            binding.lastError = "正在完成“保留双方”";
            await this.store.save();
            this.authority.beginFinal(ticket);
            let createdVault: TFile | null = null;
            let createdExternal = false;
            const previousConflicts = [...(binding.conflicts || [])];
            const previousFileState = binding.fileStates?.[conflict.relativePath];
            try {
                if (!await stillBound()) throw new Error("最终落地前状态已变化");
                await this.ensureVaultFolder(vaultVisiblePath);
                createdVault = await this.app.vault.create(
                    vaultVisiblePath,
                    await this.readHiddenMarkdown(stagedForVault),
                );
                if (!await stillBound()) throw new Error("第一份副本完成后状态已变化");
                await this.fs.promises.mkdir(this.path.dirname(externalVisiblePath), { recursive: true });
                await this.fs.promises.writeFile(
                    externalVisiblePath,
                    await this.readHiddenMarkdown(stagedForExternal),
                    { encoding: "utf8", flag: "wx" },
                );
                createdExternal = true;
                if (!await stillBound()) throw new Error("第二份副本完成后状态已变化");

                binding.conflicts = previousConflicts.filter((item: any) => item.id !== conflict.id);
                binding.fileStates = binding.fileStates || {};
                binding.fileStates[conflict.relativePath] = {
                    externalHash: conflict.externalHash,
                    vaultHash: conflict.vaultHash,
                };
                binding.status = binding.conflicts.length ? "conflict" : "active";
                binding.lastError = "";
                await this.store.save();

                await this.removeHiddenMarkdown(stagedForVault);
                await this.removeHiddenMarkdown(stagedForExternal);
                await this.cleanupConflictCopies(conflict);
            } catch (error) {
                if (createdExternal) {
                    await this.fs.promises.unlink(externalVisiblePath).catch(() => {});
                }
                if (createdVault) {
                    await this.app.fileManager.trashFile(createdVault).catch(() => {});
                }
                binding.conflicts = previousConflicts;
                binding.fileStates = binding.fileStates || {};
                if (previousFileState) {
                    binding.fileStates[conflict.relativePath] = previousFileState;
                } else {
                    delete binding.fileStates[conflict.relativePath];
                }
                if (this.isCurrent(binding, ticket)) {
                    binding.status = "conflict";
                    binding.lastError = error instanceof Error ? error.message : "保留双方未完成";
                    await this.store.save();
                }
                throw error;
            }
        }, async () => {
            let stagingCleanupError: unknown = null;
            for (const stagePath of [stagedForVault, stagedForExternal]) {
                try {
                    await this.removeHiddenMarkdown(stagePath);
                } catch (error) {
                    if (!stagingCleanupError) stagingCleanupError = error;
                }
            }
            if (stagingCleanupError) {
                throw new Error("保留双方的隐藏暂存未能彻底清理：" + String(stagingCleanupError));
            }
        });
    }

    async resolveConflict(bindingId: string, conflictId: string, choice: "external" | "vault" | "both"): Promise<void> {
        const existing = this.syncJobs.get(bindingId);
        if (existing) return await existing;
        const job = this.performResolveConflict(bindingId, conflictId, choice);
        this.syncJobs.set(bindingId, job);
        try {
            await job;
        } finally {
            if (this.syncJobs.get(bindingId) === job) this.syncJobs.delete(bindingId);
        }
    }

    private async performResolveConflict(bindingId: string, conflictId: string, choice: "external" | "vault" | "both"): Promise<void> {
        const binding = this.bindings().find((item) => item.id === bindingId);
        const conflict = binding?.conflicts?.find((item: any) => item.id === conflictId);
        if (!binding || !conflict || !this.canRun(binding)) return;
        const ticket = this.authority.start(binding, `${binding.externalPath}|${binding.targetPath}`);
        try {
        const externalContent = await this.readHiddenMarkdown(conflict.externalCopy);
        const vaultContent = await this.readHiddenMarkdown(conflict.vaultCopy);
        const fresh = await this.currentPair(binding, conflict.relativePath);
        this.authority.require(ticket);
        if (!this.conflictMatches(conflict, fresh)) {
            const replacement = await this.makeConflict(
                binding,
                conflict.relativePath,
                fresh.external?.content ?? null,
                fresh.vault?.content ?? null,
                ticket,
            );
            await this.cleanupConflictCopies(conflict);
            Object.assign(conflict, replacement);
            binding.status = "conflict";
            await this.store.save();
            new Notice(localize("冲突出现后内容再次变化，原选择已失效，请重新确认。"), 8000);
            return;
        }
        const externalExists = conflict.externalExists !== false;
        const vaultExists = conflict.vaultExists !== false;
        if (!externalExists || !vaultExists) {
            if (!externalExists && !vaultExists) {
                delete binding.fileStates?.[conflict.relativePath];
            } else if (choice === "both") {
                (binding.fileStates ??= {})[conflict.relativePath] = {
                    externalExists,
                    vaultExists,
                    externalHash: conflict.externalHash,
                    vaultHash: conflict.vaultHash,
                };
            } else if (choice === "external" && !externalExists) {
                if (fresh.vault) {
                    await this.createRecovery(binding, conflict.relativePath, fresh.vault.content, "vault");
                    this.authority.require(ticket);
                    if (!this.conflictMatches(conflict, await this.currentPair(binding, conflict.relativePath))) {
                        throw new Error("删除版本在最终落地前再次变化，旧选择已失效");
                    }
                    this.authority.beginFinal(ticket);
                    await this.app.fileManager.trashFile(fresh.vault.file);
                }
                delete binding.fileStates?.[conflict.relativePath];
            } else if (choice === "vault" && !vaultExists) {
                if (fresh.external) {
                    const recovery = await this.createRecovery(binding, conflict.relativePath, fresh.external.content, "external");
                    recovery.externalBackupPath = await this.stageExternalDelete(
                        binding,
                        conflict.relativePath,
                        fresh.external.absolutePath,
                        () => this.isCurrent(binding, ticket),
                        () => this.authority.beginFinal(ticket),
                    );
                }
                delete binding.fileStates?.[conflict.relativePath];
            } else {
                const selectedContent = choice === "external"
                    ? fresh.external?.content
                    : fresh.vault?.content;
                if (selectedContent === undefined) throw new Error("所选版本已删除，请重新选择");
                if (!fresh.vault) await this.stageVaultWrite(binding, conflict.relativePath, selectedContent, ticket);
                if (!fresh.external) {
                    await this.atomicWrite(
                        this.path.join(binding.externalPath, ...conflict.relativePath.split("/")),
                        selectedContent,
                        () => this.isCurrent(binding, ticket),
                        async () => this.conflictMatches(conflict, await this.currentPair(binding, conflict.relativePath)),
                        () => this.authority.beginFinal(ticket),
                    );
                }
                const selectedHash = await digest(selectedContent);
                (binding.fileStates ??= {})[conflict.relativePath] = {
                    externalHash: selectedHash,
                    vaultHash: selectedHash,
                };
            }
            binding.conflicts = (binding.conflicts || []).filter((item: any) => item.id !== conflict.id);
            binding.status = binding.conflicts.length ? "conflict" : "active";
            binding.lastError = "";
            await this.cleanupConflictCopies(conflict);
            await this.store.save();
            return;
        }
        if (choice === "both") {
            await this.keepBoth(
                binding,
                conflict,
                externalContent,
                vaultContent,
                ticket,
            );
            return;
        }
        const vaultPath = normalizePath(`${binding.targetPath}/${conflict.relativePath}`);
        const externalPath = this.path.join(binding.externalPath, ...conflict.relativePath.split("/"));
        if (choice === "external") {
            await this.stageVaultWrite(
                binding,
                conflict.relativePath,
                externalContent,
                ticket,
                async () => {
                    const current = await this.currentPair(binding, conflict.relativePath);
                    return current.external?.hash === conflict.externalHash && current.vault?.hash === conflict.vaultHash;
                },
            );
        } else if (choice === "vault") {
            await this.atomicWrite(
                externalPath,
                vaultContent,
                () => this.isCurrent(binding, ticket),
                async () => {
                    const current = await this.currentPair(binding, conflict.relativePath);
                    return current.external?.hash === conflict.externalHash && current.vault?.hash === conflict.vaultHash;
                },
                () => this.authority.beginFinal(ticket),
                { binding, relativePath: conflict.relativePath },
            );
        } else {
            const copyPath = vaultPath.replace(/\.md$/i, `.external-${Date.now()}.md`);
            await this.ensureVaultFolder(copyPath);
            this.authority.require(ticket);
            await this.app.vault.create(copyPath, externalContent);
            await this.atomicWrite(
                externalPath.replace(/\.md$/i, `.vault-${Date.now()}.md`),
                vaultContent,
                () => this.isCurrent(binding, ticket),
                async () => true,
                () => this.authority.beginFinal(ticket),
            );
        }
        if (!this.authority.isFinalizing(ticket)) this.authority.require(ticket);
        binding.conflicts = (binding.conflicts || []).filter((item: any) => item.relativePath !== conflict.relativePath);
        const resolvedHash = await digest(choice === "external" ? externalContent : vaultContent);
        binding.fileStates = binding.fileStates || {};
        binding.fileStates[conflict.relativePath] = { externalHash: resolvedHash, vaultHash: resolvedHash };
        binding.status = binding.conflicts.length ? "conflict" : "active";
        binding.lastError = "";
        await this.store.save();
        } finally {
            this.authority.finishFinal(ticket);
        }
    }

    private recoveryScope(binding: ExternalFolderBinding): string {
        return this.pathKey(binding.canonicalExternalPath || binding.externalPath);
    }

    private async recoveryDirectory(binding: ExternalFolderBinding, create: boolean): Promise<string> {
        const base = process.env.LOCALAPPDATA;
        const vault = (this.app.vault.adapter as { getBasePath?: () => string }).getBasePath?.();
        if (!base || !this.path.isAbsolute(base) || !vault) throw new Error("恢复区位置不可用");
        const local = await this.fs.promises.realpath(base);
        const vaultRoot = await this.fs.promises.realpath(vault);
        const scope = this.recoveryScope(binding);
        const key = await digest(JSON.stringify([this.pathKey(vaultRoot), scope, binding.bindingId || binding.id]));
        const root = this.path.join(local, "SmartMD", "Recovery", key);
        if ([vaultRoot, scope, binding.externalPath].some(dir => inside(dir, root, this.path))) {
            throw new Error("恢复区必须位于两个同步目录之外");
        }
        let dir = local;
        for (const part of ["SmartMD", "Recovery", key]) {
            dir = this.path.join(dir, part);
            if (create) await this.fs.promises.mkdir(dir).catch((error: NodeJS.ErrnoException) => {
                if (error.code !== "EEXIST") throw error;
            });
            const stat = await this.fs.promises.lstat(dir);
            if (!stat.isDirectory() || stat.isSymbolicLink() ||
                this.pathKey(await this.fs.promises.realpath(dir)) !== this.pathKey(dir)) {
                throw new Error("恢复区目录遇到链接或路径变化");
            }
        }
        return root;
    }

    private recoveryFileName(binding: ExternalFolderBinding, id: string): string {
        const owner = String(binding.bindingId || binding.id || "");
        if (!/^[a-zA-Z0-9_-]+$/.test(owner) || !/^[a-zA-Z0-9_-]+$/.test(id)) throw new Error("恢复路径身份不可信");
        return owner + "_" + id + ".md";
    }

    private async readRecoveryContent(binding: ExternalFolderBinding, item: any): Promise<string> {
        const id = String(item.id || "");
        const owner = String(binding.bindingId || binding.id || "");
        const name = this.recoveryFileName(binding, id);
        if (!/^[a-f0-9]{64}$/i.test(String(item.contentHash || ""))) {
            throw new Error("旧恢复记录缺少可信SHA-256，保留原档案并拒绝危险恢复");
        }
        let content: string;
        if (item.storage === "local-v1") {
            if (item.storagePath !== name) throw new Error("恢复路径身份不可信");
            const file = this.path.join(await this.recoveryDirectory(binding, false), name);
            const stat = await this.fs.promises.lstat(file);
            if (!stat.isFile() || stat.isSymbolicLink() ||
                this.pathKey(await this.fs.promises.realpath(file)) !== this.pathKey(file)) throw new Error("恢复路径身份不可信");
            content = await this.fs.promises.readFile(file, "utf8");
        } else {
            if (item.storage || item.storagePath !== ".suite-recovery/deletions/" + owner + "/" + id + ".md") {
                throw new Error("恢复路径身份不可信");
            }
            content = await this.readHiddenMarkdown(item.storagePath);
        }
        if (await digest(content) !== item.contentHash) throw new Error("恢复档案哈希校验失败");
        return content;
    }

    async previewRecovery(bindingId: string, recoveryId: string): Promise<string> {
        const binding = this.knownBindings().find(entry => entry.id === bindingId || entry.bindingId === bindingId);
        const item = binding?.recoveryItems?.find((entry: any) => entry.id === recoveryId);
        if (!item) throw new Error("恢复记录不存在");
        return this.readRecoveryContent(binding, item);
    }

    private createRecovery(binding: ExternalFolderBinding, relativePath: string, content: string, source: "external" | "vault", overwrite = false): Promise<any> {
        const job = this.recoveryQueue.then(() => this.writeRecovery(binding, relativePath, content, source, overwrite));
        this.recoveryQueue = job.then(() => undefined, () => undefined);
        return job;
    }

    private async writeRecovery(binding: ExternalFolderBinding, relativePath: string, content: string, source: "external" | "vault", overwrite: boolean): Promise<any> {
        if (!this.knownBindings().includes(binding)) throw new Error("恢复档案绑定已变化");
        const records: any[] = binding.recoveryItems ||= [];
        const contentHash = await digest(content);
        const duplicate = records.find((item: any) => item.storage === "local-v1" &&
            item.relativePath === relativePath && item.contentHash === contentHash);
        if (duplicate) await this.readRecoveryContent(binding, duplicate);
        const root = await this.recoveryDirectory(binding, true);
        const maxBytes = 512 * 1024 * 1024;
        const contentBytes = new TextEncoder().encode(content).byteLength;
        if (contentBytes > maxBytes) throw new RecoveryCapacityError("恢复区已满");
        const entries: string[] = await this.fs.promises.readdir(root);
        let count = entries.length;
        let bytes = 0;
        for (const entry of entries) {
            const stat = await this.fs.promises.lstat(this.path.join(root, entry));
            if (!stat.isFile() || stat.isSymbolicLink()) throw new Error("恢复区目录存在无法核验的文件");
            bytes += stat.size;
        }
        const canRetire = (item: any) => {
            if (item === duplicate || item.storage !== "local-v1" || this.pinnedRecoveries.has(item) ||
                item.protected || !Number.isFinite(item.replacedAt) || item.replacedAt <= 0) return false;
            if (item.replacementVerified === true) return true;
            // Older builds marked a replacement before reading the result back.
            const baseline = binding.fileStates?.[item.relativePath];
            return Boolean(baseline?.externalHash && baseline.externalHash === baseline.vaultHash
                && baseline.externalHash !== item.contentHash && baseline.lastDeepHashAt >= item.replacedAt);
        };
        const existingCount = count;
        const existingBytes = bytes;
        const retiring: { item: any; size: number }[] = [];
        const additionalCount = duplicate ? 0 : 1;
        const additionalBytes = duplicate ? 0 : contentBytes;
        const overCapacity = () => count + additionalCount > 100 || bytes + additionalBytes > maxBytes;
        if (overCapacity()) {
            const eligible = records.filter(canRetire)
                .sort((a, b) => (a.deletedAt || a.verifiedAt) - (b.deletedAt || b.verifiedAt));
            for (const entry of eligible) {
                if (!overCapacity()) break;
                if (!entries.includes(entry.storagePath)) continue;
                const stored = await this.readRecoveryContent(binding, entry).catch(() => undefined);
                if (stored === undefined) continue;
                const size = new TextEncoder().encode(stored).byteLength;
                bytes -= size;
                count--;
                retiring.push({ item: entry, size });
            }
            if (overCapacity()) throw new RecoveryCapacityError("恢复区已满");
        }
        const retire = async (entry: any): Promise<void> => {
            try {
                await this.readRecoveryContent(binding, entry);
                if (!canRetire(entry)) throw new Error("备份需要继续保留");
                await this.fs.promises.unlink(this.path.join(root, entry.storagePath));
                records.splice(records.indexOf(entry), 1);
                await this.store.save();
            } catch (error) {
                throw new RecoveryCapacityError(error instanceof Error ? error.message : String(error));
            }
        };
        // A previous cleanup failure may have left one extra backup. Clear it before adding another.
        let occupied = existingCount;
        let occupiedBytes = existingBytes;
        while (occupied > 100 || occupiedBytes > maxBytes) {
            const entry = retiring.shift()!;
            await retire(entry.item);
            occupied--;
            occupiedBytes -= entry.size;
        }
        let item = duplicate;
        if (duplicate) {
            if (overwrite) {
                delete duplicate.replacedAt;
                delete duplicate.replacementVerified;
            } else duplicate.protected = true;
        } else {
            const id = uid("recovery");
            const storagePath = this.recoveryFileName(binding, id);
            await this.fs.promises.writeFile(this.path.join(root, storagePath), content, { encoding: "utf8", flag: "wx" });
            item = { id, relativePath, source, deletedAt: Date.now(), storagePath, storage: "local-v1",
                verifiedAt: Date.now(), contentHash, contentBytes, protected: !overwrite };
            await this.readRecoveryContent(binding, item);
            records.push(item);
        }
        await this.store.save();
        // Keep the old backups until the replacement backup itself is verified and registered.
        for (const entry of retiring) await retire(entry.item);
        return item;
    }

    async restore(bindingId: string, recoveryId: string): Promise<void> {
        if (this.organizeHold) throw new Error("请先处理未完成的知识库整理。");
        const binding = this.knownBindings().find((item) =>
            item.id === bindingId || item.bindingId === bindingId);
        const item = binding?.recoveryItems?.find((entry: any) => entry.id === recoveryId);
        if (!binding || !item) return;
        if (this.syncJobs.has(binding.id) || this.running.has(binding.id)) throw new Error("同步正在运行，请稍后恢复");
        this.pinnedRecoveries.add(item);
        const job = this.withOrganizerBackground(() => this.performRestore(binding, item), true);
        this.syncJobs.set(binding.id, job);
        try { await job; } finally {
            this.pinnedRecoveries.delete(item);
            if (this.syncJobs.get(binding.id) === job) this.syncJobs.delete(binding.id);
        }
    }

    private async performRestore(binding: ExternalFolderBinding, item: any): Promise<void> {
        // Approval for one recovery file must never renew an unconfirmed,
        // paused, detached or scope-changed binding's ongoing sync license.
        if (binding.recoveryInProgress && binding.recoveryInProgress !== item.id) {
            throw new Error(localize("请在恢复区继续上次未完成的恢复。"));
        }
        if (!this.bindingAuthorized(binding)) {
            binding.lastError = "绑定没有有效的当前同步授权，已保留恢复档案；请重新确认绑定范围。";
            await this.store.save();
            throw new Error(binding.lastError);
        }
        const canonical = await this.canonicalPath(binding.externalPath).catch(() => "");
        const expectedCanonical = binding.canonicalExternalPath || binding.externalPath;
        if (!canonical || this.pathKey(canonical) !== this.pathKey(expectedCanonical)) {
            binding.lastError = "原外部路径当前无法确认，恢复记录已保留待重试。";
            await this.store.save();
            throw new Error(binding.lastError);
        }
        const content = await this.readRecoveryContent(binding, item);
        const storedHash = item.contentHash;
        const relativePath = item.relativePath;
        if (!FilterMatcher.isFileAccepted(relativePath, binding.filterConfig)) throw new Error("恢复目标已被当前同步规则排除");
        await this.assertBindingRoot(binding);
        const current = await this.currentPair(binding, relativePath);
        if (!await confirmOperation(this.app, localize("恢复“{0}”到两端原位置？现有版本会先保存到恢复区。", relativePath))) return;
        if (!this.bindingAuthorized(binding)) throw new Error("恢复操作授权已失效，未写入任何目标");
        const approvedExternal = current.external || undefined;
        let approvedVault = current.vault || undefined;
        const validate = async () => this.samePair(approvedExternal, approvedVault, await this.currentPair(binding, relativePath));
        if (!(await validate())) throw new Error("恢复目标在用户确认期间发生变化，已拒绝覆盖并保留恢复档案");
        const ticket = this.authority.start(binding, binding.externalPath + "|" + binding.targetPath);
        this.recoveryTickets.add(ticket);
        const displaced: any[] = [];
        try {
            // Preflight both backups before the first write to either side.
            if (approvedExternal && approvedExternal.hash !== storedHash) {
                const backup = await this.createRecovery(binding, relativePath, approvedExternal.content, "external", true);
                this.pinnedRecoveries.add(backup);
                displaced.push(backup);
            }
            if (approvedVault && approvedVault.hash !== storedHash) {
                const backup = await this.createRecovery(binding, relativePath, approvedVault.content, "vault", true);
                this.pinnedRecoveries.add(backup);
                displaced.push(backup);
            }
            if (!(await validate())) throw new Error("恢复目标在用户确认期间发生变化，已拒绝覆盖并保留恢复档案");
            binding.recoveryInProgress = item.id;
            await this.store.save();
            this.authority.require(ticket);
            if (approvedVault?.hash !== storedHash) {
                await this.stageVaultWrite(binding, relativePath, content, ticket, validate);
                const after = await this.currentPair(binding, relativePath);
                if (after.vault?.hash !== storedHash || after.external?.hash !== approvedExternal?.hash) {
                    throw new Error("恢复中目标版本发生变化，已保留恢复档案");
                }
                approvedVault = after.vault || undefined;
            }
            if (approvedExternal?.hash !== storedHash) {
                await this.atomicWrite(this.path.join(binding.externalPath, ...relativePath.split("/")),
                    content, () => this.isCurrent(binding, ticket), validate, () => this.authority.beginFinal(ticket),
                    { binding, relativePath });
            }
            const verified = await this.currentPair(binding, relativePath);
            if (verified.vault?.hash !== storedHash || verified.external?.hash !== storedHash) {
                throw new Error("恢复后读回不一致；已保留恢复记录");
            }
            const previousState = binding.fileStates?.[relativePath];
            (binding.fileStates ||= {})[relativePath] = { externalHash: storedHash, vaultHash: storedHash };
            const previousRestoredAt = item.restoredAt;
            item.restoredAt = Date.now();
            delete binding.recoveryInProgress;
            binding.status = "active";
            binding.lastError = "";
            try { await this.store.save(); } catch (error) {
                if (previousState) binding.fileStates[relativePath] = previousState;
                else delete binding.fileStates[relativePath];
                item.restoredAt = previousRestoredAt;
                binding.recoveryInProgress = item.id;
                throw error;
            }
        } catch (error) {
            if (binding.recoveryInProgress === item.id) {
                binding.status = "paused";
                binding.lastError = localize("恢复未完整完成，已暂停同步并保留两端备份。") + " " + localizeMessage(String((error as Error)?.message || error));
                await this.store.save();
            }
            throw error;
        } finally {
            for (const backup of displaced) this.pinnedRecoveries.delete(backup);
            this.recoveryTickets.delete(ticket);
            this.authority.finishFinal(ticket);
        }
    }

    async exportRecoveryToNewNote(bindingId: string, recoveryId: string): Promise<string> {
        if (this.organizeHold) throw new Error(localize("知识库正在整理，完成后可继续。"));
        const release = await this.acquireOrganizerBackground?.();
        if (release === null) throw new Error(localize("知识库正在整理，完成后可继续。"));
        try {
            return await this.performExportRecovery(bindingId, recoveryId);
        } finally {
            await release?.();
        }
    }

    private async performExportRecovery(bindingId: string, recoveryId: string): Promise<string> {
        const binding = this.knownBindings().find((b: any) => b.id === bindingId || b.bindingId === bindingId);
        const item = binding?.recoveryItems?.find((r: any) => r.id === recoveryId);
        if (!item) throw new Error("恢复记录不存在");
        const content = await this.readRecoveryContent(binding, item);
        const folder = normalizePath("恢复的外部笔记");
        const safePart = safeName(this.path.basename(item.relativePath)).replace(/\.md$/i, "");
        const output = normalizePath(folder + "/" + safePart + "-" + item.id + ".md");
        if (this.app.vault.getAbstractFileByPath(output)) {
            throw new Error("恢复目标已存在，不覆盖当前内容");
        }
        await this.ensureVaultFolder(output);
        const created = await this.app.vault.create(output, content);
        if (await digest(await this.app.vault.read(created)) !== item.contentHash) {
            throw new Error("导出文件验证失败，恢复档案继续保留");
        }
        item.exportedAt = Date.now();
        item.exportPath = output;
        await this.store.save();
        return output;
    }

    async confirmRecoveryResolved(bindingId: string, recoveryId: string): Promise<void> {
        const binding = this.knownBindings().find((entry: any) =>
            entry.id === bindingId || entry.bindingId === bindingId);
        const item = binding?.recoveryItems?.find((entry: any) => entry.id === recoveryId);
        if (!item || !(item.restoredAt || item.exportedAt) || !item.verifiedAt) {
            throw new Error("恢复或独立导出尚未完成并验证，不能标记已解决");
        }
        item.resolvedAt = Date.now();
        await this.store.save();
    }

    async protectRemoteDelete(vaultPath: string, readOnly = false): Promise<boolean> {
        for (const binding of this.bindings()) {
            const prefix = `${normalizePath(binding.targetPath)}/`;
            if (!normalizePath(vaultPath).startsWith(prefix)) continue;
            const relPath = vaultPath.slice(prefix.length);
            const file = this.app.vault.getAbstractFileByPath(vaultPath);
            if (!(file instanceof TFile) || file.extension.toLowerCase() !== "md") continue;
            // A corrupt or unsafe persisted include rule must not turn off
            // external-folder protection for an in-scope Vault document.
            if (binding.filterConfig && FilterMatcher.validateConfig(binding.filterConfig).length) {
                if (readOnly) return true;
                await this.authority.pause(binding);
                binding.status = "paused";
                binding.lastError = "筛选规则不安全，已暂停并阻止跨域删除；请重新确认规则。";
                await this.store.save();
                return true;
            }
            if (!FilterMatcher.isFileAccepted(relPath, binding.filterConfig)) continue;
            if (readOnly) return true;
            // Revoke external execution before any fallible recovery write.
            // A failed backup must not leave the binding actively syncing.
            await this.authority.pause(binding);
            binding.status = "paused";
            binding.lastError = "收到其他设备的删除请求，已暂停并等待恢复副本核验。";
            await this.store.save();
            try {
                await this.createRecovery(binding, relPath,
                    await this.app.vault.cachedRead(file), "vault");
            } catch (error) {
                binding.lastError = "跨模块删除保护已暂停，但恢复副本保存失败；请核查后重新确认。";
                try { await this.store.save(); } catch { /* Report the original recovery failure even if the status could not be saved. */ }
                throw error;
            }
            binding.lastError = "收到其他设备的删除请求，已停在恢复区等待确认。";
            await this.store.save();
            return true;
        }
        return false;
    }

    async markLegacyBindingsPaused(): Promise<void> {
        for (const binding of this.bindings()) {
            if (binding.confirmed !== true) {
                await this.authority.isolate(binding);
                binding.status = "paused";
            }
        }
        return this.store.save();
    }

    dispose(): void {
        void this.authority.shutdown();
    }

    private isCurrent(binding: ExternalFolderBinding, ticket: RunTicket): boolean {
        return this.authority.isCurrent(ticket)
            && ticket.state === binding
            && (this.canRun(binding)
                || (this.firstImportTicket === ticket || this.recoveryTickets.has(ticket)) && this.bindingAuthorized(binding))
            && this.knownBindings().includes(binding);
    }

    private canRun(binding: ExternalFolderBinding): boolean {
        return !binding.recoveryInProgress && !binding.firstImportPending
            && this.firstImportTicket?.state !== binding && this.bindingAuthorized(binding);
    }

    private bindingAuthorized(binding: ExternalFolderBinding): boolean {
        return this.authority.canRun(binding)
            && binding.confirmationScope === `${binding.externalPath}|${binding.targetPath}`;
    }

    private async assertSafeExternalRelativePath(binding: ExternalFolderBinding, relativePath: string): Promise<void> {
        const parts = relativePath.replace(/\\/g, "/").split("/");
        if (!parts.length || parts.some((part) =>
            !part || part === "." || part === ".." || part.includes(":")) ||
            !relativePath.toLowerCase().endsWith(".md")) {
            throw new Error("外部相对路径不安全，已拒绝读写");
        }
        if (isHiddenNotePath(relativePath)) throw new Error(localize("隐藏文件和文件夹不参与同步。"));
        await this.assertBindingRoot(binding);
        const resolved = this.path.resolve(binding.externalPath, ...parts);
        if (!inside(binding.externalPath, resolved, this.path) ||
            this.pathKey(resolved) === this.pathKey(binding.externalPath)) {
            throw new Error("外部路径越过授权目录边界");
        }
        let current = binding.externalPath;
        for (let i = 0; i < parts.length; i++) {
            current = this.path.join(current, parts[i]);
            const stat = await this.fs.promises.lstat(current).catch((err: any) => {
                if (err?.code === "ENOENT") return null;
                throw err;
            });
            if (stat?.isSymbolicLink() || (i < parts.length - 1 && stat && !stat.isDirectory())) {
                throw new Error("外部路径包含链接或意外文件类型，拒绝跨目录操作");
            }
        }
    }

    private async recycleMissingExternalMirror(
        binding: ExternalFolderBinding,
        relativePath: string,
        baseline: any,
        observed: Awaited<ReturnType<ExternalSyncService["currentPair"]>>,
        ticket: RunTicket,
    ): Promise<boolean> {
        if (!observed.vault || observed.external) return false;
        const adapter = this.app.vault.adapter as typeof this.app.vault.adapter & { getBasePath?: () => string };
        const base = adapter.getBasePath?.();
        if (!base || typeof adapter.trashSystem !== "function") return false;
        const path = observed.vault.file.path;
        const root = await this.fs.promises.realpath(base);
        const absolute = this.path.resolve(root, path);
        if (!inside(root, absolute, this.path)) return false;
        const physical = await this.fs.promises.realpath(absolute).catch((error: NodeJS.ErrnoException) => {
            if (error.code === "EACCES" || error.code === "EPERM") return null;
            return this.externalObservationError(error);
        });
        if (!physical || this.pathKey(physical) !== this.pathKey(absolute)) return false;
        if (!this.isCurrent(binding, ticket)) return false;

        // If the app exits during the OS move, never recycle a copy the user may have restored.
        this.authority.beginFinal(ticket);
        (binding.fileStates ??= {})[relativePath] = { ...baseline, systemRecycleStarted: true };
        await this.store.save();
        let recycled = false;
        let pathStillExists = true;
        try {
            const current = await this.currentPair(binding, relativePath);
            if (current.external || current.vault?.file !== observed.vault.file || current.vault.hash !== observed.vault.hash) {
                throw new ExternalVersionChangedError("移入回收站前，外部文件或知识库副本发生变化");
            }
            if (this.isCurrent(binding, ticket)) {
                recycled = await adapter.trashSystem(path).catch(() => false);
                if (!recycled) pathStillExists = await adapter.exists(path).catch(() => false);
            }
            return recycled;
        } finally {
            if (recycled) delete binding.fileStates?.[relativePath];
            else if (pathStillExists) (binding.fileStates ??= {})[relativePath] = baseline;
            await this.store.save();
        }
    }

    private externalObservationError(this:void, error: NodeJS.ErrnoException): never {
        if (error.code === "ENOENT") throw new ExternalVersionChangedError("文件在读取期间被移动或替换");
        throw error;
    }

    private async currentPair(binding: ExternalFolderBinding, relativePath: string): Promise<{
        external: ScannedFile | null;
        vault: { file: TFile; content: string; hash: string } | null;
    }> {
        const root = await this.fs.promises.stat(binding.externalPath).catch(() => null);
        if (!root?.isDirectory()) throw new Error("外部同步根目录不可访问");
        await this.assertSafeExternalRelativePath(binding, relativePath);
        const absolutePath = this.path.join(binding.externalPath, ...relativePath.split("/"));
        const externalContent = await this.readExternalMarkdown(absolutePath).catch((error: any) => {
            if (error?.code === "ENOENT") return null;
            throw error;
        });
        const external = externalContent === null ? null : {
            relativePath,
            absolutePath,
            content: externalContent,
            hash: await digest(externalContent),
            ...await this.fs.promises.stat(absolutePath).then((stat: any) => ({ mtimeMs: Math.floor(stat.mtimeMs), size: stat.size })).catch(this.externalObservationError),
        };
        const vaultPath = normalizePath(`${binding.targetPath}/${relativePath}`);
        const file = this.app.vault.getAbstractFileByPath(vaultPath);
        const vault = file instanceof TFile
            ? await this.app.vault.read(file).then(async (content: string) => ({
                file,
                content,
                hash: await digest(content),
            })).catch(this.externalObservationError)
            : null;
        return { external, vault };
    }

    private samePair(
        expectedExternal: ScannedFile | undefined,
        expectedVault: { file: TFile; content: string; hash: string } | undefined,
        current: {
            external: ScannedFile | null;
            vault: { file: TFile; content: string; hash: string } | null;
        },
    ): boolean {
        return (expectedExternal ? current.external?.hash === expectedExternal.hash : current.external === null)
            && (expectedVault ? current.vault?.hash === expectedVault.hash : current.vault === null);
    }

    private async readExternalMarkdown(file: string): Promise<string> {
        const bytes: Uint8Array = await this.fs.promises.readFile(file);
        return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    }

    private async replaceExternalWithBackup(staged: string, target: string, backup: string, expectedHash: string): Promise<void> {
        const systemRoot = process.env.SystemRoot;
        if (!Platform.isWin || !systemRoot || !this.path.isAbsolute(systemRoot)) throw new Error("Windows 文件安全替换不可用");
        const executable = this.path.join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
        // Keep the displaced file if another process can still write to it.
        // Delete under a handle that denies write access, after comparing raw bytes.
        const script = [
            "$ErrorActionPreference = 'Stop'",
            "[IO.File]::Replace($env:SMARTMD_STAGED, $env:SMARTMD_TARGET, $env:SMARTMD_BACKUP)",
            "$stream = [IO.File]::Open($env:SMARTMD_BACKUP, 'Open', 'Read', [IO.FileShare]::Read -bor [IO.FileShare]::Delete)",
            "$sha = [Security.Cryptography.SHA256]::Create()",
            "try {",
            "  $hash = [BitConverter]::ToString($sha.ComputeHash($stream)).Replace('-', '')",
            "  if ($hash -eq $env:SMARTMD_EXPECTED_HASH) { [IO.File]::Delete($env:SMARTMD_BACKUP) }",
            "} finally { $sha.Dispose(); $stream.Dispose() }",
        ].join("\n");
        const encoded = Buffer.from(script, "utf16le").toString("base64");
        const execFile = (require("child_process") as typeof import("child_process")).execFile;
        await new Promise<void>((resolve, reject) => {
            execFile(executable, ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", encoded], {
                windowsHide: true, timeout: 15000,
                env: { ...process.env, SMARTMD_STAGED: staged, SMARTMD_TARGET: target, SMARTMD_BACKUP: backup, SMARTMD_EXPECTED_HASH: expectedHash },
            }, error => error ? reject(new Error("Windows 文件替换未确认，已保留可用备份")) : resolve());
        });
    }

    private async atomicWrite(
        destination: string,
        content: string,
        permit: () => boolean = () => true,
        validate: () => Promise<boolean> = async () => true,
        enterFinal: () => void = () => {},
        backupContext?: { binding: ExternalFolderBinding; relativePath: string },
    ): Promise<void> {
        await this.fs.promises.mkdir(this.path.dirname(destination), { recursive: true });
        const readOriginal = async (): Promise<string | null> => {
            try {
                return await this.readExternalMarkdown(destination);
            } catch (error: any) {
                if (error?.code === "ENOENT") return null;
                throw error; // permissions failure is never "missing file"
            }
        };
        const original = await readOriginal();
        const temporary = destination + ".smartkeep-stage-" + uid("commit") + ".tmp";
        let temporaryMayBeOurs = false;
        return withStagingCleanup(async () => {
            // Exclusive create means EEXIST refers to someone else's file.
            // Other write errors may leave partial bytes that must be cleaned.
            try {
                await this.fs.promises.writeFile(temporary, content, { encoding: "utf8", flag: "wx" });
                temporaryMayBeOurs = true;
            } catch (error: any) {
                if (error?.code !== "EEXIST") temporaryMayBeOurs = true;
                throw error;
            }
            if (!permit()) throw new Error("同步已停止，暂存内容未进入正式文件");
            if (!(await validate())) {
                throw new ExternalVersionChangedError("文件在正式写入前发生变化");
            }
            if (await readOriginal() !== original) {
                throw new ExternalVersionChangedError("目标文件在准备写入期间变化，拒绝覆盖");
            }
            let backup: any;
            let expectedHash = "";
            if (original !== null) {
                if (!backupContext) throw new Error("目标已有文件，缺少可核验的恢复位置");
                backup = await this.createRecovery(backupContext.binding, backupContext.relativePath, original, "external", true);
                expectedHash = await digest(original);
            }
            if (!permit()) throw new Error("同步已停止，暂存内容未进入正式文件");
            if (!(await validate()) || await readOriginal() !== original) {
                throw new ExternalVersionChangedError("正式提交前原文件又发生变化，保留原件并撤销写入");
            }
            enterFinal();
            if (original !== null) {
                // Atomic replace on the same volume: original path always remains
                // visible as either the old complete bytes or the new complete bytes.
                const rollback = temporary + ".original";
                try {
                    await this.replaceExternalWithBackup(temporary, destination, rollback, expectedHash);
                    if (await this.fs.promises.lstat(rollback).catch((error: NodeJS.ErrnoException) => {
                        if (error.code === "ENOENT") return null;
                        throw error;
                    })) {
                        const replaced = await this.readExternalMarkdown(rollback);
                        await this.createRecovery(backupContext!.binding, backupContext!.relativePath, replaced, "external");
                        throw new Error("提交时发现外部文件有新修改，新版本已存入恢复区，请核对");
                    }
                } catch (error) {
                    if (await this.fs.promises.lstat(rollback).catch(() => null)) {
                        throw new Error(localize("外部替换需要核对，原始字节保留在：{0}", rollback));
                    }
                    throw error;
                }
            } else {
                // Atomic exclusive creation; no race with a new external file.
                // Unsupported filesystems fail closed instead of using unsafe copy.
                await this.fs.promises.link(temporary, destination);
            }
            const committed = await this.fs.promises.readFile(destination, "utf8").catch((error: NodeJS.ErrnoException) => {
                if (error.code === "ENOENT") throw new ExternalVersionChangedError("同步后外部文件被移走", content);
                throw error;
            });
            if (committed !== content) {
                throw new ExternalVersionChangedError("提交后外部文件再次发生变化", content);
            }
            if (backup) {
                backup.replacedAt = Date.now();
                backup.replacementVerified = true;
            }
        }, async () => {
            if (temporaryMayBeOurs) {
                try {
                    await this.fs.promises.unlink(temporary);
                } catch (error: any) {
                    if (error?.code !== "ENOENT") {
                        throw new Error("外部临时文件清理失败：" + String(error?.message || error));
                    }
                }
            }
        });
    }

    private async stageVaultWrite(
        binding: ExternalFolderBinding,
        relativePath: string,
        content: string,
        ticket: RunTicket,
        validate: () => Promise<boolean> = async () => true,
        createOnly = false,
    ): Promise<void> {
        const stagingPath = normalizePath(`.suite-staging/external/${binding.id}/${ticket.id}/${uid("write")}.md`);
        await this.ensureVaultFolder(stagingPath);
        try {
            // Even a staging create that partially writes and then throws
            // must enter the physical cleanup finally block.
            await this.app.vault.create(stagingPath, content);
            this.authority.require(ticket);
            if (!this.knownBindings().includes(binding)) throw new Error("同步项已解除绑定，暂存内容未落地");
            if (!(await validate())) throw new ExternalVersionChangedError("最终复核发现双方再次变化，暂存内容未落地");
            if (!this.isCurrent(binding, ticket)) throw new Error("同步身份或范围已变化，暂存内容未落地");
            const vaultPath = normalizePath(`${binding.targetPath}/${relativePath}`);
            const current = this.app.vault.getAbstractFileByPath(vaultPath);
            let backup: any;
            if (current instanceof TFile) {
                if (createOnly) throw new ExternalVersionChangedError("首次导入时知识库目标已出现，已保留原文件");
                // Every overwritten Vault version enters the verified recovery registry.
                const currentContent = await this.app.vault.read(current);
                backup = await this.createRecovery(binding, relativePath, currentContent, "vault", true);
                if (!(await validate()) || await this.app.vault.read(current) !== currentContent) {
                    throw new ExternalVersionChangedError("知识库原稿在备份之后发生变化，拒绝覆盖");
                }
                this.authority.beginFinal(ticket);
                await this.app.vault.process(current, latest => {
                    if (!this.isCurrent(binding, ticket) || latest !== currentContent ||
                        this.app.vault.getAbstractFileByPath(vaultPath) !== current) {
                        throw new ExternalVersionChangedError("知识库原稿在备份之后发生变化，拒绝覆盖");
                    }
                    return content;
                });
            } else {
                await this.ensureVaultFolder(vaultPath);
                const adapter = this.app.vault.adapter as { getBasePath?: () => string };
                const base = adapter.getBasePath?.();
                if (!base) throw new Error("无法核实Windows物理根");
                const root = await this.fs.promises.realpath(base);
                const staged = this.path.resolve(root, stagingPath);
                const destination = this.path.resolve(root, vaultPath);
                const parent = this.path.dirname(destination);
                if (!inside(root, destination, this.path) || !inside(root, staged, this.path) ||
                    this.pathKey(await this.fs.promises.realpath(staged)) !== this.pathKey(staged) ||
                    this.pathKey(await this.fs.promises.realpath(parent)) !== this.pathKey(parent)) {
                    throw new Error("无法核实Windows物理根");
                }
                if (!(await validate())) throw new ExternalVersionChangedError("最终复核发现双方再次变化，暂存内容未落地");
                this.authority.beginFinal(ticket);
                try {
                    await this.fs.promises.link(staged, destination);
                } catch (error) {
                    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
                    throw new ExternalVersionChangedError(localize("知识库目标文件已存在，已保留原文件：{0}", relativePath));
                }
                // The desktop Vault may index the exclusive create asynchronously.
                for (let wait = 0; wait < 40 && !this.app.vault.getAbstractFileByPath(vaultPath); wait++) {
                    await new Promise(resolve => window.setTimeout(resolve, 25));
                }
            }
            const landed = this.app.vault.getAbstractFileByPath(vaultPath);
            if (!(landed instanceof TFile)) throw new Error("知识库提交后无法找到目标文件");
            const committed = await this.app.vault.read(landed).catch((error: NodeJS.ErrnoException) => {
                if (error.code === "ENOENT") throw new ExternalVersionChangedError("同步后知识库文件被移走", content);
                throw error;
            });
            if (committed !== content) {
                throw new ExternalVersionChangedError("提交后知识库文件再次发生变化", content);
            }
            if (backup) {
                backup.replacedAt = Date.now();
                backup.replacementVerified = true;
            }
        } finally {
            // 落实 BL-EXT-009 与终审要求：在 finally 块中强制底层物理销毁暂存文件
            await this.removeCommittedExternalStage(stagingPath);
        }
    }

    private async removeCommittedExternalStage(stagingPath: string): Promise<void> {
        const parts = stagingPath.split("/");
        if (
            parts.length !== 5
            || parts[0] !== ".suite-staging"
            || parts[1] !== "external"
            || !parts[4].endsWith(".md")
            || parts.some((part) => !part || part === "." || part === ".." || part.includes("\\"))
        ) {
            throw new Error("拒绝清理非本次外部同步暂存路径");
        }

        const adapter = this.app.vault.adapter;
        try {
            const indexed = this.app.vault.getAbstractFileByPath(stagingPath);
            if (indexed instanceof TFile) {
                await this.app.vault.delete(indexed, true);
            } else if (await adapter.exists(stagingPath)) {
                // DataAdapter can address hidden files which getAbstractFileByPath
                // cannot resolve in a real Obsidian vault.
                await adapter.remove(stagingPath);
            }
            if (await adapter.exists(stagingPath)) {
                throw new Error("存储适配器未实际移除暂存文件");
            }
        } catch (error: any) {
            // The official Markdown may already have been committed. Make the
            // partial outcome explicit and stop the binding from claiming
            // successful synchronization instead of silently leaking copies.
            throw new Error(`暂存文件清理失败，目标正文可能已写入，请核对版本：${String(error.message || error)}`);
        }
    }

    private async stageExternalDelete(
        binding: ExternalFolderBinding,
        relativePath: string,
        source: string,
        permit: () => boolean,
        enterFinal: () => void = () => {},
        expectedHash?: string,
    ): Promise<string> {
        const recoveryRoot = this.path.join(binding.externalPath, ".smartkeep-recovery");
        await this.fs.promises.mkdir(recoveryRoot, { recursive: true });
        const target = this.path.join(
            recoveryRoot,
            `${Date.now()}-${relativePath.replace(/[\\/:*?"<>|]/g, "_")}.bak`,
        );
        if (!permit()) throw new Error("运行许可已撤销，删除未落地");
        await this.assertSafeExternalRelativePath(binding, relativePath);
        if (expectedHash && await digest(await this.fs.promises.readFile(source, "utf8")) !== expectedHash) {
            throw new Error("外部文件在删除确认后变化，拒绝按旧版本移动");
        }
        enterFinal();
        await this.fs.promises.rename(source, target);
        return target;
    }

    private async ensureVaultFolder(filePath: string): Promise<void> {
        const slash = normalizePath(filePath).lastIndexOf("/");
        if (slash < 0) return;
        const folder = filePath.slice(0, slash);
        const parts = normalizePath(folder).split("/");
        let current = "";
        for (const part of parts) {
            current = current ? `${current}/${part}` : part;
            if (!(await this.app.vault.adapter.exists(current))) await this.app.vault.createFolder(current);
        }
    }
}
