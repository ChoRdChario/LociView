import * as THREE from 'three';

export const pageSize = 128;

export interface PageSource {
  width: number;
  height: number;
  coarse: number;
}

export function emptyDemand(source: PageSource) {
  return new Uint8Array(source.width * source.height / (pageSize * pageSize)).fill(source.coarse);
}

// A conservative footprint for static meshes. Work from the actual triangles,
// including transparent, overlapping and subpixel ones. A screen ID buffer
// would keep just the last layer. Clip in homogeneous coordinates so a close
// view of one large triangle does not request its entire UV rectangle.
interface Vertex { x: number; y: number; z: number; w: number; u: number; v: number }
const vertex = (): Vertex => ({ x: 0, y: 0, z: 0, w: 0, u: 0, v: 0 });
function clip(input: Vertex[], n: number, output: Vertex[], axis: 'x'|'y'|'z', sign: number, margin: number) {
  let count = 0, a = input[n - 1]!;
  let da = a.w * margin + sign * a[axis];
  for (let i = 0; i < n; i++) {
    const b = input[i]!, db = b.w * margin + sign * b[axis];
    if ((da < 0) !== (db < 0)) {
      const f = da / (da - db), p = output[count++]!;
      p.x = a.x + f * (b.x - a.x); p.y = a.y + f * (b.y - a.y);
      p.z = a.z + f * (b.z - a.z); p.w = a.w + f * (b.w - a.w);
      p.u = a.u + f * (b.u - a.u); p.v = a.v + f * (b.v - a.v);
    }
    if (db >= 0) Object.assign(output[count++]!, b);
    a = b; da = db;
  }
  return count;
}

function toScreen(a: Vertex, width: number, height: number) {
  a.w = 1 / a.w;
  a.x *= a.w * width * .5; a.y *= a.w * height * .5;
}

// Perspective interpolation is affine in (U/W, V/W, 1/W). Bound each
// derivative from below on the clipped triangle. Smaller estimates request
// finer detail. The guard covers neighbouring fragments in a derivative quad.
function footprint(a: Vertex, b: Vertex, c: Vertex) {
  const x = b.x - a.x, y = b.y - a.y, s = c.x - a.x, t = c.y - a.y;
  const determinant = x*t - y*s;
  if (!determinant) return Infinity;
  const bw = b.w - a.w, cw = c.w - a.w;
  const wx = (bw*t - cw*y) / determinant, wy = (cw*x - bw*s) / determinant;
  const maximum = Math.max(a.w,b.w,c.w) + Math.abs(wx) + Math.abs(wy);
  function bound(u: number, v: number, p: number, q: number, dw: number) {
    const slope = (u * b.w * p + v * c.w * q) / determinant;
    return Math.max(0, slope - Math.max(0, u*dw, v*dw), Math.min(0, u*dw, v*dw) - slope) / maximum;
  }
  const u = b.u - a.u, v = c.u - a.u, r = b.v - a.v, h = c.v - a.v;
  const ux = bound(u,v,t,-y,wx), vx = bound(r,h,t,-y,wx);
  const uy = bound(u,v,-s,x,wy), vy = bound(r,h,-s,x,wy);
  return Math.max(ux*ux + vx*vx, uy*uy + vy*vy);
}

export function visiblePages(source: PageSource, levels: Uint8Array, mesh: THREE.Mesh,
  camera: THREE.Camera, width: number, height: number) {
  const { geometry } = mesh, positions = geometry.getAttribute('position'), uv = geometry.getAttribute('uv');
  const index = geometry.index, count = index?.count ?? positions.count;
  const m = new THREE.Matrix4().multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse)
    .multiply(mesh.matrixWorld).elements;
  const cols = source.width / pageSize, rows = source.height / pageSize;
  const guard = 2 ** source.coarse;
  // One difference grid per detail level. Mark a whole UV rectangle in
  // constant time, even for repeated coordinates spanning the entire image.
  const stride = cols + 1;
  const coverage = Array.from({length: source.coarse}, () => new Int32Array(stride*(rows+1)));
  function rect(grid: Int32Array, x: number, y: number, w: number, h: number) {
    const a = x + y*stride, b = a + h*stride;
    grid[a]!++; grid[a+w]!--; grid[b]!--; grid[b+w]!++;
  }
  const first = Array.from({length: 12}, vertex), second = Array.from({length: 12}, vertex);
  const marginX = 1 + 4 / width, marginY = 1 + 4 / height;
  for (let i = 0; i + 2 < count; i += 3) {
    let outside = 63, partial = 0;
    for (let j = 0; j < 3; j++) {
      const k = index ? index.getX(i+j) : i+j;
      const x = positions.getX(k), y = positions.getY(k), z = positions.getZ(k);
      const a = first[j]!;
      a.x = m[0]*x + m[4]*y + m[8]*z + m[12]; a.y = m[1]*x + m[5]*y + m[9]*z + m[13];
      a.z = m[2]*x + m[6]*y + m[10]*z + m[14]; a.w = m[3]*x + m[7]*y + m[11]*z + m[15];
      a.u = uv.getX(k) * source.width; a.v = uv.getY(k) * source.height;
      const code = (a.x < -a.w*marginX ? 1 : 0) | (a.x > a.w*marginX ? 2 : 0)
        | (a.y < -a.w*marginY ? 4 : 0) | (a.y > a.w*marginY ? 8 : 0)
        | (a.z < -a.w ? 16 : 0) | (a.z > a.w ? 32 : 0);
      outside &= code; partial |= code;
    }
    if (outside) continue;
    let n = 3;
    if (partial) {
      for (const axis of ['z','x','y'] as const) {
        const margin = axis === 'z' ? 1 : axis === 'x' ? marginX : marginY;
        n = clip(first,n,second,axis,1,margin);
        if (n < 3) break;
        n = clip(second,n,first,axis,-1,margin);
        if (n < 3) break;
      }
      if (n < 3) continue;
    }
    for (let j = 0; j < n; j++) toScreen(first[j]!,width,height);
    for (let j = 2; j < n; j++) {
      const a = first[0]!, b = first[j-1]!, c = first[j]!;
      const rho2 = footprint(a,b,c);
      let level = 0;
      while (level < source.coarse && rho2 >= 1.44 * 4 ** (level + 1)) level++;
      if (level === source.coarse) continue;
      // MSAA can interpolate at a pixel centre just beyond a covered edge.
      const l = Math.floor((Math.min(a.u,b.u,c.u)-guard)/pageSize), r = Math.floor((Math.max(a.u,b.u,c.u)+guard)/pageSize);
      const d = Math.floor((Math.min(a.v,b.v,c.v)-guard)/pageSize), t = Math.floor((Math.max(a.v,b.v,c.v)+guard)/pageSize);
      if (![l,r,d,t].every(Number.isSafeInteger)) throw Error('モデルの画像座標を確認できません。');
      const x = (l%cols+cols)%cols, y = (d%rows+rows)%rows;
      const w = Math.min(cols,r-l+1), h = Math.min(rows,t-d+1);
      const left = Math.min(w,cols-x), top = Math.min(h,rows-y);
      const grid = coverage[level]!;
      rect(grid,x,y,left,top);
      if (w > left) rect(grid,0,y,w-left,top);
      if (h > top) rect(grid,x,0,left,h-top);
      if (w > left && h > top) rect(grid,0,0,w-left,h-top);
    }
  }
  for (const [level, grid] of coverage.entries()) {
    for (let y=0; y<rows; y++) {
      let sum = 0;
      for (let x=0; x<cols; x++) {
        const i = y*stride+x, slot = y*cols+x;
        sum += grid[i]!;
        grid[i] = sum + (y ? grid[i-stride]! : 0);
        if (grid[i]! > 0 && levels[slot]! > level) levels[slot] = level;
      }
    }
  }
}

export interface Page { x: number; y: number; left: number; top: number; level: number }
export function layoutPages(source: PageSource, levels: Uint8Array, maxSize: number) {
  const border = 2 ** source.coarse, side = pageSize + border * 2;
  const cols = source.width / pageSize, rows = source.height / pageSize;
  const table = new Float32Array(cols * rows * 4);
  const pages: Page[] = [];
  let area = 0;
  for (const level of levels) if (level < source.coarse) area += (side >> level) ** 2;
  if (!area) return;
  // Shelves for successively smaller tiles. Each origin remains aligned to
  // the coarsest level sampled from that tile.
  // Binary scaling keeps texel centres and the sampler's coordinate precision
  // stable when resolving a UV through the atlas.
  const power = (n: number) => 2 ** Math.ceil(Math.log2(n));
  const width = Math.min(maxSize, power(Math.max(side,Math.sqrt(area))));
  let y = 0;
  for (let level = 0; level < source.coarse; level++) {
    let x = 0;
    const size = side >> level;
    for (let i = 0; i < levels.length; i++) {
      if (levels[i] !== level) continue;
      if (x + size > width) { x = 0; y += size; }
      table.set([x + (border >> level), y + (border >> level), 1/(2**level), 0], i*4);
      pages.push({ x, y, left: (i%cols)*pageSize, top: Math.floor(i/cols)*pageSize, level });
      x += size;
    }
    if (x) y += size;
  }
  const height = power(y);
  return { width, height, cols, rows, table, pages, border, side };
}
