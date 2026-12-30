import * as THREE from 'three';
import { RasterResourceError, rasterBytes, type RasterResources } from '../viewer/rasterResources';
import { keepMipTail, previewLevel, TextureTransferError, uploadBands } from './textureBands';
import { emptyDemand, layoutPages, pageSize, visiblePages } from './texturePages';
import { registerPages } from '../viewer/virtualMap';

interface Resident {
  readonly image: Blob;
  readonly width: number;
  readonly height: number;
  readonly coarse: number;
  readonly texture: THREE.ExternalTexture;
  readonly pages?: {
    bind: ReturnType<typeof registerPages>['bind'];
    demand: Uint8Array;
    area: number;
    denseLevel?: number;
    retire(): void;
  };
  level: number;
  release(): void;
}

// Ask the GPU how many original texels a pixel covers, including small UV
// islands and perspective. Do not allocate a second full-size render target.
// Ignore occlusion and alpha for this test: false positives retain more detail.
function footprintMaterial() {
  return new THREE.ShaderMaterial({
    colorWrite: false, depthTest: false, depthWrite: false, side: THREE.DoubleSide,
    uniforms: { extent: { value: new THREE.Vector2() } },
    vertexShader: `
      varying vec2 texel;
      uniform vec2 extent;
      void main() {
        texel = uv * extent;
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.);
      }`,
    fragmentShader: `
      varying vec2 texel;
      void main() {
        vec2 dx = dFdx(texel), dy = dFdy(texel);
        if (max(dot(dx, dx), dot(dy, dy)) >= 1.44) discard;
        gl_FragColor = vec4(0.);
      }`,
  });
}

export function createTextureDetail(renderer: THREE.WebGLRenderer, resources: RasterResources,
  redraw: (swapped?: boolean, statusChanged?: boolean) => void, failed: (error: unknown) => void) {
  const gl = renderer.getContext() as WebGL2RenderingContext;
  const canvas = renderer.domElement;
  const material = footprintMaterial();
  const entries = new Map<THREE.Texture, Resident>();
  const lifetime = new AbortController();
  let revision = 0, previous = '', timer: ReturnType<typeof setTimeout> | undefined;
  let settledView = '';
  let ready = false, closed = false, finishing = false, pending: Promise<void> | undefined;
  let decoding = false;
  let limitation: TextureTransferError['reason'] | 'capacity' | undefined;

  function setLimitation(reason: typeof limitation) {
    if (limitation === reason) return;
    limitation = reason;
    if (reason) canvas.dataset.textureDetailFailure = reason;
    else delete canvas.dataset.textureDetailFailure;
    redraw(false, true);
  }

  async function install(root: THREE.Object3D, textures: Set<THREE.Texture>, image: Blob,
    bitmap: ImageBitmap, active: () => boolean) {
    const { width, height } = bitmap;
    if (width * height <= 1024 * 1024 || [...textures].some(t => t.flipY || t.premultiplyAlpha ||
        t.type !== THREE.UnsignedByteType || t.format !== THREE.RGBAFormat ||
        (t.colorSpace !== THREE.SRGBColorSpace && t.colorSpace !== THREE.NoColorSpace))) return false;
    if (Math.max(width, height) > renderer.capabilities.maxTextureSize)
      throw Error('この端末ではモデルの原寸テクスチャを表示できません。原本と記録は保持しています。');
    const fields = new Map<THREE.Texture, Array<(next: THREE.ExternalTexture) => void>>();
    let staticMaps = true;
    const aliases = new Map<string, THREE.ExternalTexture>();
    root.traverse(node => {
      if (!(node instanceof THREE.Mesh)) return;
      for (const slot of Array.isArray(node.material) ? node.material : [node.material]) {
        for (const [key, t] of Object.entries(slot)) {
          if (!(t instanceof THREE.Texture) || !textures.has(t)) continue;
          if (key !== 'map' || Array.isArray(node.material) || node instanceof THREE.InstancedMesh ||
              node instanceof THREE.SkinnedMesh || !node.geometry.getAttribute('uv') || node.morphTargetInfluences)
            staticMaps = false;
          if (!fields.has(t)) fields.set(t, []);
          fields.get(t)!.push(next => { slot[key] = next; });
        }
      }
    });
    if (fields.size !== textures.size) return false;
    const current = () => !closed && active();
    for (const [original, replace] of fields) {
      const key = [original.channel, original.colorSpace, original.wrapS, original.wrapT, original.minFilter,
        original.magFilter, original.anisotropy, original.generateMipmaps, ...original.matrix.elements].join('/');
      const alias = aliases.get(key);
      if (alias) { for (const apply of replace) apply(alias); continue; }
      const coarse = previewLevel(original, width, height);
      const gpu = await uploadBands(gl, resources, original, bitmap, coarse, current, image.type === 'image/jpeg');
      if (!current()) { gpu.release(); return true; }
      // Preserve the sampler, colour space and UV transform. Material clones
      // share this exact object, so a completed level swaps in atomically.
      const texture = new THREE.ExternalTexture(gpu.target);
      THREE.Texture.prototype.copy.call(texture, original);
      const paged = staticMaps && coarse >= 2 && width % pageSize === 0 && height % pageSize === 0 &&
        texture.matrix.equals(identity) && texture.minFilter === THREE.LinearMipmapLinearFilter &&
        texture.magFilter === THREE.LinearFilter && texture.wrapS === THREE.RepeatWrapping &&
        texture.wrapT === THREE.RepeatWrapping;
      const pages = paged ? { bind: registerPages(texture,width,height,pageSize,2**coarse).bind,
        demand: emptyDemand({width,height,coarse}), area: 0, retire() {} } : undefined;
      const item: Resident = { image, width, height, texture, level: coarse, coarse, release: gpu.release, pages };
      entries.set(texture, item);
      // The record list can become usable before the first frame computes
      // texture demand. Do not report a finished view in that interval.
      if (coarse) canvas.dataset.textureDetail = 'pending';
      const remove = () => {
        texture.removeEventListener('dispose', remove);
        entries.delete(texture);
        revision++;
        previous = '';
        clearTimeout(timer);
        ready = false;
        if (!closed) redraw();
        texture.sourceTexture = null;
        pages?.retire();
        item.release();
      };
      texture.addEventListener('dispose', remove);
      aliases.set(key, texture);
      for (const apply of replace) apply(texture);
    }
    previous = '';
    return true;
  }

  // Issue the queries synchronously at the end of an actual frame. No query
  // may enclose a later application draw. Collect results without blocking.
  async function demand(models: THREE.Object3D, camera: THREE.Camera, current: () => boolean) {
    const groups = new Map<Resident, THREE.Scene>();
    const levels = new Map<Resident, number>();
    const plans = new Map<Resident, Uint8Array>();
    for (const item of entries.values()) {
      if (item.pages) plans.set(item,emptyDemand(item));
      else levels.set(item, item.coarse);
    }
    models.traverseVisible(node => {
      if (!(node instanceof THREE.Mesh)) return;
      for (const slot of Array.isArray(node.material) ? node.material : [node.material]) {
        if (!slot.visible) continue;
        for (const [field, value] of Object.entries(slot)) {
          if (!(value instanceof THREE.Texture)) continue;
          const item = entries.get(value);
          if (!item?.coarse) continue;
          const plan = plans.get(item);
          if (plan) {
            visiblePages(item,plan,node,camera,gl.drawingBufferWidth,gl.drawingBufferHeight);
            continue;
          }
          if (field !== 'map' || Array.isArray(node.material) || node instanceof THREE.InstancedMesh || node instanceof THREE.SkinnedMesh ||
              !node.geometry.getAttribute('uv') || !value.matrix.equals(identity)) {
            levels.set(item, 0);
            continue;
          }
          if (!groups.has(item)) groups.set(item, new THREE.Scene());
          const mesh = new THREE.Mesh(node.geometry, material);
          mesh.matrixAutoUpdate = false;
          mesh.matrix.copy(node.matrixWorld);
          mesh.frustumCulled = false;
          groups.get(item)!.add(mesh);
        }
      }
    });
    const queries = new Map<WebGLQuery, [Resident, number]>();
    try {
      const clear = renderer.autoClear;
      try {
        renderer.autoClear = false;
        for (const [item, scene] of groups) {
          for (let level = 0; level < levels.get(item)!; level++) {
            const q = gl.createQuery();
            if (!q) { levels.set(item, 0); break; }
            queries.set(q, [item, level]);
            const factor = 2 ** (level + 1);
            material.uniforms.extent!.value.set(item.width / factor, item.height / factor);
            material.uniformsNeedUpdate = true;
            gl.beginQuery(gl.ANY_SAMPLES_PASSED, q);
            try { renderer.render(scene, camera); }
            finally { gl.endQuery(gl.ANY_SAMPLES_PASSED); }
          }
        }
      } finally { renderer.autoClear = clear; }
      if (queries.size) gl.flush();
      const issued = performance.now();
      for (const [q, [item, level]] of queries) {
        while (!gl.getQueryParameter(q, gl.QUERY_RESULT_AVAILABLE)) {
          if (!current() || gl.isContextLost()) return {levels,plans};
          if (performance.now() - issued > 2000) {
            for (const entry of levels.keys()) levels.set(entry, 0);
            return {levels,plans};
          }
          await new Promise(resolve => setTimeout(resolve, 8));
          // A cancelled probe must not consume the next camera frame's GL error.
          if (!current()) return {levels,plans};
        }
        const result = gl.getQueryParameter(q, gl.QUERY_RESULT);
        if (result === true || result === 1) levels.set(item, Math.min(level, levels.get(item)!));
        else if (result !== false && result !== 0) levels.set(item, 0);
      }
      if (gl.getError() !== gl.NO_ERROR) for (const item of levels.keys()) levels.set(item, 0);
      return {levels,plans};
    } finally { for (const q of queries.keys()) gl.deleteQuery(q); }
  }
  const identity = new THREE.Matrix3();

  async function refresh(models: THREE.Object3D, camera: THREE.Camera, version: number, view: string) {
    const current = () => !closed && revision === version;
    const {levels, plans} = await demand(models, camera, current);
    if (!current()) return;
    // Resizing the list can shrink the canvas without moving the camera.
    // Reuse the current bindings only if the entire new view is covered.
    // Smaller level numbers represent finer texels. Trimming clears demand.
    if (settledView === view && plans.size &&
        [...plans].every(([item, plan]) => plan.every((level, i) => item.pages!.demand[i]! <= level)) &&
        [...levels].every(([item, level]) => item.level <= level)) return;
    const layouts = new Map<Resident,NonNullable<ReturnType<typeof layoutPages>>>();
    for (const [item,plan] of plans) {
      const pages = item.pages!;
      if (plan.every((value,i) => value === pages.demand[i])) continue;
      const layout = layoutPages(item,plan,renderer.capabilities.maxTextureSize);
      if (!layout) {
        if (!current()) return;
        pages.retire();
        pages.demand = plan;
        redraw(true);
      } else if (layout.height > renderer.capabilities.maxTextureSize ||
          layout.width*layout.height >= item.width*item.height / 4**layout.pages[0]!.level) {
        // Dense UV use can make padding more expensive than a native mip.
        // Keep the overview and bind that mip directly until demand narrows.
        const finest = layout.pages[0]!.level;
        if (pages.denseLevel !== finest) levels.set(item,finest);
      } else {
        layouts.set(item,layout);
        levels.set(item,item.coarse);
      }
    }
    // Retire oversized levels before asking for more storage.
    const growth = (item: Resident, level: number) => {
      const layout = layouts.get(item);
      if (item.pages) return (layout ? layout.width*layout.height : item.width*item.height/4**level) - item.pages.area;
      return item.width*item.height*(4**(-level)-4**(-item.level));
    };
    for (const [item, level] of [...levels].sort(([a,x],[b,y]) => growth(a,x)-growth(b,y))) {
      if (!current()) return;
      const live = () => current() && entries.has(item.texture);
      const layout = layouts.get(item);
      if ((!layout && level === item.level) || !live()) continue;
      const adopt = (gpu: {target: WebGLTexture; release(): void}) => {
        if (!live()) { gpu.release(); return; }
        item.texture.sourceTexture = gpu.target;
        item.release();
        item.release = gpu.release;
        item.level = level;
        redraw(true);
      };
      if (level > item.level) {
        adopt(await keepMipTail(gl, resources, item.texture, item.width >> level, item.height >> level, level - item.level, live));
        continue;
      }
      await resources.decode('retry', async signal => {
        const valid = () => live() && !signal.aborted;
        if (!valid()) return;
        const lease = resources.reserve({ cpuBytes: rasterBytes(item.width, item.height), gpuBytes: 0 }, 'モデルの細部');
        decoding = true;
        try {
          const bitmap = await createImageBitmap(item.image, {
            premultiplyAlpha: item.image.type === 'image/jpeg' ? 'default' : 'none', colorSpaceConversion: 'none',
          }).catch(() => { throw new TextureTransferError('source'); });
          try {
            if (!valid()) return;
            if (bitmap.width !== item.width || bitmap.height !== item.height) throw Error('保存した画像の寸法が一致しません。');
            const gpu = await uploadBands(gl, resources, item.texture, bitmap, level, valid, item.image.type === 'image/jpeg', layout);
            if (!valid()) { gpu.release(); return; }
            if (item.pages) {
              const pages = item.pages;
              const atlas = new THREE.ExternalTexture(gpu.target);
              const table = gpu.table ? new THREE.ExternalTexture(gpu.table) : undefined;
              pages.retire();
              pages.demand = plans.get(item)!;
              pages.area = layout ? layout.width*layout.height : item.width*item.height/4**level;
              pages.denseLevel = layout ? undefined : level;
              pages.bind(atlas,table);
              pages.retire = () => {
                pages.bind();
                pages.area = 0;
                pages.denseLevel = undefined;
                atlas.dispose(); table?.dispose();
                gpu.release();
                pages.retire = () => {};
              };
              redraw(true);
              return;
            }
            adopt(gpu);
          } finally { bitmap.close(); }
        } finally { decoding = false; lease.release(); }
      }, () => {}, lifetime.signal);
    }
  }

  function frame(models: THREE.Object3D, camera: THREE.Camera, structure: string, navigating: boolean) {
    if (closed) return;
    if (!entries.size) { delete canvas.dataset.textureDetail; setLimitation(undefined); return; }
    // During navigation continue painting the last valid textures. The end
    // event invalidates the frame and requests detail for the final view once.
    if (navigating) {
      if (previous) pause(false);
      return;
    }
    const view = [structure, ...models.children.flatMap(asset => asset.matrixWorld.elements),
      camera.projectionMatrix.elements[5], ...camera.matrixWorldInverse.elements].join('/');
    const key = [view, gl.drawingBufferWidth, gl.drawingBufferHeight, ...camera.projectionMatrix.elements].join('/');
    if (finishing) { finishing = false; delete canvas.dataset.textureDetail; }
    if (previous !== key) {
      previous = key;
      revision++;
      ready = false;
      canvas.dataset.textureDetail = 'pending';
      setLimitation(undefined);
      clearTimeout(timer);
      timer = setTimeout(() => { ready = true; redraw(); }, 100);
    }
    if (!ready || pending) return;
    ready = false;
    const version = revision;
    pending = refresh(models, camera, version, view).then(() => {
      if (!closed && version === revision) { settledView = view; finishing = true; redraw(); }
    }, error => {
      if (closed || version !== revision) return;
      const reason = error instanceof TextureTransferError ? error.reason :
        error instanceof RasterResourceError && error.code === 'unavailable' ? 'capacity' : undefined;
      if (!reason || gl.isContextLost() || gl.getError() !== gl.NO_ERROR) { failed(error); return; }
      // No candidate is visible before its fence. Keep the previous bindings
      // and the view key so a status redraw cannot restart the failed job.
      canvas.dataset.textureDetail = 'limited';
      setLimitation(reason);
    }).finally(() => {
      pending = undefined;
      if (!closed && ready) redraw();
    });
  }
  // Never discard the last fully installed overview for a superseded detail
  // request. The owner waits for native work to drain before decoding a photo.
  function pause(trim: boolean) {
    if (trim) {
      settledView = '';
      for (const item of entries.values()) {
        if (!item.pages?.area) continue;
        item.pages.retire();
        item.pages.demand.fill(item.coarse);
      }
    }
    if (trim || pending || canvas.dataset.textureDetail === 'pending') {
      clearTimeout(timer);
      revision++;
      previous = '';
      ready = finishing = false;
      canvas.dataset.textureDetail = 'pending';
    }
    return pending;
  }
  function retry() {
    if (closed || !limitation) return;
    previous = '';
    canvas.dataset.textureDetail = 'pending';
    setLimitation(undefined);
  }
  function dispose() {
    closed = true;
    clearTimeout(timer);
    lifetime.abort();
    delete canvas.dataset.textureDetail;
    delete canvas.dataset.textureDetailFailure;
    material.dispose();
    for (const texture of entries.keys()) texture.dispose();
    return pending ?? Promise.resolve();
  }
  return { install, frame, dispose, pause, retry, get limited() { return !!limitation; }, get decoding() { return decoding; } };
}
