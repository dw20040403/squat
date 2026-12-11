// 主端末のカメラ1台だけでの3D推定（2台での測定とは別に、比べるために記録する）
//
// MediaPipeは2D骨格と一緒に「腰の中点を原点にした3D座標（world landmarks、m）」を出す。
// この座標の軸はカメラの軸（x右・y下・z奥）にほぼそろっているので、主カメラの外部パラメータの回転で
// 世界座標（床が z=0、Z軸が鉛直上向き）の向きに直す。
// 位置（どこに立っているか）は、いちばん低い足の点が床にあるとして、その点の光線と床の交点から決める。
// 指標の計算には向きだけが効き、位置は3D表示のためだけに使う。副カメラのデータは一切使わない。

import { undistortPixel, type Camera } from './camera';
import { emptyFrame, type FusedFrame, type Fuser, type FuserInput } from './fuser';
import { OneEuroFilter3, type OneEuroParams } from './filters';
import { JOINT_INDICES, LM, NUM_LANDMARKS, type Pose2D } from './landmarks';
import { matVec3, sub, transpose, type Mat3, type Vec3 } from './math';
import { cameraRay, pointOnRay } from './singleView';

/** MediaPipeのworld landmarks：33点×[x, y, z, visibility]（m、腰の中点が原点、カメラの軸） */
export type PoseWorld = [number, number, number, number][];

const FEET = [LM.leftHeel, LM.rightHeel, LM.leftFootIndex, LM.rightFootIndex];

export interface MonoFrame {
  /** MediaPipeの番号で引ける33点（対象外の関節と欠損はnull）。世界座標、平滑化後 */
  joints: (Vec3 | null)[];
  /** JOINT_INDICESの順 */
  joints3d: (Vec3 | null)[];
}

export class MonoEstimator {
  private filters = new Map<number, OneEuroFilter3>();
  /** 前回の腰の中点（世界座標）。足が床に見つからないときに使う */
  private anchor: Vec3 | null = null;
  private Rt: Mat3;

  constructor(
    private cam: Camera,
    private p: { minVisibility: number; oneEuro: OneEuroParams },
  ) {
    this.Rt = transpose(cam.extr.R) as Mat3;
  }

  reset(): void {
    this.filters.clear();
    this.anchor = null;
  }

  process(t: number, main2d: Pose2D | null, world: PoseWorld | null | undefined): MonoFrame {
    const joints = new Array<Vec3 | null>(NUM_LANDMARKS).fill(null);
    const out = (): MonoFrame => ({ joints, joints3d: JOINT_INDICES.map((j) => joints[j]) });
    if (!main2d || !world || world.length < NUM_LANDMARKS) {
      this.filters.clear();
      return out();
    }
    const visible = (j: number) => main2d[j][2] >= this.p.minVisibility;
    // カメラの軸 → 世界の向き（腰の中点からの相対位置）
    const rel = world.map(([x, y, z]) => matVec3(this.Rt, [x, y, z]));
    const hip = this.locate(main2d, rel, visible) ?? this.anchor;
    if (!hip) return out();
    this.anchor = hip;
    for (const j of JOINT_INDICES) {
      if (!visible(j)) {
        this.filters.delete(j);
        continue;
      }
      const r = rel[j];
      const X: Vec3 = [hip[0] + r[0], hip[1] + r[1], hip[2] + r[2]];
      let f = this.filters.get(j);
      if (!f) {
        f = new OneEuroFilter3(this.p.oneEuro);
        this.filters.set(j, f);
      }
      joints[j] = f.filter(X, t);
    }
    return out();
  }

  /** いちばん低い足の点を床に置いたときの腰の中点（世界座標）。決められなければnull */
  private locate(main2d: Pose2D, rel: Vec3[], visible: (j: number) => boolean): Vec3 | null {
    let low = -1;
    for (const j of FEET) if (visible(j) && (low < 0 || rel[j][2] < rel[low][2])) low = j;
    if (low < 0) return null;
    const [x, y] = undistortPixel(main2d[low][0], main2d[low][1], this.cam.intr);
    const ray = cameraRay(x, y, this.cam.extr);
    // 床（z=0）より上にカメラがあり、光線が下を向いているときだけ交点がある
    if (!ray || !(ray.d[2] < -1e-6) || !(ray.C[2] > 0)) return null;
    const foot = pointOnRay(ray, -ray.C[2] / ray.d[2]);
    return sub(foot, rel[low]);
  }
}

/**
 * 主カメラ1台の測定（撮影モード：主カメラ1台）で使うFuser。MonoEstimatorの結果を、2台のときと同じ形で返す。
 * 再投影誤差は2台の対応の確認に使うもので、1台では意味がないため計算しない（null）。
 * 全関節が主カメラだけの推定なので、片方のカメラだけの関節（source）としては扱わない。
 */
export class MonoFuser implements Fuser {
  readonly name = 'mono';
  private est: MonoEstimator;

  constructor(cam: Camera, p: { minVisibility: number; oneEuro: OneEuroParams }) {
    this.est = new MonoEstimator(cam, p);
  }

  reset(): void {
    this.est.reset();
  }

  process(input: FuserInput): FusedFrame {
    const out = emptyFrame(input.t);
    const m = this.est.process(input.t, input.main, input.mainWorld);
    let n = 0;
    JOINT_INDICES.forEach((j, k) => {
      const X = m.joints[j];
      out.joints[j] = X;
      out.joints3d[k] = X;
      out.fresh[j] = !!X;
      if (X) n++;
    });
    out.quality.validJoints = n;
    return out;
  }
}
