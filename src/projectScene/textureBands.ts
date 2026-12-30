import * as THREE from 'three';
import { rasterBytes, type RasterResources } from '../viewer/rasterResources';
import type { layoutPages } from './texturePages';

type Layout = NonNullable<ReturnType<typeof layoutPages>>;

// Only an uncommitted candidate can fail softly. Ownership, dimensions and
// disposal errors must still propagate through the renderer's hard stop.
const transferMessage = '画像を転送できません。3D表示を再試行してください。';
export class TextureTransferError extends Error {
  constructor(readonly reason: 'source' | 'transfer' | 'sync') {
    super(transferMessage);
  }
}
const failure = () => Error(transferMessage);
const options: ImageBitmapOptions = { premultiplyAlpha: 'none', colorSpaceConversion: 'none' };
const bandBytes = 4 * 1024 * 1024;

export function previewLevel(texture: THREE.Texture, width: number, height: number): number {
  if (!texture.generateMipmaps || texture.minFilter === THREE.LinearFilter ||
      texture.minFilter === THREE.NearestFilter || texture.channel !== 0 || texture.anisotropy !== 1) return 0;
  // A mip footprint must never straddle two bands. Keep odd sizes at the
  // finest level where both dimensions still divide exactly.
  const rowBytes = width * 4;
  let level = 0;
  while (Math.max(width, height) > 1024 && width % 2 === 0 && height % 2 === 0 &&
      rowBytes * 2 ** (level + 1) <= bandBytes) {
    width /= 2; height /= 2; level++;
  }
  return level;
}

function sampler(gl: WebGL2RenderingContext, texture: THREE.Texture) {
  function wrap(mode: THREE.Wrapping) {
    return mode === THREE.RepeatWrapping ? gl.REPEAT :
      mode === THREE.MirroredRepeatWrapping ? gl.MIRRORED_REPEAT : gl.CLAMP_TO_EDGE;
  }
  const filter = {
    [THREE.NearestFilter]: gl.NEAREST, [THREE.LinearFilter]: gl.LINEAR,
    [THREE.NearestMipmapNearestFilter]: gl.NEAREST_MIPMAP_NEAREST,
    [THREE.LinearMipmapNearestFilter]: gl.LINEAR_MIPMAP_NEAREST,
    [THREE.NearestMipmapLinearFilter]: gl.NEAREST_MIPMAP_LINEAR,
    [THREE.LinearMipmapLinearFilter]: gl.LINEAR_MIPMAP_LINEAR,
  };
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, wrap(texture.wrapS));
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, wrap(texture.wrapT));
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, filter[texture.minFilter]);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, filter[texture.magFilter]);
}

// Never keep a raw binding across an await or let Three's state shadow diverge.
function bound(gl: WebGL2RenderingContext, work: () => void) {
  const texture = gl.getParameter(gl.TEXTURE_BINDING_2D);
  const read = gl.getParameter(gl.READ_FRAMEBUFFER_BINDING);
  const stores = [gl.UNPACK_ALIGNMENT, gl.UNPACK_FLIP_Y_WEBGL, gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, gl.UNPACK_COLORSPACE_CONVERSION_WEBGL,
    gl.UNPACK_ROW_LENGTH, gl.UNPACK_SKIP_ROWS, gl.UNPACK_SKIP_PIXELS];
  const values = stores.map(key => gl.getParameter(key));
  try {
    for (const key of stores) gl.pixelStorei(key, key === gl.UNPACK_ALIGNMENT ? 4 : 0);
    work();
    if (gl.isContextLost() || gl.getError() !== gl.NO_ERROR) throw failure();
  } finally {
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, read);
    stores.forEach((key, i) => gl.pixelStorei(key, values[i]));
  }
}

// A fence cannot signal until control has returned to the browser. Yield
// once without chaining clamped timers, then back off if the GPU is busy.
function nextTask() {
  return new Promise<void>(resolve => {
    const { port1, port2 } = new MessageChannel();
    port1.onmessage = () => { port1.close(); port2.close(); resolve(); };
    port2.postMessage(null);
  });
}

// WebGL calls enqueue work. Bound outstanding driver uploads as well as JS bitmaps.
async function drain(gl: WebGL2RenderingContext, current: () => boolean) {
  const sync = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
  if (!sync) throw new TextureTransferError('sync');
  try {
    const started = performance.now();
    gl.flush();
    await nextTask();
    for (;;) {
      if (!current() || gl.isContextLost()) throw failure();
      const result = gl.clientWaitSync(sync, 0, 0);
      if (result === gl.ALREADY_SIGNALED || result === gl.CONDITION_SATISFIED) return;
      if (result !== gl.TIMEOUT_EXPIRED) throw failure();
      if (performance.now() - started > 15000) throw new TextureTransferError('sync');
      await new Promise(resolve => setTimeout(resolve, 1));
    }
  } finally { gl.deleteSync(sync); }
}

// Intersect the padded virtual rectangles with one strip at a time. Copy
// wrapped edges from the opposite end of the same image, never from another
// atlas entry. All cuts lie on native mip boundaries.
type PageCopy = [level: number, x: number, y: number, sourceX: number, sourceY: number, width: number, height: number];
function pageCopies(layout: Layout, width: number, height: number, rows: number) {
  const strips = new Map<number, PageCopy[]>();
  const { side, border } = layout;
  for (const page of layout.pages) {
    for (let j = 0; j < side;) {
      const y = (page.top - border + j + height) % height;
      const start = Math.floor(y/rows)*rows;
      const h = Math.min(side-j, height-y, start+rows-y);
      let copies = strips.get(start);
      if (!copies) { copies = []; strips.set(start, copies); }
      for (let i = 0; i < side;) {
        const x = (page.left - border + i + width) % width;
        const w = Math.min(side-i, width-x);
        const l = page.level;
        copies.push([l, page.x + (i >> l), page.y + (j >> l), x >> l, (y-start) >> l, w >> l, h >> l]);
        i += w;
      }
      j += h;
    }
  }
  for (const strip of strips.values()) strip.sort((a,b) => a[0]! - b[0]!);
  return strips;
}

function drawRegion(ctx: CanvasRenderingContext2D, bitmap: ImageBitmap, x: number, y: number,
  w: number, h: number, dx: number, dy: number) {
  try { ctx.drawImage(bitmap, x, y, w, h, dx, dy, w, h); }
  catch { throw new TextureTransferError('source'); }
}

type Cut = { x: number; y: number; w: number; h: number; dx: number; dy: number };

// Neighbouring pages overlap at the padded edges. Draw each source run
// once, then copy its overlapping windows into separate atlas entries.
// All offsets, including shared borders, stay aligned to every source mip.
function packShelf(span: number, bitmap: ImageBitmap, layout: Layout, start: number) {
  const { pages, side, border } = layout;
  const copies: PageCopy[] = [];
  const cuts: Cut[] = [];
  const spare = Math.max(0, span - (pages.length - start) * side);
  let used = 0, next = start;
  while (next < pages.length && used + side <= span) {
    const first = pages[next]!;
    let extent = 0;
    while (next < pages.length) {
      const page = pages[next]!;
      const offset = page.left - first.left;
      // Spend only space saved by overlapping borders or unused at the end.
      // Bridging a gap must never cost another upload.
      const sourceX = used + offset;
      if (page.top !== first.top || sourceX + side > span || sourceX > (next - start) * side + spare) break;
      const l = page.level, size = side >> l;
      const sx = sourceX >> l, last = copies.at(-1);
      if (last && last[0] === l && last[2] === page.y && last[1] + last[5] === page.x && last[3] + last[5] === sx) {
        last[5] += size;
      } else copies.push([l, page.x, page.y, sx, 0, size, size]);
      extent = offset + side;
      next++;
    }
    for (let j = 0; j < side;) {
      const y = (first.top - border + j + bitmap.height) % bitmap.height;
      const h = Math.min(side - j, bitmap.height - y);
      for (let i = 0; i < extent;) {
        const x = (first.left - border + i + bitmap.width) % bitmap.width;
        const w = Math.min(extent - i, bitmap.width - x);
        cuts.push({ x, y, w, h, dx: used + i, dy: j });
        i += w;
      }
      j += h;
    }
    used += extent;
  }
  copies.sort((a, b) => a[0] - b[0]);
  return { next, copies, cuts };
}

// Canvas and one RGBA band share the two existing CPU slots. Never present
// the whole decoded image as the source of a sub-rectangle upload.
function readBand(ctx: CanvasRenderingContext2D, width: number, height: number) {
  if (ctx.isContextLost?.()) throw new TextureTransferError('source');
  let pixels: ImageData;
  try { pixels = ctx.getImageData(0, 0, width, height); }
  catch {
    if (ctx.isContextLost?.()) throw new TextureTransferError('source');
    return null;
  }
  if (ctx.isContextLost?.()) throw new TextureTransferError('source');
  if (pixels.width !== width || pixels.height !== height || pixels.data.byteLength !== width * height * 4) throw failure();
  return new Uint8Array(pixels.data.buffer, pixels.data.byteOffset, pixels.data.byteLength);
}

// When repeated draws from one large source stall, read nearby cuts as a
// single rectangle. Upload only the requested columns to the original
// positions. No extra atlas space or additional source bitmap is needed.
function uploadRuns(gl: WebGL2RenderingContext, ctx: CanvasRenderingContext2D, bitmap: ImageBitmap, cuts: Cut[]) {
  for (let i = 0; i < cuts.length;) {
    const first = cuts[i]!;
    let end = i + 1, width = first.w;
    while (end < cuts.length) {
      const cut = cuts[end]!;
      const extent = cut.x - first.x + cut.w;
      if (cut.y !== first.y || cut.h !== first.h || cut.x < first.x || extent > ctx.canvas.width) break;
      width = Math.max(width, extent);
      end++;
    }
    drawRegion(ctx, bitmap, first.x, first.y, width, first.h, 0, 0);
    const bytes = readBand(ctx, width, first.h);
    if (!bytes) {
      if (i === 0) return false;
      throw new TextureTransferError('source');
    }
    gl.pixelStorei(gl.UNPACK_ROW_LENGTH, width);
    for (; i < end; i++) {
      const cut = cuts[i]!;
      gl.texSubImage2D(gl.TEXTURE_2D, 0, cut.dx, cut.dy, cut.w, cut.h, gl.RGBA, gl.UNSIGNED_BYTE, bytes, 4 * (cut.x - first.x));
    }
  }
  gl.pixelStorei(gl.UNPACK_ROW_LENGTH, 0);
  return true;
}

export async function uploadBands(gl: WebGL2RenderingContext, resources: RasterResources,
  texture: THREE.Texture, bitmap: ImageBitmap, level: number, current: () => boolean, opaque = false, layout?: Layout) {
  const { width, height } = bitmap, factor = 2 ** level;
  const w = layout?.width ?? width / factor, h = layout?.height ?? height / factor;
  // Bound the upload, CPU canvas and temporary mip texture together. Never
  // split a source mip footprint, even for very wide non-square textures.
  const largeOverview = !layout && level > 0 && width * height >= 4096 * 4096;
  const unitBytes = width * 4 * factor;
  const smallBands = largeOverview && unitBytes <= bandBytes / 2;
  const limit = smallBands ? bandBytes / 2 : bandBytes;
  const packed = opaque && layout && width >= layout.side ? layout : undefined;
  const rows = packed?.side ?? Math.min(height, Math.floor(limit / unitBytes) * factor);
  const span = packed ? rows * Math.min(packed.pages.length, Math.floor(width / rows),
    Math.floor(bandBytes / 2 / (rows * rows * 4))) : width;
  const batchSize = span * rows * 4 > bandBytes / 2 ? 2 : 4;
  if (!rows || !span || !current() || gl.isContextLost()) throw failure();
  const mip = texture.generateMipmaps;
  const format = texture.colorSpace === THREE.SRGBColorSpace ? gl.SRGB8_ALPHA8 : gl.RGBA8;
  const size = rasterBytes(w, h, mip) + (layout?.table.byteLength ?? 0);
  const scratch = level ? rasterBytes(span, rows, true) : 0;
  const lease = resources.reserve({ cpuBytes: rasterBytes(span, rows) * (opaque ? 2 : 1), gpuBytes: size + scratch }, 'モデル画像の分割転送');
  const target = gl.createTexture();
  const table = layout ? gl.createTexture() : null;
  const temp = level ? gl.createTexture() : null;
  const read = level ? gl.createFramebuffer() : null;
  let complete = false;
  let canvas: HTMLCanvasElement | undefined;
  const release = () => { gl.deleteTexture(target); gl.deleteTexture(table); lease.release(); };
  try {
    if (!target || (level && (!temp || !read)) || (layout && !table)) throw new TextureTransferError('transfer');
    const strips = layout && !packed ? pageCopies(layout, width, height, rows) : undefined;
    bound(gl, () => {
      if (layout) {
        gl.bindTexture(gl.TEXTURE_2D, table);
        gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA32F, layout.cols, layout.rows);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
        gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, layout.cols, layout.rows, gl.RGBA, gl.FLOAT, layout.table);
      }
      gl.bindTexture(gl.TEXTURE_2D, target);
      const levels = layout ? level + 1 : mip ? 1 + Math.floor(Math.log2(Math.max(w, h))) : 1;
      gl.texStorage2D(gl.TEXTURE_2D, levels, format, w, h);
      if (layout) gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAX_LEVEL, level);
      sampler(gl, texture);
      if (temp) {
        gl.bindTexture(gl.TEXTURE_2D, temp);
        gl.texStorage2D(gl.TEXTURE_2D, level + 1, format, span, rows);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAX_LEVEL, level);
        gl.bindFramebuffer(gl.READ_FRAMEBUFFER, read);
        gl.framebufferTexture2D(gl.READ_FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, temp, level);
        if (gl.checkFramebufferStatus(gl.READ_FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) throw new TextureTransferError('transfer');
      }
    });
    // WebKit may copy the entire source on each createImageBitmap crop.
    // Only opaque JPEG can take this 1:1 path without losing alpha precision.
    if (opaque) {
      canvas = document.createElement('canvas');
      canvas.width = span; canvas.height = rows;
    }
    const context = canvas?.getContext('2d', { alpha: false, willReadFrequently: true });
    const finishBand = (heightSent: number, y: number, copies?: PageCopy[]) => {
      if (temp) {
        if (!copies || copies.some(([l]) => l > 0)) gl.generateMipmap(gl.TEXTURE_2D);
        gl.bindFramebuffer(gl.READ_FRAMEBUFFER, read);
        gl.bindTexture(gl.TEXTURE_2D, target);
        if (!copies) gl.copyTexSubImage2D(gl.TEXTURE_2D, 0, 0, y / factor, 0, 0, w, heightSent / factor);
        else {
          let attached = -1;
          for (const [l, x, dy, sx, sy, cw, ch] of copies) {
            if (attached !== l) {
              gl.framebufferTexture2D(gl.READ_FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, temp, l);
              attached = l;
            }
            gl.copyTexSubImage2D(gl.TEXTURE_2D, 0, x, dy, sx, sy, cw, ch);
          }
        }
      }
      if (!layout && mip && y + heightSent === height) gl.generateMipmap(gl.TEXTURE_2D);
    };
    // Start with the existing canvas path. A slow first upload can include
    // one-time allocation, so require two stalls on the same image before
    // paying for explicit reads. Never upload a probe or repeat an upload.
    let stalls = 0;
    // Yield to pointer input between expensive synchronous pixel reads. Keep
    // the same band order, residency limits and completion fence.
    const transferBatch = () => stalls >= 2 ? 1 : batchSize;
    let readsAllowed = true;
    const sendCanvas = (ctx: CanvasRenderingContext2D, top: number, shelf?: ReturnType<typeof packShelf>) => {
      gl.bindTexture(gl.TEXTURE_2D, temp ?? target);
      let sent = false;
      if (readsAllowed && stalls >= 2) {
        if (shelf) sent = uploadRuns(gl, ctx, bitmap, shelf.cuts);
        else {
          const bytes = readBand(ctx, span, ctx.canvas.height);
          if (bytes) {
            gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, temp ? 0 : top, span, ctx.canvas.height, gl.RGBA, gl.UNSIGNED_BYTE, bytes);
            sent = true;
          }
        }
        // A browser can deny pixel reads on a working canvas. Fall back
        // only before any of this band was submitted, never on a GPU error.
        readsAllowed = sent;
      }
      if (!sent) {
        const started = performance.now();
        if (shelf) for (const c of shelf.cuts) drawRegion(ctx, bitmap, c.x, c.y, c.w, c.h, c.dx, c.dy);
        if (ctx.isContextLost?.()) throw new TextureTransferError('source');
        gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, temp ? 0 : top, gl.RGBA, gl.UNSIGNED_BYTE, ctx.canvas);
        if (ctx.isContextLost?.()) throw new TextureTransferError('source');
        if (performance.now() - started > 16) stalls++;
      }
      finishBand(ctx.canvas.height, top, shelf?.copies ?? strips?.get(top));
    };
    if (packed) {
      if (!context) throw new TextureTransferError('source');
      const sourceOrder = { ...packed, pages: [...packed.pages].sort((a, b) => a.top - b.top || a.left - b.left) };
      for (let next = 0; next < packed.pages.length;) {
        if (!current()) throw failure();
        bound(gl, () => {
          for (let n = 0; n < transferBatch() && next < packed.pages.length; n++) {
            const shelf = packShelf(span, bitmap, sourceOrder, next);
            sendCanvas(context, 0, shelf);
            next = shelf.next;
          }
        });
        if (next < packed.pages.length) await drain(gl, current);
      }
    } else for (let y = 0; y < height;) {
      // First overview band alone. Skipped atlas strips use no queue space.
      const limit = largeOverview && y === 0 ? 1 : transferBatch();
      const batch: number[] = [];
      for (; y < height && batch.length < limit; y += rows) {
        if (!strips || strips.has(y)) batch.push(y);
      }
      if (!batch.length) break;
      if (!current()) throw failure();
      if (context) {
        bound(gl, () => {
          for (const top of batch) {
            const count = Math.min(rows, height - top);
            if (context.canvas.height !== count) context.canvas.height = count;
            drawRegion(context, bitmap, 0, top, width, count, 0, 0);
            sendCanvas(context, top);
          }
        });
      } else {
        // Preserve unpremultiplied alpha and check ownership after every crop.
        for (const top of batch) {
          if (!current()) throw failure();
          const count = Math.min(rows, height - top);
          const band = await createImageBitmap(bitmap, 0, top, width, count, options)
            .catch(() => { throw new TextureTransferError('source'); });
          try {
            if (!current() || band.width !== width || band.height !== count) throw failure();
            bound(gl, () => {
              gl.bindTexture(gl.TEXTURE_2D, temp ?? target);
              gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, temp ? 0 : top, gl.RGBA, gl.UNSIGNED_BYTE, band);
              finishBand(band.height, top, strips?.get(top));
            });
          } finally { band.close(); }
        }
      }
      if (batch.length === limit || !layout) await drain(gl, current);
    }
    if (layout) {
      bound(gl, () => {
        gl.bindTexture(gl.TEXTURE_2D, target);
        gl.generateMipmap(gl.TEXTURE_2D);
      });
      await drain(gl,current);
    }
    lease.retain({ cpuBytes: 0, gpuBytes: size });
    complete = true;
    return { target, table, release };
  } finally {
    if (canvas) canvas.width = canvas.height = 1;
    gl.deleteTexture(temp); gl.deleteFramebuffer(read);
    if (!complete) release();
  }
}

// The requested smaller image already exists in the live pyramid. Copy
// those exact levels on the GPU without reopening a source image or readPixels.
export async function keepMipTail(gl: WebGL2RenderingContext, resources: RasterResources,
  texture: THREE.ExternalTexture, width: number, height: number, skip: number, current: () => boolean) {
  const lease = resources.reserve({ cpuBytes: 0, gpuBytes: rasterBytes(width, height, true) }, 'モデル画像の縮小段');
  const target = gl.createTexture(), read = gl.createFramebuffer();
  const release = () => { gl.deleteTexture(target); lease.release(); };
  try {
    if (!texture.sourceTexture || !current()) throw failure();
    if (!target || !read) throw new TextureTransferError('transfer');
    bound(gl, () => {
      const levels = 1 + Math.floor(Math.log2(Math.max(width, height)));
      const format = texture.colorSpace === THREE.SRGBColorSpace ? gl.SRGB8_ALPHA8 : gl.RGBA8;
      gl.bindTexture(gl.TEXTURE_2D, target);
      gl.texStorage2D(gl.TEXTURE_2D, levels, format, width, height);
      sampler(gl, texture);
      gl.bindFramebuffer(gl.READ_FRAMEBUFFER, read);
      for (let i = 0; i < levels; i++) {
        gl.framebufferTexture2D(gl.READ_FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, texture.sourceTexture as WebGLTexture, i + skip);
        if (gl.checkFramebufferStatus(gl.READ_FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) throw failure();
        gl.copyTexSubImage2D(gl.TEXTURE_2D, i, 0, 0, 0, 0, Math.max(1, width >> i), Math.max(1, height >> i));
      }
    });
    await drain(gl, current);
    return { target, release };
  } catch (error) { release(); throw error; }
  finally { gl.deleteFramebuffer(read); }
}
