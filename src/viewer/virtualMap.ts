import * as THREE from 'three';

// A render-only extension of the colour map. Material and coverage clones
// share the same two uniforms, even when a new atlas replaces the old one.
const maps = new WeakMap<THREE.Texture, ReturnType<typeof registerPages>>();

export function registerPages(map: THREE.Texture, width: number, height: number, page: number, factor: number) {
  const uniforms = {
    lvAtlas: { value: map }, lvTable: { value: map },
    lvSize: { value: new THREE.Vector4(width, height, page, factor) },
    lvMode: { value: 0 },
  };
  const bind = (atlas?: THREE.Texture, table?: THREE.Texture) => {
    uniforms.lvAtlas.value = atlas ?? map;
    uniforms.lvTable.value = table ?? map;
    uniforms.lvMode.value = table ? 1 : atlas ? 2 : 0;
  };
  const entry = { uniforms, bind };
  maps.set(map, entry);
  return entry;
}

// Compute derivatives in unwrapped UV space and before any divergent branch.
// The border has one neighbour at the coarsest shared mip, including across
// a repeating UV seam. Filtering, colour conversion and alpha stay native.
const virtualSample = `
uniform highp sampler2D lvAtlas, lvTable;
uniform vec4 lvSize;
uniform int lvMode;
vec4 lvSample(sampler2D overview, vec2 uv) {
  if (lvMode == 2) return texture(lvAtlas, uv);
  vec4 base = texture(overview, uv);
  if (lvMode == 0) return base;
  vec2 p = fract(uv) * lvSize.xy;
  vec2 dx = dFdx(uv), dy = dFdy(uv);
  vec2 tx = dx * lvSize.xy, ty = dy * lvSize.xy;
  if (max(dot(tx,tx), dot(ty,ty)) < lvSize.w * lvSize.w) {
    vec2 cell = min(floor(p / lvSize.z), vec2(textureSize(lvTable,0)) - 1.);
    vec4 slot = texelFetch(lvTable, ivec2(cell), 0);
    if (slot.z > 0.) {
      vec2 at = slot.xy + (p - cell * lvSize.z) * slot.z;
      vec2 extent = vec2(textureSize(lvAtlas,0));
      return textureGrad(lvAtlas, at / extent, tx * slot.z / extent, ty * slot.z / extent);
    }
  }
  return base;
}
`;

export function applyVirtualMap(material: THREE.Material) {
  const map = (material as THREE.MeshBasicMaterial).map;
  const pages = map && maps.get(map);
  if (!pages) return;
  const previous = material.onBeforeCompile.bind(material);
  const key = material.customProgramCacheKey();
  material.onBeforeCompile = (shader, renderer) => {
    previous(shader, renderer);
    const marker = '#include <map_fragment>';
    const sample = 'texture2D( map, vMapUv )';
    const source = THREE.ShaderChunk.map_fragment;
    if (!shader.fragmentShader.includes(marker) || !source.includes(sample))
      throw Error('モデルの画像を表示できません。');
    Object.assign(shader.uniforms, pages.uniforms);
    shader.fragmentShader = virtualSample + shader.fragmentShader.replace(marker,
      source.replace(sample, 'lvSample( map, vMapUv )'));
  };
  material.customProgramCacheKey = () => key + ':paged-map-1';
}
