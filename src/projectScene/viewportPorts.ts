import type { CameraNavigationEvent,CameraOrientation,ViewCameraIntent,ViewAxis } from '../ui/projectScene/viewState';
import type { RenderDisplay,V3 } from './viewportModel';
import type { PinSurfaceTarget } from './viewportPicking';
import type { ModelPlacementTarget } from './pinGizmo';
import type { ModelManipulation } from './modelTransform';
import type { DisplayCapture } from './displayCapture';
import type { SolidBackground } from './viewDisplay';
export interface ViewportObservation {
  readonly token: string; readonly ready: boolean; readonly issue: string | null; readonly dragging: boolean;
  /** Exact immutable input used for this projection; absent receipts cannot place pins/lines. */
  readonly display?: RenderDisplay;
  /** Changes for geometry/camera lifetime, but not an Orbit start/end without movement. */
  readonly pickToken?: string;
  readonly manipulating?: boolean;
  readonly camera?:CameraOrientation;readonly navigating?:boolean;readonly cameraReady?:boolean;
  readonly notice?: string | null;
  /** Information about the current drawing, separate from warnings and work in progress. */
  readonly drawingNotice?: string | null;
  readonly placementNotice?: string | null;
  readonly loading?: boolean;
  readonly retryAvailable?: boolean;
  readonly projection: 'perspective' | 'orthographic'; readonly axis: ViewAxis | null;
  readonly pins: readonly { id: string; x: number; y: number; visible: boolean; depthVisible?: boolean }[];
  readonly preview?: { readonly x: number; readonly y: number; readonly visible: boolean };
}
/** Draw-owned presentation only. Never a pick, capture, readiness or storage receipt. */
export interface ViewportPresentationFrame {
  readonly display: RenderDisplay; readonly generation: number;
  readonly width: number; readonly height: number;
  readonly camera: CameraOrientation; readonly projection: 'perspective' | 'orthographic'; readonly axis: ViewAxis | null;
  readonly navigating: boolean;
  readonly pins: readonly { readonly id: string; readonly x: number; readonly y: number; readonly visible: boolean }[];
}
export type PhotoPinTarget = {
  /** Only a confirmed local record edit can advance a paused surface. */
  readonly previousToken?: string;
  readonly token: string; readonly sceneId: string; readonly captionId: string;
  readonly assetId: string;
} & ({ readonly assetFrameId: string; readonly reviewKey?: never; readonly returning: boolean } |
     { readonly reviewKey: string; readonly assetFrameId?: never; readonly returning: false; readonly previousToken?: never });
export interface ProjectViewport {
  isDragging?(): boolean;
  /** Owned display preparation/retirement only; no storage or readiness authority. */
  idle?(): Promise<void>;
  observePresentation?(listener: (frame: ViewportPresentationFrame) => boolean): () => void;
  setPointDiameter?(assetId: string, diameter: number): void; pointDiameter?(assetId: string): number;
  update(display: RenderDisplay): void; setActive(active: boolean, photo?: PhotoPinTarget): void;
  /** Reserve placement input before Orbit receives pointerdown; independent of gizmo activity. */
  setPinPointerActive?(active: boolean): void;
  cancelTouch?(): void;
  copyStill?(target: HTMLCanvasElement): boolean;
  read(): ViewportObservation; camera(intent: ViewCameraIntent): void; retry(): void; dispose(): void;
  navigateCamera?(event:CameraNavigationEvent):boolean;
  revealPin?(display: RenderDisplay, captionId: string, destination: { x: number; y: number }): boolean;
  capture?(): DisplayCapture; recall?(payload: DisplayCapture): void;
  /** Includes exact readback verification; thrown verification must roll back before publication. */
  setBackground?(background: SolidBackground, verify?: () => void): void;
  pick?(target: PinSurfaceTarget, xCss: number, yCss: number): V3 | null;
  pickCreation?(targets: readonly PinSurfaceTarget[], xCss: number, yCss: number): { target: PinSurfaceTarget; position: V3; point?: { readonly pointIndex: number } } | null;
}
export type ViewportFactory = (canvas: HTMLCanvasElement, changed: (camera?: 'moving' | 'stopped') => void,
  proposePin?: (target: PinSurfaceTarget, positionAsset: V3, phase?: 'begin' | 'adjust' | 'restore') => boolean,
  proposeModel?: (target: ModelPlacementTarget, positionProject: V3, manipulation?: ModelManipulation) => boolean) => ProjectViewport;
