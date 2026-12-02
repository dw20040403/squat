// 片方のカメラでしか見えていない関節の3D推定（spec 5.5 手順5b）
//
// 1台のカメラからは「カメラの位置からその関節の方向に伸びる直線（光線）」しか分からない。
// 光線上のどこにあるか（奥行き）は、次の順で決める。
//   1. 隣の関節（骨でつながった関節）の3D座標と、2台で見えていたときに測った骨の長さから、
//      隣の関節を中心とする球と光線の交点を求める（2つあれば前回の位置に近いほう）。
//   2. 隣の関節が使えなければ、前回の位置の奥行きをそのまま使う。
// 2台で見えている関節の値は変えない（この推定は、2台で見えている関節を入力に使うだけ）。

import { cameraCenter, type Extrinsics } from './camera';
import { BONES } from './landmarks';
import { dot, matVec3, median, normalize, sub, transpose, type Mat3, type Vec3 } from './math';

/** 3D座標の求め方：both＝2台で三角測量、main・sub＝そのカメラだけで推定 */
export type JointSource = 'both' | 'main' | 'sub';

/** 骨でつながった関節（関節番号 → 隣の関節の番号） */
export const NEIGHBORS: Map<number, number[]> = (() => {
  const m = new Map<number, number[]>();
  const add = (a: number, b: number) => m.set(a, [...(m.get(a) ?? []), b]);
  for (const b of BONES) {
    add(b.a, b.b);
    add(b.b, b.a);
  }
  return m;
})();

const boneKey = (a: number, b: number) => (a < b ? `${a}-${b}` : `${b}-${a}`);

/** 骨の長さ。2台で見えている関節どうしの距離を集め、中央値を使う */
export class BoneLengths {
  private samples = new Map<string, number[]>();

  constructor(
    private maxSamples = 60,
    private minSamples = 5,
  ) {}

  reset(): void {
    this.samples.clear();
  }

  add(a: number, b: number, len: number): void {
    if (!(len > 0) || !Number.isFinite(len)) return;
    const k = boneKey(a, b);
    const s = this.samples.get(k) ?? [];
    s.push(len);
    if (s.length > this.maxSamples) s.shift();
    this.samples.set(k, s);
  }

  get(a: number, b: number): number | null {
    const s = this.samples.get(boneKey(a, b));
    return s && s.length >= this.minSamples ? median(s) : null;
  }

  /** 2台で見えている関節の組（骨）の長さを集める */
  learn(raw: (Vec3 | null)[], src: (JointSource | null)[]): void {
    for (const b of BONES) {
      const pa = raw[b.a];
      const pb = raw[b.b];
      if (pa && pb && src[b.a] === 'both' && src[b.b] === 'both') {
        const d = sub(pa, pb);
        this.add(b.a, b.b, Math.hypot(d[0], d[1], d[2]));
      }
    }
  }
}

export interface Ray {
  /** カメラの位置 */
  C: Vec3;
  /** 向き（単位ベクトル） */
  d: Vec3;
}

/** 歪み補正済みの正規化座標 (x, y) を通る光線（世界座標） */
export function cameraRay(x: number, y: number, extr: Extrinsics): Ray | null {
  const d = normalize(matVec3(transpose(extr.R) as Mat3, [x, y, 1]));
  if (!d) return null;
  return { C: cameraCenter(extr), d };
}

export const pointOnRay = (r: Ray, s: number): Vec3 => [
  r.C[0] + r.d[0] * s,
  r.C[1] + r.d[1] * s,
  r.C[2] + r.d[2] * s,
];

/** 点を光線に投影したときの奥行き */
export const depthOf = (r: Ray, X: Vec3): number => dot(r.d, sub(X, r.C));

/** 奥行きを決めるための条件：関節Xから長さLだけ離れている */
export interface BoneConstraint {
  X: Vec3;
  L: number;
}

/** 前回の奥行きとの差に掛ける重み（m²あたり）。骨の長さの誤差に比べて小さくし、主に解の選択に効かせる */
const CONTINUITY_WEIGHT = 0.01;

/**
 * 骨の長さの条件をなるべく満たす光線上の奥行き。
 * 誤差 Σ(|P(s) − X_k| − L_k)² + w·(s − prevDepth)² を最小にする（1次元なので格子で探してから細かくする）。
 * 1本の骨だけでは光線と球の交点が2つになるので、前回の奥行きに近いほうを選ぶ。
 * 前回の奥行きがなく骨が1本だけなら、隣の関節と同じ奥行きにする。
 */
export function depthFromBones(r: Ray, cons: BoneConstraint[], prevDepth: number | null): number | null {
  if (!cons.length) return prevDepth;
  const s0s = cons.map((c) => depthOf(r, c.X));
  if (prevDepth === null && cons.length === 1) return s0s[0];
  const cost = (s: number) => {
    let e = 0;
    for (const c of cons) {
      const P = pointOnRay(r, s);
      const d = Math.hypot(P[0] - c.X[0], P[1] - c.X[1], P[2] - c.X[2]) - c.L;
      e += d * d;
    }
    if (prevDepth !== null) e += CONTINUITY_WEIGHT * (s - prevDepth) ** 2;
    return e;
  };
  const maxL = Math.max(...cons.map((c) => c.L));
  const lo = Math.max(1e-3, Math.min(...s0s) - maxL);
  const hi = Math.max(...s0s) + maxL;
  if (!(hi > lo)) return null;
  // 格子（約5mm）で探し、最小の点の前後を黄金分割法で詰める
  const n = Math.min(2000, Math.max(20, Math.ceil((hi - lo) / 0.005)));
  const step = (hi - lo) / n;
  let best = lo;
  let bestE = Infinity;
  for (let i = 0; i <= n; i++) {
    const s = lo + i * step;
    const e = cost(s);
    if (e < bestE) {
      bestE = e;
      best = s;
    }
  }
  let a = Math.max(lo, best - step);
  let b = Math.min(hi, best + step);
  const g = (Math.sqrt(5) - 1) / 2;
  for (let i = 0; i < 30; i++) {
    const c = b - g * (b - a);
    const d = a + g * (b - a);
    if (cost(c) < cost(d)) b = d;
    else a = c;
  }
  return (a + b) / 2;
}

export interface SingleViewCandidate {
  j: number;
  source: 'main' | 'sub';
  ray: Ray;
}

/** 隣の関節のうち、3D座標と骨の長さが分かっているもの */
function constraintsFor(j: number, raw: (Vec3 | null)[], bones: BoneLengths): BoneConstraint[] {
  const out: BoneConstraint[] = [];
  for (const k of NEIGHBORS.get(j) ?? []) {
    const X = raw[k];
    const L = bones.get(j, k);
    if (X && L !== null) out.push({ X, L });
  }
  return out;
}

/** 片方だけの関節どうしが隣り合う場合に、互いの推定値を使ってやり直す回数 */
const REFINE_PASSES = 2;

/**
 * 片方だけで見えている関節の3D座標を推定し、raw・srcに書き込む。
 * 隣の関節を使える関節から順に決め（決まった関節は、次の回で隣として使える）、
 * 最後まで隣を使えなかった関節は前回の位置の奥行きを使う。
 * そのあと、片方だけの関節どうしが隣り合う場合に備え、すべての隣を使って計算し直す。
 * 2台で見えている関節（src = both）の値は変えない。
 */
export function estimateSingleView(
  cands: SingleViewCandidate[],
  raw: (Vec3 | null)[],
  src: (JointSource | null)[],
  bones: BoneLengths,
  prev: Map<number, Vec3>,
): void {
  const prevDepth = (c: SingleViewCandidate) => {
    const p = prev.get(c.j);
    return p ? depthOf(c.ray, p) : null;
  };
  const commit = (c: SingleViewCandidate, s: number | null) => {
    if (s === null || !(s > 0)) return false;
    raw[c.j] = pointOnRay(c.ray, s);
    src[c.j] = c.source;
    return true;
  };
  let pending = cands;
  while (pending.length) {
    const done: { c: SingleViewCandidate; s: number | null }[] = [];
    const rest: SingleViewCandidate[] = [];
    for (const c of pending) {
      const cons = constraintsFor(c.j, raw, bones);
      if (cons.length) done.push({ c, s: depthFromBones(c.ray, cons, prevDepth(c)) });
      else rest.push(c);
    }
    // 同じ回の中では順番で結果が変わらないよう、まとめて書き込む
    for (const { c, s } of done) commit(c, s);
    if (!done.length) break;
    pending = rest;
  }
  for (const c of pending) commit(c, prevDepth(c));

  const estimated = cands.filter((c) => raw[c.j] !== null);
  for (let pass = 0; pass < REFINE_PASSES; pass++) {
    const next = estimated.map((c) => {
      const cons = constraintsFor(c.j, raw, bones);
      return {
        c,
        s: cons.length ? depthFromBones(c.ray, cons, prevDepth(c) ?? depthOf(c.ray, raw[c.j]!)) : null,
      };
    });
    for (const { c, s } of next) if (s !== null) commit(c, s);
  }
}
