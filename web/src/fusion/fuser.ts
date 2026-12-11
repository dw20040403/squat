// 3D統合：Fuserインターフェースと標準の実装DltFuser（spec 5.5 手順2〜7）

import { undistortPixel, type Camera } from './camera';
import { HoldLast, OneEuroFilter3 } from './filters';
import { JOINT_INDICES, NUM_LANDMARKS, type Pose2D } from './landmarks';
import type { Vec3 } from './math';
import { decideSwap, type UndistortedPose } from './swap';
import { reprojectionErrorPx, triangulateDLT } from './triangulate';
import {
  BoneLengths,
  cameraRay,
  estimateSingleView,
  type JointSource,
  type SingleViewCandidate,
} from './singleView';
import type { PoseWorld } from './monocular';
import type { FusionParams } from '../params';

export interface FuserInput {
  /** 主時計の時刻（ms） */
  t: number;
  main: Pose2D | null;
  /** 主端末の時刻に合わせて補間済みの副端末の姿勢 */
  sub: Pose2D | null;
  /** 主カメラのworld landmarks。主カメラ1台の測定（MonoFuser）で使う */
  mainWorld?: PoseWorld | null;
}

export interface FusionQuality {
  /** 2台で三角測量した関節の再投影誤差の平均（画素）。なければnull。片方だけの関節は含めない */
  reprojErrPx: number | null;
  validJoints: number;
  swapApplied: boolean;
}

export interface FusedFrame {
  t: number;
  /** MediaPipeの番号で引ける33点（対象外の関節と欠損はnull）。平滑化後 */
  joints: (Vec3 | null)[];
  /** JOINT_INDICESの順 */
  joints3d: (Vec3 | null)[];
  /** その関節が今回のフレームで直接計算されたか（保持した値ならfalse） */
  fresh: boolean[];
  /** 関節ごとの3D座標の求め方（MediaPipeの番号で引ける33点）。保持した値は保持元の求め方。nullなら欠損 */
  source: (JointSource | null)[];
  /** 関節ごとの再投影誤差（画素）。計算しなかった関節はnull */
  jointErrPx: (number | null)[];
  quality: FusionQuality;
  /** 主端末の左右が入れ替わっていたか（現在は判定しない。将来用） */
  mainSwapApplied?: boolean;
}

/** 統合処理の抽象。将来EKFや骨長拘束つきの方式に差し替えられるようにする */
export interface Fuser {
  readonly name: string;
  process(input: FuserInput): FusedFrame;
  reset(): void;
}

export interface FuserCameras {
  main: Camera;
  sub: Camera;
}

function undistortPose(p: Pose2D, cam: Camera): UndistortedPose {
  return {
    pts: p.map(([u, v, vis]) => {
      const [x, y] = undistortPixel(u, v, cam.intr);
      return [x, y, vis] as [number, number, number];
    }),
    raw: p,
  };
}

export function emptyFrame(t: number): FusedFrame {
  return {
    t,
    joints: new Array<Vec3 | null>(NUM_LANDMARKS).fill(null),
    joints3d: JOINT_INDICES.map(() => null),
    fresh: new Array<boolean>(NUM_LANDMARKS).fill(false),
    source: new Array<JointSource | null>(NUM_LANDMARKS).fill(null),
    jointErrPx: new Array<number | null>(NUM_LANDMARKS).fill(null),
    quality: { reprojErrPx: null, validJoints: 0, swapApplied: false },
  };
}

export class DltFuser implements Fuser {
  readonly name = 'dlt';
  private holds = new Map<number, HoldLast<Vec3>>();
  private filters = new Map<number, OneEuroFilter3>();
  /** 保持している値の求め方 */
  private heldSource = new Map<number, JointSource>();
  /** 平滑化フィルタに今まで入れてきた値の求め方（変わったらフィルタをリセットする） */
  private filterSource = new Map<number, JointSource>();
  /** 前回の推定値（平滑化前）。片方だけの関節の奥行きを決めるのに使う */
  private prev = new Map<number, Vec3>();
  private bones = new BoneLengths();

  constructor(
    private cams: FuserCameras,
    private p: FusionParams,
  ) {
    this.reset();
  }

  reset(): void {
    this.holds.clear();
    this.filters.clear();
    this.heldSource.clear();
    this.filterSource.clear();
    this.prev.clear();
    this.bones.reset();
    for (const j of JOINT_INDICES) {
      this.holds.set(j, new HoldLast<Vec3>(this.p.maxHoldMs));
      this.filters.set(j, new OneEuroFilter3(this.p.oneEuro));
    }
  }

  process(input: FuserInput): FusedFrame {
    const out = emptyFrame(input.t);
    const raw: (Vec3 | null)[] = new Array<Vec3 | null>(NUM_LANDMARKS).fill(null);
    const src: (JointSource | null)[] = new Array<JointSource | null>(NUM_LANDMARKS).fill(null);

    if (input.main && input.sub) {
      // 手順2：歪み補正
      const um = undistortPose(input.main, this.cams.main);
      let us = undistortPose(input.sub, this.cams.sub);
      // 手順3：左右の取り違えの補正
      if (this.p.swapCorrection) {
        const d = decideSwap(
          um,
          us,
          this.cams.main,
          this.cams.sub,
          this.p.minVisibility,
          this.p.swapMarginPx ?? 3,
        );
        us = d.sub;
        out.quality.swapApplied = d.swapped;
      }
      // 手順4・5：三角測量と外れ値の判定
      const errs: number[] = [];
      for (const j of JOINT_INDICES) {
        const a = um.pts[j];
        const b = us.pts[j];
        if (a[2] < this.p.minVisibility || b[2] < this.p.minVisibility) continue;
        const X = triangulateDLT([
          { x: a[0], y: a[1], w: a[2], R: this.cams.main.extr.R, t: this.cams.main.extr.t },
          { x: b[0], y: b[1], w: b[2], R: this.cams.sub.extr.R, t: this.cams.sub.extr.t },
        ]);
        if (!X) continue;
        const e1 = reprojectionErrorPx(X, this.cams.main, um.raw[j][0], um.raw[j][1]);
        const e2 = reprojectionErrorPx(X, this.cams.sub, us.raw[j][0], us.raw[j][1]);
        const e = (e1 + e2) / 2;
        out.jointErrPx[j] = Number.isFinite(e) ? e : null;
        if (!(e <= this.p.maxReprojPx)) continue;
        raw[j] = X;
        src[j] = 'both';
        errs.push(e);
      }
      // 品質情報（再投影誤差の平均・有効な関節の数）は2台で三角測量した関節だけで計算する
      out.quality.validJoints = errs.length;
      out.quality.reprojErrPx = errs.length ? errs.reduce((s, v) => s + v, 0) / errs.length : null;
      this.bones.learn(raw, src);

      // 手順5b：片方のカメラでしか見えていない関節（2台で見えていて外れ値になった関節は除く）
      if (this.p.singleView !== false) {
        const cands: SingleViewCandidate[] = [];
        for (const j of JOINT_INDICES) {
          const okM = um.pts[j][2] >= this.p.minVisibility;
          const okS = us.pts[j][2] >= this.p.minVisibility;
          if (okM === okS) continue;
          const source = okM ? 'main' : 'sub';
          const pt = okM ? um.pts[j] : us.pts[j];
          const ray = cameraRay(pt[0], pt[1], this.cams[source].extr);
          if (ray) cands.push({ j, source, ray });
        }
        estimateSingleView(cands, raw, src, this.bones, this.prev);
      }
    }

    // 手順6・7：欠損の補完と平滑化
    JOINT_INDICES.forEach((j, k) => {
      const h = this.holds.get(j)!.update(raw[j], input.t);
      const f = this.filters.get(j)!;
      if (h.value === null) {
        f.reset();
        this.filterSource.delete(j);
        this.heldSource.delete(j);
        this.prev.delete(j);
        out.joints[j] = null;
      } else {
        if (!h.held) {
          this.heldSource.set(j, src[j]!);
          this.prev.set(j, h.value);
        }
        const s = this.heldSource.get(j)!;
        // 求め方が変わったら平滑化をやり直す（片方だけの値が2台で測った値に混ざらないように）
        if (this.filterSource.get(j) !== s) {
          f.reset();
          this.filterSource.set(j, s);
        }
        out.joints[j] = f.filter(h.value, input.t);
        out.fresh[j] = !h.held;
        out.source[j] = s;
      }
      out.joints3d[k] = out.joints[j];
    });
    return out;
  }
}

/** 3D関節（JOINT_INDICESの順）→ MediaPipeの番号で引ける33点 */
export function jointsByIndex(joints3d: (Vec3 | null)[], jointIndices = JOINT_INDICES): (Vec3 | null)[] {
  const out = new Array<Vec3 | null>(NUM_LANDMARKS).fill(null);
  jointIndices.forEach((j, k) => (out[j] = joints3d[k] ?? null));
  return out;
}
