import * as THREE from 'three';
import { rasterBytes, type RasterResources } from '../viewer/rasterResources';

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

export async function uploadBands(gl: WebGL2RenderingContext, resources: RasterResources,
  texture: THREE.Texture, bitmap: ImageBitmap, level: number, current: () => boolean, opaque = false) {
  const { width, height } = bitmap, factor = 2 ** level;
  const w = width / factor, h = height / factor;
  const rows = Math.min(height, Math.floor(bandBytes / (width * 4 * factor)) * factor);
  if (!rows || !current() || gl.isContextLost()) throw failure();
  const mip = texture.generateMipmaps;
  const format = texture.colorSpace === THREE.SRGBColorSpace ? gl.SRGB8_ALPHA8 : gl.RGBA8;
  const size = rasterBytes(w, h, mip);
  const scratch = level ? rasterBytes(width, rows, true) : 0;
  const lease = resources.reserve({ cpuBytes: rasterBytes(width, rows) * (opaque ? 2 : 1), gpuBytes: size + scratch }, 'モデル画像の分割転送');
  const target = gl.createTexture();
  const temp = level ? gl.createTexture() : null;
  const read = level ? gl.createFramebuffer() : null;
  let complete = false;
  let canvas: HTMLCanvasElement | undefined;
  const release = () => { gl.deleteTexture(target); lease.release(); };
  try {
    if (!target || (level && (!temp || !read))) throw failure();
    bound(gl, () => {
      gl.bindTexture(gl.TEXTURE_2D, target);
      gl.texStorage2D(gl.TEXTURE_2D, mip ? 1 + Math.floor(Math.log2(Math.max(w, h))) : 1, format, w, h);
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
    for (let y = 0, batch = 0; y < height; y += rows) {
      if (!current()) throw failure();
      const count = Math.min(rows, height - y);
      if (context) context.drawImage(bitmap, 0, y, width, count, 0, 0, width, count);
      const band = context ? context.getImageData(0, 0, width, count)
        : await createImageBitmap(bitmap, 0, y, width, count, options);
      try {
        if (!current() || band.width !== width || band.height !== count) throw failure();
        bound(gl, () => {
          gl.bindTexture(gl.TEXTURE_2D, temp ?? target);
          gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, temp ? 0 : y, gl.RGBA, gl.UNSIGNED_BYTE, band);
          if (temp) {
            // Generate in the source colour space with the native mip filter,
            // including alpha. Never resample through a premultiplied 2D canvas.
            gl.generateMipmap(gl.TEXTURE_2D);
            gl.bindFramebuffer(gl.READ_FRAMEBUFFER, read);
            gl.bindTexture(gl.TEXTURE_2D, target);
            gl.copyTexSubImage2D(gl.TEXTURE_2D, 0, 0, y / factor, 0, 0, w, count / factor);
          }
          if (mip && y + count === height) gl.generateMipmap(gl.TEXTURE_2D);
        });
      } finally { if ('close' in band) band.close(); }
      if (++batch === 4 || y + count === height) { await drain(gl, current); batch = 0; }
    }
    lease.retain({ cpuBytes: 0, gpuBytes: size });
    complete = true;
    return { target, release };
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
