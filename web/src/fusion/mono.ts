// 主カメラ1台の統合：MediaPipeの3D座標（worldLandmarks）を、主カメラの外部パラメータで世界座標（ボード基準・z上向き）に変換する
//
// worldLandmarksは腰の中点を原点とし、軸はカメラの向き（x右・y下・z奥。OpenCVのカメラ座標と同じ）の、
// 単眼の学習モデルによる推定値。回転は外部パラメータのRᵀで世界座標に直し、位置は
// 「最も低い足の点（かかと・足先）が床（z=0）にある」として、その点の画素を通る視線と床の交点に合わせる。
// 奥行き方向は推定のため、2台で三角測量した場合より精度は落ちる。

import { cameraCenter, undistortPixel, type Camera } from './camera';
import { emptyFrame, JointSmoother, type FusedFrame, type Fuser, type FuserInput } from './fuser';
import { JOINT_INDICES, LM, NUM_LANDMARKS } from './landmarks';
import { add, matVec3, sub, transpose, type Mat3, type Vec3 } from './math';
import type { FusionParams } from '../params';

const FOOT_POINTS = [LM.leftHeel, LM.rightHeel, LM.leftFootIndex, LM.rightFootIndex];

export class MonoFuser implements Fuser {
  readonly name = 'mono';
  private smoother: JointSmoother;
  private Rt: Mat3;
  private C: Vec3;
  /** 直前のフレームで求めた平行移動（足が見えないフレームで使う） */
  private lastT: Vec3 | null = null;

  constructor(
    private cam: Camera,
    private p: FusionParams,
  ) {
    this.smoother = new JointSmoother(p);
    this.Rt = transpose(cam.extr.R) as Mat3;
    this.C = cameraCenter(cam.extr);
  }

  reset(): void {
    this.smoother.reset();
    this.lastT = null;
  }

  /** 画素（歪みあり）を通る視線の、世界座標での向き */
  private rayDir(u: number, v: number): Vec3 {
    const [x, y] = undistortPixel(u, v, this.cam.intr);
    return matVec3(this.Rt, [x, y, 1]) as Vec3;
  }

  /** 視線と床（z=0）の交点。カメラの前方で交わらなければnull */
  private floorHit(u: number, v: number): Vec3 | null {
    const d = this.rayDir(u, v);
    if (Math.abs(d[2]) < 1e-9) return null;
    const s = -this.C[2] / d[2];
    if (!(s > 0)) return null;
    return [this.C[0] + s * d[0], this.C[1] + s * d[1], 0];
  }

  process(input: FuserInput): FusedFrame {
    const out = emptyFrame(input.t);
    const raw: (Vec3 | null)[] = new Array<Vec3 | null>(NUM_LANDMARKS).fill(null);
    const main = input.main;
    const world = input.mainWorld;

    if (main && world) {
      // 回転だけを世界座標に直す（原点は腰の中点のまま）
      const rel: (Vec3 | null)[] = new Array<Vec3 | null>(NUM_LANDMARKS).fill(null);
      for (const j of JOINT_INDICES) {
        if (main[j][2] < this.p.minVisibility || !world[j]) continue;
        rel[j] = matVec3(this.Rt, world[j]) as Vec3;
      }
      // 位置：最も低い足の点を床に置く
      let T: Vec3 | null = null;
      let lowest: number | null = null;
      for (const j of FOOT_POINTS) {
        const r = rel[j];
        if (r && (lowest === null || r[2] < rel[lowest]![2])) lowest = j;
      }
      if (lowest !== null) {
        const hit = this.floorHit(main[lowest][0], main[lowest][1]);
        if (hit) T = sub(hit, rel[lowest]!);
      }
      if (!T) T = this.lastT;
      if (!T) {
        // 足が見えない最初のフレーム：腰の中点を、カメラからボードの原点までの距離に置く
        const lh = main[LM.leftHip];
        const rh = main[LM.rightHip];
        const d = this.rayDir((lh[0] + rh[0]) / 2, (lh[1] + rh[1]) / 2);
        const dn = Math.hypot(d[0], d[1], d[2]);
        const dist = Math.hypot(this.C[0], this.C[1], this.C[2]);
        T = add(this.C, [(d[0] / dn) * dist, (d[1] / dn) * dist, (d[2] / dn) * dist]);
      }
      this.lastT = T;
      let n = 0;
      for (const j of JOINT_INDICES) {
        const r = rel[j];
        if (!r) continue;
        raw[j] = add(r, T);
        n++;
      }
      out.quality.validJoints = n;
      // 再投影誤差は2台の対応の確認に使うもので、1台では意味がないため計算しない（null）
    }

    this.smoother.apply(raw, input.t, out);
    return out;
  }
}
