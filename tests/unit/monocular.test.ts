import { describe, expect, it } from 'vitest';
import layout from '../../config/layout.json';
import { MonoEstimator, type PoseWorld } from '../../web/src/fusion/monocular';
import { JOINT_INDICES, LM } from '../../web/src/fusion/landmarks';
import { matVec3, mid, sub, type Vec3 } from '../../web/src/fusion/math';
import { computeAngles, METRIC_KEYS } from '../../web/src/metrics/angles';
import {
  lookAtCamera,
  projectPose,
  rng,
  squatMotion,
  squatSkeleton,
  SYNTH_INTRINSICS,
} from '../synthetic/generator';

const preset = layout.presets.find((p) => p.id === layout.default)!;
const FEET = [LM.leftHeel, LM.rightHeel, LM.leftFootIndex, LM.rightFootIndex];
const NO_FILTER = { minVisibility: 0.5, oneEuro: { minCutoff: 1e6, beta: 0, dCutoff: 1 } };

/** MediaPipeのworld landmarksの代わり：腰の中点を原点にしたカメラの軸の3D座標 */
function worldLandmarks(J: Vec3[], R: number[][]): PoseWorld {
  const hip = mid(J[LM.leftHip], J[LM.rightHip]);
  return J.map((X) => {
    const p = matVec3(R as never, sub(X, hip));
    return [p[0], p[1], p[2], 0.95];
  });
}

describe('主カメラ単体の3D推定', () => {
  it('world landmarksが正確なら、指標と位置が真値と一致する', () => {
    const cam = lookAtCamera(preset.main, SYNTH_INTRINSICS('m', true));
    const est = new MonoEstimator(cam, NO_FILTER);
    const r = rng(1);
    for (let i = 0; i < 30; i++) {
      // 推定はいちばん低い足の点が床（z=0）にあるとするので、真値もそうなるように下げる
      const J0 = squatSkeleton({ ...squatMotion(i / 10), yawDeg: 20, origin: [0.1, -0.05, 0] });
      const footZ = Math.min(...FEET.map((j) => J0[j][2]));
      const J = J0.map(([x, y, z]) => [x, y, z - footZ] as Vec3);
      const main2d = projectPose(J, cam, r, { sigmaPx: 0 })!;
      const m = est.process(i * 33, main2d, worldLandmarks(J, cam.extr.R));
      for (const j of JOINT_INDICES) {
        const X = m.joints[j]!;
        expect(Math.hypot(X[0] - J[j][0], X[1] - J[j][1], X[2] - J[j][2])).toBeLessThan(1e-3);
      }
      const a = computeAngles(m.joints);
      const t = computeAngles(J);
      for (const k of METRIC_KEYS) {
        if (t[k] === null) expect(a[k]).toBeNull();
        else expect(Math.abs(a[k]! - t[k]!)).toBeLessThan(0.01);
      }
    }
  });

  it('world landmarksがなければ関節はすべて欠損', () => {
    const cam = lookAtCamera(preset.main, SYNTH_INTRINSICS('m', false));
    const est = new MonoEstimator(cam, NO_FILTER);
    const J = squatSkeleton(squatMotion(0));
    const m = est.process(0, projectPose(J, cam, rng(2), { sigmaPx: 0 }), null);
    expect(m.joints3d.every((x) => x === null)).toBe(true);
  });
});
