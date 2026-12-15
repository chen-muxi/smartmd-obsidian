// Cloud Connect never hands the source buffer to the transfer API.
export function pictureMime(path: string) {
    if (/\.jpe?g$/i.test(path)) return "image/jpeg";
    if (/\.png$/i.test(path)) return "image/png";
    if (/\.webp$/i.test(path)) return "image/webp";
    return "";
}

export const maxPictureInput = 32 * 1024 * 1024;

function stillImage(bytes: Uint8Array, type: string): boolean {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
    const tag = (offset:number) => String.fromCharCode(...bytes.subarray(offset, offset+4));
    if (type==="image/jpeg") return bytes[0]===255 && bytes[1]===216 && bytes[2]===255;
    const png = type==="image/png";
    if (png ? tag(0)!=="\x89PNG" || view.getUint32(4)!==0x0d0a1a0a
        : type!=="image/webp" || tag(0)!=="RIFF" || tag(8)!=="WEBP") return false;
    for (let offset=png ? 8 : 12;offset+8<=bytes.length;) {
        const code = tag(offset+(png ? 4 : 0));
        const length = view.getUint32(offset+(png ? 0 : 4), !png);
        if (code==="acTL" || code==="ANIM" || code==="ANMF" ||
            (code==="VP8X" && (bytes[offset+8]&2))) return false;
        if (png && code==="IDAT") return true;
        if (!png && (code==="VP8 " || code==="VP8L")) return true;
        offset += length + (png ? 12 : 8 + (length&1));
    }
    return false;
}

export async function compressPicture(source: ArrayBuffer, path: string, pixelLimit = Infinity): Promise<ArrayBuffer> {
    const mime = pictureMime(path);
    const input = new Uint8Array(source);
    if (!mime || source.byteLength<12 || source.byteLength>maxPictureInput || !stillImage(input,mime))
        throw new Error("Unsupported picture");
    const picture = await createImageBitmap(new Blob([source],{type:mime}));
    const canvas = document.createElement("canvas");
    try {
        const ctx = canvas.getContext("2d");
        if (!ctx || !picture.width || !picture.height) throw new Error("Image unavailable");
        let scale = Math.min(1,2048/Math.max(picture.width,picture.height),Math.sqrt(pixelLimit/(picture.width*picture.height)));
        for (let attempt=0;attempt<6;attempt++,scale*=0.78) {
            canvas.width = Math.max(1,Math.round(picture.width*scale));
            canvas.height = Math.max(1,Math.round(picture.height*scale));
            ctx.imageSmoothingQuality = "high";
            ctx.drawImage(picture,0,0,canvas.width,canvas.height);
            const blob: Blob | null = await new Promise<Blob|null>(resolve=>canvas.toBlob(resolve,mime,0.82));
            if (!blob || blob.type!==mime) throw new Error("Image encoder unavailable");
            if (blob.size>2*1024*1024) continue;
            const data = await blob.arrayBuffer();
            const output = new Uint8Array(data);
            if (output.length===input.length && input.every((b,i)=>b===output[i])) continue;
            return data;
        }
        throw new Error("Cannot produce compressed copy");
    } finally {
        picture.close();
        canvas.width = canvas.height = 0;
    }
}
