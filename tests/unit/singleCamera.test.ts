import { describe, expect, it } from 'vitest';
import params from '../../config/params.json';
import layout from '../../config/layout.json';
import { JOINT_INDICES, LM } from '../../web/src/fusion/landmarks';
import { matVec3, mid, sub, type Vec3 } from '../../web/src/fusion/math';
import { MonoFuser, type PoseWorld } from '../../web/src/fusion/monocular';
import { recomputeMonoFrames } from '../../web/src/fusion/pipeline';
import { computeAngles } from '../../web/src/metrics/angles';
import type { Params } from '../../web/src/params';
import { sessionCameraMode, toRecordFrame } from '../../web/src/record/session';
import { makeSequence } from '../synthetic/generator';

const P = params as unknown as Params;
const preset = layout.presets.find((p) => p.id === layout.default)!;
const NO_FILTER: Params = { ...P, fusion: { ...P.fusion, oneEuro: { minCutoff: 1e6, beta: 0, dCutoff: 1 } } };

/** MediaPipeのworldLandmarksの代わり：腰の中点を原点にし、軸をカメラの向きにした3D座標 */
function fakeWorld(J: Vec3[], R: number[][]): PoseWorld {
  const hip = mid(J[LM.leftHip], J[LM.rightHip]);
  return J.map((X) => [...matVec3(R, sub(X, hip)), 1] as [number, number, number, number]);
}

describe('主カメラ1台の測定（MonoFuser）', () => {
  const seq = makeSequence({ durationS: 3, layout: preset, noise: { sigmaPx: 0 }, subPhaseMs: 0 });
  const cam = seq.cams.main;

  it('3D座標が正しければ、関節の形と指標を再現し、位置も床に合う', () => {
    const fuser = new MonoFuser(cam, NO_FILTER.fusion);
    let maxShape = 0;
    let maxPos = 0;
    let maxAng = 0;
    seq.main.forEach((m, i) => {
      const J = seq.truth[i].joints;
      const f = fuser.process({ t: m.t, main: m.pose, sub: null, mainWorld: fakeWorld(J, cam.extr.R) });
      expect(f.quality.reprojErrPx).toBeNull();
      expect(f.quality.validJoints).toBe(JOINT_INDICES.length);
      // 位置は「最も低い足の点が床にある」と仮定して合わせる（合成データの足先は床から2cm上）
      const off = sub(f.joints[LM.leftHip]!, J[LM.leftHip]);
      maxPos = Math.max(maxPos, Math.hypot(...off));
      for (const j of JOINT_INDICES) {
        const d = sub(sub(f.joints[j]!, J[j]), off);
        maxShape = Math.max(maxShape, Math.hypot(...d));
      }
      const a = computeAngles(f.joints);
      const ta = computeAngles(J);
      for (const k of ['kneeFlexL', 'kneeFlexR', 'trunkLean', 'shinLeanL'] as const)
        maxAng = Math.max(maxAng, Math.abs(a[k]! - ta[k]!));
    });
    expect(maxShape).toBeLessThan(0.002);
    expect(maxPos).toBeLessThan(0.1);
    expect(maxAng).toBeLessThan(0.1);
  });

  it('記録した3D座標（mainWorld）から計算し直せる', () => {
    const i = 10;
    const pose = seq.main[i].pose!;
    const world = fakeWorld(seq.truth[i].joints, cam.extr.R);
    const f = new MonoFuser(cam, NO_FILTER.fusion).process({ t: 0, main: pose, sub: null, mainWorld: world });
    const rec = toRecordFrame({
      t: 0,
      main2d: pose,
      sub2d: null,
      joints3d: f.joints3d,
      angles: computeAngles(f.joints),
      quality: f.quality,
      mainWorld: world,
    });
    expect(rec.mainWorld).toHaveLength(33);
    const [re] = recomputeMonoFrames([rec], cam, NO_FILTER);
    expect(re.angles.kneeFlexL).toBeCloseTo(computeAngles(seq.truth[i].joints).kneeFlexL!, 0);
  });

  it('撮影モードの項目がない古い記録は2台として扱う', () => {
    expect(sessionCameraMode({})).toBe('dual');
    expect(sessionCameraMode({ cameraMode: 'single' })).toBe('single');
  });
});
