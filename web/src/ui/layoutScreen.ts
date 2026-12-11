// カメラ配置の設定と確認の画面（spec 5.4.4）
import {
  cameraLayout,
  compareLayout,
  crossingAngleDeg,
  layoutWarnings,
  triangulationErrorEstimate,
  wrapDeg,
} from '../calib/layout';
import { focalPx } from '../fusion/camera';
import type { LayoutCamera, LayoutConfig } from '../params';
import { drawTopView } from '../render/topview';
import type { MainContext } from './mainContext';
import { FREE_LAYOUT_ID, isFreeLayout } from './calibState';
import { clear, fmtNum, h, labeled, openSheet } from './dom';

/** 外部校正による実測の配置。主カメラ1台のとき（または副カメラの校正がないとき）はsubがnull */
export function measuredPositions(
  ctx: Pick<MainContext, 'calib' | 'cameraMode'>,
): { main: LayoutCamera; sub: LayoutCamera | null; crossingAngleDeg: number | null } | null {
  const c = ctx.calib;
  if (!c) return null;
  if (ctx.cameraMode === 'dual' && c.measured) return c.measured;
  return { main: cameraLayout(c.main.extr), sub: null, crossingAngleDeg: null };
}

/** 実測の位置を1行の文章にする（外部校正の結果の表示で使う） */
export function describePosition(label: string, m: LayoutCamera): string {
  return `${label} ${m.azimuthDeg.toFixed(1)}° ${m.distanceM.toFixed(2)}m 高さ${m.heightM.toFixed(2)}m`;
}

function diffWarning(
  d: ReturnType<typeof compareLayout>[number] | { role: 'main' | 'sub'; item: string; diff: number },
): string {
  const item = { azimuthDeg: '方位角', distanceM: '距離', heightM: '高さ' }[d.item] ?? d.item;
  const unit = d.item === 'azimuthDeg' ? '°' : 'm';
  return `警告：${d.role === 'main' ? '主端末' : '副端末'}の${item}が設定と${Math.abs(d.diff).toFixed(d.item === 'azimuthDeg' ? 1 : 2)}${unit}ずれています（許容範囲外）`;
}

/** 主カメラだけを設定と比べる（主カメラ1台のとき） */
function compareMain(p: LayoutCamera, m: LayoutCamera, tol: LayoutConfig['tolerance']) {
  const out: { role: 'main'; item: 'azimuthDeg' | 'distanceM' | 'heightM'; diff: number }[] = [];
  const dA = wrapDeg(m.azimuthDeg - p.azimuthDeg);
  if (Math.abs(dA) > tol.azimuthDeg) out.push({ role: 'main', item: 'azimuthDeg', diff: dA });
  const dD = m.distanceM - p.distanceM;
  if (Math.abs(dD) > tol.distanceM) out.push({ role: 'main', item: 'distanceM', diff: dD });
  const dH = m.heightM - p.heightM;
  if (Math.abs(dH) > tol.heightM) out.push({ role: 'main', item: 'heightM', diff: dH });
  return out;
}

export function openLayoutScreen(ctx: MainContext): void {
  const cfg = ctx.cfg.layout;
  openSheet('カメラ配置', (body) => {
    const sel = ctx.layoutSel;
    const single = ctx.cameraMode === 'single';
    const preset = h(
      'select',
      {},
      h(
        'option',
        { value: FREE_LAYOUT_ID, selected: isFreeLayout(sel) },
        'フリー（見本のカメラを表示しない）',
      ),
      h('option', { value: '', selected: sel.presetId === null }, '手で入力'),
      ...cfg.presets.map((p) => h('option', { value: p.id, selected: p.id === sel.presetId }, p.label)),
    );
    const inputs = (role: 'main' | 'sub') => {
      const mk = (k: keyof LayoutCamera, step: number) => {
        const i = h('input', { type: 'number', step, value: sel[role][k] });
        i.addEventListener('input', () => {
          sel[role][k] = Number(i.value);
          sel.presetId = null;
          preset.value = '';
          refresh();
        });
        return i;
      };
      return { az: mk('azimuthDeg', 1), d: mk('distanceM', 0.05), hh: mk('heightM', 0.05) };
    };
    const im = inputs('main');
    const is = inputs('sub');
    preset.addEventListener('change', () => {
      if (preset.value === FREE_LAYOUT_ID) {
        sel.presetId = FREE_LAYOUT_ID;
        refresh();
        return;
      }
      const p = cfg.presets.find((x) => x.id === preset.value);
      if (p) {
        sel.presetId = p.id;
        sel.main = { ...p.main };
        sel.sub = { ...p.sub };
        im.az.value = String(p.main.azimuthDeg);
        im.d.value = String(p.main.distanceM);
        im.hh.value = String(p.main.heightM);
        is.az.value = String(p.sub.azimuthDeg);
        is.d.value = String(p.sub.distanceM);
        is.hh.value = String(p.sub.heightM);
      } else sel.presetId = null;
      refresh();
    });
    const grid = (label: string, i: ReturnType<typeof inputs>) =>
      h(
        'div',
        { class: 'grid3' },
        h('b', {}, label),
        h('span', {}, ''),
        h('span', {}, ''),
        labeled('方位角（°）', i.az),
        labeled('距離（m）', i.d),
        labeled('高さ（m）', i.hh),
      );
    const inputsBox = h('div', {}, grid('主端末', im), single ? '' : grid('副端末', is));
    const canvas = h('canvas', { class: 'topview' });
    const info = h('div', {});
    body.append(
      labeled('プリセット', preset),
      inputsBox,
      h(
        'p',
        { class: 'note' },
        `方位角は被験者の正面を0°とし、被験者の右回り（上から見て時計回り）を正とします。${single ? '3D' : '三角測量'}の計算には、常に外部校正の結果を使います（ここでの設定は設置の目標・確認・記録のためのものです）。「フリー」では見本の配置を使わず、外部校正で求めた実際のカメラの位置だけを表示します。`,
      ),
      single ? h('p', { class: 'note' }, '撮影モード：主カメラ1台（副カメラの配置は使いません）') : '',
      canvas,
      info,
    );
    const refresh = () => {
      ctx.saveLayout(sel);
      const free = isFreeLayout(sel);
      inputsBox.style.display = free ? 'none' : '';
      const measured = measuredPositions(ctx);
      const planned = free ? null : { main: sel.main, sub: single ? null : sel.sub };
      drawTopView(canvas, { planned, measured });
      clear(info);
      if (planned?.sub)
        for (const w of layoutWarnings(planned.main, planned.sub, cfg))
          info.appendChild(h('div', { class: 'warnbox' }, '注意：', w));

      // 三角測量の誤差の目安（2台のときだけ）
      if (!single) {
        const theta =
          measured?.crossingAngleDeg ?? (planned?.sub ? crossingAngleDeg(planned.main, planned.sub) : null);
        const dist = measured?.sub
          ? (measured.main.distanceM + measured.sub.distanceM) / 2
          : planned?.sub
            ? (planned.main.distanceM + planned.sub.distanceM) / 2
            : null;
        if (theta !== null && dist !== null) {
          const f = ctx.core.intr ? focalPx(ctx.core.intr) : 1050;
          const est = triangulationErrorEstimate(ctx.cfg.params.expected2dErrPx, f, dist, theta);
          info.appendChild(
            h(
              'div',
              { class: 'note' },
              `誤差の目安（2D誤差${ctx.cfg.params.expected2dErrPx}px、${measured?.sub ? '実測' : '設定'}の配置、交差角${theta.toFixed(0)}°）：奥行き方向 ${fmtNum(est.depthM * 100, 1)}cm、直交方向 ${fmtNum(est.lateralM * 100, 1)}cm（1台あたり ${fmtNum(est.sigmaM * 100, 1)}cm）`,
            ),
          );
        }
      }

      if (!measured) {
        info.appendChild(
          h(
            'p',
            { class: 'note' },
            free
              ? '外部校正を行うと、実際のカメラの位置（方位角・距離・高さ）を表示します。'
              : '外部校正を行うと、実測の配置との比較を表示します。',
          ),
        );
        return;
      }
      // 実測の位置の表（見本があれば「実測 / 設定」）
      const tbl = h(
        'table',
        {},
        h(
          'tr',
          {},
          h('th', {}, ''),
          h('th', { class: 'num' }, '方位角'),
          h('th', { class: 'num' }, '距離'),
          h('th', { class: 'num' }, '高さ'),
        ),
      );
      const roles = measured.sub ? (['main', 'sub'] as const) : (['main'] as const);
      for (const role of roles) {
        const m = role === 'main' ? measured.main : measured.sub!;
        const p = planned ? (role === 'main' ? planned.main : planned.sub) : null;
        const name = role === 'main' ? '主' : '副';
        tbl.appendChild(
          h(
            'tr',
            {},
            h('td', {}, p ? `${name}（実測/設定）` : `${name}（実測）`),
            h('td', { class: 'num' }, `${m.azimuthDeg.toFixed(1)}°${p ? ` / ${p.azimuthDeg}°` : ''}`),
            h('td', { class: 'num' }, `${m.distanceM.toFixed(2)}${p ? ` / ${p.distanceM}` : ''}m`),
            h('td', { class: 'num' }, `${m.heightM.toFixed(2)}${p ? ` / ${p.heightM}` : ''}m`),
          ),
        );
      }
      const title = measured.sub
        ? `${planned ? '校正後の比較' : '外部校正による実際の配置'}（交差角 実測 ${measured.crossingAngleDeg!.toFixed(1)}°）`
        : planned
          ? '校正後の比較（主カメラ）'
          : '外部校正による実際の位置（主カメラ）';
      info.append(h('h3', {}, title), tbl);
      if (!planned) return;
      const diffs =
        planned.sub && measured.sub
          ? compareLayout(
              { main: planned.main, sub: planned.sub },
              { ...measured, sub: measured.sub, crossingAngleDeg: measured.crossingAngleDeg ?? 0 },
              cfg.tolerance,
            )
          : compareMain(planned.main, measured.main, cfg.tolerance);
      if (diffs.length)
        for (const d of diffs) info.appendChild(h('div', { class: 'warnbox' }, diffWarning(d)));
      else info.appendChild(h('div', { class: 'okbox' }, '実測の配置は設定の許容範囲内です'));
    };
    refresh();
  });
}
