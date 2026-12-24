import * as THREE from 'three';
import { rasterBytes, type RasterResources } from '../viewer/rasterResources';
import type { layoutPages } from './texturePages';

type Layout = NonNullable<ReturnType<typeof layoutPages>>;

const failure = () => Error('画像を転送できません。3D表示を再試行してください。');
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

// WebGL calls enqueue work. Bound outstanding driver uploads as well as JS bitmaps.
async function drain(gl: WebGL2RenderingContext, current: () => boolean) {
  const sync = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
  if (!sync) throw failure();
  try {
    const started = performance.now();
    gl.flush();
    for (;;) {
      await new Promise(resolve => setTimeout(resolve, 0));
      if (!current() || gl.isContextLost()) throw failure();
      const result = gl.clientWaitSync(sync, 0, 0);
      if (result === gl.ALREADY_SIGNALED || result === gl.CONDITION_SATISFIED) return;
      if (result !== gl.TIMEOUT_EXPIRED || performance.now() - started > 15000) throw failure();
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
  const rows = Math.min(height, Math.floor(limit / unitBytes) * factor);
  const batchSize = largeOverview && !smallBands ? 2 : 4;
  if (!rows || !current() || gl.isContextLost()) throw failure();
  const mip = texture.generateMipmaps;
  const format = texture.colorSpace === THREE.SRGBColorSpace ? gl.SRGB8_ALPHA8 : gl.RGBA8;
  const size = rasterBytes(w, h, mip) + (layout?.table.byteLength ?? 0);
  const scratch = level ? rasterBytes(width, rows, true) : 0;
  const lease = resources.reserve({ cpuBytes: rasterBytes(width, rows) * (opaque ? 2 : 1), gpuBytes: size + scratch }, 'モデル画像の分割転送');
  const target = gl.createTexture();
  const table = layout ? gl.createTexture() : null;
  const temp = level ? gl.createTexture() : null;
  const read = level ? gl.createFramebuffer() : null;
  let complete = false;
  let canvas: HTMLCanvasElement | undefined;
  const release = () => { gl.deleteTexture(target); gl.deleteTexture(table); lease.release(); };
  try {
    if (!target || (level && (!temp || !read)) || (layout && !table)) throw failure();
    const strips = layout && pageCopies(layout, width, height, rows);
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
        gl.texStorage2D(gl.TEXTURE_2D, level + 1, format, width, rows);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAX_LEVEL, level);
        gl.bindFramebuffer(gl.READ_FRAMEBUFFER, read);
        gl.framebufferTexture2D(gl.READ_FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, temp, level);
        if (gl.checkFramebufferStatus(gl.READ_FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) throw failure();
      }
    });
    // WebKit may copy the entire source on each createImageBitmap crop.
    // Only opaque JPEG can take this 1:1 path without losing alpha precision.
    if (opaque) {
      canvas = document.createElement('canvas');
      canvas.width = width; canvas.height = rows;
    }
    const context = canvas?.getContext('2d', { alpha: false, willReadFrequently: true });
    // A batch never holds raw bindings over an await. Reuse one opaque
    // canvas and upload its texels directly, without a second ImageData copy.
    const transfer = (band: ImageBitmap | HTMLCanvasElement, y: number, copies?: PageCopy[]) => {
      gl.bindTexture(gl.TEXTURE_2D, temp ?? target);
      gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, temp ? 0 : y, gl.RGBA, gl.UNSIGNED_BYTE, band);
      if (temp) {
        gl.generateMipmap(gl.TEXTURE_2D);
        gl.bindFramebuffer(gl.READ_FRAMEBUFFER, read);
        gl.bindTexture(gl.TEXTURE_2D, target);
        if (!copies) gl.copyTexSubImage2D(gl.TEXTURE_2D, 0, 0, y / factor, 0, 0, w, band.height / factor);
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
      if (!layout && mip && y + band.height === height) gl.generateMipmap(gl.TEXTURE_2D);
    };
    for (let y = 0; y < height;) {
      // First overview band alone. Skipped atlas strips use no queue space.
      const limit = largeOverview && y === 0 ? 1 : batchSize;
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
            context.drawImage(bitmap, 0, top, width, count, 0, 0, width, count);
            if (context.isContextLost?.()) throw failure();
            transfer(context.canvas, top, strips?.get(top));
            if (context.isContextLost?.()) throw failure();
          }
        });
      } else {
        // Preserve unpremultiplied alpha and check ownership after every crop.
        for (const top of batch) {
          if (!current()) throw failure();
          const count = Math.min(rows, height - top);
          const band = await createImageBitmap(bitmap, 0, top, width, count, options);
          try {
            if (!current() || band.width !== width || band.height !== count) throw failure();
            bound(gl, () => transfer(band, top, strips?.get(top)));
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
    if (!target || !read || !texture.sourceTexture || !current()) throw failure();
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
