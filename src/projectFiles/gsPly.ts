import { NativeSha256 } from '../nativeGs/sha256';
import sourceText from '../../docs/specs/profiles/gs-ply-f32le-sh0-4-1.profile.json?raw';
import goldenText from '../../docs/specs/profiles/gs-ply-f32le-sh0-4-1.goldens.json?raw';
import { gsSourceDeclaration, gsRotation, gsOpacity, gsLinear } from '../domain/gsSource';
import { ProjectRecordFields } from '../domain/projectRecordFields';
import { cloneCanonicalValue, type JsonObject } from '../domain/values';
import { checkFileLimits, fileError, type FileValidationLimits } from './validation';

export interface GsInspection {
  readonly kind: 'gs'; readonly degree: number; readonly count: number;
  readonly digest: string; readonly byteLength: number;
  readonly headerBytes: number; readonly stride: number;
  readonly displayIssue: string | null;
  readonly bounds: { min: number[]; max: number[] }; readonly materials: readonly JsonObject[]; readonly surfaceRanges: readonly JsonObject[];
  readonly jpeg?: never; readonly occurrences?: never;
}
export type ValidatedGsBytes = GsInspection & { readonly bytes: Uint8Array; readonly file?: never };
export type ValidatedGsFile = GsInspection & { readonly file: Blob; readonly bytes?: never };
export type ValidatedGs = ValidatedGsBytes | ValidatedGsFile;
type GsContext = { readonly representationToAsset: JsonObject; readonly logicalBoundsAsset?: JsonObject };
const fail = (): never => fileError('完全なSH0〜4属性を持つbinary little-endian PLYを確認してください。');
const spec = JSON.parse(sourceText);
let checked: Promise<JsonObject> | undefined;
export function gsSourceProfile(): Promise<JsonObject> {
  return checked ??= (async () => {
    const hash = async (s: string) => [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s)))].map(n=>n.toString(16).padStart(2,'0')).join('');
    if (await hash(sourceText) !== gsSourceDeclaration.specificationSha256 || spec.id !== gsSourceDeclaration.id ||
      await hash(goldenText) !== spec.goldens.sha256) return fail();
    return gsSourceDeclaration;
  })();
}
/** Bounded content signature only. Partial GS must never fall through to ordinary points. */
export function hasGsPlySignature(bytes: Uint8Array): boolean {
  const prefix = new TextDecoder('ascii').decode(bytes.subarray(0,Math.min(bytes.length,65536)));
  const end = prefix.search(/(?:^|\r?\n)end_header\r?\n/);
  return /(?:^|\r?\n)property[^\r\n]* (?:opacity|scale_[^\s]*|rot_[^\s]*|f_dc_[^\s]*|f_rest_[^\s]*)(?:\r?\n|$)/.test(end < 0 ? prefix : prefix.slice(0,end));
}
export function gsPropertyNames(degree: number): string[] {
  return ['x','y','z','nx','ny','nz','f_dc_0','f_dc_1','f_dc_2',...Array.from({length:3*((degree+1)**2-1)},(_,i)=>`f_rest_${i}`),
    'opacity','scale_0','scale_1','scale_2','rot_0','rot_1','rot_2','rot_3'];
}
export function adjacentGsBound(value: number, up: boolean): number {
  if (!Number.isFinite(value)) return fail();
  if (value === 0) return up ? Number.MIN_VALUE : -Number.MIN_VALUE;
  const d = new DataView(new ArrayBuffer(8)); d.setFloat64(0,value,false);
  const bits = d.getBigUint64(0,false); d.setBigUint64(0,bits + ((value > 0) === up ? 1n : -1n),false);
  const n = d.getFloat64(0,false); return Number.isFinite(n) ? n === 0 ? 0 : n : fail();
}
const GS_CHUNK_BYTES = 65536, GS_PREFETCH_SLOTS = 4;
const LITTLE_ENDIAN = new Uint8Array(new Uint16Array([1]).buffer)[0] === 1;
const zero = (n: number) => n === 0 ? 0 : n;
const ownContext = (context?: GsContext) => context &&
  cloneCanonicalValue(context,{maxNodes:256,maxDepth:16,maxStringScalars:1000}) as unknown as GsContext;

/** Native immutable range, captured before any asynchronous inspection. */
export function captureGsBlob(input: Blob): Blob {
  return Blob.prototype.slice.call(input,0,input.size,input.type);
}
/** Bound the producer itself, including platforms whose native stream chunks vary. */
export function gsBlobStream(file: Blob, signal?: AbortSignal): ReadableStream<Uint8Array> {
  let issued = 0, closed = false;
  const queue: { expected: number; promise: Promise<ArrayBuffer> }[] = [];
  const cleanup = () => {
    if (closed) return;
    closed = true;
    queue.length = 0;
    signal?.removeEventListener('abort', cleanup);
  };
  signal?.addEventListener('abort', cleanup, { once: true });
  const fill = () => {
    while (!closed && !signal?.aborted && queue.length < GS_PREFETCH_SLOTS && issued < file.size) {
      const end = Math.min(file.size, issued + GS_CHUNK_BYTES);
      const promise = Blob.prototype.slice.call(file, issued, end).arrayBuffer();
      void promise.catch(() => {});
      queue.push({ expected: end - issued, promise });
      issued = end;
    }
  };
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        if (signal?.aborted) throw signal.reason ?? new DOMException('Operation aborted', 'AbortError');
        if (closed) return;
        fill();
        const next = queue.shift();
        if (!next) { cleanup(); controller.close(); return; }
        const bytes = new Uint8Array(await next.promise);
        if (signal?.aborted) throw signal.reason ?? new DOMException('Operation aborted', 'AbortError');
        if (closed) return;
        if (bytes.length !== next.expected) throw Error('GS source read changed');
        controller.enqueue(bytes);
      } catch (error) {
        cleanup();
        throw error;
      }
    },
    cancel() { cleanup(); },
  }, { highWaterMark: 0 });
}

/** Existing byte API owns input and context synchronously; original bits are returned. */
export async function inspectGsPly(input: Uint8Array, limits: FileValidationLimits, context?: GsContext): Promise<ValidatedGsBytes> {
  checkFileLimits(limits);
  if(input.byteLength>limits.maxFileBytes)return fileError('GSがこの検証の上限を超えています。');
  const bytes=input.slice(),captured=ownContext(context);
  let offset=0;
  const stream=new ReadableStream<Uint8Array>({pull(c){
    if(offset===bytes.length){c.close();return;}
    const end=Math.min(bytes.length,offset+GS_CHUNK_BYTES);c.enqueue(bytes.subarray(offset,end));offset=end;
  }},{highWaterMark:0});
  return {...await inspectGsPlyStream({size:bytes.length,stream:()=>stream},limits,captured),bytes};
}
function sliceGsChunks(input: ReadableStream<Uint8Array>, signal?: AbortSignal): ReadableStream<Uint8Array> {
  const reader = input.getReader();
  let current: Uint8Array | undefined, at = 0, released = false;
  const onAbort = () => { void reader.cancel(signal?.reason).catch(() => {}); };
  const release = () => { current = undefined; if (!released) { released = true; signal?.removeEventListener('abort', onAbort); reader.releaseLock(); } };
  signal?.addEventListener('abort', onAbort, { once: true });
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        while (!current) {
          signal?.throwIfAborted();
          const r = await reader.read();
          signal?.throwIfAborted();
          if (r.done) { release(); controller.close(); return; }
          if (r.value.length) { current = r.value; at = 0; }
        }
        const end = Math.min(at + GS_CHUNK_BYTES, current.length), view = current.subarray(at, end); at = end;
        if (at === current.length) current = undefined;
        controller.enqueue(view);
      } catch (error) {
        try { await reader.cancel(error); } catch { /* Preserve stream failure. */ }
        release(); controller.error(error);
      }
    },
    async cancel(reason) { try { await reader.cancel(reason); } finally { release(); } },
  }, { highWaterMark: 0 });
}
export async function inspectGsPlyFile(input: Blob, limits: FileValidationLimits, context?: GsContext, signal?: AbortSignal,
  boundedStream?: ReadableStream<Uint8Array>): Promise<ValidatedGsFile> {
  const file=captureGsBlob(input),captured=ownContext(context);
  const stream = boundedStream ? () => sliceGsChunks(boundedStream, signal) : () => gsBlobStream(file, signal);
  return {...await inspectGsPlyStream({size:file.size,stream},limits,captured,signal),file};
}

function parseGsHeader(bytes: Uint8Array, byteLength: number, limits: FileValidationLimits) {
  let offset = 0, crlf: boolean | undefined;
  const line = () => {
    const begin=offset; while (offset<bytes.length && bytes[offset]!==10 && offset<65536) offset++;
    if (offset===bytes.length || offset>=65536) return fail();
    const cr = bytes[offset-1]===13;
    if (crlf!==undefined && crlf!==cr) return fail(); crlf=cr;
    let text=''; for (let i=begin;i<offset-(cr?1:0);i++) { const n=bytes[i]!; if (n!==9 && (n<32 || n>126)) return fail(); text+=String.fromCharCode(n); }
    offset++; return text;
  };
  if (line()!=='ply' || line()!=='format binary_little_endian 1.0') return fail();
  let count: number | undefined; const properties: string[]=[];
  for (;;) {
    const text=line(); if (text==='end_header') break;
    if (/^(comment|obj_info)([ \t].*)?$/.test(text)) continue;
    if (/^element vertex [0-9]+$/.test(text) && count===undefined && properties.length===0) {
      count=Number(text.slice(15));
      if (!Number.isSafeInteger(count) || count<1 || count>0xffffffff || count>limits.maxItems) return fileError('GSの点数がこの検証の上限を超えています。');
    } else if (/^property float [a-zA-Z0-9_]+$/.test(text) && count!==undefined && properties.length<89) properties.push(text.slice(15));
    else return fail();
  }
  const degree=[0,1,2,3,4].find(d=>properties.join('|')===gsPropertyNames(d).join('|'));
  if (degree===undefined || count===undefined) return fail();
  const stride=properties.length*4, scalars=count*properties.length, size=count*stride;
  if (!Number.isSafeInteger(size) || scalars>limits.maxValues || size!==byteLength-offset) return fail();
  return {offset,degree,count,stride,properties};
}

/** Complete inspection and incremental hash; no retained whole-source array. */
export async function inspectGsPlyStream(input: {readonly size:number;stream():ReadableStream<Uint8Array>},
  limits: FileValidationLimits, context?: GsContext, signal?: AbortSignal): Promise<GsInspection> {
  checkFileLimits(limits);
  const byteLength=input.size;
  if(!Number.isSafeInteger(byteLength)||byteLength<=0||byteLength>limits.maxFileBytes)return fileError('GSがこの検証の上限を超えています。');
  context=ownContext(context);signal?.throwIfAborted();
  const reader=input.stream().getReader(),hash=new NativeSha256();
  let pending=new Uint8Array(0),at=0,observed=0,reads=0;
  const abort=()=>signal?.throwIfAborted();
  const onAbort=()=>{void reader.cancel(signal?.reason).catch(()=>{});};
  signal?.addEventListener('abort',onAbort,{once:true});
  const available=async()=>{
    while(at===pending.length){
      abort();const next=await reader.read();abort();
      if(++reads>byteLength+1)return fail(); // Includes empty chunks and final EOF.
      if(next.done){if(observed!==byteLength)return fail();return false;}
      if(!(next.value instanceof Uint8Array)||next.value.length>GS_CHUNK_BYTES||next.value.length>byteLength-observed)return fail();
      pending=next.value.slice();
      at=0;observed+=pending.length;hash.update(pending);
    }
    return true;
  };
  try {
    await gsSourceProfile();abort();
    const header=new Uint8Array(65536);let length=0,lineStart=0;
    for(;;){
      if(!await available()||length===header.length)return fail();
      const value=pending[at++]!;header[length++]=value;
      if(value===10){
        let end=length-1;if(header[end-1]===13)end--;
        const text=String.fromCharCode(...header.subarray(lineStart,end));lineStart=length;
        if(text==='end_header')break;
      }
    }
    const {offset,degree,count,stride,properties}=parseGsHeader(header.subarray(0,length),byteLength,limits);
  const aligned = new Uint8Array(GS_CHUNK_BYTES + stride), alignedView = new DataView(aligned.buffer);
  const alignedF32 = LITTLE_ENDIAN ? new Float32Array(aligned.buffer) : null;
  let alignedLen = pending.length - at, alignedAt = 0;
  if (alignedLen) aligned.set(pending.subarray(at), 0);
  const pullPayload = async (): Promise<boolean> => {
    for (;;) {
      abort(); const next = await reader.read(); abort();
      if (++reads > byteLength + 1) return fail();
      if (next.done) { if (observed !== byteLength) return fail(); return false; }
      if (!(next.value instanceof Uint8Array) || next.value.length > GS_CHUNK_BYTES || next.value.length > byteLength - observed) return fail();
      if (!next.value.length) continue;
      aligned.set(next.value, alignedLen);
      const added = aligned.subarray(alignedLen, alignedLen + next.value.length);
      observed += added.length; alignedLen += added.length; hash.update(added);
      return true;
    }
  };
  const transform=context?.representationToAsset ?? { translation:[0,0,0], rotationXYZW:[0,0,0,1], uniformScale:1, reflection:'none' };
  const fields=new ProjectRecordFields(); fields.transform(transform,[],true); if(fields.unknown) return fail();
  const q=transform.rotationXYZW as number[], rotation=gsRotation([q[3]!,q[0]!,q[1]!,q[2]!]), scale=transform.uniformScale as number;
  const linear=rotation.map(r=>r.map((v,k)=>(scale*v)*(transform.reflection==='x' && k===0?-1:1)));
  const l00=linear[0]![0]!,l01=linear[0]![1]!,l02=linear[0]![2]!;
  const l10=linear[1]![0]!,l11=linear[1]![1]!,l12=linear[1]![2]!;
  const l20=linear[2]![0]!,l21=linear[2]![1]!,l22=linear[2]![2]!;
  const translation=transform.translation as number[], tx=translation[0]!, ty=translation[1]!, tz=translation[2]!;
  let min0=Infinity,min1=Infinity,min2=Infinity,max0=-Infinity,max1=-Infinity,max2=-Infinity,size0=1,size1=1,size2=1;
  const bands=(degree+1)**2,weights=Float64Array.from({length:bands},(_,k)=>Math.sqrt((2*Math.floor(Math.sqrt(k))+1)/(4*Math.PI)));
  const propCount=properties.length, v=alignedF32 ? null : new Float64Array(propCount);
  let nonempty=false,displayIssue:string|null=null; const rest=3*(bands-1), end=9+rest;
  for(let row=0;row<count;row++) {
    abort();
    if(alignedLen-alignedAt<stride) {
      const rem=alignedLen-alignedAt;
      if(rem)aligned.copyWithin(0,alignedAt,alignedLen);
      alignedAt=0;alignedLen=rem;
      while(alignedLen<stride){if(!await pullPayload())return fail();abort();}
    }
    const rowAt=alignedAt; alignedAt+=stride;
    let px:number,py:number,pz:number,op:number,ls0:number,ls1:number,ls2:number,qw:number,qx:number,qy:number,qz:number;
    if(alignedF32){
      const fBase=rowAt>>>2;
      // SH coefficients are checked when computing their color bound below.
      for(let k=0;k<9;k++){if(!Number.isFinite(alignedF32[fBase+k]!))return fail();}
      for(let k=end;k<propCount;k++){if(!Number.isFinite(alignedF32[fBase+k]!))return fail();}
      for(let channel=0;channel<3;channel++){
        let bound=.5+Math.abs(alignedF32[fBase+6+channel]!)*weights[0]!;
        const coeffBase=fBase+9+channel*(bands-1);
        for(let k=1;k<bands;k++){const coefficient=alignedF32[coeffBase+k-1]!;
          if(!Number.isFinite(coefficient))return fail();
          const magnitude=Math.abs(coefficient);
          bound+=magnitude*weights[k]!;if(magnitude>65536)displayIssue='このGSの係数は表示できる範囲を超えています。原本は保持しています。';}
        const linearBound=gsLinear(bound);
        if(!Number.isFinite(linearBound)||linearBound>65504)displayIssue='このGSの色は表示できる範囲を超えています。原本は保持しています。';
      }
      px=alignedF32[fBase]!;py=alignedF32[fBase+1]!;pz=alignedF32[fBase+2]!;
      op=alignedF32[fBase+end]!;
      ls0=alignedF32[fBase+end+1]!;ls1=alignedF32[fBase+end+2]!;ls2=alignedF32[fBase+end+3]!;
      qw=alignedF32[fBase+end+4]!;qx=alignedF32[fBase+end+5]!;qy=alignedF32[fBase+end+6]!;qz=alignedF32[fBase+end+7]!;
    }else{
      for(let k=0;k<propCount;k++){const value=alignedView.getFloat32(rowAt+k*4,true);if(!Number.isFinite(value))return fail();v![k]=value;}
      for(let channel=0;channel<3;channel++){
        let bound=.5;
        const coeffBase=9+channel*(bands-1);
        for(let k=0;k<bands;k++){const coefficient=v![k===0?6+channel:coeffBase+k-1]!;
          bound+=Math.abs(coefficient)*weights[k]!;if(k>0&&Math.abs(coefficient)>65536)displayIssue='このGSの係数は表示できる範囲を超えています。原本は保持しています。';}
        const linearBound=gsLinear(bound);
        if(!Number.isFinite(linearBound)||linearBound>65504)displayIssue='このGSの色は表示できる範囲を超えています。原本は保持しています。';
      }
      px=v![0]!;py=v![1]!;pz=v![2]!;
      op=v![end]!;
      ls0=v![end+1]!;ls1=v![end+2]!;ls2=v![end+3]!;
      qw=v![end+4]!;qx=v![end+5]!;qy=v![end+6]!;qz=v![end+7]!;
    }
    const qNorm=Math.sqrt(((qw*qw+qx*qx)+qy*qy)+qz*qz);
    if(!(qNorm>0)||!Number.isFinite(qNorm))return fail();
    let nw=qw/qNorm,nx=qx/qNorm,ny=qy/qNorm,nz=qz/qNorm;
    const firstNonZero=nw!==0?nw:nx!==0?nx:ny!==0?ny:nz;
    if(firstNonZero<0){nw=-nw;nx=-nx;ny=-ny;nz=-nz;}
    nw=zero(nw);nx=zero(nx);ny=zero(ny);nz=zero(nz);
    const s0=Math.exp(ls0),s1=Math.exp(ls1),s2=Math.exp(ls2);
    const var0=Math.exp(2*ls0),var1=Math.exp(2*ls1),var2=Math.exp(2*ls2);
    if(!Number.isFinite(s0)||s0<=0||!Number.isFinite(s1)||s1<=0||!Number.isFinite(s2)||s2<=0||
      !Number.isFinite(var0)||var0<=0||!Number.isFinite(var1)||var1<=0||!Number.isFinite(var2)||var2<=0)return fail();
    const r00=1-2*(ny*ny+nz*nz),r01=2*(nx*ny-nz*nw),r02=2*(nx*nz+ny*nw);
    const r10=2*(nx*ny+nz*nw),r11=1-2*(nx*nx+nz*nz),r12=2*(ny*nz-nx*nw);
    const r20=2*(nx*nz-ny*nw),r21=2*(ny*nz+nx*nw),r22=1-2*(nx*nx+ny*ny);
    const c00=zero(((r00*var0)*r00+(r01*var1)*r01)+(r02*var2)*r02);
    if(!Number.isFinite(c00)||c00<=0)return fail();
    const c01=zero(((r00*var0)*r10+(r01*var1)*r11)+(r02*var2)*r12);
    if(!Number.isFinite(c01))return fail();
    const c02=zero(((r00*var0)*r20+(r01*var1)*r21)+(r02*var2)*r22);
    if(!Number.isFinite(c02))return fail();
    const c11=zero(((r10*var0)*r10+(r11*var1)*r11)+(r12*var2)*r12);
    if(!Number.isFinite(c11)||c11<=0)return fail();
    const c12=zero(((r10*var0)*r20+(r11*var1)*r21)+(r12*var2)*r22);
    if(!Number.isFinite(c12))return fail();
    const c22=zero(((r20*var0)*r20+(r21*var1)*r21)+(r22*var2)*r22);
    if(!Number.isFinite(c22)||c22<=0)return fail();
    const m0=zero(((l00*px+l01*py)+l02*pz)+tx);
    const m1=zero(((l10*px+l11*py)+l12*pz)+ty);
    const m2=zero(((l20*px+l21*py)+l22*pz)+tz);
    const t00=(l00*c00+l01*c01)+l02*c02,t01=(l00*c01+l01*c11)+l02*c12,t02=(l00*c02+l01*c12)+l02*c22;
    const t10=(l10*c00+l11*c01)+l12*c02,t11=(l10*c01+l11*c11)+l12*c12,t12=(l10*c02+l11*c12)+l12*c22;
    const t20=(l20*c00+l21*c01)+l22*c02,t21=(l20*c01+l21*c11)+l22*c12,t22=(l20*c02+l21*c12)+l22*c22;
    const a00=zero((t00*l00+t01*l01)+t02*l02);
    const a01=zero((t00*l10+t01*l11)+t02*l12);
    const a02=zero((t00*l20+t01*l21)+t02*l22);
    const a11=zero((t10*l10+t11*l11)+t12*l12);
    const a12=zero((t10*l20+t11*l21)+t12*l22);
    const a22=zero((t20*l20+t21*l21)+t22*l22);
    if(!Number.isFinite(m0)||!Number.isFinite(m1)||!Number.isFinite(m2)||
      !Number.isFinite(a00)||a00<=0||!Number.isFinite(a01)||!Number.isFinite(a02)||
      !Number.isFinite(a11)||a11<=0||!Number.isFinite(a12)||!Number.isFinite(a22)||a22<=0)return fail();
    if(gsOpacity(op)<.5/255) continue; nonempty=true;
    const rad0=4*Math.sqrt(a00),rad1=4*Math.sqrt(a11),rad2=4*Math.sqrt(a22);
    min0=Math.min(min0,m0-rad0);max0=Math.max(max0,m0+rad0);size0=Math.max(size0,Math.abs(m0),rad0);
    min1=Math.min(min1,m1-rad1);max1=Math.max(max1,m1+rad1);size1=Math.max(size1,Math.abs(m1),rad1);
    min2=Math.min(min2,m2-rad2);max2=Math.max(max2,m2+rad2);size2=Math.max(size2,Math.abs(m2),rad2);
  }
  const min=[min0,min1,min2],max=[max0,max1,max2],sizes=[size0,size1,size2];
  if(!nonempty) return fail();
  let bounds={ min:min.map((n,k)=>adjacentGsBound(n-64*Number.EPSILON*sizes[k]!,false)),
    max:max.map((n,k)=>adjacentGsBound(n+64*Number.EPSILON*sizes[k]!,true)) };
  if(context?.logicalBoundsAsset) {
    fields.bounds(context.logicalBoundsAsset,[]); if(fields.unknown) return fail();
    const retained=context.logicalBoundsAsset as unknown as typeof bounds;
    for(let k=0;k<3;k++) if(retained.min[k]!>min[k]! || retained.max[k]!<max[k]! ||
      Math.abs(retained.min[k]!-bounds.min[k]!)>16*Number.EPSILON*sizes[k]! || Math.abs(retained.max[k]!-bounds.max[k]!)>16*Number.EPSILON*sizes[k]!) return fail();
    bounds={ min:[...retained.min], max:[...retained.max] };
  }
    if(alignedAt<alignedLen || await pullPayload())return fail();abort();
    return {kind:'gs',degree,count,headerBytes:offset,stride,displayIssue,bounds,materials:[],surfaceRanges:[{kind:'splatSample',count}],digest:hash.digestHex(),byteLength};
  } finally {
    signal?.removeEventListener('abort',onAbort);
    try{await reader.cancel();}catch{/* Preserve inspection/read/abort failure. */}finally{reader.releaseLock();}
  }
}
