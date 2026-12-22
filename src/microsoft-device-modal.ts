import { localize } from "./localization";
import { App, Modal, Notice, Platform } from "obsidian";
import { MicrosoftDeviceCodeChallenge } from "./microsoft-device-flow";

type DesktopHost = {
    shell?: { openExternal(url: string): Promise<void> };
    clipboard?: { writeText(text: string): void };
};

function desktopHost(): DesktopHost | undefined {
    if (!Platform.isDesktopApp) return;
    const host = window as Window & { require?: (name: "electron") => DesktopHost };
    return host.require?.("electron");
}

export async function openMicrosoftPage(url: string): Promise<void> {
    const shell = desktopHost()?.shell;
    if (shell?.openExternal) await shell.openExternal(url);
    else window.open(url, "_blank");
}

/** Ephemeral device-authorization dialog. Nothing is saved to plugin data. */
export class MicrosoftDeviceCodeModal extends Modal {
    private finished = false;
    private explicitlyCancelled = false;

    constructor(app: App, private cancelAuthorization: () => void) {
        super(app);
    }

    onOpen(): void {
        this.titleEl.setText(localize("登录微软账号 · OneDrive"));
        this.contentEl.empty();
        this.contentEl.createEl("p", {
            text: localize("正在向微软请求设备码，请稍候……"),
        });
    }

    showChallenge(challenge: MicrosoftDeviceCodeChallenge): void {
        const url = new URL(challenge.verificationUri);
        if (url.protocol !== "https:" ||
            !["www.microsoft.com", "microsoft.com"].includes(url.hostname)) {
            throw new Error("非微软官方验证地址已被阻止。");
        }
        const content = this.contentEl;
        content.empty();
        content.createEl("p", {
            text: localize("在微软官方网站完成验证。只输入此窗口生成的代码，不要使用别人发来的设备码。"),
        });
        content.createEl("p", { text: localize("第一步：打开微软验证页面") });
        const link = content.createEl("a", {
            text: challenge.verificationUri,
            href: challenge.verificationUri,
        });
        link.setAttribute("target", "_blank");
        link.setAttribute("rel", "noopener noreferrer");
        link.addEventListener("click", (event) => {
            event.preventDefault();
            void this.openVerificationPage(challenge.verificationUri);
        });
        link.addClass("smartmd-microsoft-link");
        const actions = content.createDiv({ cls: "smartmd-microsoft-actions" });
        const openButton = actions.createEl("button", { text: localize("打开微软验证页面") });
        openButton.addEventListener("click", () => {
            void this.openVerificationPage(challenge.verificationUri);
        });
        const copyLink = actions.createEl("button", { text: localize("复制验证链接") });
        const manual = content.createEl("input", { cls: "smartmd-microsoft-address" });
        manual.type = "text";
        manual.readOnly = true;
        manual.value = challenge.verificationUri;
        manual.setAttribute("aria-label", localize("微软验证链接"));
        manual.hidden = true;
        manual.addEventListener("click", () => manual.select());
        const copyVerificationLink = async () => {
            try {
                await this.writeClipboard(challenge.verificationUri);
                new Notice(localize("验证链接已复制，请粘贴到浏览器打开。"));
            } catch {
                if (!manual.isConnected) return;
                manual.hidden = false;
                manual.focus();
                manual.select();
                new Notice(localize("无法自动复制，请手动复制下方网址。"));
            }
        };
        copyLink.addEventListener("click", () => void copyVerificationLink());
        content.createEl("p", { text: localize("第二步：输入以下设备码并授权") });
        const code = content.createEl("p", { cls: "smartkeep-microsoft-device-user-code" });
        code.createEl("strong", { text: challenge.userCode });
        const copyButton = content.createEl("button", { text: localize("复制设备码") });
        copyButton.addEventListener("click", () => void this.copyCode(challenge.userCode));
        const minutes = Math.ceil(challenge.expiresIn / 60);
        content.createEl("p", {
            text: localize("设备码约 ") + minutes +
                localize(" 分钟内有效。完成微软网站授权后，Obsidian 会自动继续；关闭此窗口不会中断登录，可在设置面板随时取消。"),
        });
        content.createEl("p", {
            text: localize("权限为 User.Read、Files.ReadWrite.AppFolder，以及用于保持登录的 offline_access。成功后不会自动同步知识库。"),
        });
        const cancelButton = content.createEl("button", { text: localize("取消登录") });
        cancelButton.addEventListener("click", () => this.explicitCancel());
    }

    explicitCancel(): void {
        this.explicitlyCancelled = true;
        this.cancelAuthorization();
        this.close();
    }

    private async openVerificationPage(uri: string): Promise<void> {
        try {
            await openMicrosoftPage(uri);
        } catch {
            new Notice(localize("无法自动打开微软网页，请复制上方地址到浏览器。"));
        }
    }

    private async writeClipboard(text: string): Promise<void> {
        const clipboard = this.contentEl.ownerDocument.defaultView?.navigator.clipboard;
        if (clipboard?.writeText) {
            await clipboard.writeText(text);
            return;
        }
        const native = desktopHost()?.clipboard;
        if (!native?.writeText) throw new Error("clipboard unavailable");
        native.writeText(text);
    }

    private async copyCode(code: string): Promise<void> {
        try {
            await this.writeClipboard(code);
            new Notice(localize("设备码已复制。只在微软官方验证页面使用。"));
        } catch {
            new Notice(localize("无法复制设备码，请手动输入页面显示的代码。"));
        }
    }

    dismiss(): void {
        this.finished = true;
        this.close();
    }

    onClose(): void {
        this.contentEl.empty();
    }
}
