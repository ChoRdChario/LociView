import { expect, it } from 'vitest';
import * as THREE from 'three';
import { emptyDemand, layoutPages, pageSize, visiblePages } from '../src/projectScene/texturePages';

const source = { width: 8192, height: 4096, coarse: 3 };
function pagesAt(zoom: number, x = 0) {
  const camera = new THREE.OrthographicCamera(-1,1,1,-1,.1,10);
  camera.position.set(x,0,1);
  camera.zoom = zoom;
  camera.updateProjectionMatrix();
  camera.updateMatrixWorld();
  const mesh = new THREE.Mesh(new THREE.PlaneGeometry(2,2));
  const demand = emptyDemand(source);
  visiblePages(source,demand,mesh,camera,640,480);
  return demand;
}

it('requests original texels only in the visible portion of a close-up and retires them on zoom out', () => {
  const overview = pagesAt(1);
  expect(layoutPages(source,overview,8192)).toBeUndefined();
  const detail = pagesAt(32);
  expect(detail[16*64+32]).toBe(0);
  expect(detail[16*64+2]).toBe(source.coarse);
  const moved = pagesAt(32,-.94);
  expect(moved[16*64+32]).toBe(source.coarse);
  expect(moved[16*64+2]).toBe(0);
  expect(pagesAt(1)).toEqual(overview);
  expect(pagesAt(32,3)).toEqual(overview);
});

it('keeps variable-sized pages disjoint, padded and aligned through the shared mip', () => {
  const levels = emptyDemand(source);
  for (let i=0;i<levels.length;i++) levels[i] = i%4;
  const layout = layoutPages(source,levels,8192)!;
  const { border, width, height, table } = layout;
  const occupied = new Set<number>();
  for (const {x,y,top,left,level} of layout.pages) {
    const size = layout.side >> level;
    const padding = border >> level;
    const index = (top/pageSize * layout.cols + left/pageSize)*4;
    expect(table.slice(index,index+3)).toEqual(new Float32Array([x+padding,y+padding,1/2**level]));
    expect((x|y|size)%padding).toBe(0);
    expect(x+size <= width && y+size <= height).toBe(true);
    for (let a=0;a<size;a+=layout.side/4) for (let b=0;b<size;b+=layout.side/4) {
      const key = (y+b)*width+x+a;
      if (occupied.has(key)) throw Error('overlapping page');
      occupied.add(key);
    }
  }
  expect(layout.pages.length).toBe(levels.length*.75);
});
