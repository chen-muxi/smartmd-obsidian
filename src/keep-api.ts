import { localize } from "./localization";
import { requestUrl } from "obsidian";
import { SmartMDStore, sha256Text } from "./core";
import { newId } from "./types";
import type { AccessKind, KeepLibrary } from "./keep-vault";

const callback = "obsidian://smartmd-library";
const secret = "note-sync-device";
const client = "smartmd";
type Site = KeepLibrary["site"];
export type LibraryOption = {library_id:string; name:string; mode:"sync"; mode_epoch:string};
export interface SetupUI {
    vaultName: string;
    choose(options:LibraryOption[]): Promise<LibraryOption|"new"|null>;
    approve(name:string, items:unknown[], site:Site): Promise<boolean>;
}
type Token = {
    access_token: string; refresh_token: string; expires_in: number; expires: number;
    library_id: string; device_id: string; mode: "sync" | "publish_only"; mode_epoch: string; site: Site;
};

function encode(bytes: Uint8Array): string {
    return btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function id(value: string): string {
    if (typeof value !== "string" || !/^[\w-]{1,256}$/.test(value)) throw new Error(localize("SmartKeep 返回的标识无效"));
    return value;
}

function base(site: Site) {
    if (site !== "me" && site !== "cn") throw new Error(localize("未知站点"));
    return "https://smartkeep." + site + "/api/v1/note-sync";
}

export class KeepError extends Error {
    constructor(public status: number, public code: string) {
        super(status===403 && code==="NOTE_SYNC_TRIAL_REQUIRED" ? localize("当前账号尚未开通此同步方式，请核对登录站点和账号") :
            status===409 && code==="OVERLAPPING_RELEASE" ? localize("发布范围重叠，请刷新后查看已有分享") : ({
            401: localize("请重新授权设备"), 403: localize("当前授权不允许此操作"), 404: localize("站点暂未开放该接口或对象已失效"),
            409: localize("云端状态已改变，请重新核对"), 410: localize("需要重新读取云端快照"),
            412: localize("版本冲突，已保留两端内容"), 413: localize("超过上传限制"), 429: localize("请求受限，请稍后重试"),
            507: localize("云端空间不足")
        } as Record<number,string>)[status] || localize("SmartKeep 请求失败 ") + status + " " + code);
    }
}

async function json(url: string, method: string, body?: unknown, headers: Record<string,string> = {}) {
    const result = await requestUrl({
        url, method, headers, contentType: "application/json",
        body: body === undefined ? undefined : JSON.stringify(body), throw: false
    });
    if (result.status === 204) return {};
    if (result.status < 200 || result.status >= 300) {
        let code = "";
        try { code = result.json.code || ""; } catch { /* Keep the HTTP status when the error body is not JSON. */ }
        throw new KeepError(result.status, code);
    }
    return result.json;
}

export class KeepApi {
    private pending?: { url: string; state: string; verifier: string; site: Site; expires: number };
    private action?: { state:string; finish:(code?:string)=>void };
    handleAction(params: Record<string,string>) {
        if (!this.action || this.action.state !== params.state) return false;
        this.action.finish(params.error ? undefined : params.action_code);
        return true;
    }
    cancelAction() { this.action?.finish(); }

    private refreshing?: Promise<Token>;
    constructor(private store: SmartMDStore) {}

    preferredSite(): Site {
        return this.store.settings.local.interfaceLanguage === "zh-CN" ? "cn" : "me";
    }

    get pendingSite(): Site | undefined {
        return this.pending && this.pending.expires > Date.now() ? this.pending.site : undefined;
    }

    private expiration?: number;

    get authorizationUrl() {
        return this.pendingSite ? this.pending?.url : undefined;
    }

    cancelAuthorization() {
        window.clearTimeout(this.expiration);
        this.pending = undefined;
    }

    async authorize(site: Site, expired?:()=>void) {
        const capabilities = await json(base(site)+"/setup/capabilities","GET");
        if (capabilities.setup_version !== 1) throw new Error(localize("当前站点暂不支持预览连接"));
        if (this.store.switchingKeep) throw new Error(localize("正在连接 SmartKeep"));
        const verifier = encode(crypto.getRandomValues(new Uint8Array(48)));
        const state = encode(crypto.getRandomValues(new Uint8Array(32)));
        const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
        if (!this.store.settings.local.keep && site !== this.preferredSite()) return;
        this.cancelAuthorization();
        this.expiration = window.setTimeout(() => {
            if (this.pending?.state !== state) return;
            this.cancelAuthorization();
            expired?.();
        },600000);
        const params = new URLSearchParams({
            flow:"setup", client_id: client, redirect_uri: callback, state, code_challenge_method: "S256",
            code_challenge: encode(new Uint8Array(digest))
        });
        const url = base(site) + "/authorize?" + params.toString();
        this.pending = { url, state, verifier, site, expires: Date.now() + 600000 };
        try { window.open(url, "_blank"); }
        catch { /* The waiting screen still offers the same one-time URL. */ }
    }

    private async token(site: Site, body: object): Promise<Token> {
        const data = await json(base(site) + "/token", "POST", { client_id: client, ...body },
            { "Idempotency-Key": newId("token") });
        return this.deviceToken(site,data);
    }

    private deviceToken(site:Site,data:any): Token {
        id(data.library_id);
        id(data.device_id);
        id(data.mode_epoch);
        if (!data.access_token || !data.refresh_token || !(data.expires_in > 0) ||
            data.mode !== "sync") throw new Error(localize("设备授权不完整"));
        return { ...data, site, expires: Date.now() + data.expires_in * 1000 };
    }

    private async setup(site:Site, body:object, ui:SetupUI, previous?:KeepLibrary) {
        const grant = await json(base(site)+"/token","POST",{client_id:client,...body},{"Idempotency-Key":newId("token")});
        if (grant.site!==site || grant.scope!=="setup" || !grant.access_token || !(grant.expires_in>0))
            throw new Error(localize("授权已过期，请重新连接"));
        const headers = {Authorization:"Bearer "+grant.access_token};
        const url = base(site)+"/setup";
        let confirmed = false;
        try {
            const libraries:LibraryOption[] = (await json(url+"/libraries","GET",undefined,headers)).libraries;
            if (!Array.isArray(libraries) || libraries.some(o=>o.mode!=="sync" || !id(o.library_id) || !id(o.mode_epoch) ||
                typeof o.name!=="string" || !o.name.trim()) || new Set(libraries.map(o=>o.library_id)).size!==libraries.length)
                throw new Error(localize("SmartKeep 返回的标识无效"));
            const selected = previous ? libraries.find(o=>o.library_id===previous.library) :
                libraries.length ? await ui.choose(libraries) : "new";
            if (previous && (!selected || selected==="new" || previous.site!==site || previous.epoch!==selected.mode_epoch))
                throw new Error(localize("请使用当前知识库和原模式重新授权"));
            if (!selected) return null;
            const target = selected==="new" ? {library_name:ui.vaultName} : {library_id:selected.library_id};
            const items:unknown[] = [], pages = new Set<string>();
            let page:any;
            do {
                const page_token:string|undefined = page?.next_page_token || undefined;
                if (page_token && pages.has(page_token)) throw new Error(localize("云端目录信息不完整，请重新预览"));
                if (page_token) pages.add(page_token);
                page = await json(url+"/preview","POST",{...target,page_token},headers);
                if (!Array.isArray(page.items) || (selected==="new" ? page.items.length : page.mode_epoch!==selected.mode_epoch))
                    throw new Error(localize("云端目录信息不完整，请重新预览"));
                items.push(...page.items);
            } while (page.next_page_token);
            if (!page.preview_token) throw new Error(localize("云端目录信息不完整，请重新预览"));
            if (!await ui.approve(selected==="new"?ui.vaultName:selected.name,items,site)) return null;
            if (this.store.settings.local.keep!==previous || (!previous && site!==this.preferredSite()))
                throw new Error(localize("授权已过期，请重新连接"));
            const data = await json(url+"/confirm","POST",{...target,preview_token:page.preview_token},
                {...headers,"Idempotency-Key":newId("setup")});
            confirmed = true;
            const token = this.deviceToken(site,data);
            if (selected!=="new" && (token.library_id!==selected.library_id || token.mode_epoch!==selected.mode_epoch))
                throw new Error(localize("请使用当前知识库和原模式重新授权"));
            return token;
        } finally {
            if (!confirmed) await json(url,"DELETE",undefined,headers).catch(()=>{});
        }
    }

    async connect(params: Record<string,string>, ui:SetupUI): Promise<KeepLibrary|null> {
        const pending = this.pending;
        if (pending && pending.state === params.state && params.error) {
            this.cancelAuthorization();
            throw new Error(localize("本次授权未通过，原有连接不变。"));
        }
        if (!pending || pending.state !== params.state || !params.code || Date.now() >= pending.expires ||
            (!this.store.settings.local.keep && pending.site !== this.preferredSite()))
            throw new Error(localize("授权已过期，请重新连接"));
        this.cancelAuthorization();
        const previous = this.store.settings.local.keep;
        if (previous && (previous.transition || previous.mode!=="B" || previous.site!==pending.site))
            throw new Error(localize("请使用当前知识库和原模式重新授权"));
        const token = await this.setup(pending.site, {
            grant_type: "authorization_code", code: params.code,
            redirect_uri: callback, code_verifier: pending.verifier
        },ui,previous);
        if (!token) return null;
        const mode = "B";
        if (!previous && pending.site !== this.preferredSite()) throw new Error(localize("授权已过期，请重新连接"));
        if (previous && (previous.site !== token.site || previous.library !== token.library_id ||
            previous.mode !== mode)) throw new Error(localize("请使用当前知识库和原模式重新授权"));
        if (previous && previous.epoch !== token.mode_epoch) {
            throw new Error(localize("库模式版本已改变，请核对并断开旧设备后重新连接"));
        }
        await this.store.setSecret(secret, JSON.stringify(token));
        return {
            bindings: [], releases: [], pendingKeys: {}, moves: {}, deleted: [], ...previous,
            mode, site: token.site, device: token.device_id, library: token.library_id,
            epoch: token.mode_epoch, cursor: "", paused: true
        };
    }

    async disconnect() {
        this.cancelAuthorization();
        await this.store.setSecret(secret, "");
    }

    async call(state: KeepLibrary, path: string, method = "GET", body?: unknown, revision?: string,
               action?: string, key?: string, preparation?: string, beforeSend?:()=>Promise<void>): Promise<any> {
        let token: Token = JSON.parse(this.store.getSecret(secret) || "null");
        const pending = state.transition;
        const recovery = pending?.recoveryEpoch;
        if (pending && recovery && (method !== "GET" || path !== "/operations/" +
            (pending.operation ? id(pending.operation) : "by-request-key/"+id(pending.key)))) throw new Error(localize("仅可核对迁移回执"));
        const valid = (t: Token) => t && t.site === state.site && t.library_id === state.library &&
            t.device_id === state.device && t.mode_epoch === (recovery || state.epoch) &&
            t.mode === (recovery ? pending!.target : state.mode === "B" ? "sync" : "publish_only");
        if (!valid(token)) throw new Error(localize("请重新授权当前库"));
        if (token.expires <= Date.now() + 30000) {
            this.refreshing ||= this.token(state.site, {
                grant_type: "refresh_token", refresh_token: token.refresh_token
            }).finally(() => { this.refreshing = undefined; });
            token = await this.refreshing;
            if (!valid(token) || this.store.settings.local.keep !== state) throw new Error(localize("库授权已改变"));
            await this.store.setSecret(secret, JSON.stringify(token));
        }
        if (this.store.settings.local.keep !== state) throw new Error(localize("库已切换"));
        const headers: Record<string,string> = {
            Authorization: "Bearer " + token.access_token, "X-Mode-Epoch": recovery || state.epoch
        };
        if (method !== "GET") headers["Idempotency-Key"] = key || newId("request");
        if (revision) headers["If-Match"] = revision;
        if (preparation) headers["X-Publish-Preparation"] = id(preparation);
        if (action) headers["X-Action-Token"] = action;
        if (beforeSend) {
            await beforeSend();
            if (!valid(token) || this.store.settings.local.keep!==state) throw new Error(localize("库授权已改变"));
        }
        const url = base(state.site) + "/libraries/" + id(state.library) + path;
        if (path==="/images/normalize") {
            const input = body as { mime:string; bytes:ArrayBuffer };
            if (method!=="POST" || state.mode!=="B" || state.paused ||
                !["image/png","image/jpeg","image/webp"].includes(input.mime)) throw new Error(localize("请先启用同步"));
            const response = await requestUrl({url,method,headers,contentType:input.mime,body:input.bytes,throw:false});
            if (response.status!==200) throw new KeepError(response.status,"IMAGE_NORMALIZATION_FAILED");
            const fields = new Map(Object.entries(response.headers).map(([k,v])=>[k.toLowerCase(),v]));
            return { bytes:response.arrayBuffer, sha256:fields.get("x-image-sha256"),
                mime:fields.get("content-type")?.split(";")[0], proof:fields.get("x-image-proof") };
        }
        return json(url,method,body,headers);
    }

    async receipt(state:KeepLibrary, key:string, action:"publish"|"access"|"unpublish"|"mode_transition", digest?:string) {
        const path = "/operations/by-request-key/"+id(key);
        let result;
        try {
            result = await this.call(state,path);
        } catch (error) {
            if (!(error instanceof KeepError) || error.status !== 404 || error.code !== "OPERATION_NOT_FOUND" ||
                !digest || state.transition?.recoveryEpoch) throw error;
            result = await this.call(state,path+"/seal","POST",{action,request_digest:digest});
        }
        if (result.request_key !== key || (action !== "mode_transition" && result.mode_epoch !== state.epoch) ||
            (result.state === "abandoned" && result.mode_epoch !== state.epoch))
            throw new Error(localize("操作回执与请求不匹配"));
        return result;
    }

    async explicit(state: KeepLibrary, action: string, target: object, path: string, body: object, key?: string, beforeSend?:()=>Promise<void>, access?:AccessKind) {
        if (this.action) throw new Error(localize("已有操作正在授权"));
        const verifier = encode(crypto.getRandomValues(new Uint8Array(48)));
        const nonce = encode(crypto.getRandomValues(new Uint8Array(32)));
        const bytes = JSON.stringify(body);
        const permit = await this.call(state, "/actions/authorize", "POST", {
            action, target, access_kind:access, method:"POST", path:new URL(base(state.site)).pathname + "/libraries/" + id(state.library) + path,
            request_digest: await sha256Text(bytes), redirect_uri:callback, state:nonce,
            code_challenge_method:"S256", code_challenge:encode(new Uint8Array(
                await crypto.subtle.digest("SHA-256",new TextEncoder().encode(verifier))))
        });
        const url = base(state.site) + "/libraries/" + id(state.library) + "/actions/authorize/" + id(permit.authorization_id);
        if (permit.authorize_url !== url || !(permit.expires_in > 0)) throw new KeepError(403,"invalid_confirmation");
        const code = await new Promise<string>((resolve,reject) => {
            const timer = window.setTimeout(() => this.cancelAction(), Math.min(600,permit.expires_in)*1000);
            this.action = {state:nonce, finish: value => {
                window.clearTimeout(timer);
                this.action = undefined;
                if (value) resolve(value);
                else reject(new KeepError(403,"cancelled"));
            }};
            try { window.open(url,"_blank"); } catch { this.cancelAction(); }
        });
        const proof = await this.call(state,"/actions/token","POST",{
            authorization_id:permit.authorization_id, action_code:code, code_verifier:verifier, redirect_uri:callback
        });
        if (!proof.action_token || !(proof.expires_in > 0)) throw new KeepError(403,"missing_confirmation");
        return this.call(state, path, "POST", JSON.parse(bytes), undefined, proof.action_token, key, undefined, beforeSend);
    }
}
