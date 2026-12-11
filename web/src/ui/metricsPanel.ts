// 指標パネル（spec 5.7.2）：左右の指標を2列で、映像の下部に半透明で重ねて表示する
import { formatMetric, METRIC_KEYS, METRIC_LABELS, singleViewMetrics, type Angles } from '../metrics/angles';
import { KEYS, loadJson, saveJson } from '../util/storage';
import { h } from './dom';

export class MetricsPanel {
  readonly el: HTMLElement;
  readonly toggle: HTMLButtonElement;
  private cells = new Map<string, HTMLElement>();

  constructor() {
    this.el = h('div', { class: 'metrics' });
    const order = [
      'kneeFlexL',
      'kneeFlexR',
      'toeOutL',
      'toeOutR',
      'kneeInL',
      'kneeInR',
      'shinLeanL',
      'shinLeanR',
      'shinLeanFootL',
      'shinLeanFootR',
      'trunkLean',
      'stanceRatio',
    ] as const;
    for (const k of order) {
      const v = h('b', {}, '—');
      this.cells.set(k, v);
      const side = k.endsWith('L') ? 'L' : k.endsWith('R') ? 'R' : 'C';
      this.el.appendChild(h('div', { class: `m ${side}` }, h('span', {}, METRIC_LABELS[k]), v));
    }
    this.toggle = h(
      'button',
      {
        class: 'btn small ghost panel-toggle',
        onclick: () => this.setVisible(this.el.classList.contains('hidden')),
      },
      '指標',
    );
    this.setVisible(loadJson(KEYS.panelVisible, true));
  }

  setVisible(v: boolean): void {
    this.el.classList.toggle('hidden', !v);
    saveJson(KEYS.panelVisible, v);
  }

  /** singleView：片方のカメラだけで推定した関節。それを使って計算した指標は色を変える */
  update(a: Angles | null, singleView?: Iterable<number>): void {
    const sv = a ? singleViewMetrics(a, singleView) : new Set();
    for (const k of METRIC_KEYS) {
      const c = this.cells.get(k)!;
      c.textContent = a ? formatMetric(k, a[k]) : '—';
      c.classList.toggle('single', sv.has(k));
      c.title = sv.has(k) ? '片方のカメラだけで推定した関節を使った値' : '';
    }
  }
}
