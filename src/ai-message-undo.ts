import { documentReviewChanges, applyReviewChanges, type ReviewChange } from "./ai-review-blocks";

export const undoLifetime = 72 * 60 * 60 * 1000;

export type NoteUndo = {
    id: string;
    creation?: number;
    identity?: string;
    path: string;
    before: string;
    after: string;
    reverse: ReviewChange[];
    expires: number;
    result?: string;
    applied?: boolean;
    undone?: boolean;
};

export class MessageUndoStore {
    private opening?: Promise<IDBDatabase>;

    constructor(private readonly vaultKey: string) {}

    private database(): Promise<IDBDatabase> {
        return this.opening ??= new Promise<IDBDatabase>((resolve, reject) => {
            const open = indexedDB.open("smartmd-ai-message-undo", 1);
            open.onupgradeneeded = () => {
                open.result.createObjectStore("notes", { keyPath: ["vaultKey", "id"] }).createIndex("expires", "expires");
            };
            open.onsuccess = () => resolve(open.result);
            open.onerror = () => reject(open.error ?? new Error("Unable to open the undo database"));
        }).catch(error => {
            this.opening = undefined;
            throw error;
        });
    }

    private async use<T>(mode: IDBTransactionMode, run: (notes: IDBObjectStore) => IDBRequest<T>): Promise<T> {
        const database = await this.database();
        return new Promise((resolve, reject) => {
            const transaction = database.transaction("notes", mode);
            const request = run(transaction.objectStore("notes"));
            transaction.oncomplete = () => resolve(request.result);
            transaction.onabort = () => reject(transaction.error ?? request.error ?? new Error("Undo transaction aborted"));
        });
    }

    async get(id: string): Promise<NoteUndo | undefined> {
        const record = await this.use<NoteUndo | undefined>("readonly", notes => notes.get([this.vaultKey, id]));
        return record && record.expires > Date.now() ? record : undefined;
    }

    async save(record: NoteUndo): Promise<void> {
        await this.use("readwrite", notes => notes.put({ ...record, vaultKey: this.vaultKey }));
    }

    async remove(id: string): Promise<void> {
        await this.use("readwrite", notes => notes.delete([this.vaultKey, id]));
    }

    async prune(): Promise<void> {
        const database = await this.database();
        return new Promise((resolve, reject) => {
            const transaction = database.transaction("notes", "readwrite");
            const request = transaction.objectStore("notes").index("expires").openCursor(IDBKeyRange.upperBound(Date.now()));
            request.onsuccess = () => {
                const cursor = request.result;
                if (cursor) {
                    cursor.delete();
                    cursor.continue();
                }
            };
            transaction.oncomplete = () => resolve();
            transaction.onabort = () => reject(transaction.error ?? request.error ?? new Error("Undo transaction aborted"));
        });
    }
}

function narrow(note: string, change: ReviewChange, endFirst = false): ReviewChange {
    let { from, to, insert } = change;
    let start = 0;
    let end = insert.length;
    const trimStart = () => {
        while (from < to && start < end && note[from] === insert[start]) {
            from++;
            start++;
        }
    };
    const trimEnd = () => {
        while (from < to && start < end && note[to - 1] === insert[end - 1]) {
            to--;
            end--;
        }
    };
    if (endFirst) {
        trimEnd();
        trimStart();
    } else {
        trimStart();
        trimEnd();
    }
    return { from, to, insert: insert.slice(start, end) };
}

function safeOrder(change: ReviewChange, undo: ReviewChange): "before" | "after" | undefined {
    if (change.from === change.to && undo.from === undo.to && change.from === undo.from) return;
    if (change.to <= undo.from) return "before";
    if (change.from >= undo.to && (undo.from !== undo.to || change.from !== undo.from)) return "after";
}

export function undoNoteText(record: NoteUndo, current: string): string | undefined {
    const { before, after, reverse } = record;
    if (current === before || current === record.result) return current;
    if (current === after) return before;
    const differences = documentReviewChanges(after, current);
    const later = differences.map(change => narrow(after, change));
    const earliest = differences.map(change => narrow(after, change, true));
    if (applyReviewChanges(after, later) !== current) return;
    const fullChange = { from: 0, to: after.length, insert: current };
    const firstPlacement = narrow(after, fullChange, true);
    const lastPlacement = narrow(after, fullChange);
    const ambiguousSpan = firstPlacement.from !== lastPlacement.from &&
        (!firstPlacement.insert || firstPlacement.from === firstPlacement.to);
    const shifted: ReviewChange[] = [];
    for (const change of reverse) {
        const chunk = after.slice(change.from, change.to);
        if (chunk && after.indexOf(chunk) !== after.lastIndexOf(chunk)) return;
        const undo = narrow(after, change);
        if (undo.from === undo.to && !undo.insert) continue;
        if (ambiguousSpan && safeOrder(firstPlacement, undo) !== safeOrder(lastPlacement, undo)) return;
        let distance = 0;
        for (const [index, edit] of later.entries()) {
            const order = safeOrder(edit, undo);
            if (!order || order !== safeOrder(earliest[index], undo)) return;
            if (order === "after") break;
            distance += edit.insert.length - (edit.to - edit.from);
        }
        const from = undo.from + distance;
        const to = undo.to + distance;
        if (current.slice(from, to) !== after.slice(undo.from, undo.to) ||
            shifted.length && from < shifted[shifted.length - 1].to) return;
        shifted.push({ from, to, insert: undo.insert });
    }
    return applyReviewChanges(current, shifted);
}
