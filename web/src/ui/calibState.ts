// 外部校正の結果とカメラ配置の設定（主端末のlocalStorageに保存する）
import type { Extrinsics, Intrinsics } from '../fusion/camera';
import type { LayoutCamera, LayoutConfig } from '../params';
import type { CameraMode, MeasuredLayout } from '../record/session';
import { KEYS, loadJson, saveJson } from '../util/storage';

export interface StoredCamCalib {
  deviceName: string;
  extr: Extrinsics;
  reprojErrPx: number;
  videoSize: [number, number];
  markers: number[];
  method: string;
}

export interface StoredCalibration {
  savedAt: number;
  main: StoredCamCalib;
  /** 主カメラ1台で校正したときはnull */
  sub: StoredCamCalib | null;
  /** 2台の配置の実測（主カメラ1台で校正したときはnull） */
  measured: MeasuredLayout | null;
}

/** カメラ配置の「フリー」：見本の配置を使わない（図に見本のカメラを出さず、実測との比較もしない） */
export const FREE_LAYOUT_ID = 'free';

export interface LayoutSelection {
  /** プリセットのID。手で入力した場合はnull、フリーはFREE_LAYOUT_ID */
  presetId: string | null;
  main: LayoutCamera;
  sub: LayoutCamera;
}

export const loadCalibration = (): StoredCalibration | null =>
  loadJson<StoredCalibration | null>(KEYS.extrinsics, null);
export const saveCalibration = (c: StoredCalibration | null): void => saveJson(KEYS.extrinsics, c);

export function loadLayoutSelection(cfg: LayoutConfig): LayoutSelection {
  const saved = loadJson<LayoutSelection | null>(KEYS.layout, null);
  if (saved) return saved;
  const p = cfg.presets.find((x) => x.id === cfg.default) ?? cfg.presets[0];
  return { presetId: p.id, main: { ...p.main }, sub: { ...p.sub } };
}
export const saveLayoutSelection = (l: LayoutSelection): void => saveJson(KEYS.layout, l);

export const isFreeLayout = (l: Pick<LayoutSelection, 'presetId'>): boolean => l.presetId === FREE_LAYOUT_ID;

/** 撮影モード（主端末の設定）：dual＝2台、single＝主カメラ1台 */
export const loadCameraMode = (): CameraMode =>
  loadJson<CameraMode>(KEYS.cameraMode, 'dual') === 'single' ? 'single' : 'dual';
export const saveCameraMode = (m: CameraMode): void => saveJson(KEYS.cameraMode, m);

/** オフラインモードで使う calibration.json（spec 5.10.1） */
export interface CalibrationFile {
  version: 1;
  createdAt: number;
  main: {
    deviceName: string;
    intrinsics: Intrinsics | null;
    extrinsics: Extrinsics;
    videoSize: [number, number];
  };
  sub: {
    deviceName: string;
    intrinsics: Intrinsics | null;
    extrinsics: Extrinsics;
    videoSize: [number, number];
  };
  layout: { planned: LayoutSelection | null; measured: MeasuredLayout | null };
}

/** テスト録画の付随データ（<role>-meta.json） */
export interface RecordingMeta {
  role: 'main' | 'sub';
  deviceName: string;
  intrinsics: Intrinsics | null;
  /** 録画開始時刻（主時計、ms） */
  recordStartedAt: number;
  videoSize: [number, number];
  mimeType: string;
  cameraLabel?: string;
  clockOffsetMs?: number;
}
