// 主端末：カメラA・統合演算・表示・記録・警告
import { VideoRecorder } from '../capture/recorder';
import type { AppConfig } from '../configLoader';
import type { Camera } from '../fusion/camera';
import { cameraCenter } from '../fusion/camera';
import { DltFuser, type FusedFrame, type Fuser } from '../fusion/fuser';
import { fromFlat, JOINT_INDICES, type Pose2D } from '../fusion/landmarks';
import { MonoEstimator, MonoFuser, type PoseWorld } from '../fusion/monocular';
import { fuseFrame, FusionScheduler } from '../fusion/pipeline';
import { NullFeedbackEngine, Speaker, type FeedbackEngine } from '../feedback';
import { cameraAzimuthInBody, type Angles } from '../metrics/angles';
import { Alarm } from '../monitor/alarm';
import { ABORT_MESSAGES, AnomalyMonitor } from '../monitor/anomaly';
import { MovingAverage, RateMeter } from '../monitor/fps';
import { respondSync, type SyncReq } from '../net/clockSync';
import type { CtrlMsg, ExtrinsicsMsg, PoseMsg } from '../net/messages';
import { PeerLink, type PeerState } from '../net/peer';
import { SessionWriter, storageStatus } from '../record/store';
import {
  CAMERA_MODE_LABEL,
  sessionIdFromTime,
  toRecordFrame,
  type AbortInfo,
  type CameraMode,
  type Session,
} from '../record/session';
import { View3D } from '../render/view3d';
import { nowMs } from '../util/clock';
import { downloadBlob, downloadJson, videoExt } from '../util/download';
import { KEYS, loadJson } from '../util/storage';
import { openCalibCapture } from './calibCapture';
import { openCalibCheck } from './calibCheck';
import {
  loadCalibration,
  loadCameraMode,
  isFreeLayout,
  loadLayoutSelection,
  saveCalibration,
  saveLayoutSelection,
  type CalibrationFile,
  type LayoutSelection,
  type RecordingMeta,
  type StoredCalibration,
} from './calibState';
import { DeviceCore, modeButtons, type DisplayMode } from './device';
import { alertDialog, fmtNum, h, openSheet, toast } from './dom';
import { openExtrinsicsScreen } from './extrinsicsUi';
import { openLayoutScreen } from './layoutScreen';
import type { MainContext, SubInfo } from './mainContext';
import { MetricsPanel } from './metricsPanel';
import { loadRecordName, openRecordName, openSessions, sendToServer } from './sessionsScreen';
import { loadSubject, openSettings } from './settings';

export class MainApp implements MainContext {
  readonly core: DeviceCore;
  readonly peer = new PeerLink('main');
  sub: SubInfo = { deviceName: null, intr: null, videoSize: null, status: null, lastPose: null };
  calib: StoredCalibration | null = loadCalibration();
  /** 撮影モード：dual＝2台、single＝主カメラ1台（設定で切り替える） */
  cameraMode: CameraMode = loadCameraMode();
  layoutSel: LayoutSelection;
  private scheduler: FusionScheduler;
  private fuser: Fuser | null = null;
  /** 主カメラ1台だけでの3D推定（2台での結果と比べるために記録する） */
  private mono: MonoEstimator | null = null;
  private fusedListeners = new Set<(f: FusedFrame) => void>();
  private lastFused: FusedFrame | null = null;
  private lastAngles: Angles | null = null;
  private subRate = new RateMeter(2000);
  private fusedRate = new RateMeter(2000);
  private latency = new MovingAverage(20);
  private lastSubPoseAt: number | null = null;
  private bytesPrev = { bytes: 0, t: 0, rate: 0 };
  private view3d: View3D | null = null;
  private panel = new MetricsPanel();
  private monitor: AnomalyMonitor;
  private alarm: Alarm;
  readonly speaker = new Speaker();
  readonly feedback: FeedbackEngine = new NullFeedbackEngine();
  private writer: SessionWriter | null = null;
  private recorder = new VideoRecorder();
  private testRecorder = new VideoRecorder();
  private measuring = false;
  private pendingExtr: ((m: ExtrinsicsMsg) => void) | null = null;
  // UI
  private el: {
    status: HTMLElement;
    start: HTMLButtonElement;
    testRec: HTMLButtonElement;
    reason: HTMLElement;
    layoutBtn: HTMLButtonElement;
    devinfo: HTMLElement;
  };

  constructor(
    readonly cfg: AppConfig,
    root: HTMLElement,
  ) {
    this.core = new DeviceCore(cfg, 'main');
    this.layoutSel = loadLayoutSelection(cfg.layout);
    this.scheduler = new FusionScheduler(cfg.params.fusion);
    this.monitor = new AnomalyMonitor(cfg.params.monitor);
    this.alarm = new Alarm(cfg.params.alarm);

    const view3dEl = h('div', { class: 'view3d' });
    const presets = h(
      'div',
      { class: 'presets' },
      ...(['front', 'side', 'top', 'reset'] as const).map((p) =>
        h(
          'button',
          { onclick: () => this.view3d?.preset(p) },
          { front: '正面', side: '側面', top: '上', reset: 'リセット' }[p],
        ),
      ),
    );
    const devinfo = h('div', { class: 'devinfo' }, '');
    const origSetMode = this.core.setMode.bind(this.core);
    this.core.setMode = (m: DisplayMode) => {
      origSetMode(m);
      if (m === '3d' && !this.view3d) {
        this.view3d = new View3D(view3dEl);
        this.updateCameras3d();
      }
    };
    this.core.stage.append(
      view3dEl,
      modeButtons(this.core, true),
      presets,
      this.panel.toggle,
      this.panel.el,
      devinfo,
    );
    if (this.core.mode === '3d') this.core.setMode('3d');

    const status = h('div', { class: 'statusbar' });
    const start = h(
      'button',
      {
        class: 'btn primary',
        disabled: true,
        onclick: () => void (this.measuring ? this.stopMeasurement(null) : this.startMeasurement()),
      },
      '測定開始',
    );
    const testRec = h(
      'button',
      { class: 'btn', onclick: () => void this.toggleTestRecording() },
      'テスト録画',
    );
    const reason = h('div', { class: 'reason' });
    const menu = h('button', { class: 'btn ghost', onclick: () => this.openMenu() }, 'メニュー');
    // カメラ配置の設定をすぐ選べるように、現在の配置を表示するボタンを置く
    const layoutBtn = h('button', { class: 'btn ghost small', onclick: () => openLayoutScreen(this) }, '');
    root.appendChild(
      h(
        'div',
        { class: 'app' },
        status,
        this.core.stage,
        h('div', { class: 'toolbar' }, start, testRec, h('span', { class: 'grow' }), layoutBtn, menu, reason),
      ),
    );
    this.el = { status, start, testRec, reason, devinfo, layoutBtn };
    this.renderLayoutButton();
  }

  // ---- MainContext ----
  saveCalib(c: StoredCalibration | null): void {
    this.calib = c;
    saveCalibration(c);
    this.rebuildFuser();
    this.updateCameras3d();
  }
  saveLayout(l: LayoutSelection): void {
    this.layoutSel = l;
    saveLayoutSelection(l);
    this.renderLayoutButton();
  }
  onFused(cb: (f: FusedFrame) => void): () => void {
    this.fusedListeners.add(cb);
    return () => this.fusedListeners.delete(cb);
  }
  requestSubExtrinsics(timeoutMs: number): Promise<ExtrinsicsMsg> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingExtr = null;
        reject(new Error('副端末の外部校正の結果が届きません'));
      }, timeoutMs);
      this.pendingExtr = (m) => {
        clearTimeout(timer);
        this.pendingExtr = null;
        resolve(m);
      };
      if (!this.peer.sendCtrl({ type: 'calib-start' })) {
        clearTimeout(timer);
        reject(new Error('副端末と接続されていません'));
      }
    });
  }

  // ---- 起動 ----
  async start(): Promise<void> {
    try {
      await this.core.start((s) => (this.el.reason.textContent = s));
    } catch (e) {
      this.el.reason.textContent = (e as Error).message;
      await alertDialog('起動できません', (e as Error).message);
      return;
    }
    // カメラの使用許可を得てからRTCPeerConnectionを作る（spec 5.2.3）
    this.peer.onState = (s) => this.onPeerState(s);
    this.peer.onPose = (m) => this.onSubPose(m);
    this.peer.onCtrl = (m) => this.onCtrl(m);
    this.peer.start();
    this.core.onPose = (f) => {
      if (this.cameraMode === 'single') this.fuseSingle(f.t, f.pose, f.world);
      else this.scheduler.pushMain({ t: f.t, pose: f.pose, world: f.world, w: f.w, h: f.h });
    };
    this.core.onCameraRestart = (reason) => {
      // 録画はカメラが途切れた時点で止まるので、そこまでの分をダウンロードできるようにする
      if (this.testRecorder.active) {
        toast(`${reason}。カメラを開き直しました（テスト録画はここで止めました）`, 5000);
        void this.toggleTestRecording();
      } else toast(`${reason}。カメラを開き直しました`, 4000);
    };
    this.rebuildFuser();
    setInterval(() => this.pollFusion(), 15);
    setInterval(() => this.tickMonitor(), 100);
    setInterval(() => this.renderStatus(), 250);
    void storageStatus();
  }

  private onPeerState(s: PeerState): void {
    if (s !== 'connected') {
      this.sub.status = null;
    }
    this.renderStatus();
  }

  private onSubPose(m: PoseMsg): void {
    const now = nowMs();
    const pose = fromFlat(m.lm);
    this.sub.lastPose = pose;
    this.lastSubPoseAt = now;
    this.subRate.tick(now);
    this.scheduler.pushSub({ t: m.t, pose, w: m.w, h: m.h, seq: m.seq });
  }

  private onCtrl(m: CtrlMsg): void {
    switch (m.type) {
      case 'sync-req': {
        const t1 = nowMs();
        this.peer.sendCtrl(respondSync(m as SyncReq, t1, nowMs));
        break;
      }
      case 'hello':
        this.sub.deviceName = m.deviceName;
        this.sub.intr = m.intrinsics;
        this.sub.videoSize = m.videoSize;
        this.sub.cameraLabel = m.cameraLabel;
        this.rebuildFuser();
        break;
      case 'status':
        this.sub.status = m;
        break;
      case 'extrinsics':
        if (this.pendingExtr) this.pendingExtr(m);
        else
          toast(
            `副端末から外部校正の結果が届きました（${m.reprojErrPx.toFixed(2)}px）。主端末の「外部校正」から保存してください`,
          );
        break;
      case 'notice':
        toast(`副端末：${m.text}`, 4000);
        if (m.level === 'error' && this.pendingExtr) {
          // 外部校正の失敗
          this.pendingExtr = null;
        }
        break;
      case 'test-rec-done':
        if (!m.ok) toast(`副端末の録画に失敗しました：${m.error ?? ''}`);
        break;
      default:
        break;
    }
  }

  get single(): boolean {
    return this.cameraMode === 'single';
  }

  /** 設定で撮影モードを切り替えたとき */
  setCameraMode(m: CameraMode): void {
    if (this.measuring || m === this.cameraMode) return;
    this.cameraMode = m;
    this.scheduler.clear();
    this.lastFused = null;
    this.lastAngles = null;
    this.rebuildFuser();
    this.updateCameras3d();
    this.renderLayoutButton();
    this.renderStatus();
  }

  /** 校正の状態から統合処理を作り直す */
  private rebuildFuser(): void {
    if (this.single) {
      const main = this.mainCamera();
      this.fuser = main ? new MonoFuser(main, this.cfg.params.fusion) : null;
      this.mono = null;
      return;
    }
    const cams = this.cameras();
    this.fuser = cams ? new DltFuser(cams, this.cfg.params.fusion) : null;
    this.mono = cams ? new MonoEstimator(cams.main, this.cfg.params.fusion) : null;
  }

  private mainCamera(): Camera | null {
    if (!this.calib || !this.core.intr) return null;
    return { intr: this.core.intr, extr: this.calib.main.extr };
  }

  private cameras(): { main: Camera; sub: Camera } | null {
    if (!this.calib?.sub || !this.core.intr || !this.sub.intr) return null;
    return {
      main: { intr: this.core.intr, extr: this.calib.main.extr },
      sub: { intr: this.sub.intr, extr: this.calib.sub.extr },
    };
  }

  private updateCameras3d(): void {
    this.view3d?.setCameras([
      { label: 'main', extr: this.calib?.main.extr ?? null, color: 0x3b82f6 },
      ...(this.single ? [] : [{ label: 'sub', extr: this.calib?.sub?.extr ?? null, color: 0xf97316 }]),
    ]);
  }

  /** 副端末のデータを待ってから統合する（spec 5.5 手順1） */
  private pollFusion(): void {
    const now = nowMs();
    for (const r of this.scheduler.poll(now)) {
      if (!this.fuser) {
        this.lastAngles = null;
        continue;
      }
      const res = fuseFrame(
        this.fuser,
        this.cfg.params.metrics,
        r.main.t,
        r.main.pose,
        r.sub.pose,
        this.mono ? { est: this.mono, world: r.main.world } : undefined,
      );
      this.onFrameFused(now, r.main.t, r.main.pose, res);
    }
  }

  /** 主カメラ1台のとき：副端末を待たずに、推論したフレームをそのまま統合する */
  private fuseSingle(t: number, pose: Pose2D | null, world: PoseWorld | null): void {
    if (!this.fuser) {
      this.lastAngles = null;
      return;
    }
    const res = fuseFrame(this.fuser, this.cfg.params.metrics, t, pose, null, undefined, world);
    this.onFrameFused(nowMs(), t, pose, res);
  }

  private onFrameFused(
    now: number,
    t: number,
    mainPose: Pose2D | null,
    { frame, joints }: ReturnType<typeof fuseFrame>,
  ): void {
    this.lastFused = joints;
    this.lastAngles = frame.angles;
    this.fusedRate.tick(now);
    this.latency.push(nowMs() - t);
    const single = new Set(frame.singleView ?? []);
    this.panel.update(frame.angles, single);
    if (this.core.mode === '3d') this.view3d?.setJoints(joints.joints, joints.fresh, single);
    this.core.singleViewJoints = single;
    this.core.invalidJoints = new Set(
      JOINT_INDICES.filter(
        (j) => mainPose && mainPose[j][2] >= this.cfg.params.fusion.minVisibility && !joints.fresh[j],
      ),
    );
    if (this.measuring && this.writer) {
      this.writer.add(toRecordFrame(frame));
      this.feedback.update(frame.t, frame.angles, joints);
    }
    for (const cb of this.fusedListeners) cb(joints);
  }

  // ---- 測定の開始・停止 ----
  /** 開始できない理由（spec 5.9） */
  startBlockers(): string[] {
    if (this.single) return this.startBlockersSingle();
    const r: string[] = [];
    if (this.calib && !this.calib.sub)
      r.push('外部校正が主カメラ1台のときのものです（2台で外部校正をやり直してください）');
    if (!this.peer.channelsOpen) r.push('副端末と接続されていません');
    if (!this.core.intr) r.push(`主端末の内部パラメータ（${this.core.deviceName}）がありません`);
    if (this.peer.channelsOpen && !this.sub.intr)
      r.push(`副端末の内部パラメータ（${this.sub.deviceName ?? '?'}）がありません`);
    if (!this.calib) r.push('外部校正がまだです');
    if (this.core.intr && !this.core.resolutionOk)
      r.push(
        `主端末の解像度（${this.core.cam?.width}×${this.core.cam?.height}）が校正時（${this.core.intr.imageSize.join('×')}）と一致しません`,
      );
    if (
      this.sub.intr &&
      this.sub.videoSize &&
      (this.sub.intr.imageSize[0] !== this.sub.videoSize[0] ||
        this.sub.intr.imageSize[1] !== this.sub.videoSize[1])
    )
      r.push(
        `副端末の解像度（${this.sub.videoSize.join('×')}）が校正時（${this.sub.intr.imageSize.join('×')}）と一致しません`,
      );
    if (
      this.calib &&
      this.core.cam &&
      (this.calib.main.videoSize[0] !== this.core.cam.width ||
        this.calib.main.videoSize[1] !== this.core.cam.height)
    )
      r.push('外部校正のときと主端末の解像度が違います');
    if (this.calib && this.calib.main.deviceName !== this.core.deviceName)
      r.push(
        `外部校正のときと主端末のカメラ・deviceNameが違います（${this.calib.main.deviceName} → ${this.core.deviceName}）`,
      );
    if (this.calib?.sub && this.sub.deviceName && this.calib.sub.deviceName !== this.sub.deviceName)
      r.push(
        `外部校正のときと副端末のカメラ・deviceNameが違います（${this.calib.sub.deviceName} → ${this.sub.deviceName}）`,
      );
    if (this.peer.channelsOpen && !this.sub.status?.synced) r.push('時刻同期が終わっていません');
    return r;
  }

  /** 主カメラ1台のときに開始できない理由（副端末との接続・時刻同期は不要） */
  private startBlockersSingle(): string[] {
    const r: string[] = [];
    if (!this.core.intr) r.push(`主端末の内部パラメータ（${this.core.deviceName}）がありません`);
    if (!this.calib) r.push('外部校正がまだです');
    if (this.core.intr && !this.core.resolutionOk)
      r.push(
        `主端末の解像度（${this.core.cam?.width}×${this.core.cam?.height}）が校正時（${this.core.intr.imageSize.join('×')}）と一致しません`,
      );
    if (
      this.calib &&
      this.core.cam &&
      (this.calib.main.videoSize[0] !== this.core.cam.width ||
        this.calib.main.videoSize[1] !== this.core.cam.height)
    )
      r.push('外部校正のときと主端末の解像度が違います');
    if (this.calib && this.calib.main.deviceName !== this.core.deviceName)
      r.push(
        `外部校正のときと主端末のカメラ・deviceNameが違います（${this.calib.main.deviceName} → ${this.core.deviceName}）`,
      );
    return r;
  }

  private async startMeasurement(): Promise<void> {
    const blockers = this.startBlockers();
    if (blockers.length) return void toast(blockers[0]);
    // iOSの制限のため、タップのときに音声を有効化しておく
    this.alarm.unlock();
    this.speaker.unlock();
    await this.core.wakeLock.acquire();
    const cd = loadJson<number>(KEYS.countdown, 0);
    if (cd > 0) {
      const el = h('div', { class: 'countdown' }, String(cd));
      this.core.stage.appendChild(el);
      for (let i = cd; i > 0; i--) {
        el.textContent = String(i);
        await new Promise((r) => setTimeout(r, 1000));
      }
      el.remove();
      const again = this.startBlockers();
      if (again.length) return void toast(again[0]);
    }
    const startedAt = nowMs();
    const subj = loadSubject();
    const single = this.single;
    const mainCam = this.mainCamera()!;
    const cams = single ? null : this.cameras()!;
    const header: Omit<Session, 'frames'> = {
      version: 1,
      id: sessionIdFromTime(startedAt),
      source: 'realtime',
      startedAt,
      endedAt: null,
      aborted: null,
      subject: { id: subj.id, heightM: subj.heightM, note: subj.note },
      trial: { label: subj.trialLabel },
      name: loadRecordName() || undefined,
      cameraMode: this.cameraMode,
      devices: {
        main: {
          deviceName: this.core.deviceName,
          intrinsics: mainCam.intr,
          extrinsics: mainCam.extr,
          videoSize: [this.core.cam!.width, this.core.cam!.height],
        },
        sub: cams
          ? {
              deviceName: this.sub.deviceName ?? '',
              intrinsics: cams.sub.intr,
              extrinsics: cams.sub.extr,
              videoSize: this.sub.videoSize ?? [0, 0],
            }
          : null,
      },
      layout: {
        presetId: this.layoutSel.presetId,
        planned: isFreeLayout(this.layoutSel)
          ? null
          : { main: this.layoutSel.main, sub: single ? null : this.layoutSel.sub },
        measured: single ? null : this.calib!.measured,
      },
      params: this.cfg.params,
      jointIndices: JOINT_INDICES,
      video: null,
    };
    try {
      this.writer = await SessionWriter.begin(header, this.cfg.params.recording.frameFlushCount);
    } catch (e) {
      return void alertDialog('記録を開始できません', (e as Error).message);
    }
    this.rebuildFuser();
    this.feedback.reset();
    if (loadJson(KEYS.recordVideo, this.cfg.params.recording.recordVideo) && this.core.cam) {
      try {
        this.recorder.start(this.core.cam.stream);
      } catch (e) {
        toast(`録画を開始できませんでした：${(e as Error).message}`);
      }
    }
    this.monitor.start(nowMs());
    this.measuring = true;
    this.renderStatus();
  }

  private async stopMeasurement(aborted: AbortInfo | null): Promise<void> {
    if (!this.measuring) return;
    this.measuring = false;
    const endedAt = nowMs();
    const w = this.writer;
    this.writer = null;
    let video: Blob | null = null;
    let videoInfo: Session['video'] = null;
    if (this.recorder.active) {
      videoInfo = { startedAt: this.recorder.startedAtLocal, mimeType: this.recorder.mimeType };
      video = await this.recorder.stop();
    }
    await this.core.wakeLock.release();
    if (w) {
      try {
        await w.finish(endedAt, aborted, video, { video: video ? videoInfo : null });
        const saved = `記録を保存しました（${w.frameCount}フレーム）`;
        toast(`${saved}。PCに送っています…`, 60_000);
        // 主端末に表示していた骨格・指標と映像を、そのままPCの「記録の確認」に送る
        void sendToServer(w.header.id).then(
          () => toast(`${saved}。PCにも送りました`, 4000),
          (e) =>
            toast(
              `${saved}が、PCには送れませんでした：${(e as Error).message}（セッション一覧から送り直せます）`,
              8000,
            ),
        );
      } catch (e) {
        await alertDialog('記録を保存できませんでした', (e as Error).message);
      }
    }
    this.renderStatus();
  }

  /** 異常の監視（spec 5.9） */
  private tickMonitor(): void {
    if (!this.measuring) return;
    const now = nowMs();
    // 主カメラ1台のときは、副端末に関する項目（接続・fps・往復時間）は監視しない
    const single = this.single;
    const r = this.monitor.update({
      now,
      channelOpen: single ? true : this.peer.channelsOpen,
      lastSubPoseAt: single ? now : this.lastSubPoseAt,
      reprojErrPx: this.lastFused?.quality.reprojErrPx ?? null,
      mainFps: this.core.rate.rate(now),
      subFps: single ? null : this.subRate.rate(now),
      rttMs: single ? null : (this.sub.status?.probeRttMs ?? null),
    });
    if (r) {
      this.alarm.play();
      void this.stopMeasurement(r);
      void alertDialog('測定を中止しました', ABORT_MESSAGES[r.reason], r.detail);
    }
  }

  // ---- テスト録画（spec 5.10.1） ----
  private async toggleTestRecording(): Promise<void> {
    if (!this.testRecorder.active) {
      if (!this.core.cam) return;
      if (this.single) toast('主カメラ1台の設定のため、主端末だけで録画します');
      else if (!this.peer.sendCtrl({ type: 'test-rec-start' }))
        toast('副端末と接続されていないため、主端末だけで録画します');
      this.testRecorder.start(this.core.cam.stream);
      this.el.testRec.textContent = '録画停止';
      this.el.testRec.classList.add('danger');
      this.renderStatus();
      return;
    }
    this.peer.sendCtrl({ type: 'test-rec-stop' });
    const startedAt = this.testRecorder.startedAtLocal;
    const mimeType = this.testRecorder.mimeType;
    const blob = await this.testRecorder.stop();
    this.el.testRec.textContent = 'テスト録画';
    this.el.testRec.classList.remove('danger');
    if (!blob) return void toast('録画データがありません');
    const meta: RecordingMeta = {
      role: 'main',
      deviceName: this.core.deviceName,
      intrinsics: this.core.intr,
      recordStartedAt: startedAt,
      videoSize: [this.core.cam!.width, this.core.cam!.height],
      mimeType,
      cameraLabel: this.core.cam?.label,
      clockOffsetMs: 0,
    };
    const ext = videoExt(mimeType);
    openSheet('テスト録画のダウンロード', (body) => {
      body.append(
        h(
          'p',
          {},
          `録画しました（${(blob.size / 1e6).toFixed(1)}MB、${mimeType}）。${this.single ? '' : '副端末でもダウンロードしてください。'}`,
        ),
        h(
          'div',
          { class: 'menu' },
          h(
            'button',
            { class: 'btn primary', onclick: () => downloadBlob(blob, `main.${ext}`) },
            `main.${ext}`,
          ),
          h(
            'button',
            { class: 'btn', onclick: () => downloadJson(meta, 'main-meta.json') },
            'main-meta.json',
          ),
          h('button', { class: 'btn', onclick: () => this.exportCalibration() }, 'calibration.json'),
        ),
      );
    });
  }

  exportCalibration(): void {
    if (!this.calib) return void toast('外部校正がまだです');
    if (!this.calib.sub)
      return void toast('主カメラ1台の外部校正のため、calibration.json（2台分）は作れません');
    const f: CalibrationFile = {
      version: 1,
      createdAt: Date.now(),
      main: {
        deviceName: this.calib.main.deviceName,
        intrinsics: this.core.intr,
        extrinsics: this.calib.main.extr,
        videoSize: this.calib.main.videoSize,
      },
      sub: {
        deviceName: this.calib.sub.deviceName,
        intrinsics: this.sub.intr,
        extrinsics: this.calib.sub.extr,
        videoSize: this.calib.sub.videoSize,
      },
      layout: {
        planned: isFreeLayout(this.layoutSel) ? null : this.layoutSel,
        measured: this.calib.measured,
      },
    };
    downloadJson(f, 'calibration.json');
  }

  private openMenu(): void {
    openSheet('メニュー', (body, sheet) => {
      const go = (fn: () => void) => () => {
        sheet.close();
        fn();
      };
      body.append(
        h(
          'div',
          { class: 'menu' },
          h(
            'button',
            { class: 'btn', onclick: go(() => openRecordName()) },
            `記録の名前：${loadRecordName() || '（なし）'}`,
          ),
          h(
            'button',
            { class: 'btn', onclick: go(() => openSessions(this.cfg.params.fusion.minVisibility)) },
            'セッション一覧',
          ),
          h('button', { class: 'btn', onclick: go(() => openLayoutScreen(this)) }, 'カメラ配置'),
          h('button', { class: 'btn', onclick: go(() => openExtrinsicsScreen(this)) }, '外部校正'),
          h('button', { class: 'btn', onclick: go(() => openCalibCheck(this)) }, '校正の確認'),
          h('button', { class: 'btn', onclick: go(() => openCalibCapture(this.core)) }, '校正画像撮影'),
          h(
            'button',
            {
              class: 'btn',
              onclick: go(() =>
                openSettings(this.core, {
                  main: true,
                  onChanged: () => this.rebuildFuser(),
                  cameraMode: {
                    value: () => this.cameraMode,
                    locked: () => this.measuring,
                    set: (m) => this.setCameraMode(m),
                  },
                }),
              ),
            },
            '設定',
          ),
          h('button', { class: 'btn', onclick: () => this.exportCalibration() }, 'calibration.json'),
          h('a', { class: 'btn', href: '/offline.html', target: '_blank' }, 'オフラインモード'),
          h('a', { class: 'btn', href: '/sessions.html', target: '_blank' }, '記録の確認（PC用）'),
        ),
      );
      if (this.calib)
        body.appendChild(
          h(
            'button',
            {
              class: 'btn ghost',
              style: 'margin-top:12px',
              onclick: () => {
                if (confirm('保存した外部校正の結果を消しますか？')) this.saveCalib(null);
              },
            },
            '外部校正の結果を消す',
          ),
        );
    });
  }

  /** 受信の通信量（kB/秒、約1秒ごとに更新） */
  private bytesRate(now: number): number {
    const b = this.bytesPrev;
    if (now - b.t >= 1000) {
      b.rate = b.t ? (this.peer.bytesIn - b.bytes) / (now - b.t) : 0;
      b.bytes = this.peer.bytesIn;
      b.t = now;
    }
    return b.rate;
  }

  /** ツールバーの配置ボタンに、選んでいるプリセット（または手入力の角度）を表示する */
  private renderLayoutButton(): void {
    if (!this.el?.layoutBtn) return;
    const l = this.layoutSel;
    if (isFreeLayout(l)) {
      this.el.layoutBtn.textContent = '配置：フリー';
      return;
    }
    const p = this.cfg.layout.presets.find((x) => x.id === l.presetId);
    this.el.layoutBtn.textContent = p
      ? `配置：${p.label}`
      : this.single
        ? `配置：手入力（主${l.main.azimuthDeg}°）`
        : `配置：手入力（主${l.main.azimuthDeg}°/副${l.sub.azimuthDeg}°）`;
  }

  // ---- 状態の表示 ----
  private renderStatus(): void {
    const now = nowMs();
    const ps = this.peer.state;
    const conn = ps === 'connected' ? 'ok' : ps === 'rejected' ? 'bad' : 'warn';
    const connLabel = {
      idle: '待機',
      signaling: 'サーバー接続中',
      'waiting-peer': '副端末を待機中',
      connecting: '接続中',
      connected: '接続済み',
      disconnected: '切断',
      rejected: '主端末が既にあります',
    }[ps];
    const st = this.sub.status;
    const sync = st?.synced
      ? `ずれ${fmtNum(st.offsetMs, 0)}ms 往復${fmtNum(st.probeRttMs ?? st.rttMs, 0)}ms`
      : '時刻同期：未';
    const fpsMain = this.core.rate.rate(now);
    const fpsSub = this.subRate.rate(now);
    const single = this.single;
    const calib = single
      ? this.calib && this.core.intr
        ? 'ok'
        : this.calib
          ? 'warn'
          : 'bad'
      : this.calib?.sub && this.core.intr && this.sub.intr
        ? 'ok'
        : this.calib
          ? 'warn'
          : 'bad';
    const items = [
      h(
        'span',
        { class: `badge ${single ? 'single' : 'dual'}` },
        `撮影：${CAMERA_MODE_LABEL[this.cameraMode]}`,
      ),
      single ? null : h('span', { class: 'item' }, h('i', { class: `dot ${conn}` }), connLabel),
      single
        ? null
        : h(
            'span',
            { class: 'item' },
            h('i', {
              class: `dot ${st?.synced ? ((st.probeRttMs ?? 0) > this.cfg.params.monitor.maxRttMs ? 'warn' : 'ok') : 'bad'}`,
            }),
            sync,
          ),
      h(
        'span',
        { class: 'item' },
        single ? `主${fmtNum(fpsMain, 1)}fps` : `主${fmtNum(fpsMain, 1)}fps 副${fmtNum(fpsSub, 1)}fps`,
      ),
      h('span', { class: 'item' }, h('i', { class: `dot ${calib}` }), this.calib ? '校正済み' : '未校正'),
      this.measuring ? h('span', { class: 'badge meas' }, '測定中') : null,
      this.recorder.recording || this.testRecorder.recording
        ? h('span', { class: 'badge rec' }, '● 録画中')
        : null,
    ];
    this.el.status.replaceChildren(...items.filter((x): x is HTMLElement => !!x));
    this.el.start.textContent = this.measuring ? '測定停止' : '測定開始';
    this.el.start.className = this.measuring ? 'btn danger' : 'btn primary';
    const blockers = this.measuring ? [] : this.startBlockers();
    this.el.start.disabled = !this.measuring && blockers.length > 0;
    if (!this.core.error)
      this.el.reason.textContent = blockers.length ? `開始できません：${blockers.join(' ／ ')}` : '';
    else this.el.reason.textContent = `エラー：${this.core.error}`;
    // 開発者向けの情報
    const azm =
      this.calib && this.lastFused
        ? cameraAzimuthInBody(this.lastFused.joints, cameraCenter(this.calib.main.extr))
        : null;
    this.el.devinfo.textContent = [
      single ? '主カメラ1台（単眼の3D推定）' : '',
      `推論 ${fmtNum(this.core.inferMs.value, 0)}ms (${this.core.est?.delegate ?? '—'})`,
      single ? '' : `副 推論 ${fmtNum(st?.inferMs ?? null, 0)}ms`,
      `撮影→統合 ${fmtNum(this.latency.value, 0)}ms`,
      `統合 ${fmtNum(this.fusedRate.rate(now), 1)}fps`,
      single ? '' : `再投影 ${fmtNum(this.lastFused?.quality.reprojErrPx ?? null, 1)}px`,
      `関節 ${this.lastFused?.quality.validJoints ?? '—'}${this.lastFused?.quality.swapApplied ? ' 左右補正' : ''}`,
      azm !== null ? `主カメラ方位 ${azm.toFixed(0)}°` : '',
      single ? '' : `受信 ${this.bytesRate(now).toFixed(1)}kB/s`,
    ]
      .filter(Boolean)
      .join('\n');
    if (!this.lastAngles) this.panel.update(null);
  }
}

export type { Pose2D };
