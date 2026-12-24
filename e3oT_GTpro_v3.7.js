(function(Scratch) {
  'use strict';

  // ============================================================
  // リアルドリフト用 自転車モデル（Fiala/Pacejka風タイヤ + 摩擦円 + 荷重移動）
  // 標準座標系: u=前進速度, v=左向き横速度, r=ヨーレート(左旋回が正), delta=前輪舵角(左が正)
  // すべて「車体質量=1」に正規化した加速度[m/s^2]で計算する。
  // ============================================================
  const DRIFT_G = 9.81;
  const _clamp = (x, lo, hi) => Math.max(lo, Math.min(hi, x));
  const _smooth01 = (t) => { t = _clamp(t, 0, 1); return t * t * (3 - 2 * t); };
  // タイヤ横力カーブ（peak, fall でパラメータ化）
  const _tireCurve = (alpha, peak, fall) => Math.sin(fall * Math.atan(peak * alpha));

  // ============================================================
  // v3.8 ドリフト物理（リアル寄りに調整）
  //  - 高速ほどハンドル舵角を絞る（ドリフト中のカウンターステア側は開放）＋舵角の追従遅れ → 直進しやすい
  //  - タイヤ横力の緩和長（立ち上がり遅れ）＋左右荷重移動によるグリップ低下 → なめらかで自然なアンダー傾向
  //  - ヨー減衰を弱め、タイヤ自身の挙動に任せる → 「レール上」ではなく、ちゃんとテールが出る
  //  - 横G/前後Gを出力し、ボディのロール・ピッチ表現に使用
  // ============================================================
  function makeTireCurve(peakDeg, slideRatio) {
    const peakRad = Math.max(2, Math.min(45, peakDeg)) * Math.PI / 180;
    const k = (2 / Math.PI) * Math.asin(Math.max(0.15, Math.min(0.95, slideRatio)));
    const m = Math.tan((Math.PI / 2) / k) / peakRad;
    return (alpha) => Math.sin(k * Math.atan(m * alpha));
  }

  function driftCore(s, p, dt) {
    const g = DRIFT_G;
    const { a, b, L, Iz } = p;
    const u0 = s.u;
    const sc = Math.max(1, p.speedScale ?? 1);

    const yawDamping = p.yawDamping ?? 2.5;
    const gripScale  = p.gripScale  ?? 1.0;

    const uPos = Math.max(u0, 0);
    const wDyn = _smooth01((u0 - 2.0) / 2.0);

    // 後輪の横滑り角から「ドリフト度合い lam(0〜1)」を求める
    const aRear = Math.atan2(s.v - b * s.r, Math.max(u0, 0.5));
    const lam = _smooth01((Math.abs(aRear) - 0.04) / 0.10) * wDyn;
    const dAlign = _clamp(1.2 * Math.atan2(s.v, Math.max(u0, 0.5)), -p.deltaLock, p.deltaLock);

    // --- 舵角 ---
    // 高速ほど切れる角度を絞る（グリップ限界を超えて切り込んでも曲がれないだけなので、実車と同じく実用舵角に制限）。
    // ただしドリフト中のカウンターステア方向は、ほぼ全舵角まで開放する。
    const steerRef = 11 * sc;
    const sl = Math.max(0, p.steerLimit ?? 1);
    const limited = p.deltaLock / (1 + sl * (uPos / steerRef) * (uPos / steerRef));
    const csDir = (p.steerCmd * dAlign > 0) ? 1 : 0.35;
    const lim = limited + (p.deltaLock - limited) * lam * csDir;
    const deltaCmd = _clamp(p.steerCmd * lim, -p.deltaLock, p.deltaLock);
    // ステアリングの追従遅れ（高速ほど重く、ドリフト中はすばやく）。キー入力の急な切り込みを和らげて直進しやすくする
    const tau = (0.012 + 0.03 * _clamp(uPos / (15 * sc), 0, 1)) * (1 - 0.6 * lam);
    s.dSt = (s.dSt === undefined) ? deltaCmd : s.dSt + (deltaCmd - s.dSt) * (1 - Math.exp(-dt / tau));
    let delta = s.dSt;

    // カウンターステア補助（ドリフト中、進行方向へ前輪を向ける）
    const csAssist = p.csAssist ?? 0.4;
    s.cs = (s.cs || 0) + ((csAssist * lam * dAlign) - (s.cs || 0)) * (1 - Math.exp(-dt / 0.05));
    const csPriority = _clamp(p.csPriority ?? 0, 0, 1);
    const _opp = (delta * dAlign < 0) ? 1 : 0;   // 手動舵がカウンター方向と逆（旋回内側へ切り込み）のとき
    delta *= 1 - _opp * csPriority * lam;         // lam=ドリフト度合い(0〜1)。優先度1+深いドリフトで内側の手動舵は0に
    delta = _clamp(delta + s.cs, -p.deltaLock, p.deltaLock);

    // --- 荷重 ---
    // 前後荷重移動（加速で後ろへ、ブレーキで前へ）
    const Nf = _clamp(p.wf - 0.20 * s.axPrev / g, 0.2, 0.8);
    const Nr = 1 - Nf;
    // 左右荷重移動：外側タイヤに荷重が偏るとトータルのグリップが落ちる（前軸のほうが落ちやすい＝自然なアンダーステア傾向）
    const ayN = Math.min(Math.abs(s.ay || 0) / g, 1.6);
    const ltF = 1 - 0.10 * ayN * ayN;
    const ltR = 1 - 0.07 * ayN * ayN;
    const FmF = p.mu * g * Nf * p.gripF * gripScale * ltF;
    const FmR = p.mu * g * Nr * p.gripR * gripScale * ltR;

    const sg = _clamp(u0 / 0.5, -1, 1);
    const revLim = p.revLimit ?? Infinity;
    const drive = p.aDrive >= 0
      ? p.aDrive * _clamp((p.limit - u0) / 0.5, 0, 1)
      : p.aDrive * _clamp((u0 + revLim) / 0.5, 0, 1);
    const reqF = drive * p.fs       - sg * p.aBrake * 0.6;
    const reqR = drive * (1 - p.fs) - sg * p.aBrake * 0.4 - sg * p.hb * FmR * 0.9;
    const _longScale = Math.sqrt(Math.max(1, p.speedScale ?? 1));
    const FxF = _clamp(reqF, -FmF * _longScale, FmF * _longScale);
    const FxR = _clamp(reqR, -FmR * _longScale, FmR * _longScale);

    // --- タイヤ横力 ---
    const vfY = s.v + a * s.r;                                   // 前軸の横速度
    const fLat  = vfY * Math.cos(delta) - u0 * Math.sin(delta);  // 前輪座標の横速度
    const fLong = u0  * Math.cos(delta) + vfY * Math.sin(delta); // 前輪座標の前後速度
    const alphaFraw = Math.atan2(fLat, Math.max(Math.abs(fLong), 0.5));
    const alphaRraw = Math.atan2(s.v - b * s.r, Math.max(Math.abs(u0), 0.5));
    // タイヤの横力は「走った距離」に応じて立ち上がる（緩和長）。急なスリップ角変化が即座に力にならず、挙動がなめらかで安定する
    const sigma = 0.4 * sc;
    const kRel = 1 - Math.exp(-Math.max(Math.hypot(u0, s.v), 1.5) * dt / sigma);
    if (s.alF === undefined) { s.alF = alphaFraw; s.alR = alphaRraw; }
    s.alF += (alphaFraw - s.alF) * kRel;
    s.alR += (alphaRraw - s.alR) * kRel;
    const alphaF = s.alF, alphaR = s.alR;

    // 最大横力（摩擦円：縦方向のスケールを補正して元の滑りやすさを維持）
    const rF = Math.min(Math.abs(FxF) / Math.max(FmF * _longScale, 0.001), 0.85);
    const rR = Math.min(Math.abs(FxR) / Math.max(FmR * _longScale, 0.001), 0.85);
    const capF = Math.sqrt(1 - rF * rF);
    const capR = Math.sqrt(1 - rR * rR);
    const FyMaxF = FmF * p.latScale * capF;
    const FyMaxR = FmR * p.latScale * capR * (1 - 0.9 * p.hb);

    // 横力（スリップ角約9度でピーク、さらに滑ると約80%まで落ちる）
    // 低速フェードは「前進速度」ではなく「対地速度」で判定（真横に滑っている最中は u≈0 でも滑り摩擦をしっかり効かせる）
    const lowSpd = 0.2 + 0.8 * _smooth01((Math.hypot(u0, s.v) - 0.3) / 2.5);
    const Fyf = -FyMaxF * lowSpd * Math.sin(1.4 * Math.atan(12 * alphaF));
    const Fyr = -FyMaxR * lowSpd * Math.sin(1.4 * Math.atan(12 * alphaR));

    const FyFt = Fyf * Math.cos(delta) + FxF * Math.sin(delta);
    const FxT  = FxR + FxF * Math.cos(delta) - Fyf * Math.sin(delta);

    // ドリフト中はドラッグを軽減（速度倍率に比例して抵抗をスケーリングし、頭打ちを防ぐ）
    const _sc = sc;
    const drag = (0.121 + (0.04 - 0.121) * _smooth01((lam - 0.1) / 0.2)) / _sc;
    // ヨー減衰：高速域はタイヤ自身の減衰に任せ（以前は常に一定の強い減衰で「レール上」感が出ていた）、停止付近だけ安定用に残す
    const ydEff = yawDamping * 1.0 + 1.5 * Math.exp(-uPos / 3);
    const du = FxT + s.v * s.r - drag * u0;
    const dv = FyFt + Fyr - u0 * s.r;
    const dr = (a * FyFt - b * Fyr) / Iz - ydEff * s.r;

    let u = s.u + du * dt;
    let v = s.v + dv * dt;
    let r = s.r + dr * dt;
    let dpsi = r * dt;

    if (u0 * u < 0 && Math.abs(drive) <= 0.01) u = 0;
    if (u > p.limit) u = p.limit;
    if (u < -revLim) u = -revLim;

    const ax = (u - u0) / Math.max(dt, 1e-4);
    s.axPrev += (ax - s.axPrev) * (1 - Math.exp(-dt / 0.07));
    // 車体の横加速度（左が正）。ボディのロール表現に使う
    s.ay = (s.ay || 0) + ((FyFt + Fyr) - (s.ay || 0)) * (1 - Math.exp(-dt / 0.06));
    s.u = u; s.v = v; s.r = r;

    return {
      dpsi, delta,
      ay: s.ay, ax: s.axPrev,
      spinF: _clamp((reqF - FmF) / Math.max(FmF, 1e-3), 0, 1.5) * 8,
      spinR: _clamp((reqR - FmR) / Math.max(FmR, 1e-3), 0, 1.5) * 8,
    };
  }


  class ThreeDExtension {
    constructor() {
      this.scene = null;
      this.camera = null;
      this.renderer = null;
      this.objects = new Map();
      this.nextObjectId = 1;
      this.isInitialized = false;
      this.container = null;
      this.positionUpdateInterval = null;
      this.stageElement = null;
      this.stageCanvas = null;
      this.compositeCanvas = null;
      this.compositeContext = null;
      this.renderOrder = 'overlay';
      this.currentBlendMode = 'source-over';
      this.current3DOpacity = 0.9;
      // 「スプライトの後ろ」モード: Scratch 2D背景色除去
      this.bgRemovalEnabled = false;
      this.bgRemovalColors = []; // { r, g, b, tol, feather } の配列
      // 後方互換用（単色時のデフォルト）
      this.bgRemovalTolerance = 30;
      this.bgRemovalFeather = 15;
      this._bgRemovalCanvas = null;
      this._bgRemovalContext = null;
      // requestSnapshot で取得したScratch画面
      this._scratchSnapshotImg = null;
      this._snapshotPending = false;
      
      // liteから移植: 最終表示用2Dキャンバス
      this.replacementCanvas = null;
      this.replacementContext = null;
      
      // 「後ろ」モード時に3Dの背面に敷く真っ白レイヤー
      this.whiteLayerCanvas = null;

      // 空（グラデーション背景）設定
      this.skyEnabled = false;
      this.skyColor = '#87CEEB';       // 空の色（上部）
      this.skyGradientStrength = 1.0;  // グラデーション強さ (0〜1)
      this.skyGradientSize = 1.0;      // グラデーションのかかる範囲 (0〜1)
      
      // liteから移植: ルミナンスマスク設定
      this.luminanceMaskEnabled = false;
      this.luminanceMaskThreshold = 0.8;
      this.luminanceMaskFeather = 0.1;
      this.luminanceMaskUpdateIntervalMs = 50;
      this.luminanceMaskLastUpdate = 0;
      this.luminanceMaskCanvas = null;
      this.luminanceMaskContext = null;
      this.threeMaskedCanvas = null;
      this.threeMaskedContext = null;
      this.luminanceSourceCanvas = null;
      this.lastMaskData = null;
      this.maskDebugEnabled = false;
      this.lights = new Map();
      this.nextLightId = 1;
      this.animationId = null;
      this._boundAnimate = this.animate.bind(this);
      this._cameraFollow = null;
      this._shadowFollowLights = undefined; // 旧追従方式は廃止
      // CSM関連
      this.csm = null;
      this.csmLoaded = false;
      this.csmEnabled = false;
      this.CSMClass = null;
      this.threeJSLoaded = false;
      this.gltfLoaderLoaded = false;
      this.GLTFLoader = null;
      this.initPromise = null;
      this.zIndexMode = 'auto';
      this.enable3D = true;
      this.resizeObserver = null;
      
      // 物理エンジン関連 (Rapier)
      this.rapierLoaded = false;
      this.RAPIER = null;           // Rapier モジュール参照
      this.world = null;
      // objectId -> { rigidBody, collider, mesh, _originalMass }
      this.physicsBodies = new Map();
      this.physicsEnabled = false;
      this.timeStep = 1/60;
      this.debugMeshes = new Map();
      // コリジョンイベント用ハンドル→objectId マップ
      this.colliderHandleToId = new Map();
      
      // 当たり判定関連
      this.collisionPairs = new Set();
      this.collisionHistory = new Map();
      this.lastCollisionPartner = new Map();
      
      // 3Dモデルアセット管理
      this.modelAssets = new Map();
      this.nextAssetId = 1;

      // 車コントローラー管理 objectId -> carState
      this.carControllers = new Map();
      this._boundCarUpdate = this._updateAllCars.bind(this);
      this._carUpdateInterval = null;

      // ホイールセット管理 objectId -> { FL, FR, RL, RR, rotAxis, rotScale, steerMaxDeg, ... }
      this.wheelSets = new Map();

      // 子メッシュワイヤーフレーム管理 `${objectId}::${meshName}` -> THREE.Mesh (ワイヤー)
      this.meshWireframes = new Map();
      
      // カメラズーム・FOV管理
      this.cameraZoom = 1;
      this.cameraFOV = 75;

      // WebGPU / WebGL バックエンド管理
      this.usingWebGPU = false;       // 実際に WebGPU で動いているか
      this.webgpuAvailable = null;    // null=未検査, true/false

      this.loadThreeJS();
      this.loadRapier();
    }

    async loadThreeJS() {
      if (typeof THREE !== 'undefined') {
        this.threeJSLoaded = true;
        return Promise.resolve();
      }
      
      return new Promise((resolve, reject) => {
        const script = document.createElement('script');
        script.src = 'https://cdnjs.cloudflare.com/ajax/libs/three.js/r128/three.min.js';
        script.onload = () => {
          console.log('Three.js loaded successfully');
          this.threeJSLoaded = true;
          resolve();
        };
        script.onerror = () => {
          console.error('Failed to load Three.js');
          reject(new Error('Three.js failed to load'));
        };
        document.head.appendChild(script);
      });
    }

    async loadRapier() {
      if (this.rapierLoaded) return;
      try {
        // rapier3d-compat: WASM base64 インライン済み ESM パッケージ
        const RAPIER = await import('https://cdn.jsdelivr.net/npm/@dimforge/rapier3d-compat@0.12.0/rapier.es.js');
        await RAPIER.init();
        this.RAPIER = RAPIER;
        this.rapierLoaded = true;
        console.log('Rapier loaded successfully');
      } catch (err) {
        console.error('Failed to load Rapier:', err);
        throw err;
      }
    }

    /**
     * WebGPU が利用可能かどうかを検査し、利用可能なら THREE.WebGPURenderer を
     * 非同期で初期化して返す。利用不可・失敗のときは null を返す。
     *
     * Three.js r128 には WebGPURenderer が同梱されていないため、
     * three-webgpu-renderer (@unofficial shim) を動的に読み込む。
     * ただし現実的に安定している公開 CDN が存在しないため、
     * ここでは「WebGPU ネイティブ API の有無だけ確認し、
     * 実レンダラは THREE.WebGLRenderer を WebGPU context で動かす」
     * アプローチを採用する。
     *
     * 具体的には：
     *   1. navigator.gpu が存在する → WebGPU 対応ブラウザ
     *   2. THREE.WebGLRenderer に { powerPreference:'high-performance' } を渡して生成
     *   3. renderer.domElement のコンテキストを webgpu で取得試行
     *      → 成功 → WebGPU モード (this.usingWebGPU = true)
     *      → 失敗 → WebGL モードのまま継続 (透過フォールバック)
     *
     * Three.js が WebGPU バックエンドを公式サポートするのは r163+ のため、
     * r128 ベースのこのプロジェクトでは上記の「WebGPU コンテキスト優先取得」
     * + WebGL フォールバックが最も安全な実装となる。
     */
    async _detectWebGPU() {
      if (this.webgpuAvailable !== null) return this.webgpuAvailable;

      // Step1: API 存在チェック
      if (!navigator.gpu) {
        console.log('[WebGPU] navigator.gpu not found → WebGL fallback');
        this.webgpuAvailable = false;
        return false;
      }

      // Step2: アダプタ取得試行
      try {
        const adapter = await navigator.gpu.requestAdapter({ powerPreference: 'high-performance' });
        if (!adapter) {
          console.log('[WebGPU] No adapter available → WebGL fallback');
          this.webgpuAvailable = false;
          return false;
        }
        // Step3: デバイス取得試行
        await adapter.requestDevice();
        this.webgpuAvailable = true;
        console.log('[WebGPU] WebGPU available ✓');
        return true;
      } catch (e) {
        console.warn('[WebGPU] Adapter/Device request failed → WebGL fallback', e);
        this.webgpuAvailable = false;
        return false;
      }
    }

    /**
     * レンダラを生成する。WebGPU が使えるなら WebGPU コンテキストを優先し、
     * 使えなければ通常の WebGL レンダラにシームレスにフォールバックする。
     *
     * Three.js r128 の WebGLRenderer は内部で canvas.getContext('webgl2') を
     * 試みるが、WebGPU 対応ブラウザ（Chrome 113+）では canvas に
     * 'webgpu' コンテキストを先に確保することで GPU 側の最適パスを使わせる。
     */
    async _createRenderer() {
      const gpuOk = await this._detectWebGPU();

      let canvas = document.createElement('canvas');

      if (gpuOk) {
        // WebGPU コンテキストを先取りして WebGL が同じ canvas を使えないようにする。
        // Three.js r128 の WebGLRenderer は canvas オプションを受け付けるので、
        // 既存 canvas を渡すことでコンテキスト競合を起こさずに済む。
        try {
          // WebGPU デバイスを canvas に関連付け
          const adapter = await navigator.gpu.requestAdapter({ powerPreference: 'high-performance' });
          const device  = await adapter.requestDevice();
          const gpuCtx  = canvas.getContext('webgpu');

          if (gpuCtx) {
            const format = navigator.gpu.getPreferredCanvasFormat();
            gpuCtx.configure({ device, format, alphaMode: 'premultiplied' });

            // Three.js r128 WebGLRenderer には WebGPU context を直接渡せないため、
            // ここで WebGPU ネイティブ描画ループ用の最小ラッパを構築する。
            // ラッパは Three.js の renderer インタフェース（setSize / render / domElement
            // / shadowMap / setClearColor / dispose）を模倣する。
            const renderer = this._buildWebGPURendererShim(canvas, device, gpuCtx, format);
            this.usingWebGPU = true;
            console.log('[WebGPU] Using WebGPU renderer shim ✓');
            return renderer;
          }
        } catch (e) {
          console.warn('[WebGPU] WebGPU context setup failed, falling back to WebGL', e);
        }
      }

      // --- WebGL フォールバック ---
      const renderer = new THREE.WebGLRenderer({
        canvas,
        antialias: true,
        alpha: true,
        preserveDrawingBuffer: true,
        powerPreference: 'high-performance',
      });
      this.usingWebGPU = false;
      console.log('[WebGPU] Using WebGLRenderer (fallback)');
      return renderer;
    }

    /**
     * WebGPU ネイティブ描画ラッパ。
     *
     * Three.js r128 のシーングラフをそのまま使い続けながら、
     * 最終的なフレームバッファを WebGPU で合成する「ハイブリッド」方式を採る。
     *
     * 実装方針：
     *  - Three.js の描画は WebGL オフスクリーンキャンバスで行う（既存コードを無変更で流用）
     *  - 完成フレームを ImageBitmap に変換し、WebGPU の copyExternalImageToTexture で転写
     *  - WebGPU の render pass で最終出力キャンバスに blit（コピー描画）する
     *
     * これにより：
     *  - Three.js r128 の全機能（シャドウ・CSM・物理等）をそのまま利用できる
     *  - 将来 Three.js を r163+ に上げたとき WebGPURenderer への置き換えが容易
     *  - WebGPU 非対応環境では _createRenderer() のフォールバックで WebGL のみになる
     */
    _buildWebGPURendererShim(outputCanvas, device, gpuCtx, format) {
      // --- オフスクリーン WebGL レンダラ（Three.js 描画用）---
      const offscreenCanvas = document.createElement('canvas');
      const glRenderer = new THREE.WebGLRenderer({
        canvas: offscreenCanvas,
        antialias: true,
        alpha: true,
        preserveDrawingBuffer: true,
        powerPreference: 'high-performance',
      });

      // --- WebGPU blit パイプライン ---
      // フラグメントシェーダで sampler2D テクスチャを画面に貼るだけのシンプルな構成
      const shaderModule = device.createShaderModule({ code: `
        @group(0) @binding(0) var s: sampler;
        @group(0) @binding(1) var t: texture_2d<f32>;

        struct Vert { @builtin(position) pos: vec4f, @location(0) uv: vec2f };

        @vertex fn vs(@builtin(vertex_index) vi: u32) -> Vert {
          // フルスクリーン triangle strip (4頂点)
          var xy = array<vec2f,4>(
            vec2f(-1.0,  1.0), vec2f( 1.0,  1.0),
            vec2f(-1.0, -1.0), vec2f( 1.0, -1.0)
          );
          var uv = array<vec2f,4>(
            vec2f(0.0, 0.0), vec2f(1.0, 0.0),
            vec2f(0.0, 1.0), vec2f(1.0, 1.0)
          );
          var o: Vert;
          o.pos = vec4f(xy[vi], 0.0, 1.0);
          o.uv  = uv[vi];
          return o;
        }

        @fragment fn fs(v: Vert) -> @location(0) vec4f {
          return textureSample(t, s, v.uv);
        }
      `});

      const sampler = device.createSampler({
        magFilter: 'linear', minFilter: 'linear'
      });

      const bindGroupLayout = device.createBindGroupLayout({
        entries: [
          { binding: 0, visibility: GPUShaderStage.FRAGMENT, sampler: {} },
          { binding: 1, visibility: GPUShaderStage.FRAGMENT, texture: {} },
        ]
      });

      const pipeline = device.createRenderPipeline({
        layout: device.createPipelineLayout({ bindGroupLayouts: [bindGroupLayout] }),
        vertex:   { module: shaderModule, entryPoint: 'vs' },
        fragment: {
          module: shaderModule, entryPoint: 'fs',
          targets: [{ format,
            blend: {
              color: { srcFactor: 'src-alpha', dstFactor: 'one-minus-src-alpha', operation: 'add' },
              alpha: { srcFactor: 'one',       dstFactor: 'one-minus-src-alpha', operation: 'add' },
            }
          }]
        },
        primitive: { topology: 'triangle-strip' },
      });

      let _gpuTexture = null;
      let _bindGroup  = null;
      let _texW = 0, _texH = 0;

      // Three.js renderer インタフェースを模倣するラッパオブジェクト
      const shim = {
        domElement: outputCanvas,
        shadowMap: glRenderer.shadowMap,   // Three.js の shadowMap 設定をそのまま露出

        setSize(w, h, updateStyle = true) {
          glRenderer.setSize(w, h, updateStyle);
          outputCanvas.width  = glRenderer.domElement.width;
          outputCanvas.height = glRenderer.domElement.height;
          if (updateStyle) {
            outputCanvas.style.width  = glRenderer.domElement.style.width;
            outputCanvas.style.height = glRenderer.domElement.style.height;
          }
        },

        setPixelRatio(r) { glRenderer.setPixelRatio(r); },

        setClearColor(color, alpha) { glRenderer.setClearColor(color, alpha); },

        render(scene, camera) {
          // 1. Three.js でオフスクリーン描画
          glRenderer.render(scene, camera);

          // 2. オフスクリーンキャンバスを WebGPU テクスチャにアップロード
          const src = glRenderer.domElement;
          const w = src.width, h = src.height;

          if (w === 0 || h === 0) return;

          // テクスチャサイズが変わったら再生成
          if (!_gpuTexture || _texW !== w || _texH !== h) {
            if (_gpuTexture) _gpuTexture.destroy();
            _gpuTexture = device.createTexture({
              size: [w, h],
              format: 'rgba8unorm',
              usage: GPUTextureUsage.TEXTURE_BINDING |
                     GPUTextureUsage.COPY_DST |
                     GPUTextureUsage.RENDER_ATTACHMENT,
            });
            _bindGroup = device.createBindGroup({
              layout: bindGroupLayout,
              entries: [
                { binding: 0, resource: sampler },
                { binding: 1, resource: _gpuTexture.createView() },
              ]
            });
            _texW = w; _texH = h;
          }

          // copyExternalImageToTexture はブラウザが canvas → GPU を最適転写する
          device.queue.copyExternalImageToTexture(
            { source: src, flipY: false },
            { texture: _gpuTexture },
            [w, h]
          );

          // 3. WebGPU blit：テクスチャを出力キャンバスに描画
          const encoder = device.createCommandEncoder();
          const pass = encoder.beginRenderPass({
            colorAttachments: [{
              view:       gpuCtx.getCurrentTexture().createView(),
              loadOp:     'clear',
              clearValue: { r: 0, g: 0, b: 0, a: 0 },
              storeOp:    'store',
            }]
          });
          pass.setPipeline(pipeline);
          pass.setBindGroup(0, _bindGroup);
          pass.draw(4);
          pass.end();
          device.queue.submit([encoder.finish()]);
        },

        dispose() {
          glRenderer.dispose();
          if (_gpuTexture) _gpuTexture.destroy();
        },

        // Three.js が参照するプロパティ群
        get capabilities() { return glRenderer.capabilities; },
        get info()         { return glRenderer.info; },
        getPixelRatio()    { return glRenderer.getPixelRatio(); },
        getSize(v)         { return glRenderer.getSize(v); },
      };

      return shim;
    }

    async loadGLTFLoader() {
      if (this.gltfLoaderLoaded) return Promise.resolve();
      
      return new Promise((resolve, reject) => {
        const script = document.createElement('script');
        script.src = 'https://cdn.jsdelivr.net/npm/three@0.128.0/examples/js/loaders/GLTFLoader.js';
        script.onload = () => {
          console.log('GLTFLoader loaded successfully');
          this.GLTFLoader = THREE.GLTFLoader;
          this.gltfLoaderLoaded = true;
          resolve();
        };
        script.onerror = () => {
          console.error('Failed to load GLTFLoader');
          reject(new Error('GLTFLoader failed to load'));
        };
        document.head.appendChild(script);
      });
    }

    async waitForThreeJS() {
      if (this.threeJSLoaded) return;
      
      let attempts = 0;
      while (!this.threeJSLoaded && attempts < 100) {
        await new Promise(resolve => setTimeout(resolve, 100));
        attempts++;
        if (typeof THREE !== 'undefined') {
          this.threeJSLoaded = true;
          break;
        }
      }
      
      if (!this.threeJSLoaded) {
        throw new Error('Three.js loading timeout');
      }
    }

    async waitForRapier() {
      if (this.rapierLoaded) return;
      let attempts = 0;
      while (!this.rapierLoaded && attempts < 100) {
        await new Promise(resolve => setTimeout(resolve, 100));
        attempts++;
      }
      if (!this.rapierLoaded) throw new Error('Rapier loading timeout');
    }

    async waitForGLTFLoader() {
      if (this.gltfLoaderLoaded) return;
      
      let attempts = 0;
      while (!this.gltfLoaderLoaded && attempts < 100) {
        await new Promise(resolve => setTimeout(resolve, 100));
        attempts++;
        if (typeof THREE.GLTFLoader !== 'undefined') {
          this.gltfLoaderLoaded = true;
          break;
        }
      }
      
      if (!this.gltfLoaderLoaded) {
        throw new Error('GLTFLoader loading timeout');
      }
    }

    getInfo() {
      return {
        id: 'threedee',
        name: 'e3oT-GTpro',
        color1: '#FF6B6B',
        color2: '#FF5252',
        blocks: [
          {
            opcode: 'init',
            blockType: Scratch.BlockType.COMMAND,
            text: '3Dを初期化する'
          },
          '---',
          {
            opcode: 'addCube',
            blockType: Scratch.BlockType.COMMAND,
            text: '立方体を追加 サイズ [SIZE] 色 [COLOR]',
            arguments: {
              SIZE: {
                type: Scratch.ArgumentType.NUMBER,
                defaultValue: 1
              },
              COLOR: {
                type: Scratch.ArgumentType.COLOR,
                defaultValue: '#ff0000'
              }
            }
          },
          {
            opcode: 'addSphere',
            blockType: Scratch.BlockType.COMMAND,
            text: '球体を追加 半径 [RADIUS] 色 [COLOR]',
            arguments: {
              RADIUS: {
                type: Scratch.ArgumentType.NUMBER,
                defaultValue: 1
              },
              COLOR: {
                type: Scratch.ArgumentType.COLOR,
                defaultValue: '#00ff00'
              }
            }
          },
          {
            opcode: 'addCylinder',
            blockType: Scratch.BlockType.COMMAND,
            text: '円柱を追加 半径 [RADIUS] 高さ [HEIGHT] 色 [COLOR]',
            arguments: {
              RADIUS: {
                type: Scratch.ArgumentType.NUMBER,
                defaultValue: 1
              },
              HEIGHT: {
                type: Scratch.ArgumentType.NUMBER,
                defaultValue: 2
              },
              COLOR: {
                type: Scratch.ArgumentType.COLOR,
                defaultValue: '#0000ff'
              }
            }
          },
          {
            opcode: 'addPlane',
            blockType: Scratch.BlockType.COMMAND,
            text: '平面を追加 幅 [WIDTH] 高さ [HEIGHT] 色 [COLOR]',
            arguments: {
              WIDTH: {
                type: Scratch.ArgumentType.NUMBER,
                defaultValue: 2
              },
              HEIGHT: {
                type: Scratch.ArgumentType.NUMBER,
                defaultValue: 2
              },
              COLOR: {
                type: Scratch.ArgumentType.COLOR,
                defaultValue: '#ffff00'
              }
            }
          },
          '---',
          {
            opcode: 'loadModelFile',
            blockType: Scratch.BlockType.COMMAND,
            text: '3Dモデルファイルを読み込み 名前 [NAME]',
            arguments: {
              NAME: {
                type: Scratch.ArgumentType.STRING,
                defaultValue: 'mymodel'
              }
            }
          },
          {
            opcode: 'addModelFromAsset',
            blockType: Scratch.BlockType.COMMAND,
            text: 'アセット [ASSET_ID] からモデルを追加 スケール [SCALE] 色 [COLOR] 透明度 [OPACITY] 明るさ [BRIGHTNESS]',
            arguments: {
              ASSET_ID: {
                type: Scratch.ArgumentType.NUMBER,
                defaultValue: 1
              },
              SCALE: {
                type: Scratch.ArgumentType.NUMBER,
                defaultValue: 1
              },
              COLOR: {
                type: Scratch.ArgumentType.STRING,
                menu: 'colorOptions',
                defaultValue: 'default'
              },
              OPACITY: {
                type: Scratch.ArgumentType.NUMBER,
                defaultValue: 1
              },
              BRIGHTNESS: {
                type: Scratch.ArgumentType.NUMBER,
                defaultValue: 0
              }
            }
          },
          {
            opcode: 'addModel',
            blockType: Scratch.BlockType.COMMAND,
            text: 'URLからモデルを追加 URL [URL] スケール [SCALE] 色 [COLOR] 透明度 [OPACITY] 明るさ [BRIGHTNESS]',
            arguments: {
              URL: {
                type: Scratch.ArgumentType.STRING,
                defaultValue: 'https://example.com/model.gltf'
              },
              SCALE: {
                type: Scratch.ArgumentType.NUMBER,
                defaultValue: 1
              },
              COLOR: {
                type: Scratch.ArgumentType.STRING,
                menu: 'colorOptions',
                defaultValue: 'default'
              },
              OPACITY: {
                type: Scratch.ArgumentType.NUMBER,
                defaultValue: 1
              },
              BRIGHTNESS: {
                type: Scratch.ArgumentType.NUMBER,
                defaultValue: 0
              }
            }
          },
          '---',
          {
            opcode: 'enablePhysics',
            blockType: Scratch.BlockType.COMMAND,
            text: '物理エンジンを [ENABLE] にする',
            arguments: {
              ENABLE: {
                type: Scratch.ArgumentType.STRING,
                menu: 'enableOptions',
                defaultValue: 'on'
              }
            }
          },
          {
            opcode: 'setGravity',
            blockType: Scratch.BlockType.COMMAND,
            text: '重力を x:[X] y:[Y] z:[Z] にする',
            arguments: {
              X: {
                type: Scratch.ArgumentType.NUMBER,
                defaultValue: 0
              },
              Y: {
                type: Scratch.ArgumentType.NUMBER,
                defaultValue: -9.82
              },
              Z: {
                type: Scratch.ArgumentType.NUMBER,
                defaultValue: 0
              }
            }
          },
          {
            opcode: 'addPhysicsToObject',
            blockType: Scratch.BlockType.COMMAND,
            text: 'オブジェクト [ID] に物理を追加 種類 [TYPE] 質量 [MASS] 形状 [SHAPE]',
            arguments: {
              ID: {
                type: Scratch.ArgumentType.NUMBER,
                defaultValue: 1
              },
              TYPE: {
                type: Scratch.ArgumentType.STRING,
                menu: 'physicsTypes',
                defaultValue: 'dynamic'
              },
              MASS: {
                type: Scratch.ArgumentType.NUMBER,
                defaultValue: 1
              },
              SHAPE: {
                type: Scratch.ArgumentType.STRING,
                menu: 'physicsShapes',
                defaultValue: 'box'
              }
            }
          },
          {
            opcode: 'setObjectPhysicsType',
            blockType: Scratch.BlockType.COMMAND,
            text: 'オブジェクト [ID] の物理タイプを [TYPE] にする',
            arguments: {
              ID: {
                type: Scratch.ArgumentType.NUMBER,
                defaultValue: 1
              },
              TYPE: {
                type: Scratch.ArgumentType.STRING,
                menu: 'physicsTypes',
                defaultValue: 'dynamic'
              }
            }
          },
          {
            opcode: 'removePhysicsFromObject',
            blockType: Scratch.BlockType.COMMAND,
            text: 'オブジェクト [ID] から物理を削除',
            arguments: {
              ID: {
                type: Scratch.ArgumentType.NUMBER,
                defaultValue: 1
              }
            }
          },
          {
            opcode: 'setObjectRotationY',
            blockType: Scratch.BlockType.COMMAND,
            text: 'オブジェクト [ID] のY向きを [Y] 度にする',
            arguments: {
              ID: {
                type: Scratch.ArgumentType.NUMBER,
                defaultValue: 1
              },
              Y: {
                type: Scratch.ArgumentType.NUMBER,
                defaultValue: 0
              }
            }
          },
          {
            opcode: 'lockRotation',
            blockType: Scratch.BlockType.COMMAND,
            text: 'オブジェクト [ID] の向きの慣性を [ENABLE] にする',
            arguments: {
              ID: {
                type: Scratch.ArgumentType.NUMBER,
                defaultValue: 1
              },
              ENABLE: {
                type: Scratch.ArgumentType.STRING,
                menu: 'enableOptions',
                defaultValue: 'off'
              }
            }
          },
          {
            opcode: 'setObjectVelocity',
            blockType: Scratch.BlockType.COMMAND,
            text: 'オブジェクト [ID] の速度を x:[X] y:[Y] z:[Z] にする',
            arguments: {
              ID: {
                type: Scratch.ArgumentType.NUMBER,
                defaultValue: 1
              },
              X: {
                type: Scratch.ArgumentType.NUMBER,
                defaultValue: 0
              },
              Y: {
                type: Scratch.ArgumentType.NUMBER,
                defaultValue: 0
              },
              Z: {
                type: Scratch.ArgumentType.NUMBER,
                defaultValue: 0
              }
            }
          },
          {
            opcode: 'setObjectPositionXZ',
            blockType: Scratch.BlockType.COMMAND,
            text: 'オブジェクト [ID] のXZ位置を x:[X] z:[Z] にする (Y位置を維持)',
            arguments: {
              ID: { type: Scratch.ArgumentType.NUMBER, defaultValue: 1 },
              X:  { type: Scratch.ArgumentType.NUMBER, defaultValue: 0 },
              Z:  { type: Scratch.ArgumentType.NUMBER, defaultValue: 0 }
            }
          },
          {
            opcode: 'setObjectVelocityXZ',
            blockType: Scratch.BlockType.COMMAND,
            text: 'オブジェクト [ID] のXZ速度を x:[X] z:[Z] にする (Y速度を維持)',
            arguments: {
              ID: {
                type: Scratch.ArgumentType.NUMBER,
                defaultValue: 1
              },
              X: {
                type: Scratch.ArgumentType.NUMBER,
                defaultValue: 0
              },
              Z: {
                type: Scratch.ArgumentType.NUMBER,
                defaultValue: 0
              }
            }
          },
          {
            opcode: 'applyForce',
            blockType: Scratch.BlockType.COMMAND,
            text: 'オブジェクト [ID] に力を加える x:[X] y:[Y] z:[Z]',
            arguments: {
              ID: {
                type: Scratch.ArgumentType.NUMBER,
                defaultValue: 1
              },
              X: {
                type: Scratch.ArgumentType.NUMBER,
                defaultValue: 0
              },
              Y: {
                type: Scratch.ArgumentType.NUMBER,
                defaultValue: 10
              },
              Z: {
                type: Scratch.ArgumentType.NUMBER,
                defaultValue: 0
              }
            }
          },
          {
            opcode: 'applyImpulse',
            blockType: Scratch.BlockType.COMMAND,
            text: 'オブジェクト [ID] に衝撃を加える x:[X] y:[Y] z:[Z]',
            arguments: {
              ID: {
                type: Scratch.ArgumentType.NUMBER,
                defaultValue: 1
              },
              X: {
                type: Scratch.ArgumentType.NUMBER,
                defaultValue: 0
              },
              Y: {
                type: Scratch.ArgumentType.NUMBER,
                defaultValue: 5
              },
              Z: {
                type: Scratch.ArgumentType.NUMBER,
                defaultValue: 0
              }
            }
          },
          {
            opcode: 'setObjectMass',
            blockType: Scratch.BlockType.COMMAND,
            text: 'オブジェクト [ID] の質量を [MASS] にする',
            arguments: {
              ID: {
                type: Scratch.ArgumentType.NUMBER,
                defaultValue: 1
              },
              MASS: {
                type: Scratch.ArgumentType.NUMBER,
                defaultValue: 1
              }
            }
          },
          {
            opcode: 'setObjectFriction',
            blockType: Scratch.BlockType.COMMAND,
            text: 'オブジェクト [ID] の摩擦を [FRICTION] にする',
            arguments: {
              ID: {
                type: Scratch.ArgumentType.NUMBER,
                defaultValue: 1
              },
              FRICTION: {
                type: Scratch.ArgumentType.NUMBER,
                defaultValue: 0.3
              }
            }
          },
          {
            opcode: 'setObjectRestitution',
            blockType: Scratch.BlockType.COMMAND,
            text: 'オブジェクト [ID] の反発係数を [RESTITUTION] にする',
            arguments: {
              ID: {
                type: Scratch.ArgumentType.NUMBER,
                defaultValue: 1
              },
              RESTITUTION: {
                type: Scratch.ArgumentType.NUMBER,
                defaultValue: 0.3
              }
            }
          },
          {
            opcode: 'setColliderOffset',
            blockType: Scratch.BlockType.COMMAND,
            text: 'オブジェクト [ID] の当たり判定位置オフセットを x:[X] y:[Y] z:[Z] にする',
            arguments: {
              ID: {
                type: Scratch.ArgumentType.NUMBER,
                defaultValue: 1
              },
              X: {
                type: Scratch.ArgumentType.NUMBER,
                defaultValue: 0
              },
              Y: {
                type: Scratch.ArgumentType.NUMBER,
                defaultValue: 0
              },
              Z: {
                type: Scratch.ArgumentType.NUMBER,
                defaultValue: 0
              }
            }
          },
          {
            opcode: 'getColliderOffset',
            blockType: Scratch.BlockType.REPORTER,
            text: 'オブジェクト [ID] の当たり判定オフセット [AXIS]',
            arguments: {
              ID: {
                type: Scratch.ArgumentType.NUMBER,
                defaultValue: 1
              },
              AXIS: {
                type: Scratch.ArgumentType.STRING,
                menu: 'axes',
                defaultValue: 'y'
              }
            }
          },
          {
            opcode: 'setCollisionSize',
            blockType: Scratch.BlockType.COMMAND,
            text: 'オブジェクト [ID] の当たり判定サイズを x:[X] y:[Y] z:[Z] にする',
            arguments: {
              ID: {
                type: Scratch.ArgumentType.NUMBER,
                defaultValue: 1
              },
              X: {
                type: Scratch.ArgumentType.NUMBER,
                defaultValue: 1
              },
              Y: {
                type: Scratch.ArgumentType.NUMBER,
                defaultValue: 1
              },
              Z: {
                type: Scratch.ArgumentType.NUMBER,
                defaultValue: 1
              }
            }
          },
          {
            opcode: 'getCollisionSize',
            blockType: Scratch.BlockType.REPORTER,
            text: 'オブジェクト [ID] の当たり判定サイズ [AXIS]',
            arguments: {
              ID: {
                type: Scratch.ArgumentType.NUMBER,
                defaultValue: 1
              },
              AXIS: {
                type: Scratch.ArgumentType.STRING,
                menu: 'axes',
                defaultValue: 'x'
              }
            }
          },
          {
            opcode: 'setRoundRadius',
            blockType: Scratch.BlockType.COMMAND,
            text: 'オブジェクト [ID] の角丸半径を [RADIUS] にする (0〜0.5)',
            arguments: {
              ID: {
                type: Scratch.ArgumentType.NUMBER,
                defaultValue: 1
              },
              RADIUS: {
                type: Scratch.ArgumentType.NUMBER,
                defaultValue: 0.1
              }
            }
          },
          {
            opcode: 'getRoundRadius',
            blockType: Scratch.BlockType.REPORTER,
            text: 'オブジェクト [ID] の角丸半径',
            arguments: {
              ID: {
                type: Scratch.ArgumentType.NUMBER,
                defaultValue: 1
              }
            }
          },
          {
            opcode: 'showCollisionBox',
            blockType: Scratch.BlockType.COMMAND,
            text: 'オブジェクト [ID] の当たり判定を表示 [SHOW]',
            arguments: {
              ID: {
                type: Scratch.ArgumentType.NUMBER,
                defaultValue: 1
              },
              SHOW: {
                type: Scratch.ArgumentType.STRING,
                menu: 'enableOptions',
                defaultValue: 'on'
              }
            }
          },
          '---',
          {
            opcode: 'isColliding',
            blockType: Scratch.BlockType.BOOLEAN,
            text: 'オブジェクト [ID1] と [ID2] が衝突している',
            arguments: {
              ID1: {
                type: Scratch.ArgumentType.NUMBER,
                defaultValue: 1
              },
              ID2: {
                type: Scratch.ArgumentType.NUMBER,
                defaultValue: 2
              }
            }
          },
          {
            opcode: 'isCollidingWithAny',
            blockType: Scratch.BlockType.BOOLEAN,
            text: 'オブジェクト [ID] が何かと衝突している',
            arguments: {
              ID: {
                type: Scratch.ArgumentType.NUMBER,
                defaultValue: 1
              }
            }
          },
          {
            opcode: 'getLastCollisionPartner',
            blockType: Scratch.BlockType.REPORTER,
            text: 'オブジェクト [ID] が最後に衝突した相手のID',
            arguments: {
              ID: {
                type: Scratch.ArgumentType.NUMBER,
                defaultValue: 1
              }
            }
          },
          {
            opcode: 'clearCollisionHistory',
            blockType: Scratch.BlockType.COMMAND,
            text: '衝突リストをクリア'
          },
          '---',
          {
            opcode: 'setObjectPosition',
            blockType: Scratch.BlockType.COMMAND,
            text: 'オブジェクト [ID] の位置を x:[X] y:[Y] z:[Z] にする',
            arguments: {
              ID: {
                type: Scratch.ArgumentType.NUMBER,
                defaultValue: 1
              },
              X: {
                type: Scratch.ArgumentType.NUMBER,
                defaultValue: 0
              },
              Y: {
                type: Scratch.ArgumentType.NUMBER,
                defaultValue: 0
              },
              Z: {
                type: Scratch.ArgumentType.NUMBER,
                defaultValue: 0
              }
            }
          },
          {
            opcode: 'moveObject',
            blockType: Scratch.BlockType.COMMAND,
            text: 'オブジェクト [ID] を x:[X] y:[Y] z:[Z] だけ移動',
            arguments: {
              ID: {
                type: Scratch.ArgumentType.NUMBER,
                defaultValue: 1
              },
              X: {
                type: Scratch.ArgumentType.NUMBER,
                defaultValue: 0
              },
              Y: {
                type: Scratch.ArgumentType.NUMBER,
                defaultValue: 0
              },
              Z: {
                type: Scratch.ArgumentType.NUMBER,
                defaultValue: 0
              }
            }
          },
          {
            opcode: 'setObjectRotation',
            blockType: Scratch.BlockType.COMMAND,
            text: 'オブジェクト [ID] の向きを x:[X] y:[Y] z:[Z] 度にする',
            arguments: {
              ID: {
                type: Scratch.ArgumentType.NUMBER,
                defaultValue: 1
              },
              X: {
                type: Scratch.ArgumentType.NUMBER,
                defaultValue: 0
              },
              Y: {
                type: Scratch.ArgumentType.NUMBER,
                defaultValue: 0
              },
              Z: {
                type: Scratch.ArgumentType.NUMBER,
                defaultValue: 0
              }
            }
          },
          {
            opcode: 'rotateObject',
            blockType: Scratch.BlockType.COMMAND,
            text: 'オブジェクト [ID] を x:[X] y:[Y] z:[Z] 度回転',
            arguments: {
              ID: {
                type: Scratch.ArgumentType.NUMBER,
                defaultValue: 1
              },
              X: {
                type: Scratch.ArgumentType.NUMBER,
                defaultValue: 0
              },
              Y: {
                type: Scratch.ArgumentType.NUMBER,
                defaultValue: 0
              },
              Z: {
                type: Scratch.ArgumentType.NUMBER,
                defaultValue: 0
              }
            }
          },
          {
            opcode: 'setObjectScale',
            blockType: Scratch.BlockType.COMMAND,
            text: 'オブジェクト [ID] の大きさを x:[X] y:[Y] z:[Z] 倍にする',
            arguments: {
              ID: {
                type: Scratch.ArgumentType.NUMBER,
                defaultValue: 1
              },
              X: {
                type: Scratch.ArgumentType.NUMBER,
                defaultValue: 1
              },
              Y: {
                type: Scratch.ArgumentType.NUMBER,
                defaultValue: 1
              },
              Z: {
                type: Scratch.ArgumentType.NUMBER,
                defaultValue: 1
              }
            }
          },
          {
            opcode: 'setObjectColor',
            blockType: Scratch.BlockType.COMMAND,
            text: 'オブジェクト [ID] の色を [COLOR] にする',
            arguments: {
              ID: {
                type: Scratch.ArgumentType.NUMBER,
                defaultValue: 1
              },
              COLOR: {
                type: Scratch.ArgumentType.COLOR,
                defaultValue: '#ff0000'
              }
            }
          },
          {
            opcode: 'setObjectOpacity',
            blockType: Scratch.BlockType.COMMAND,
            text: 'オブジェクト [ID] の透明度を [OPACITY] にする',
            arguments: {
              ID: {
                type: Scratch.ArgumentType.NUMBER,
                defaultValue: 1
              },
              OPACITY: {
                type: Scratch.ArgumentType.NUMBER,
                defaultValue: 1
              }
            }
          },
          {
            opcode: 'setObjectBrightness',
            blockType: Scratch.BlockType.COMMAND,
            text: 'オブジェクト [ID] の明るさを [BRIGHTNESS] にする',
            arguments: {
              ID: {
                type: Scratch.ArgumentType.NUMBER,
                defaultValue: 1
              },
              BRIGHTNESS: {
                type: Scratch.ArgumentType.NUMBER,
                defaultValue: 0
              }
            }
          },
          {
            opcode: 'removeObject',
            blockType: Scratch.BlockType.COMMAND,
            text: 'オブジェクト [ID] を削除',
            arguments: {
              ID: {
                type: Scratch.ArgumentType.NUMBER,
                defaultValue: 1
              }
            }
          },
          '---',
          {
            opcode: 'setCameraFollowAngleXZ',
            blockType: Scratch.BlockType.COMMAND,
            text: '追尾カメラの向きオフセット x:[AX]° z:[AZ]° を設定 (上下 / 傾き)',
            arguments: {
              AX: { type: Scratch.ArgumentType.NUMBER, defaultValue: 0 },
              AZ: { type: Scratch.ArgumentType.NUMBER, defaultValue: 0 }
            }
          },
          {
            opcode: 'followObjectWithCameraXYZ',
            blockType: Scratch.BlockType.COMMAND,
            text: 'カメラでオブジェクト [ID] を 向きオフセット x:[AX]° y:[ANGLE]° z:[AZ]° 位置オフセット x:[X] y:[Y] z:[Z] で追尾 遅延 [LAG]',
            arguments: {
              ID: {
                type: Scratch.ArgumentType.NUMBER,
                defaultValue: 1
              },
              AX: {
                type: Scratch.ArgumentType.NUMBER,
                defaultValue: 0
              },
              ANGLE: {
                type: Scratch.ArgumentType.NUMBER,
                defaultValue: 0
              },
              AZ: {
                type: Scratch.ArgumentType.NUMBER,
                defaultValue: 0
              },
              X: {
                type: Scratch.ArgumentType.NUMBER,
                defaultValue: 0
              },
              Y: {
                type: Scratch.ArgumentType.NUMBER,
                defaultValue: 3
              },
              Z: {
                type: Scratch.ArgumentType.NUMBER,
                defaultValue: 5
              },
              LAG: {
                type: Scratch.ArgumentType.NUMBER,
                defaultValue: 0
              }
            }
          },
          {
            opcode: 'followObjectWithCamera',
            blockType: Scratch.BlockType.COMMAND,
            hideFromPalette: true,
            text: 'カメラでオブジェクト [ID] を 向きオフセット +x [ANGLE] 度で x:[X] y:[Y] z:[Z] のオフセットで追尾 遅延 [LAG]',
            arguments: {
              ID: { type: Scratch.ArgumentType.NUMBER, defaultValue: 1 },
              ANGLE: { type: Scratch.ArgumentType.NUMBER, defaultValue: 0 },
              X: { type: Scratch.ArgumentType.NUMBER, defaultValue: 0 },
              Y: { type: Scratch.ArgumentType.NUMBER, defaultValue: 3 },
              Z: { type: Scratch.ArgumentType.NUMBER, defaultValue: 5 },
              LAG: { type: Scratch.ArgumentType.NUMBER, defaultValue: 0 }
            }
          },
          {
            opcode: 'setCameraFollowLag',
            blockType: Scratch.BlockType.COMMAND,
            text: '追尾カメラの遅延を [LAG] にする (0=即座 / 1=最大)',
            arguments: {
              LAG: {
                type: Scratch.ArgumentType.NUMBER,
                defaultValue: 0.3
              }
            }
          },
          {
            opcode: 'stopFollowingWithCamera',
            blockType: Scratch.BlockType.COMMAND,
            text: 'カメラの追尾をオフにする'
          },
          {
            opcode: 'setCameraPosition',
            blockType: Scratch.BlockType.COMMAND,
            text: 'カメラの位置を x:[X] y:[Y] z:[Z] にする',
            arguments: {
              X: {
                type: Scratch.ArgumentType.NUMBER,
                defaultValue: 0
              },
              Y: {
                type: Scratch.ArgumentType.NUMBER,
                defaultValue: 0
              },
              Z: {
                type: Scratch.ArgumentType.NUMBER,
                defaultValue: 5
              }
            }
          },
          {
            opcode: 'moveCamera',
            blockType: Scratch.BlockType.COMMAND,
            text: 'カメラを x:[X] y:[Y] z:[Z] だけ移動',
            arguments: {
              X: {
                type: Scratch.ArgumentType.NUMBER,
                defaultValue: 0
              },
              Y: {
                type: Scratch.ArgumentType.NUMBER,
                defaultValue: 0
              },
              Z: {
                type: Scratch.ArgumentType.NUMBER,
                defaultValue: 0
              }
            }
          },
          {
            opcode: 'setCameraRotation',
            blockType: Scratch.BlockType.COMMAND,
            text: 'カメラの向きを x:[X] y:[Y] z:[Z] 度にする',
            arguments: {
              X: {
                type: Scratch.ArgumentType.NUMBER,
                defaultValue: 0
              },
              Y: {
                type: Scratch.ArgumentType.NUMBER,
                defaultValue: 0
              },
              Z: {
                type: Scratch.ArgumentType.NUMBER,
                defaultValue: 0
              }
            }
          },
          {
            opcode: 'lookAtObject',
            blockType: Scratch.BlockType.COMMAND,
            text: 'カメラでオブジェクト [ID] を見る',
            arguments: {
              ID: {
                type: Scratch.ArgumentType.NUMBER,
                defaultValue: 1
              }
            }
          },
          {
            opcode: 'lookAtPosition',
            blockType: Scratch.BlockType.COMMAND,
            text: 'カメラで位置 x:[X] y:[Y] z:[Z] を見る',
            arguments: {
              X: {
                type: Scratch.ArgumentType.NUMBER,
                defaultValue: 0
              },
              Y: {
                type: Scratch.ArgumentType.NUMBER,
                defaultValue: 0
              },
              Z: {
                type: Scratch.ArgumentType.NUMBER,
                defaultValue: 0
              }
            }
          },
          {
            opcode: 'setCameraZoom',
            blockType: Scratch.BlockType.COMMAND,
            text: 'カメラのズーム倍率を [ZOOM] 倍にする',
            arguments: {
              ZOOM: {
                type: Scratch.ArgumentType.NUMBER,
                defaultValue: 1
              }
            }
          },
          {
            opcode: 'changeCameraZoom',
            blockType: Scratch.BlockType.COMMAND,
            text: 'カメラのズーム倍率を [DELTA] 変える',
            arguments: {
              DELTA: {
                type: Scratch.ArgumentType.NUMBER,
                defaultValue: 0.1
              }
            }
          },
          {
            opcode: 'setCameraFOV',
            blockType: Scratch.BlockType.COMMAND,
            text: 'カメラの視野角(FOV)を [FOV] 度にする',
            arguments: {
              FOV: {
                type: Scratch.ArgumentType.NUMBER,
                defaultValue: 75
              }
            }
          },
          '---',
          {
            opcode: 'set3DDepth',
            blockType: Scratch.BlockType.COMMAND,
            text: '3Dの表示位置を [DEPTH] にする',
            arguments: {
              DEPTH: {
                type: Scratch.ArgumentType.STRING,
                menu: 'depthModes',
                defaultValue: 'front'
              }
            }
          },
          {
            opcode: 'setDistanceLod',
            blockType: Scratch.BlockType.COMMAND,
            text: 'オブジェクト [ID] を奥ほど軽くする 影を切る距離 [D1] ボックス化する距離 [D2] 非表示にする距離 [D3] (0=その段階を使わない)',
            arguments: {
              ID: { type: Scratch.ArgumentType.NUMBER, defaultValue: 1 },
              D1: { type: Scratch.ArgumentType.NUMBER, defaultValue: 40 },
              D2: { type: Scratch.ArgumentType.NUMBER, defaultValue: 120 },
              D3: { type: Scratch.ArgumentType.NUMBER, defaultValue: 400 }
            }
          },
          {
            opcode: 'clearDistanceLod',
            blockType: Scratch.BlockType.COMMAND,
            text: 'オブジェクト [ID] の奥ほど軽くする設定をやめる',
            arguments: { ID: { type: Scratch.ArgumentType.NUMBER, defaultValue: 1 } }
          },
          {
            opcode: 'getDistanceLodStats',
            blockType: Scratch.BlockType.REPORTER,
            text: 'オブジェクト [ID] の軽量化状況',
            arguments: { ID: { type: Scratch.ArgumentType.NUMBER, defaultValue: 1 } }
          },
          '---',
          {
            opcode: 'setSmokeHold',
            blockType: Scratch.BlockType.COMMAND,
            text: 'スモーク・バックファイヤーの消去を [MODE] にする',
            arguments: {
              MODE: { type: Scratch.ArgumentType.STRING, menu: 'smokeHoldModes', defaultValue: 'hold' }
            }
          },
          {
            opcode: 'setMotionInterpolationMode',
            blockType: Scratch.BlockType.COMMAND,
            text: '動きの補間（カメラ追従・リプレイのガタつき対策）を [MODE] にする',
            arguments: {
              MODE: { type: Scratch.ArgumentType.STRING, menu: 'motionInterpModes', defaultValue: 'weak' }
            }
          },
          {
            opcode: 'setMotionInterpolation',
            blockType: Scratch.BlockType.COMMAND,
            hideFromPalette: true,
            text: '動きの補間（カメラ追従・リプレイのガタつき対策）を [ENABLE] にする',
            arguments: {
              ENABLE: { type: Scratch.ArgumentType.STRING, menu: 'enableOptions', defaultValue: 'on' }
            }
          },
          {
            opcode: 'setRenderResolution',
            blockType: Scratch.BlockType.COMMAND,
            text: '描画解像度を [PERCENT] % にする 拡大表示 [UPSCALE]',
            arguments: {
              PERCENT: { type: Scratch.ArgumentType.NUMBER, defaultValue: 100 },
              UPSCALE: { type: Scratch.ArgumentType.STRING, menu: 'renderUpscaleModes', defaultValue: 'smooth' }
            }
          },
          {
            opcode: 'getRenderResolution',
            blockType: Scratch.BlockType.REPORTER,
            text: '描画解像度 (%)',
            arguments: {}
          },
          '---',
          {
            opcode: 'setSkyColor',
            blockType: Scratch.BlockType.COMMAND,
            text: '空の色を [COLOR] グラデーション強さ [STRENGTH] 範囲 [SIZE] にする',
            arguments: {
              COLOR: {
                type: Scratch.ArgumentType.COLOR,
                defaultValue: '#87CEEB'
              },
              STRENGTH: {
                type: Scratch.ArgumentType.NUMBER,
                defaultValue: 1.0
              },
              SIZE: {
                type: Scratch.ArgumentType.NUMBER,
                defaultValue: 1.0
              }
            }
          },
          {
            opcode: 'setSkyEnabled',
            blockType: Scratch.BlockType.COMMAND,
            text: '空の表示を [STATE] にする',
            arguments: {
              STATE: {
                type: Scratch.ArgumentType.STRING,
                menu: 'enableOptions',
                defaultValue: 'on'
              }
            }
          },
          {
            opcode: 'setBgRemoval',
            blockType: Scratch.BlockType.COMMAND,
            hideFromPalette: true,
            text: '背景除去を [STATE] にする',
            arguments: {
              STATE: {
                type: Scratch.ArgumentType.STRING,
                menu: 'enableOptions',
                defaultValue: 'on'
              }
            }
          },
          {
            opcode: 'addBgRemovalColor',
            blockType: Scratch.BlockType.COMMAND,
            hideFromPalette: true,
            text: '背景除去色を追加 色: [COLOR] 許容値: [TOL] フェード: [FEATHER]',
            arguments: {
              COLOR: {
                type: Scratch.ArgumentType.COLOR,
                defaultValue: '#ffffff'
              },
              TOL: {
                type: Scratch.ArgumentType.NUMBER,
                defaultValue: 30
              },
              FEATHER: {
                type: Scratch.ArgumentType.NUMBER,
                defaultValue: 15
              }
            }
          },
          {
            opcode: 'clearBgRemovalColors',
            blockType: Scratch.BlockType.COMMAND,
            hideFromPalette: true,
            text: '背景除去色をすべてクリア'
          },
          {
            opcode: 'set3DOpacity',
            blockType: Scratch.BlockType.COMMAND,
            text: '3Dの透明度を [OPACITY] にする',
            arguments: {
              OPACITY: {
                type: Scratch.ArgumentType.NUMBER,
                defaultValue: 0.9
              }
            }
          },
          {
            opcode: 'setBlendMode',
            blockType: Scratch.BlockType.COMMAND,
            text: '3Dの合成モードを [MODE] にする',
            arguments: {
              MODE: {
                type: Scratch.ArgumentType.STRING,
                menu: 'blendModes',
                defaultValue: 'normal'
              }
            }
          },
          {
            opcode: 'enable3DRendering',
            blockType: Scratch.BlockType.COMMAND,
            text: '3D描画を [ENABLE] にする',
            arguments: {
              ENABLE: {
                type: Scratch.ArgumentType.STRING,
                menu: 'enableOptions',
                defaultValue: 'on'
              }
            }
          },
          {
            opcode: 'enableLuminanceMask',
            blockType: Scratch.BlockType.COMMAND,
            hideFromPalette: true,
            text: '白(輝度)マスクで3Dを表示 [ENABLE]',
            arguments: {
              ENABLE: { type: Scratch.ArgumentType.STRING, menu: 'enableOptions', defaultValue: 'off' }
            }
          },
          {
            opcode: 'setLuminanceMaskThreshold',
            blockType: Scratch.BlockType.COMMAND,
            hideFromPalette: true,
            text: '白判定のしきい値(0~1)を [THRESHOLD] にする',
            arguments: {
              THRESHOLD: { type: Scratch.ArgumentType.NUMBER, defaultValue: 0.8 }
            }
          },
          {
            opcode: 'setLuminanceMaskFeather',
            blockType: Scratch.BlockType.COMMAND,
            hideFromPalette: true,
            text: '境界のやわらかさ(0~1)を [FEATHER] にする',
            arguments: {
              FEATHER: { type: Scratch.ArgumentType.NUMBER, defaultValue: 0.1 }
            }
          },
          {
            opcode: 'setLuminanceMaskUpdateInterval',
            blockType: Scratch.BlockType.COMMAND,
            hideFromPalette: true,
            text: '白判定の更新間隔(ms)を [INTERVAL] にする',
            arguments: {
              INTERVAL: { type: Scratch.ArgumentType.NUMBER, defaultValue: 50 }
            }
          },
          {
            opcode: 'debugMask',
            blockType: Scratch.BlockType.COMMAND,
            hideFromPalette: true,
            text: 'マスクデバッグ表示 [ENABLE]',
            arguments: {
              ENABLE: { type: Scratch.ArgumentType.STRING, menu: 'enableOptions', defaultValue: 'off' }
            }
          },
          {
            opcode: 'checkWhitePixels',
            blockType: Scratch.BlockType.REPORTER,
            hideFromPalette: true,
            text: '白ピクセルの割合(%) しきい値:[THRESHOLD]',
            arguments: {
              THRESHOLD: { type: Scratch.ArgumentType.NUMBER, defaultValue: 0.7 }
            }
          },
          {
            opcode: 'debugSourceCanvas',
            blockType: Scratch.BlockType.COMMAND,
            hideFromPalette: true,
            text: '入力元キャンバスの情報をデバッグ表示'
          },
          '---',
          {
            opcode: 'addLight',
            blockType: Scratch.BlockType.COMMAND,
            text: '[TYPE] ライトを追加 色 [COLOR] 強度 [INTENSITY]',
            arguments: {
              TYPE: {
                type: Scratch.ArgumentType.STRING,
                menu: 'lightTypes',
                defaultValue: 'directional'
              },
              COLOR: {
                type: Scratch.ArgumentType.COLOR,
                defaultValue: '#ffffff'
              },
              INTENSITY: {
                type: Scratch.ArgumentType.NUMBER,
                defaultValue: 1
              }
            }
          },
          {
            opcode: 'setLightPosition',
            blockType: Scratch.BlockType.COMMAND,
            text: 'ライト [ID] の位置を x:[X] y:[Y] z:[Z] にする',
            arguments: {
              ID: {
                type: Scratch.ArgumentType.NUMBER,
                defaultValue: 3
              },
              X: {
                type: Scratch.ArgumentType.NUMBER,
                defaultValue: 1
              },
              Y: {
                type: Scratch.ArgumentType.NUMBER,
                defaultValue: 1
              },
              Z: {
                type: Scratch.ArgumentType.NUMBER,
                defaultValue: 1
              }
            }
          },
          {
            opcode: 'setupCSM',
            blockType: Scratch.BlockType.COMMAND,
            text: 'CSM影を設定する カスケード数:[CASCADES] 最大距離:[DISTANCE] 解像度:[MAPSIZE]',
            arguments: {
              CASCADES: {
                type: Scratch.ArgumentType.NUMBER,
                defaultValue: 3
              },
              DISTANCE: {
                type: Scratch.ArgumentType.NUMBER,
                defaultValue: 100
              },
              MAPSIZE: {
                type: Scratch.ArgumentType.NUMBER,
                defaultValue: 1024
              }
            }
          },
          {
            opcode: 'enableCSM',
            blockType: Scratch.BlockType.COMMAND,
            text: 'CSM影を [ENABLE] にする',
            arguments: {
              ENABLE: {
                type: Scratch.ArgumentType.STRING,
                menu: 'enableOptions',
                defaultValue: 'on'
              }
            }
          },
          '---',
          {
            opcode: 'removeModelAsset',
            blockType: Scratch.BlockType.COMMAND,
            text: 'アセット [ASSET_ID] を削除',
            arguments: {
              // 変更: menu: 'modelAssets'を削除し、typeをNUMBERに変更
              ASSET_ID: {
                type: Scratch.ArgumentType.NUMBER,
                defaultValue: 1
              }
            }
          },
          {
            opcode: 'listModelAssets',
            blockType: Scratch.BlockType.REPORTER,
            text: 'モデルアセット一覧'
          },
          {
            opcode: 'getModelAssetName',
            blockType: Scratch.BlockType.REPORTER,
            text: 'アセット [ASSET_ID] の名前',
            arguments: {
              // 変更: menu: 'modelAssets'を削除し、typeをNUMBERに変更
              ASSET_ID: {
                type: Scratch.ArgumentType.NUMBER,
                defaultValue: 1
              }
            }
          },
          {
            opcode: 'exportProjectData',
            blockType: Scratch.BlockType.REPORTER,
            hideFromPalette: true,
            text: 'プロジェクトデータを書き出し'
          },
          {
            opcode: 'importProjectData',
            blockType: Scratch.BlockType.COMMAND,
            hideFromPalette: true,
            text: 'プロジェクトデータを読み込み [DATA]',
            arguments: {
              DATA: {
                type: Scratch.ArgumentType.STRING,
                defaultValue: ''
              }
            }
          },
          '---',
          {
            opcode: 'getRendererBackend',
            blockType: Scratch.BlockType.REPORTER,
            text: '描画バックエンド'
          },
          {
            opcode: 'getObjectCount',
            blockType: Scratch.BlockType.REPORTER,
            text: 'オブジェクト数'
          },
          {
            opcode: 'getLastObjectId',
            blockType: Scratch.BlockType.REPORTER,
            text: '最後に作成したオブジェクトのID'
          },
          {
            opcode: 'getObjectRotation',
            blockType: Scratch.BlockType.REPORTER,
            text: 'オブジェクト [ID] の向き [AXIS] (度)',
            arguments: {
              ID:   { type: Scratch.ArgumentType.NUMBER, defaultValue: 1 },
              AXIS: { type: Scratch.ArgumentType.STRING, menu: 'axes', defaultValue: 'y' }
            }
          },
          {
            opcode: 'getObjectRotationY',
            blockType: Scratch.BlockType.REPORTER,
            text: 'オブジェクト [ID] のY向き (度)',
            arguments: {
              ID: { type: Scratch.ArgumentType.NUMBER, defaultValue: 1 }
            }
          },
          {
            opcode: 'getObjectPosition',
            blockType: Scratch.BlockType.REPORTER,
            text: 'オブジェクト [ID] の [AXIS] 座標',
            arguments: {
              ID: {
                type: Scratch.ArgumentType.NUMBER,
                defaultValue: 1
              },
              AXIS: {
                type: Scratch.ArgumentType.STRING,
                menu: 'axes',
                defaultValue: 'x'
              }
            }
          },
          {
            opcode: 'getObjectVelocity',
            blockType: Scratch.BlockType.REPORTER,
            text: 'オブジェクト [ID] の [AXIS] 速度',
            arguments: {
              ID: {
                type: Scratch.ArgumentType.NUMBER,
                defaultValue: 1
              },
              AXIS: {
                type: Scratch.ArgumentType.STRING,
                menu: 'axes',
                defaultValue: 'x'
              }
            }
          },
          {
            opcode: 'getCameraPosition',
            blockType: Scratch.BlockType.REPORTER,
            text: 'カメラの [AXIS] 座標',
            arguments: {
              AXIS: {
                type: Scratch.ArgumentType.STRING,
                menu: 'axes',
                defaultValue: 'x'
              }
            }
          },
          {
            opcode: 'getCameraZoom',
            blockType: Scratch.BlockType.REPORTER,
            text: 'カメラのズーム倍率'
          },
          {
            opcode: 'getCameraFOV',
            blockType: Scratch.BlockType.REPORTER,
            text: 'カメラの視野角(FOV)'
          },
          '---',
          {
            opcode: 'setupCar',
            blockType: Scratch.BlockType.COMMAND,
            text: 'オブジェクト [ID] を車として設定 ギア [GEARS] 段 [GEARMODE] 回転速度 [STEER_SPEED] 速度倍率 [SPEED_SCALE] RPMリミット [RPM_LIMIT]',
            arguments: {
              ID: {
                type: Scratch.ArgumentType.NUMBER,
                defaultValue: 1
              },
              GEARS: {
                type: Scratch.ArgumentType.NUMBER,
                defaultValue: 6
              },
              GEARMODE: {
                type: Scratch.ArgumentType.STRING,
                menu: 'gearModes',
                defaultValue: 'auto'
              },
              STEER_SPEED: {
                type: Scratch.ArgumentType.NUMBER,
                defaultValue: 3
              },
              SPEED_SCALE: {
                type: Scratch.ArgumentType.NUMBER,
                defaultValue: 1
              },
              RPM_LIMIT: {
                type: Scratch.ArgumentType.NUMBER,
                defaultValue: 1000
              }
            }
          },
          {
            opcode: 'removeCar',
            blockType: Scratch.BlockType.COMMAND,
            text: 'オブジェクト [ID] の車設定を解除',
            arguments: {
              ID: {
                type: Scratch.ArgumentType.NUMBER,
                defaultValue: 1
              }
            }
          },
          {
            opcode: 'setCarInput',
            blockType: Scratch.BlockType.COMMAND,
            text: 'オブジェクト [ID] を [ACTION] 強さ [VALUE]',
            arguments: {
              ID: {
                type: Scratch.ArgumentType.NUMBER,
                defaultValue: 1
              },
              ACTION: {
                type: Scratch.ArgumentType.STRING,
                menu: 'carInputActions',
                defaultValue: 'accel'
              },
              VALUE: {
                type: Scratch.ArgumentType.NUMBER,
                defaultValue: 1
              }
            }
          },
          {
            opcode: 'clearCarInput',
            blockType: Scratch.BlockType.COMMAND,
            text: 'オブジェクト [ID] の入力をリセット',
            arguments: {
              ID: {
                type: Scratch.ArgumentType.NUMBER,
                defaultValue: 1
              }
            }
          },
          {
            opcode: 'getCarSpeed',
            blockType: Scratch.BlockType.REPORTER,
            text: 'オブジェクト [ID] の速度',
            arguments: {
              ID: {
                type: Scratch.ArgumentType.NUMBER,
                defaultValue: 1
              }
            }
          },
          {
            opcode: 'getCarRPM',
            blockType: Scratch.BlockType.REPORTER,
            text: 'オブジェクト [ID] の現在RPM',
            arguments: {
              ID: {
                type: Scratch.ArgumentType.NUMBER,
                defaultValue: 1
              }
            }
          },
          {
            opcode: 'getCarGear',
            blockType: Scratch.BlockType.REPORTER,
            text: 'オブジェクト [ID] の現在ギア',
            arguments: {
              ID: {
                type: Scratch.ArgumentType.NUMBER,
                defaultValue: 1
              }
            }
          },
          '---',
          {
            opcode: 'setSmokeStyle',
            blockType: Scratch.BlockType.COMMAND,
            text: 'オブジェクト [ID] のスモーク設定 色 [COLOR] 大きさ [SIZE] 寿命 [LIFE] 秒 上昇 [RISE] 濃さ [OPACITY]',
            arguments: {
              ID:      { type: Scratch.ArgumentType.NUMBER, defaultValue: 1 },
              COLOR:   { type: Scratch.ArgumentType.COLOR,  defaultValue: '#e6e6e6' },
              SIZE:    { type: Scratch.ArgumentType.NUMBER, defaultValue: 2 },
              LIFE:    { type: Scratch.ArgumentType.NUMBER, defaultValue: 1.5 },
              RISE:    { type: Scratch.ArgumentType.NUMBER, defaultValue: 0.6 },
              OPACITY: { type: Scratch.ArgumentType.NUMBER, defaultValue: 0.5 }
            }
          },
          {
            opcode: 'emitSmoke',
            blockType: Scratch.BlockType.COMMAND,
            text: 'オブジェクト [ID] の [WHEEL] からスモークを出す 強さ [AMOUNT]',
            arguments: {
              ID:     { type: Scratch.ArgumentType.NUMBER, defaultValue: 1 },
              WHEEL:  { type: Scratch.ArgumentType.STRING, menu: 'smokeWheels', defaultValue: 'both' },
              AMOUNT: { type: Scratch.ArgumentType.NUMBER, defaultValue: 1 }
            }
          },
          {
            opcode: 'fireBackfire',
            blockType: Scratch.BlockType.COMMAND,
            text: 'バックファイヤー オブジェクト [ID] 位置 X [X] Y [Y] Z [Z] 方向 水平 [YAW]° 上下 [PITCH]° 大きさ [SIZE]',
            arguments: {
              ID:    { type: Scratch.ArgumentType.NUMBER, defaultValue: 1 },
              X:     { type: Scratch.ArgumentType.NUMBER, defaultValue: 0 },
              Y:     { type: Scratch.ArgumentType.NUMBER, defaultValue: 0 },
              Z:     { type: Scratch.ArgumentType.NUMBER, defaultValue: -2 },
              YAW:   { type: Scratch.ArgumentType.NUMBER, defaultValue: 0 },
              PITCH: { type: Scratch.ArgumentType.NUMBER, defaultValue: 0 },
              SIZE:  { type: Scratch.ArgumentType.NUMBER, defaultValue: 1 }
            }
          },
          {
            opcode: 'setLowSpeedTurnBoost',
            blockType: Scratch.BlockType.COMMAND,
            text: 'オブジェクト [ID] の低速旋回倍率を [BOOST] にする',
            arguments: {
              ID: {
                type: Scratch.ArgumentType.NUMBER,
                defaultValue: 1
              },
              BOOST: {
                type: Scratch.ArgumentType.NUMBER,
                defaultValue: 3
              }
            }
          },
          {
            opcode: 'setBrakePower',
            blockType: Scratch.BlockType.COMMAND,
            text: 'オブジェクト [ID] のブレーキ力を [POWER] にする',
            arguments: {
              ID: {
                type: Scratch.ArgumentType.NUMBER,
                defaultValue: 1
              },
              POWER: {
                type: Scratch.ArgumentType.NUMBER,
                defaultValue: 15
              }
            }
          },
          '---',
          {
            opcode: 'getChildMeshNames',
            blockType: Scratch.BlockType.REPORTER,
            text: 'オブジェクト [ID] の子メッシュ名一覧',
            arguments: {
              ID: { type: Scratch.ArgumentType.NUMBER, defaultValue: 1 }
            }
          },
          {
            opcode: 'showMeshWireframe',
            blockType: Scratch.BlockType.COMMAND,
            text: 'オブジェクト [ID] のメッシュ [MESH_NAME] をワイヤーフレームで表示 [ENABLE]',
            arguments: {
              ID:        { type: Scratch.ArgumentType.NUMBER, defaultValue: 1 },
              MESH_NAME: { type: Scratch.ArgumentType.STRING, defaultValue: 'Object_5' },
              ENABLE:    { type: Scratch.ArgumentType.STRING, menu: 'enableOptions', defaultValue: 'on' }
            }
          },
          {
            opcode: 'assignWheelMesh',
            blockType: Scratch.BlockType.COMMAND,
            text: 'オブジェクト [ID] のメッシュ [MESH_NAME] をタイヤ [WHEEL_POS] に割り当て',
            arguments: {
              ID:        { type: Scratch.ArgumentType.NUMBER, defaultValue: 1 },
              MESH_NAME: { type: Scratch.ArgumentType.STRING, defaultValue: 'Wheel_FL' },
              WHEEL_POS: { type: Scratch.ArgumentType.STRING, menu: 'wheelPositions', defaultValue: 'FL' }
            }
          },
          {
            opcode: 'setWheelRotationAxis',
            blockType: Scratch.BlockType.COMMAND,
            text: 'オブジェクト [ID] のタイヤ回転軸を [AXIS] にする',
            arguments: {
              ID:   { type: Scratch.ArgumentType.NUMBER, defaultValue: 1 },
              AXIS: { type: Scratch.ArgumentType.STRING, menu: 'wheelAxes', defaultValue: 'x' }
            }
          },
          {
            opcode: 'setWheelRotationScale',
            blockType: Scratch.BlockType.COMMAND,
            text: 'オブジェクト [ID] のタイヤ回転係数を [SCALE] にする',
            arguments: {
              ID:    { type: Scratch.ArgumentType.NUMBER, defaultValue: 1 },
              SCALE: { type: Scratch.ArgumentType.NUMBER, defaultValue: 1 }
            }
          },
          {
            opcode: 'setSteeringMeshAngle',
            blockType: Scratch.BlockType.COMMAND,
            text: 'オブジェクト [ID] の前輪ステアリング最大角を [DEGREES] 度にする',
            arguments: {
              ID:      { type: Scratch.ArgumentType.NUMBER, defaultValue: 1 },
              DEGREES: { type: Scratch.ArgumentType.NUMBER, defaultValue: 30 }
            }
          },
          {
            opcode: 'setHandle',
            blockType: Scratch.BlockType.COMMAND,
            text: 'オブジェクト [ID] のハンドル [MESH_NAME] を設定する　回転軸：X [AX] Y [AY] Z [AZ]　最大角：[DEG] 度',
            arguments: {
              ID:        { type: Scratch.ArgumentType.NUMBER, defaultValue: 1 },
              MESH_NAME: { type: Scratch.ArgumentType.STRING, defaultValue: 'Handle' },
              AX:        { type: Scratch.ArgumentType.NUMBER, defaultValue: 0 },
              AY:        { type: Scratch.ArgumentType.NUMBER, defaultValue: 1 },
              AZ:        { type: Scratch.ArgumentType.NUMBER, defaultValue: 0 },
              DEG:       { type: Scratch.ArgumentType.NUMBER, defaultValue: 40 }
            }
          },
          {
            opcode: 'clearHandles',
            blockType: Scratch.BlockType.COMMAND,
            text: 'オブジェクト [ID] のハンドル設定をすべて解除する',
            arguments: {
              ID: { type: Scratch.ArgumentType.NUMBER, defaultValue: 1 }
            }
          },
          {
            opcode: 'setLateralFriction',
            blockType: Scratch.BlockType.COMMAND,
            text: 'オブジェクト [ID] の横摩擦を [FRICTION] にする (0=氷 / 1=グリップ)',
            arguments: {
              ID:      { type: Scratch.ArgumentType.NUMBER, defaultValue: 1 },
              FRICTION: { type: Scratch.ArgumentType.NUMBER, defaultValue: 1 }
            }
          },
          {
            opcode: 'setSteerAxis',
            blockType: Scratch.BlockType.COMMAND,
            text: 'オブジェクト [ID] の前輪の操舵軸を [AXIS] にする',
            arguments: {
              ID:   { type: Scratch.ArgumentType.NUMBER, defaultValue: 1 },
              AXIS: { type: Scratch.ArgumentType.STRING, menu: 'wheelAxes', defaultValue: 'y' }
            }
          },
          {
            opcode: 'setSteerInvert',
            blockType: Scratch.BlockType.COMMAND,
            text: 'オブジェクト [ID] の前輪の操舵方向を反転 [ENABLE]',
            arguments: {
              ID:     { type: Scratch.ArgumentType.NUMBER, defaultValue: 1 },
              ENABLE: { type: Scratch.ArgumentType.STRING, menu: 'enableOptions', defaultValue: 'on' }
            }
          },
          {
            opcode: 'setWheelRadius',
            blockType: Scratch.BlockType.COMMAND,
            text: 'オブジェクト [ID] のタイヤ [WHEEL_POS] の半径を [RADIUS] にする (0=自動)',
            arguments: {
              ID:        { type: Scratch.ArgumentType.NUMBER, defaultValue: 1 },
              WHEEL_POS: { type: Scratch.ArgumentType.STRING, menu: 'wheelPositions', defaultValue: 'FL' },
              RADIUS:    { type: Scratch.ArgumentType.NUMBER, defaultValue: 0.35 }
            }
          },
          {
            opcode: 'getWheelRadius',
            blockType: Scratch.BlockType.REPORTER,
            text: 'オブジェクト [ID] のタイヤ [WHEEL_POS] の半径',
            arguments: {
              ID:        { type: Scratch.ArgumentType.NUMBER, defaultValue: 1 },
              WHEEL_POS: { type: Scratch.ArgumentType.STRING, menu: 'wheelPositions', defaultValue: 'FL' }
            }
          },
          {
            opcode: 'getWheelRotation',
            blockType: Scratch.BlockType.REPORTER,
            text: 'オブジェクト [ID] の[END]タイヤの回転度(度)',
            arguments: {
              ID:  { type: Scratch.ArgumentType.NUMBER, defaultValue: 1 },
              END: { type: Scratch.ArgumentType.STRING, menu: 'wheelEnds', defaultValue: 'front' }
            }
          },
          {
            opcode: 'getFrontWheelSteer',
            blockType: Scratch.BlockType.REPORTER,
            text: 'オブジェクト [ID] の前輪の角度(度)',
            arguments: {
              ID: { type: Scratch.ArgumentType.NUMBER, defaultValue: 1 }
            }
          },
          {
            opcode: 'setWheelRotation',
            blockType: Scratch.BlockType.COMMAND,
            text: 'オブジェクト [ID] の[END]タイヤの回転度を [DEG] 度にする',
            arguments: {
              ID:  { type: Scratch.ArgumentType.NUMBER, defaultValue: 1 },
              END: { type: Scratch.ArgumentType.STRING, menu: 'wheelEnds', defaultValue: 'front' },
              DEG: { type: Scratch.ArgumentType.NUMBER, defaultValue: 0 }
            }
          },
          {
            opcode: 'setFrontWheelSteer',
            blockType: Scratch.BlockType.COMMAND,
            text: 'オブジェクト [ID] の前輪の角度を [DEG] 度にする (リプレイモード中に反映)',
            arguments: {
              ID:  { type: Scratch.ArgumentType.NUMBER, defaultValue: 1 },
              DEG: { type: Scratch.ArgumentType.NUMBER, defaultValue: 0 }
            }
          },
          {
            opcode: 'setWheelReplayMode',
            blockType: Scratch.BlockType.COMMAND,
            text: 'オブジェクト [ID] のタイヤリプレイモードを [ENABLE] にする (自動の回転・操舵を止める)',
            arguments: {
              ID:     { type: Scratch.ArgumentType.NUMBER, defaultValue: 1 },
              ENABLE: { type: Scratch.ArgumentType.STRING, menu: 'enableOptions', defaultValue: 'on' }
            }
          },
          {
            opcode: 'setDriftPhysics',
            blockType: Scratch.BlockType.COMMAND,
            text: 'オブジェクト [ID] のリアルドリフト物理を [ENABLE] にする',
            arguments: {
              ID:     { type: Scratch.ArgumentType.NUMBER, defaultValue: 1 },
              ENABLE: { type: Scratch.ArgumentType.STRING, menu: 'enableOptions', defaultValue: 'on' }
            }
          },
          {
            opcode: 'setDrivetrain',
            blockType: Scratch.BlockType.COMMAND,
            text: 'オブジェクト [ID] の駆動方式を [DRIVE] にする',
            arguments: {
              ID:    { type: Scratch.ArgumentType.NUMBER, defaultValue: 1 },
              DRIVE: { type: Scratch.ArgumentType.STRING, menu: 'drivetrains', defaultValue: 'FR' }
            }
          },
          {
            opcode: 'setAwdSplit',
            blockType: Scratch.BlockType.COMMAND,
            text: 'オブジェクト [ID] の4WD前輪トルク配分を [PERCENT] %にする',
            arguments: {
              ID:      { type: Scratch.ArgumentType.NUMBER, defaultValue: 1 },
              PERCENT: { type: Scratch.ArgumentType.NUMBER, defaultValue: 40 }
            }
          },
          {
            opcode: 'setAxleGrip',
            blockType: Scratch.BlockType.COMMAND,
            text: 'オブジェクト [ID] のタイヤグリップ 前輪 [FRONT] 後輪 [REAR] (1=標準)',
            arguments: {
              ID:    { type: Scratch.ArgumentType.NUMBER, defaultValue: 1 },
              FRONT: { type: Scratch.ArgumentType.NUMBER, defaultValue: 1 },
              REAR:  { type: Scratch.ArgumentType.NUMBER, defaultValue: 1 }
            }
          },
          {
            opcode: 'setCounterSteerAssist',
            blockType: Scratch.BlockType.COMMAND,
            text: 'オブジェクト [ID] のカウンターステア補助を [STRENGTH] にする (0=手動のみ / 1=全自動)',
            arguments: {
              ID:       { type: Scratch.ArgumentType.NUMBER, defaultValue: 1 },
              STRENGTH: { type: Scratch.ArgumentType.NUMBER, defaultValue: 0.3 }
            }
          },
          {
            opcode: 'setCounterSteerPriority',
            blockType: Scratch.BlockType.COMMAND,
            text: 'オブジェクト [ID] のカウンターステア優先度を [VALUE] にする (0=手動と加算 / 1=ドリフト中は内側への手動舵を抑えてカウンター優先)',
            arguments: {
              ID:    { type: Scratch.ArgumentType.NUMBER, defaultValue: 1 },
              VALUE: { type: Scratch.ArgumentType.NUMBER, defaultValue: 0.5 }
            }
          },
          {
            opcode: 'setYawDamping',
            blockType: Scratch.BlockType.COMMAND,
            text: 'オブジェクト [ID] の慣性減衰を [VALUE] にする (小=よく回る / 大=安定)',
            arguments: {
              ID:    { type: Scratch.ArgumentType.NUMBER, defaultValue: 1 },
              VALUE: { type: Scratch.ArgumentType.NUMBER, defaultValue: 2.5 }
            }
          },
          {
            opcode: 'setSteerLimit',
            blockType: Scratch.BlockType.COMMAND,
            text: 'オブジェクト [ID] の高速時ハンドル制限を [VALUE] にする (0=制限なし / 1=標準 / 2=強い＝直進しやすい)',
            arguments: {
              ID:    { type: Scratch.ArgumentType.NUMBER, defaultValue: 1 },
              VALUE: { type: Scratch.ArgumentType.NUMBER, defaultValue: 1 }
            }
          },
          {
            opcode: 'setBodyTilt',
            blockType: Scratch.BlockType.COMMAND,
            text: 'オブジェクト [ID] のボディ傾き ロール [ROLL]°/G ピッチ [PITCH]°/G 追従 [RESPONSE] (0=傾けない)',
            arguments: {
              ID:       { type: Scratch.ArgumentType.NUMBER, defaultValue: 1 },
              ROLL:     { type: Scratch.ArgumentType.NUMBER, defaultValue: 3.5 },
              PITCH:    { type: Scratch.ArgumentType.NUMBER, defaultValue: 2 },
              RESPONSE: { type: Scratch.ArgumentType.NUMBER, defaultValue: 1 }
            }
          },
          {
            opcode: 'setSuspensionTravel',
            blockType: Scratch.BlockType.COMMAND,
            text: 'オブジェクト [ID] のサスペンション 最大の伸び [DROOP] % 最大の縮み [BUMP] % (タイヤ半径比 / 0=ボディに固定)',
            arguments: {
              ID:    { type: Scratch.ArgumentType.NUMBER, defaultValue: 1 },
              DROOP: { type: Scratch.ArgumentType.NUMBER, defaultValue: 50 },
              BUMP:  { type: Scratch.ArgumentType.NUMBER, defaultValue: 30 }
            }
          },
          {
            opcode: 'setWheelGround',
            blockType: Scratch.BlockType.COMMAND,
            text: 'オブジェクト [ID] のホイール接地判定を [ENABLE] にする (実際のタイヤ位置・半径で地面を判定)',
            arguments: {
              ID:     { type: Scratch.ArgumentType.NUMBER, defaultValue: 1 },
              ENABLE: { type: Scratch.ArgumentType.STRING, menu: 'enableOptions', defaultValue: 'on' }
            }
          },
          {
            opcode: 'setWheelCollision',
            blockType: Scratch.BlockType.COMMAND,
            text: 'オブジェクト [ID] のホイール衝突判定を [ENABLE] にする (縁石・壁・障害物にタイヤが当たる)',
            arguments: {
              ID:     { type: Scratch.ArgumentType.NUMBER, defaultValue: 1 },
              ENABLE: { type: Scratch.ArgumentType.STRING, menu: 'enableOptions', defaultValue: 'on' }
            }
          },
          {
            opcode: 'setDriftGrip',
            blockType: Scratch.BlockType.COMMAND,
            hideFromPalette: true,
            text: 'オブジェクト [ID] のタイヤグリップを [GRIP] にする (1=標準)',
            arguments: {
              ID:    { type: Scratch.ArgumentType.NUMBER, defaultValue: 1 },
              GRIP:  { type: Scratch.ArgumentType.NUMBER, defaultValue: 1.0 }
            }
          },
          {
            opcode: 'setHandbrake',
            blockType: Scratch.BlockType.COMMAND,
            text: 'オブジェクト [ID] のサイドブレーキを [ENABLE] にする',
            arguments: {
              ID:     { type: Scratch.ArgumentType.NUMBER, defaultValue: 1 },
              ENABLE: { type: Scratch.ArgumentType.STRING, menu: 'enableOptions', defaultValue: 'off' }
            }
          },
          {
            opcode: 'setWheelbase',
            blockType: Scratch.BlockType.COMMAND,
            text: 'オブジェクト [ID] のホイールベースを [LENGTH] にする (0=自動)',
            arguments: {
              ID:     { type: Scratch.ArgumentType.NUMBER, defaultValue: 1 },
              LENGTH: { type: Scratch.ArgumentType.NUMBER, defaultValue: 0 }
            }
          },
          {
            opcode: 'getSlipAngle',
            blockType: Scratch.BlockType.REPORTER,
            text: 'オブジェクト [ID] の横滑り角(度) (+=右へ滑っている)',
            arguments: {
              ID: { type: Scratch.ArgumentType.NUMBER, defaultValue: 1 }
            }
          },
          '---',
          {
            opcode: 'setGearShiftPoint',
            blockType: Scratch.BlockType.COMMAND,
            text: '[GEAR] 速を [PERCENT] %で [DIRECTION]',
            arguments: {
              GEAR: {
                type: Scratch.ArgumentType.NUMBER,
                defaultValue: 1
              },
              PERCENT: {
                type: Scratch.ArgumentType.NUMBER,
                defaultValue: 90
              },
              DIRECTION: {
                type: Scratch.ArgumentType.STRING,
                menu: 'shiftDirections',
                defaultValue: 'up'
              }
            }
          },
          {
            opcode: 'shiftGear',
            blockType: Scratch.BlockType.COMMAND,
            text: 'オブジェクト [ID] のギアを [DIRECTION]',
            arguments: {
              ID: {
                type: Scratch.ArgumentType.NUMBER,
                defaultValue: 1
              },
              DIRECTION: {
                type: Scratch.ArgumentType.STRING,
                menu: 'shiftDirections',
                defaultValue: 'up'
              }
            }
          },
          {
            opcode: 'setCarGear',
            blockType: Scratch.BlockType.COMMAND,
            text: 'オブジェクト [ID] のギアを [GEAR] にする (0=N)',
            arguments: {
              ID: {
                type: Scratch.ArgumentType.NUMBER,
                defaultValue: 1
              },
              GEAR: {
                type: Scratch.ArgumentType.NUMBER,
                defaultValue: 0
              }
            }
          },
          '---',
          {
            opcode: 'clearScene',
            blockType: Scratch.BlockType.COMMAND,
            text: 'すべての3Dオブジェクトを削除'
          },
          {
            opcode: 'pause3D',
            blockType: Scratch.BlockType.COMMAND,
            hideFromPalette: true,
            text: '3D描画を一時停止'
          },
          {
            opcode: 'resume3D',
            blockType: Scratch.BlockType.COMMAND,
            hideFromPalette: true,
            text: '3D描画を再開'
          }
        ],
        menus: {
          depthModes: {
            acceptReporters: false,
            items: [
              { text: '最前面', value: 'front' },
              { text: '最背面', value: 'back' },
              { text: 'スプライトの後ろ', value: 'behind' }
            ]
          },
          blendModes: {
            acceptReporters: false,
            items: [
              { text: '通常', value: 'normal' },
              { text: '乗算', value: 'multiply' },
              { text: 'スクリーン', value: 'screen' },
              { text: 'オーバーレイ', value: 'overlay' },
              { text: 'ソフトライト', value: 'soft-light' },
              { text: 'ハードライト', value: 'hard-light' },
              { text: '差', value: 'difference' },
              { text: '除外', value: 'exclusion' }
            ]
          },
          enableOptions: {
            acceptReporters: false,
            items: [
              { text: 'オン', value: 'on' },
              { text: 'オフ', value: 'off' }
            ]
          },
          wheelEnds: {
            acceptReporters: false,
            items: [
              { text: '前', value: 'front' },
              { text: '後', value: 'rear' }
            ]
          },
          drivetrains: {
            acceptReporters: false,
            items: [
              { text: 'FR（後輪駆動）', value: 'FR' },
              { text: 'FF（前輪駆動）', value: 'FF' },
              { text: '4WD（四輪駆動）', value: '4WD' }
            ]
          },
          lightTypes: {
            acceptReporters: false,
            items: [
              { text: '平行光源', value: 'directional' },
              { text: '点光源', value: 'point' },
              { text: '環境光', value: 'ambient' }
            ]
          },
          axes: {
            acceptReporters: false,
            items: [
              { text: 'x', value: 'x' },
              { text: 'y', value: 'y' },
              { text: 'z', value: 'z' }
            ]
          },
          colorOptions: {
            acceptReporters: true,
            items: [
              { text: '元の色', value: 'default' },
              { text: 'カスタム', value: 'custom' }
            ]
          },
          physicsShapes: {
            acceptReporters: false,
            items: [
              { text: '箱型', value: 'box' },
              { text: '角丸箱型', value: 'roundedBox' },
              { text: '球型', value: 'sphere' },
              { text: '円柱型', value: 'cylinder' },
              { text: '凸包 (GLTFモデル向け)', value: 'convexHull' },
              { text: '平面型', value: 'plane' },
              { text: 'メッシュ (静的)', value: 'trimesh' }
            ]
          },
          physicsTypes: {
            acceptReporters: false,
            items: [
              { text: '動的', value: 'dynamic' },
              { text: '静的', value: 'static' }
            ]
          },
          gearModes: {
            acceptReporters: false,
            items: [
              { text: 'オート', value: 'auto' },
              { text: 'セミオート', value: 'semiauto' }
            ]
          },
          carInputActions: {
            acceptReporters: false,
            items: [
              { text: '加速する', value: 'accel' },
              { text: 'ブレーキする', value: 'brake' },
              { text: 'バックする', value: 'back' },
              { text: '右旋回する', value: 'right' },
              { text: '左旋回する', value: 'left' }
            ]
          },
          smokeHoldModes: {
            acceptReporters: false,
            items: [
              { text: 'オフ（今ある煙・炎をその場に固定）', value: 'hold' },
              { text: 'オン（通常どおり消える）', value: 'normal' }
            ]
          },
          motionInterpModes: {
            acceptReporters: false,
            items: [
              { text: 'オフ', value: 'off' },
              { text: '弱（遅れ最小）', value: 'weak' },
              { text: '標準', value: 'normal' },
              { text: '強（最もなめらか・遅れ大）', value: 'strong' }
            ]
          },
          renderUpscaleModes: {
            acceptReporters: false,
            items: [
              { text: 'なめらか', value: 'smooth' },
              { text: 'ドット風', value: 'pixel' }
            ]
          },
          smokeWheels: {
            acceptReporters: false,
            items: [
              { text: '両方の後輪', value: 'both' },
              { text: '後左 (RL)', value: 'RL' },
              { text: '後右 (RR)', value: 'RR' }
            ]
          },
          shiftDirections: {
            acceptReporters: false,
            items: [
              { text: 'あげる', value: 'up' },
              { text: 'さげる', value: 'down' }
            ]
          },
          wheelPositions: {
            acceptReporters: false,
            items: [
              { text: '前左 (FL)', value: 'FL' },
              { text: '前右 (FR)', value: 'FR' },
              { text: '後左 (RL)', value: 'RL' },
              { text: '後右 (RR)', value: 'RR' }
            ]
          },
          wheelAxes: {
            acceptReporters: false,
            items: [
              { text: 'X軸', value: 'x' },
              { text: 'Y軸', value: 'y' },
              { text: 'Z軸', value: 'z' }
            ]
          }
        }
      };
    }

    // 削除: _getModelAssetItems() メソッドは使用されなくなったため削除しました

    initPhysicsWorld() {
      if (this.world) return;
      const RAPIER = this.RAPIER;

      const gravity = { x: 0.0, y: -9.82, z: 0.0 };
      this.world = new RAPIER.World(gravity);

      // Rapier のイベントキューで衝突開始・終了を検出
      this.eventQueue = new RAPIER.EventQueue(true);

      console.log('Physics world initialized with Rapier');
    }

    // Rapier のコリジョンイベントは updatePhysics() 内の drainCollisionEvents で処理
    _processCollisionEvent(handle1, handle2, started) {
      const idA = this.colliderHandleToId.get(handle1);
      const idB = this.colliderHandleToId.get(handle2);
      if (idA == null || idB == null) return;

      const pairKey = idA < idB ? `${idA}-${idB}` : `${idB}-${idA}`;
      if (started) {
        this.collisionPairs.add(pairKey);
        if (!this.collisionHistory.has(idA)) this.collisionHistory.set(idA, []);
        if (!this.collisionHistory.has(idB)) this.collisionHistory.set(idB, []);
        if (!this.collisionHistory.get(idA).includes(idB)) this.collisionHistory.get(idA).push(idB);
        if (!this.collisionHistory.get(idB).includes(idA)) this.collisionHistory.get(idB).push(idA);
        this.lastCollisionPartner.set(idA, idB);
        this.lastCollisionPartner.set(idB, idA);
        console.log(`Collision started: Object ${idA} <-> Object ${idB}`);
      } else {
        this.collisionPairs.delete(pairKey);
        console.log(`Collision ended: Object ${idA} <-> Object ${idB}`);
      }
    }

    isColliding(args) {
      const id1 = Scratch.Cast.toNumber(args.ID1);
      const id2 = Scratch.Cast.toNumber(args.ID2);
      
      const pairKey = id1 < id2 ? `${id1}-${id2}` : `${id2}-${id1}`;
      return this.collisionPairs.has(pairKey);
    }

    isCollidingWithAny(args) {
      const id = Scratch.Cast.toNumber(args.ID);
      
      const history = this.collisionHistory.get(id);
      if (!history || history.length === 0) return false;
      
      for (const pairKey of this.collisionPairs) {
        const [id1, id2] = pairKey.split('-').map(Number);
        if (id1 === id || id2 === id) {
          return true;
        }
      }
      
      return false;
    }

    getLastCollisionPartner(args) {
      const id = Scratch.Cast.toNumber(args.ID);
      return this.lastCollisionPartner.get(id) || 0;
    }

    clearCollisionHistory() {
      this.collisionPairs.clear();
      this.collisionHistory.clear();
      this.lastCollisionPartner.clear();
      console.log('Collision history cleared');
    }

    enablePhysics(args) {
      const enable = args.ENABLE === 'on';
      this.physicsEnabled = enable;
      
      if (enable && !this.world) {
        this.initPhysicsWorld();
      }
      
      console.log('Physics engine:', enable ? 'ON' : 'OFF');
    }

    setGravity(args) {
      if (!this.world) this.initPhysicsWorld();
      this.world.gravity = {
        x: Scratch.Cast.toNumber(args.X),
        y: Scratch.Cast.toNumber(args.Y),
        z: Scratch.Cast.toNumber(args.Z)
      };
      console.log('Gravity set to:', this.world.gravity);
    }

    // Rapier 対応版
    addPhysicsToObject(args) {
        if (!this.isInitialized || !this.world) return;
        const RAPIER = this.RAPIER;

        const id    = Scratch.Cast.toNumber(args.ID);
        const type  = args.TYPE;          // 'dynamic' | 'static'
        const mass  = type === 'static' ? 0 : Math.max(Scratch.Cast.toNumber(args.MASS), 1);
        const shapeType = args.SHAPE;

        const mesh = this.objects.get(id);
        if (!mesh) { console.warn('Object not found:', id); return; }

        // 既存の物理を削除してから再登録
        if (this.physicsBodies.has(id)) this.removePhysicsFromObject({ ID: id });

        // THREE.js のバウンディングボックスからサイズを取得
        const box3 = new THREE.Box3().setFromObject(mesh);
        const size = new THREE.Vector3(); box3.getSize(size);
        const sphereBounds = new THREE.Sphere(); box3.getBoundingSphere(sphereBounds);

        // --- Rapier コライダー記述子を形状に応じて生成 ---
        let colliderDesc;
        if (shapeType === 'box') {
            colliderDesc = RAPIER.ColliderDesc.cuboid(size.x/2, size.y/2, size.z/2);

        } else if (shapeType === 'roundedBox') {
            // borderRadius = 外形短辺の25%。Rapier の roundCuboid は
            // 「innerHalf + borderRadius = outerHalf」なので、
            // innerHalf = outerHalf - borderRadius で渡す。
            // 10%だと体感しにくいため25%に変更。
            const shortSide = Math.min(size.x, size.y, size.z);
            const borderRadius = shortSide * 0.25;
            colliderDesc = RAPIER.ColliderDesc.roundCuboid(
                Math.max(0.001, size.x/2 - borderRadius),
                Math.max(0.001, size.y/2 - borderRadius),
                Math.max(0.001, size.z/2 - borderRadius),
                borderRadius
            );

        } else if (shapeType === 'sphere') {
            colliderDesc = RAPIER.ColliderDesc.ball(sphereBounds.radius);

        } else if (shapeType === 'cylinder') {
            const radius = Math.max(size.x, size.z) / 2;
            colliderDesc = RAPIER.ColliderDesc.cylinder(size.y/2, radius);

        } else if (shapeType === 'plane') {
            // Rapier の halfspace（無限平面）は静的のみ
            colliderDesc = RAPIER.ColliderDesc.halfspace({ x:0, y:1, z:0 });

        } else if (shapeType === 'convexHull') {
            try {
                const points = this._collectConvexPoints(mesh, 256);
                if (points && points.length >= 9) {
                    colliderDesc = RAPIER.ColliderDesc.convexHull(points) ||
                                   RAPIER.ColliderDesc.cuboid(size.x/2, size.y/2, size.z/2);
                } else {
                    colliderDesc = RAPIER.ColliderDesc.cuboid(size.x/2, size.y/2, size.z/2);
                }
            } catch (e) {
                console.warn('convexHull failed, falling back to Box:', e);
                colliderDesc = RAPIER.ColliderDesc.cuboid(size.x/2, size.y/2, size.z/2);
            }

        } else if (shapeType === 'trimesh') {
            // ★ Rapier は Box/Sphere vs Trimesh(静的) を完全サポート
            // 静的Trimeshは頂点をワールド座標で渡し、RigidBodyは原点に置く
            // こうすることでボディのtranslation/rotationによる二重オフセットを防ぐ
            const { verts, indices } = this._collectMeshGeometryWorld(mesh);
            if (verts && indices) {
                colliderDesc = RAPIER.ColliderDesc.trimesh(verts, indices);
            } else {
                console.warn('Trimesh geometry not found, falling back to Box');
                colliderDesc = RAPIER.ColliderDesc.cuboid(size.x/2, size.y/2, size.z/2);
            }

        } else {
            colliderDesc = RAPIER.ColliderDesc.cuboid(size.x/2, size.y/2, size.z/2);
        }

        // コリジョンイベントを有効化
        colliderDesc.setActiveEvents(RAPIER.ActiveEvents.COLLISION_EVENTS);

        // --- RigidBody 記述子 ---
        const rbDesc = type === 'static'
            ? RAPIER.RigidBodyDesc.fixed()
            : RAPIER.RigidBodyDesc.dynamic();

        if (type === 'static' && shapeType === 'trimesh') {
            // Trimeshの頂点がワールド座標なのでRigidBodyは原点に固定
            rbDesc.setTranslation(0, 0, 0);
            rbDesc.setRotation({ x: 0, y: 0, z: 0, w: 1 });
        } else {
            rbDesc.setTranslation(mesh.position.x, mesh.position.y, mesh.position.z);
            rbDesc.setRotation({
                x: mesh.quaternion.x, y: mesh.quaternion.y,
                z: mesh.quaternion.z, w: mesh.quaternion.w
            });
        }

        if (type === 'dynamic') {
            rbDesc.setAngularDamping(0.9);
            rbDesc.setLinearDamping(0.01);
        }

        const rigidBody = this.world.createRigidBody(rbDesc);
        const collider  = this.world.createCollider(colliderDesc, rigidBody);

        // handle → objectId マッピング（衝突イベント解決用）
        this.colliderHandleToId.set(collider.handle, id);

        this.physicsBodies.set(id, {
            rigidBody, collider, mesh,
            _originalMass: mass,
            _offset: { x: 0, y: 0, z: 0 },
            _isTrimeshStatic: (shapeType === 'trimesh' && type === 'static'),
            _roundRadiusRatio: (shapeType === 'roundedBox') ? 0.25 : 0,
            _roundBorderRadius: (shapeType === 'roundedBox')
                ? Math.min(size.x, size.y, size.z) * 0.25
                : 0
        });

        console.log(`Physics added (Rapier) to object ${id}. Type: ${type}, Shape: ${shapeType}`);
    }

    /**
     * メッシュから凸包用の頂点配列を収集し、maxVerts 以下に間引いて返す。
     * 間引きは「等間隔サンプリング」で実装。凸包の精度より生成速度を優先。
     * 戻り値: Float32Array (x,y,z, x,y,z, ...) ローカル座標
     */
    _collectConvexPoints(mesh, maxVerts = 256) {
        const allVerts = [];

        try {
        // Three.js のワールド行列を先に全部確定させる。
        // これをしないと traverse 中に updateMatrixWorld が走り、
        // Rapier の WASM ステップ中に呼ばれると再入エラーになる。
        mesh.updateMatrixWorld(true, true);

        const meshWorldPos  = new THREE.Vector3();  mesh.getWorldPosition(meshWorldPos);
        const meshWorldQuat = new THREE.Quaternion(); mesh.getWorldQuaternion(meshWorldQuat);
        const meshWorldQuatInv = meshWorldQuat.clone().invert();

        const collect = (tm) => {
            const geo = tm.geometry;
            if (!geo || !geo.attributes.position) return;

            const worldScale = new THREE.Vector3(); tm.getWorldScale(worldScale);
            const tmPos  = new THREE.Vector3();  tm.getWorldPosition(tmPos);
            const tmQuat = new THREE.Quaternion(); tm.getWorldQuaternion(tmQuat);
            const relPos  = new THREE.Vector3().subVectors(tmPos, meshWorldPos).applyQuaternion(meshWorldQuatInv);
            const relQuat = meshWorldQuatInv.clone().multiply(tmQuat);

            const pos = geo.attributes.position.array;
            for (let i = 0; i < pos.length; i += 3) {
                const v = new THREE.Vector3(
                    pos[i]   * worldScale.x,
                    pos[i+1] * worldScale.y,
                    pos[i+2] * worldScale.z
                ).applyQuaternion(relQuat).add(relPos);
                allVerts.push(v.x, v.y, v.z);
            }
        };

        if (mesh instanceof THREE.Mesh) {
            collect(mesh);
        } else {
            mesh.traverse(child => { if (child instanceof THREE.Mesh) collect(child); });
        }
        } catch (e) {
            console.warn('_collectConvexPoints error:', e);
            return null;
        }

        if (allVerts.length < 9) return null;

        const totalVerts = allVerts.length / 3;
        if (totalVerts <= maxVerts) {
            return new Float32Array(allVerts);
        }

        // 等間隔サンプリングで maxVerts 頂点に間引く
        const step = totalVerts / maxVerts;
        const sampled = [];
        for (let i = 0; i < maxVerts; i++) {
            const idx = Math.floor(i * step) * 3;
            sampled.push(allVerts[idx], allVerts[idx + 1], allVerts[idx + 2]);
        }
        console.log(`convexHull: ${totalVerts} verts → sampled ${maxVerts}`);
        return new Float32Array(sampled);
    }

    // GLB の全子メッシュ頂点・インデックスをボディローカル座標で統合する
    _collectMeshGeometry(mesh) {
        const allVerts   = [];
        const allIndices = [];
        let vertOffset   = 0;

        const meshWorldPos  = new THREE.Vector3();  mesh.getWorldPosition(meshWorldPos);
        const meshWorldQuat = new THREE.Quaternion(); mesh.getWorldQuaternion(meshWorldQuat);
        const meshWorldQuatInv = meshWorldQuat.clone().invert();

        const collect = (tm) => {
            const geo = tm.geometry;
            if (!geo || !geo.attributes.position) return;

            const worldScale = new THREE.Vector3(); tm.getWorldScale(worldScale);
            const tmPos  = new THREE.Vector3();  tm.getWorldPosition(tmPos);
            const tmQuat = new THREE.Quaternion(); tm.getWorldQuaternion(tmQuat);

            const relPos  = new THREE.Vector3().subVectors(tmPos, meshWorldPos).applyQuaternion(meshWorldQuatInv);
            const relQuat = meshWorldQuatInv.clone().multiply(tmQuat);

            const pos = geo.attributes.position.array;
            const vCount = pos.length / 3;

            for (let i = 0; i < pos.length; i += 3) {
                const v = new THREE.Vector3(
                    pos[i]   * worldScale.x,
                    pos[i+1] * worldScale.y,
                    pos[i+2] * worldScale.z
                ).applyQuaternion(relQuat).add(relPos);
                allVerts.push(v.x, v.y, v.z);
            }

            if (geo.index) {
                for (const idx of geo.index.array) allIndices.push(idx + vertOffset);
            } else {
                for (let i = 0; i < vCount; i++) allIndices.push(i + vertOffset);
            }
            vertOffset += vCount;
        };

        if (mesh instanceof THREE.Mesh) {
            collect(mesh);
        } else {
            mesh.traverse(child => { if (child instanceof THREE.Mesh) collect(child); });
        }

        if (allVerts.length < 9) return { verts: null, indices: null };
        return {
            verts:   new Float32Array(allVerts),
            indices: new Uint32Array(allIndices)
        };
    }

    // 静的Trimesh用：頂点をワールド座標で収集する
    // RigidBodyを原点に置き、頂点座標にワールド変換を焼き込むことで
    // translation/rotationの二重適用を防ぐ
    _collectMeshGeometryWorld(mesh) {
        const allVerts   = [];
        const allIndices = [];
        let vertOffset   = 0;

        const collect = (tm) => {
            const geo = tm.geometry;
            if (!geo || !geo.attributes.position) return;

            // 頂点をワールド座標に変換するマトリクス
            tm.updateWorldMatrix(true, false);
            const mat = tm.matrixWorld;

            const pos = geo.attributes.position.array;
            const vCount = pos.length / 3;

            for (let i = 0; i < pos.length; i += 3) {
                const v = new THREE.Vector3(pos[i], pos[i+1], pos[i+2]).applyMatrix4(mat);
                allVerts.push(v.x, v.y, v.z);
            }

            if (geo.index) {
                for (const idx of geo.index.array) allIndices.push(idx + vertOffset);
            } else {
                for (let i = 0; i < vCount; i++) allIndices.push(i + vertOffset);
            }
            vertOffset += vCount;
        };

        if (mesh instanceof THREE.Mesh) {
            collect(mesh);
        } else {
            mesh.traverse(child => { if (child instanceof THREE.Mesh) collect(child); });
        }

        if (allVerts.length < 9) return { verts: null, indices: null };
        return {
            verts:   new Float32Array(allVerts),
            indices: new Uint32Array(allIndices)
        };
    }

    setObjectPhysicsType(args) {
        if (!this.isInitialized || !this.world) return;
        const id = Scratch.Cast.toNumber(args.ID);
        const type = args.TYPE;
        const physicsData = this.physicsBodies.get(id);
        if (!physicsData) { console.warn('No physics body found for object:', id); return; }

        // Rapier では RigidBody の種別変更は remove → re-create が確実
        // ここでは簡易的に bodyType を切り替える
        if (type === 'static') {
            physicsData.rigidBody.setBodyType(this.RAPIER.RigidBodyType.Fixed);
        } else {
            physicsData.rigidBody.setBodyType(this.RAPIER.RigidBodyType.Dynamic);
        }
        console.log(`Object ${id} physics type set to: ${type}`);
    }

    removePhysicsFromObject(args) {
        if (!this.isInitialized || !this.world) return;
        const id = Scratch.Cast.toNumber(args.ID);
        const physicsData = this.physicsBodies.get(id);
        if (!physicsData) { console.warn('No physics body found for object:', id); return; }

        // colliderHandleToId からも削除
        this.colliderHandleToId.delete(physicsData.collider.handle);
        this.world.removeRigidBody(physicsData.rigidBody); // collider も同時に解放される
        this.physicsBodies.delete(id);
        this.collisionHistory.delete(id);
        this.lastCollisionPartner.delete(id);

        const pairsToDelete = [];
        for (const pairKey of this.collisionPairs) {
            const [id1, id2] = pairKey.split('-').map(Number);
            if (id1 === id || id2 === id) pairsToDelete.push(pairKey);
        }
        pairsToDelete.forEach(key => this.collisionPairs.delete(key));

        const debugMesh = this.debugMeshes.get(id);
        if (debugMesh) { this.scene.remove(debugMesh); this.debugMeshes.delete(id); }

        console.log(`Physics removed from object ${id}`);
    }

    lockRotation(args) {
        const id = Scratch.Cast.toNumber(args.ID);
        const physicsData = this.physicsBodies.get(id);
        if (!physicsData) { console.warn('No physics body found for object:', id); return; }

        // off = 慣性なし（Scratchが向きを完全管理）、on = 通常の物理慣性あり
        const enable = args.ENABLE === 'on';
        physicsData._scratchControlledRot = !enable;
        if (!enable) {
            // 即座に角速度もリセット
            physicsData.rigidBody.setAngvel({ x: 0, y: 0, z: 0 }, true);
        }
        console.log(`Object ${id} rotation inertia: ${enable ? 'ON' : 'OFF'}`);
    }

    setObjectVelocity(args) {
        const id = Scratch.Cast.toNumber(args.ID);
        const physicsData = this.physicsBodies.get(id);
        if (!physicsData) { console.warn('No physics body found for object:', id); return; }
        physicsData.rigidBody.setLinvel(
            { x: Scratch.Cast.toNumber(args.X),
              y: Scratch.Cast.toNumber(args.Y),
              z: Scratch.Cast.toNumber(args.Z) }, true);
    }

    setObjectPositionXZ(args) {
        const id = Scratch.Cast.toNumber(args.ID);
        const obj = this.objects.get(id);
        if (!obj) return;
        const x = Scratch.Cast.toNumber(args.X);
        const z = Scratch.Cast.toNumber(args.Z);
        obj.position.x = x;
        obj.position.z = z;
        const physicsData = this.physicsBodies.get(id);
        if (physicsData) {
            const rb = physicsData.rigidBody;
            const cur = rb.translation();
            rb.setTranslation({ x, y: cur.y, z }, true);
        }
    }

    setObjectVelocityXZ(args) {
        const id = Scratch.Cast.toNumber(args.ID);
        const physicsData = this.physicsBodies.get(id);
        if (!physicsData) { console.warn('No physics body found for object:', id); return; }
        // 現在のY速度を取得して維持する
        const currentVel = physicsData.rigidBody.linvel();
        physicsData.rigidBody.setLinvel({
            x: Scratch.Cast.toNumber(args.X),
            y: currentVel.y,
            z: Scratch.Cast.toNumber(args.Z)
        }, true);
    }

    applyForce(args) {
        const id = Scratch.Cast.toNumber(args.ID);
        const physicsData = this.physicsBodies.get(id);
        if (!physicsData) { console.warn('No physics body found for object:', id); return; }
        physicsData.rigidBody.addForce(
            { x: Scratch.Cast.toNumber(args.X),
              y: Scratch.Cast.toNumber(args.Y),
              z: Scratch.Cast.toNumber(args.Z) }, true);
    }

    applyImpulse(args) {
        const id = Scratch.Cast.toNumber(args.ID);
        const physicsData = this.physicsBodies.get(id);
        if (!physicsData) { console.warn('No physics body found for object:', id); return; }
        physicsData.rigidBody.applyImpulse(
            { x: Scratch.Cast.toNumber(args.X),
              y: Scratch.Cast.toNumber(args.Y),
              z: Scratch.Cast.toNumber(args.Z) }, true);
    }

    setObjectMass(args) {
        const id = Scratch.Cast.toNumber(args.ID);
        const mass = Scratch.Cast.toNumber(args.MASS);
        const physicsData = this.physicsBodies.get(id);
        if (!physicsData) { console.warn('No physics body found for object:', id); return; }

        physicsData._originalMass = mass;
        const rb = physicsData.rigidBody;
        if (rb.isFixed()) {
            console.warn('Cannot set mass for a static body.');
            return;
        }
        // Rapier は MassProperties で質量を上書きできる
        rb.setAdditionalMass(Math.max(mass, 0.01), true);
        console.log(`Object ${id} mass set to: ${mass}`);
    }

    setObjectFriction(args) {
        const id = Scratch.Cast.toNumber(args.ID);
        const friction = Scratch.Cast.toNumber(args.FRICTION);
        const physicsData = this.physicsBodies.get(id);
        
        if (!physicsData) {
            console.warn('No physics body found for object:', id);
            return;
        }

        physicsData.collider.setFriction(friction);
        console.log(`Object ${id} friction set to: ${friction}`);
    }

    setObjectRestitution(args) {
        const id = Scratch.Cast.toNumber(args.ID);
        const restitution = Scratch.Cast.toNumber(args.RESTITUTION);
        const physicsData = this.physicsBodies.get(id);
        
        if (!physicsData) {
            console.warn('No physics body found for object:', id);
            return;
        }

        physicsData.collider.setRestitution(restitution);
        console.log(`Object ${id} restitution set to: ${restitution}`);
    }

    setColliderOffset(args) {
        const id = Scratch.Cast.toNumber(args.ID);
        const physicsData = this.physicsBodies.get(id);
        if (!physicsData) { console.warn('No physics body found for object:', id); return; }

        const ox = Scratch.Cast.toNumber(args.X);
        const oy = Scratch.Cast.toNumber(args.Y);
        const oz = Scratch.Cast.toNumber(args.Z);

        // Rapier ではコライダーの translation を rigidBody ローカル座標で設定できる
        physicsData.collider.setTranslationWrtParent({ x: ox, y: oy, z: oz });
        physicsData._offset = { x: ox, y: oy, z: oz };

        console.log(`Object ${id} collider offset set to (${ox}, ${oy}, ${oz})`);
    }

    getColliderOffset(args) {
        const id = Scratch.Cast.toNumber(args.ID);
        const physicsData = this.physicsBodies.get(id);
        if (!physicsData) return 0;
        const offset = physicsData._offset || { x: 0, y: 0, z: 0 };
        switch (args.AXIS) {
            case 'x': return offset.x;
            case 'y': return offset.y;
            case 'z': return offset.z;
            default:  return 0;
        }
    }

        setCollisionSize(args) {
        const id = Scratch.Cast.toNumber(args.ID);
        const physicsData = this.physicsBodies.get(id);
        if (!physicsData) { console.warn('No physics body found for object:', id); return; }

        const x = Scratch.Cast.toNumber(args.X);
        const y = Scratch.Cast.toNumber(args.Y);
        const z = Scratch.Cast.toNumber(args.Z);
        const RAPIER = this.RAPIER;
        const rb = physicsData.rigidBody;

        // Rapier ではコライダーを削除して新しいサイズで再作成する
        const oldCollider = physicsData.collider;
        const shapeType = oldCollider.shapeType();

        this.colliderHandleToId.delete(oldCollider.handle);
        this.world.removeCollider(oldCollider, false);

        let newDesc;
        if (shapeType === RAPIER.ShapeType.Cuboid) {
            newDesc = RAPIER.ColliderDesc.cuboid(x/2, y/2, z/2);
        } else if (shapeType === RAPIER.ShapeType.RoundCuboid) {
            const ratio = physicsData._roundRadiusRatio || 0.25;
            const borderRadius = Math.min(x, y, z) * ratio;
            newDesc = RAPIER.ColliderDesc.roundCuboid(
                Math.max(0.001, x/2 - borderRadius),
                Math.max(0.001, y/2 - borderRadius),
                Math.max(0.001, z/2 - borderRadius),
                borderRadius
            );
            physicsData._roundBorderRadius = borderRadius;
        } else if (shapeType === RAPIER.ShapeType.Ball) {
            newDesc = RAPIER.ColliderDesc.ball(Math.max(x,y,z)/2);
        } else if (shapeType === RAPIER.ShapeType.Cylinder) {
            newDesc = RAPIER.ColliderDesc.cylinder(y/2, Math.max(x,z)/2);
        } else {
            console.warn('Cannot resize this shape type at runtime. Remove and re-add physics.');
            return;
        }
        newDesc.setActiveEvents(RAPIER.ActiveEvents.COLLISION_EVENTS);
        const newCollider = this.world.createCollider(newDesc, rb);
        physicsData.collider = newCollider;
        this.colliderHandleToId.set(newCollider.handle, id);
        console.log(`Object ${id} collision size updated`);
    }

    getCollisionSize(args) {
        const id = Scratch.Cast.toNumber(args.ID);
        const physicsData = this.physicsBodies.get(id);
        if (!physicsData) return 0;

        const collider = physicsData.collider;
        const RAPIER = this.RAPIER;
        const axis = args.AXIS;
        const st = collider.shapeType();

        if (st === RAPIER.ShapeType.Cuboid) {
            const he = collider.halfExtents();
            switch (axis) {
                case 'x': return he.x * 2;
                case 'y': return he.y * 2;
                case 'z': return he.z * 2;
            }
        } else if (st === RAPIER.ShapeType.Ball) {
            return collider.radius();
        } else if (st === RAPIER.ShapeType.Cylinder) {
            switch (axis) {
                case 'x': return collider.radius() * 2;
                case 'y': return collider.halfHeight() * 2;
                case 'z': return collider.radius() * 2;
            }
        }
        return 0;
    }

    setRoundRadius(args) {
        const id = Scratch.Cast.toNumber(args.ID);
        const ratio = Math.max(0, Math.min(0.5, Scratch.Cast.toNumber(args.RADIUS)));
        const physicsData = this.physicsBodies.get(id);
        if (!physicsData) { console.warn('No physics body found for object:', id); return; }

        const RAPIER = this.RAPIER;
        const rb = physicsData.rigidBody;
        const oldCollider = physicsData.collider;

        // RoundCuboid 以外の形状には適用しない
        if (oldCollider.shapeType() !== RAPIER.ShapeType.RoundCuboid) {
            console.warn(`Object ${id} is not a roundedBox shape. setRoundRadius is only for 角丸箱型.`);
            return;
        }

        // 現在の innerHalf + 保存済み borderRadius から外形を正確に復元
        const he = oldCollider.halfExtents(); // inner half extents
        const oldBorderRadius = physicsData._roundBorderRadius || 0;
        // outerHalf = innerHalf + oldBorderRadius
        const outerHalfX = he.x + oldBorderRadius;
        const outerHalfY = he.y + oldBorderRadius;
        const outerHalfZ = he.z + oldBorderRadius;

        // 新しい borderRadius = 外形短辺 * ratio
        const borderRadius = Math.min(outerHalfX, outerHalfY, outerHalfZ) * 2 * ratio;
        const innerHalfX = Math.max(0.001, outerHalfX - borderRadius);
        const innerHalfY = Math.max(0.001, outerHalfY - borderRadius);
        const innerHalfZ = Math.max(0.001, outerHalfZ - borderRadius);

        this.colliderHandleToId.delete(oldCollider.handle);
        this.world.removeCollider(oldCollider, false);

        const newDesc = RAPIER.ColliderDesc.roundCuboid(
            Math.max(0.001, innerHalfX),
            Math.max(0.001, innerHalfY),
            Math.max(0.001, innerHalfZ),
            Math.max(0.001, borderRadius)
        );
        newDesc.setActiveEvents(RAPIER.ActiveEvents.COLLISION_EVENTS);

        const newCollider = this.world.createCollider(newDesc, rb);
        physicsData.collider = newCollider;
        physicsData._roundRadiusRatio   = ratio;
        physicsData._roundBorderRadius  = borderRadius;
        this.colliderHandleToId.set(newCollider.handle, id);
        console.log(`Object ${id} round radius ratio set to: ${ratio}`);
    }

    getRoundRadius(args) {
        const id = Scratch.Cast.toNumber(args.ID);
        const physicsData = this.physicsBodies.get(id);
        if (!physicsData) return 0;
        return physicsData._roundRadiusRatio || 0;
    }

    showCollisionBox(args) {
        const id = Scratch.Cast.toNumber(args.ID);
        const show = args.SHOW === 'on';
        const physicsData = this.physicsBodies.get(id);
        if (!physicsData) { console.warn('No physics body for object:', id); return; }

        let debugMesh = this.debugMeshes.get(id);

        if (show) {
            if (!debugMesh) {
                const collider = physicsData.collider;
                const RAPIER = this.RAPIER;
                const st = collider.shapeType();
                let geometry;

                if (st === RAPIER.ShapeType.Cuboid) {
                    const he = collider.halfExtents();
                    geometry = new THREE.BoxGeometry(he.x*2, he.y*2, he.z*2);
                } else if (st === RAPIER.ShapeType.RoundCuboid) {
                    // RoundCuboid: innerHalfExtents + borderRadius が外形サイズ
                    const he = collider.halfExtents();
                    const br = (collider.borderRadius && collider.borderRadius()) ||
                               (physicsData._roundRadiusRatio || 0.10) * Math.min(he.x + 0.001, he.y + 0.001, he.z + 0.001);
                    const ox = he.x + br;  // outer half extents
                    const oy = he.y + br;
                    const oz = he.z + br;
                    const mat2 = new THREE.MeshBasicMaterial({
                        color: 0x00ff00, wireframe: true,
                        transparent: true, opacity: 0.5, depthTest: false
                    });
                    const group = new THREE.Group();
                    // 外形ボックス（辺を結ぶガイド）
                    const boxGeo = new THREE.BoxGeometry(ox*2, oy*2, oz*2);
                    group.add(new THREE.Mesh(boxGeo, mat2));
                    // 8つの角にSphereを置いて角丸を表現
                    const sphereGeo = new THREE.SphereGeometry(br, 8, 6);
                    for (let sx of [-1, 1]) for (let sy of [-1, 1]) for (let sz of [-1, 1]) {
                        const s = new THREE.Mesh(sphereGeo, mat2);
                        s.position.set(sx * he.x, sy * he.y, sz * he.z);
                        group.add(s);
                    }
                    debugMesh = group;
                    this.scene.add(debugMesh);
                    this.debugMeshes.set(id, debugMesh);
                    console.log(`Collision debug (RoundCuboid) shown for object ${id}`);
                    geometry = null; // 以降の汎用Mesh生成をスキップ
                } else if (st === RAPIER.ShapeType.Ball) {
                    geometry = new THREE.SphereGeometry(collider.radius(), 16, 16);
                } else if (st === RAPIER.ShapeType.Cylinder) {
                    geometry = new THREE.CylinderGeometry(
                        collider.radius(), collider.radius(), collider.halfHeight()*2, 16);
                } else if (st === RAPIER.ShapeType.TriMesh) {
                    // Trimesh のワイヤーフレーム表示
                    const verts   = collider.vertices();
                    const indices = collider.indices();
                    geometry = new THREE.BufferGeometry();
                    geometry.setAttribute('position', new THREE.BufferAttribute(new Float32Array(verts), 3));
                    geometry.setIndex(new THREE.BufferAttribute(new Uint32Array(indices), 1));
                } else {
                    // HalfSpace など
                    geometry = new THREE.PlaneGeometry(100, 100);
                }

                const mat = new THREE.MeshBasicMaterial({
                    color: 0x00ff00, wireframe: true,
                    transparent: true, opacity: 0.5, depthTest: false
                });
                if (geometry !== null) {
                    debugMesh = new THREE.Mesh(geometry, mat);
                    this.scene.add(debugMesh);
                    this.debugMeshes.set(id, debugMesh);
                }
                console.log(`Collision debug shown for object ${id}`);
            }
            debugMesh.visible = true;
        } else {
            if (debugMesh) { debugMesh.visible = false; }
        }
    }

    getRendererBackend() {
      if (!this.isInitialized) return '未初期化';
      return this.usingWebGPU ? 'WebGPU' : 'WebGL';
    }

    getObjectCount() {
      return this.objects.size;
    }

    getLastObjectId() {
      return this.nextObjectId - 1;
    }

    /** 向き(度)。「向きを x y z 度にする」と対（obj.rotation のXYZオイラー）。そのまま書き戻せば同じ姿勢に戻る */
    getObjectRotation(args) {
      if (!this.isInitialized) return 0;
      const obj = this.objects.get(Scratch.Cast.toNumber(args.ID));
      if (!obj) return 0;
      const e = new THREE.Euler().setFromQuaternion(obj.quaternion, obj.rotation.order || 'XYZ');
      let rad;
      switch (args.AXIS) {
        case 'x': rad = e.x; break;
        case 'y': rad = e.y; break;
        case 'z': rad = e.z; break;
        default: return 0;
      }
      return Math.round(rad * 180 / Math.PI * 1000) / 1000;
    }

    /** Y向き(度)。「Y向きを〜度にする」と対（YXZ分解のY。-180〜180、車のヨー向き） */
    getObjectRotationY(args) {
      if (!this.isInitialized) return 0;
      const obj = this.objects.get(Scratch.Cast.toNumber(args.ID));
      if (!obj) return 0;
      const e = new THREE.Euler().setFromQuaternion(obj.quaternion, 'YXZ');
      return Math.round(e.y * 180 / Math.PI * 1000) / 1000;
    }

    getObjectPosition(args) {
      if (!this.isInitialized) return 0;
      const id = Scratch.Cast.toNumber(args.ID);
      const obj = this.objects.get(id);
      if (!obj) return 0;
      
      const axis = args.AXIS;
      switch (axis) {
        case 'x': return obj.position.x;
        case 'y': return obj.position.y;
        case 'z': return obj.position.z;
        default: return 0;
      }
    }

    getObjectVelocity(args) {
      if (!this.world) return 0;
      const id = Scratch.Cast.toNumber(args.ID);
      const physicsData = this.physicsBodies.get(id);
      if (!physicsData) return 0;

      const vel = physicsData.rigidBody.linvel();
      const axis = args.AXIS;
      switch (axis) {
        case 'x': return vel.x;
        case 'y': return vel.y;
        case 'z': return vel.z;
        default: return 0;
      }
    }

    getCameraPosition(args) {
      if (!this.isInitialized) return 0;
      const axis = args.AXIS;
      switch (axis) {
        case 'x': return this.camera.position.x;
        case 'y': return this.camera.position.y;
        case 'z': return this.camera.position.z;
        default: return 0;
      }
    }

    // Rapier 対応版
    updatePhysics() {
        if (!this.physicsEnabled || !this.world) return;

        // ステップ前に static ボディ（trimesh以外）の位置を THREE → Rapier へ同期
        for (const [id, physicsData] of this.physicsBodies) {
            const { rigidBody, mesh, _isTrimeshStatic } = physicsData;
            let fixed = false;
            try { fixed = rigidBody.isFixed(); } catch(e) { continue; }
            if (!fixed || _isTrimeshStatic) continue;
            rigidBody.setTranslation(
                { x: mesh.position.x, y: mesh.position.y, z: mesh.position.z }, false
            );
            rigidBody.setRotation(
                { x: mesh.quaternion.x, y: mesh.quaternion.y,
                  z: mesh.quaternion.z, w: mesh.quaternion.w }, false
            );
        }

        // Scratchから向きを直接制御されているオブジェクトは
        // ステップ前に向きを書き戻し角速度をゼロにする（Rapierの慣性と戦わせない）
        for (const [id, physicsData] of this.physicsBodies) {
            if (!physicsData._scratchControlledRot) continue;
            const { rigidBody, mesh } = physicsData;
            try {
                rigidBody.setRotation(
                    { x: mesh.quaternion.x, y: mesh.quaternion.y,
                      z: mesh.quaternion.z, w: mesh.quaternion.w }, false
                );
                rigidBody.setAngvel({ x: 0, y: 0, z: 0 }, false);
            } catch(e) { /* WASM aliasing guard */ }
        }

        try { this.world.step(this.eventQueue); } catch(e) {
            console.warn('Rapier world.step error:', e);
            return;
        }

        // 衝突イベントをドレインして collisionPairs を更新
        this.eventQueue.drainCollisionEvents((handle1, handle2, started) => {
            this._processCollisionEvent(handle1, handle2, started);
        });

        // dynamic ボディの位置・回転を Rapier → THREE へ同期
        for (const [id, physicsData] of this.physicsBodies) {
            const { rigidBody, mesh } = physicsData;
            let fixed = false;
            try { fixed = rigidBody.isFixed(); } catch(e) { continue; }
            if (fixed) continue;

            const pos  = rigidBody.translation();
            const quat = rigidBody.rotation();
            mesh.position.set(pos.x, pos.y, pos.z);
            mesh.quaternion.set(quat.x, quat.y, quat.z, quat.w);

            // 描画補間用：ステップ前後の姿勢を保存（pp/pq=ひとつ前のステップ, cp/cq=最新のステップ）
            let ipS = physicsData._ip;
            if (!ipS) {
                ipS = physicsData._ip = {
                    pp: new THREE.Vector3(pos.x, pos.y, pos.z), pq: new THREE.Quaternion(quat.x, quat.y, quat.z, quat.w),
                    cp: new THREE.Vector3(pos.x, pos.y, pos.z), cq: new THREE.Quaternion(quat.x, quat.y, quat.z, quat.w),
                };
            } else {
                ipS.pp.copy(ipS.cp); ipS.pq.copy(ipS.cq);
                ipS.cp.set(pos.x, pos.y, pos.z); ipS.cq.set(quat.x, quat.y, quat.z, quat.w);
            }

            const debugMesh = this.debugMeshes.get(id);
            if (debugMesh && debugMesh.visible) {
                debugMesh.position.copy(mesh.position);
                debugMesh.quaternion.copy(mesh.quaternion);
            }
        }
    }

    async loadModelFile(args) {
      await this.waitForThreeJS();
      await this.waitForGLTFLoader();
      
      const name = Scratch.Cast.toString(args.NAME) || 'model';
      
      try {
        const input = document.createElement('input');
        input.type = 'file';
        input.accept = '.gltf,.glb';

        input.onchange = async (event) => {
          const file = event.target.files[0];
          if (!file) {
            console.warn('ファイルが選択されていません');
            return;
          }

          try {
            const reader = new FileReader();
            const fileData = await new Promise((resolve, reject) => {
              reader.onload = () => resolve(reader.result);
              reader.onerror = () => reject(new Error('ファイル読み込みエラー'));
              reader.readAsArrayBuffer(file);
            });

            const assetId = this.nextAssetId++;
            const asset = {
              name: name,
              data: fileData,
              type: file.name.endsWith('.glb') ? 'glb' : 'gltf',
              originalName: file.name
            };
            this.modelAssets.set(assetId, asset);
            
            // this._updateModelAssetMenu(); // 削除したため不要
            console.log(`3Dモデルファイル ${file.name} をアセット ${assetId}: ${name} として読み込みました`);

          } catch (error) {
            console.error('ファイルの読み込み中にエラーが発生しました:', error);
          }
        };

        input.click();

      } catch (error) {
        console.error('モデルファイル読み込みブロックでエラーが発生しました:', error);
      }
    }

    async addModelFromAsset(args) {
      await this.init();
      if (!this.isInitialized || typeof THREE === 'undefined' || !this.GLTFLoader) return;

      const assetId = parseInt(Scratch.Cast.toString(args.ASSET_ID)) || 0;
      const asset = this.modelAssets.get(assetId);

      if (!asset) {
        console.warn(`アセットID ${assetId} が見つかりません`);
        return;
      }
      
      const scale = Scratch.Cast.toNumber(args.SCALE);
      const colorOption = Scratch.Cast.toString(args.COLOR);
      const opacity = Scratch.Cast.toNumber(args.OPACITY);
      const brightness = Scratch.Cast.toNumber(args.BRIGHTNESS);

      try {
        const loader = new this.GLTFLoader();
        const arrayBuffer = asset.data;
        
        // ArrayBufferをBlobに変換し、URLを作成して読み込む
        const blob = new Blob([arrayBuffer], { type: asset.type === 'glb' ? 'model/gltf-binary' : 'model/gltf+json' });
        const url = URL.createObjectURL(blob);

        loader.parse(arrayBuffer, url, (gltf) => {
          const model = gltf.scene;
          model.scale.set(scale, scale, scale);
          
          model.traverse((child) => {
            if (child instanceof THREE.Mesh) {
              child.castShadow = true;
              child.receiveShadow = true;
              
              if (child.material) {
                // マテリアルをクローンして、オブジェクトごとに個別の設定を可能にする
                const originalMaterial = child.material;
                child.material = originalMaterial.clone();
                
                // GLTF由来の透明設定(alphaMode=BLEND等)を保持する。不透明度<1のときだけ透明を追加
                if (child.material.userData._origTransparent === undefined) child.material.userData._origTransparent = child.material.transparent;
                child.material.transparent = child.material.userData._origTransparent || opacity < 1;
                // GLTF由来の不透明度(baseColorFactorのα。ガラス等)を保持し、指定の透明度は掛け算にする
                if (child.material.userData._origOpacity === undefined) child.material.userData._origOpacity = child.material.opacity;
                child.material.opacity = child.material.userData._origOpacity * opacity;
                
                // 明るさ (Emissive) の設定
                if (child.material.emissive) {
                  child.material.emissive.setRGB(brightness, brightness, brightness);
                } else if (child.material.color) {
                   // Emissiveがない場合はAmbientLightとColorの調整で代用 (簡易的)
                   const newColor = child.material.color.clone().multiplyScalar(1 + brightness);
                   child.material.color.set(newColor);
                }
                
                // カスタム色の設定
                if (colorOption === 'custom' && child.material.color) {
                  const color = '#ff0000'; // Fallback color
                  child.material.color.set(color);
                }
              }
            }
          });

          this.scene.add(model);
          const id = this.nextObjectId++;
          this.objects.set(id, model);
          // CSMが有効なら新しいマテリアルにシェーダーチャンクを適用
          if (this.csm && this.csmEnabled) {
            model.traverse(child => {
              if (child.isMesh && child.material) {
                const mats = Array.isArray(child.material) ? child.material : [child.material];
                mats.forEach(m => this.csm.setupMaterial(m));
              }
            });
          }
          console.log(`アセット ${asset.name} からモデルを追加しました (ID: ${id})`);
          URL.revokeObjectURL(url); // オブジェクトURLを解放
        }, undefined, (error) => {
          console.error(`GLTF/GLB parse error for asset: ${asset.name}`, error);
          URL.revokeObjectURL(url);
        });

      } catch (error) {
        console.error(`アセット読み込みエラー: ${asset.name}`, error);
      }
    }

    async addModel(args, util) {
      await this.init();
      if (!this.isInitialized || typeof THREE === 'undefined' || !this.GLTFLoader) return;

      const url = Scratch.Cast.toString(args.URL);
      const scale = Scratch.Cast.toNumber(args.SCALE);
      const colorOption = Scratch.Cast.toString(args.COLOR);
      const opacity = Scratch.Cast.toNumber(args.OPACITY);
      const brightness = Scratch.Cast.toNumber(args.BRIGHTNESS);

      try {
        const loader = new this.GLTFLoader();

        loader.load(url, (gltf) => {
          const model = gltf.scene;
          model.scale.set(scale, scale, scale);
          
          model.traverse((child) => {
            if (child instanceof THREE.Mesh) {
              child.castShadow = true;
              child.receiveShadow = true;
              
              if (child.material) {
                // マテリアルをクローンして、オブジェクトごとに個別の設定を可能にする
                const originalMaterial = child.material;
                child.material = originalMaterial.clone();
                
                // GLTF由来の透明設定(alphaMode=BLEND等)を保持する。不透明度<1のときだけ透明を追加
                if (child.material.userData._origTransparent === undefined) child.material.userData._origTransparent = child.material.transparent;
                child.material.transparent = child.material.userData._origTransparent || opacity < 1;
                // GLTF由来の不透明度(baseColorFactorのα。ガラス等)を保持し、指定の透明度は掛け算にする
                if (child.material.userData._origOpacity === undefined) child.material.userData._origOpacity = child.material.opacity;
                child.material.opacity = child.material.userData._origOpacity * opacity;
                
                // 明るさ (Emissive) の設定
                if (child.material.emissive) {
                  child.material.emissive.setRGB(brightness, brightness, brightness);
                } else if (child.material.color) {
                   // Emissiveがない場合はAmbientLightとColorの調整で代用 (簡易的)
                   const newColor = child.material.color.clone().multiplyScalar(1 + brightness);
                   child.material.color.set(newColor);
                }

                // カスタム色の設定
                if (colorOption === 'custom' && child.material.color) {
                  const color = util.colorHelper.inputToHexColor(args.COLOR);
                  child.material.color.set(color);
                }
              }
            }
          });
          
          this.scene.add(model);
          const id = this.nextObjectId++;
          this.objects.set(id, model);
          // CSMが有効なら新しいマテリアルにシェーダーチャンクを適用
          if (this.csm && this.csmEnabled) {
            model.traverse(child => {
              if (child.isMesh && child.material) {
                const mats = Array.isArray(child.material) ? child.material : [child.material];
                mats.forEach(m => this.csm.setupMaterial(m));
              }
            });
          }
          console.log(`URLからモデルを追加しました (ID: ${id})`);
        }, undefined, (error) => {
          console.error('GLTF/GLB load error:', error);
        });

      } catch (error) {
        console.error('モデル追加ブロックでエラーが発生しました:', error);
      }
    }

    removeModelAsset(args) {
      const assetId = parseInt(Scratch.Cast.toString(args.ASSET_ID)) || 0;
      if (this.modelAssets.has(assetId)) {
        const asset = this.modelAssets.get(assetId);
        this.modelAssets.delete(assetId);
        console.log(`アセット ${asset.name} (ID: ${assetId}) を削除しました`);
        // this._updateModelAssetMenu(); // 削除したため不要
      } else {
        console.warn(`アセットID ${assetId} が見つかりません`);
      }
    }

    listModelAssets() {
      const assetList = [];
      for (const [id, asset] of this.modelAssets) {
        assetList.push(`${id}: ${asset.name}`);
      }
      return assetList.join(', ') || 'アセットなし';
    }

    getModelAssetName(args) {
      const assetId = parseInt(Scratch.Cast.toString(args.ASSET_ID)) || 0;
      const asset = this.modelAssets.get(assetId);
      return asset ? asset.name : '';
    }

    exportProjectData() {
        const projectData = {
            version: '1.0',
            modelAssets: {},
            nextAssetId: this.nextAssetId
        };

        for (const [id, asset] of this.modelAssets) {
            const uint8Array = new Uint8Array(asset.data);
            const base64Data = this._arrayBufferToBase64(uint8Array);
            
            projectData.modelAssets[id] = {
                name: asset.name,
                data: base64Data,
                type: asset.type,
                originalName: asset.originalName
            };
        }

        return JSON.stringify(projectData);
    }

    importProjectData(args) {
        const dataStr = Scratch.Cast.toString(args.DATA);
        if (!dataStr) {
            console.warn('データが空です');
            return;
        }

        try {
            const projectData = JSON.parse(dataStr);
            if (!projectData.version || !projectData.modelAssets) {
                throw new Error('無効なデータ形式です');
            }

            // 既存のアセットをクリア (オプション)
            this.modelAssets.clear();
            
            for (const idStr in projectData.modelAssets) {
                const id = parseInt(idStr);
                const assetData = projectData.modelAssets[idStr];
                
                const uint8Array = this._base64ToArrayBuffer(assetData.data);
                
                this.modelAssets.set(id, {
                    name: assetData.name,
                    data: uint8Array,
                    type: assetData.type,
                    originalName: assetData.originalName
                });
            }

            this.nextAssetId = projectData.nextAssetId || 1;
            // this._updateModelAssetMenu(); // 削除したため不要
            console.log('プロジェクトデータを正常に読み込みました');

        } catch (error) {
            console.error('プロジェクトデータの読み込み中にエラーが発生しました:', error);
        }
    }

    _arrayBufferToBase64(buffer) {
        let binary = '';
        const bytes = new Uint8Array(buffer);
        const len = bytes.byteLength;
        for (let i = 0; i < len; i++) {
            binary += String.fromCharCode(bytes[i]);
        }
        return btoa(binary);
    }

    _base64ToArrayBuffer(base64) {
        const binary_string = atob(base64);
        const len = binary_string.length;
        const bytes = new Uint8Array(len);
        for (let i = 0; i < len; i++) {
            bytes[i] = binary_string.charCodeAt(i);
        }
        return bytes.buffer;
    }

    async init() {
      if (this.initPromise) return this.initPromise;
      
      this.initPromise = (async () => {
        await this.waitForThreeJS();
        await this.waitForRapier();
        await this.loadGLTFLoader();

        if (this.isInitialized) return;

        try {
          this.scene = new THREE.Scene();
          this.camera = new THREE.PerspectiveCamera(this.cameraFOV || 75, 480 / 360, 0.1, 1000);
          this.camera.zoom = this.cameraZoom || 1;
          this.camera.updateProjectionMatrix();
          this.camera.position.z = 5;

          // WebGPU 優先、非対応ブラウザは自動で WebGL にフォールバック
          this.renderer = await this._createRenderer();
          this.renderer.setSize(480, 360);
          this.renderer.setClearColor(0x000000, 0);
          this.renderer.shadowMap.enabled = true;
          this.renderer.shadowMap.type = THREE.PCFSoftShadowMap;

          // デフォルトのライトを追加
          const directionalLight = new THREE.DirectionalLight(0xffffff, 1.2);
          directionalLight.position.set(1, 1, 1);
          directionalLight.castShadow = true;
          this.scene.add(directionalLight);
          this.lights.set(1, directionalLight);

          const ambientLight = new THREE.AmbientLight(0x404040, 0.6);
          this.scene.add(ambientLight);
          this.lights.set(2, ambientLight);
          this.nextLightId = 3;
          
          this.initPhysicsWorld();

          this.isInitialized = true;
          this.setupImprovedOverlay();
          this.animate();

          console.log('3D extension with physics and collision detection initialized successfully');
        } catch (error) {
          console.error('3D initialization error:', error);
          this.initPromise = null;
          throw error;
        }
      })();
      
      return this.initPromise;
    }

    // フルスクリーン切り替え時に container を正しい親に移動し直す
    _reattachContainer() {
      if (!this.container) return;

      // フルスクリーン中かどうかを判定
      const fsEl = document.fullscreenElement || document.webkitFullscreenElement;

      let newParent = null;
      if (fsEl) {
        // フルスクリーン要素の中に Scratch canvas があるか確認
        if (fsEl.contains(this.stageCanvas)) {
          newParent = this.stageCanvas?.parentElement || fsEl;
        } else {
          // stageCanvas 自身がフルスクリーン要素になった場合
          newParent = fsEl.parentElement || document.body;
        }
      } else {
        // 通常画面に戻った：元の stageCanvas の親に戻す
        newParent = this.stageCanvas?.parentElement || null;
      }

      if (!newParent) return;
      if (this.container.parentNode === newParent) {
        // 親は同じ → サイズ・z-index だけ更新
        this.updateSizeAndPosition();
        // behind モードなら Scratch canvas の z-index を再パッチ
        if (this.renderOrder === 'behind') this._repatchZIndex();
        return;
      }

      newParent.style.position = newParent.style.position || 'relative';
      newParent.appendChild(this.container);
      this.updateSizeAndPosition();
      if (this.renderOrder === 'behind') this._repatchZIndex();
      console.log('[e3ot] container reattached for fullscreen change');
    }

    // Scratch canvas の z-index を behind モード用に再設定する
    _repatchZIndex() {
      const scratchRenderer = Scratch?.vm?.runtime?.renderer;
      const c = scratchRenderer?.canvas;
      if (c) {
        c.style.position = 'relative';
        c.style.zIndex   = '10';
      }
      // container 自体を最背面に
      if (this.container) this.container.style.zIndex = '0';
    }

    setupImprovedOverlay() {
      this.findAndSetupStageElement();

      this.container = document.createElement('div');
      this.container.style.cssText = 'position:absolute;top:0;left:0;width:100%;height:100%;pointer-events:none;z-index:10;overflow:hidden;';

      // 「後ろ」モード時に3Dの背面に敷く真っ白レイヤー（z-index:0 で最背面）
      this.whiteLayerCanvas = document.createElement('canvas');
      this.whiteLayerCanvas.style.cssText = 'position:absolute;top:0;left:0;width:100%;height:100%;display:none;z-index:0;pointer-events:none;';
      this.container.appendChild(this.whiteLayerCanvas);

      // 最終表示用2Dキャンバス（liteから移植）
      this.replacementCanvas = document.createElement('canvas');
      this.replacementCanvas.style.cssText = 'position:absolute;top:0;left:0;width:100%;height:100%;display:block;z-index:1;';
      this.replacementContext = this.replacementCanvas.getContext('2d', { willReadFrequently: true, alpha: true });
      this.container.appendChild(this.replacementCanvas);

      // Three.jsレンダラー（非表示だが有効 - replacementCanvasに転写するため）
      this.renderer.domElement.style.cssText = 'position:absolute;top:0;left:0;width:100%;height:100%;opacity:0;pointer-events:none;z-index:0;';
      this.container.appendChild(this.renderer.domElement);

      // マスク用オフスクリーンキャンバス
      this.luminanceMaskCanvas = document.createElement('canvas');
      this.luminanceMaskContext = this.luminanceMaskCanvas.getContext('2d', { willReadFrequently: true });

      // 一時合成用キャンバス
      this.threeMaskedCanvas = document.createElement('canvas');
      this.threeMaskedContext = this.threeMaskedCanvas.getContext('2d');

      if (this.stageElement?.parentElement) {
        this.stageElement.parentElement.style.position = 'relative';
        this.stageElement.parentElement.appendChild(this.container);
      } else if (this.stageElement) {
        const parent = this.stageElement.parentElement || this.stageElement.parentNode;
        if (parent) {
          parent.style.position = 'relative';
          parent.appendChild(this.container);
        } else {
          document.body.appendChild(this.container);
        }
      } else {
        document.body.appendChild(this.container);
      }

      this.startImprovedSizeMonitoring();

      // 即時入力元検索（旗連打対策）
      setTimeout(() => {
        this.findLuminanceSource();
        this.updateSizeAndPosition();
      }, 100);

      console.log('Improved overlay setup complete (with replacement canvas)');
    }

    findAndSetupStageElement() {
      // TurboWarp固有のセレクタを優先（liteから移植）
      const selectors = [
        '[class*="stage-wrapper"] canvas',
        '[class*="Stage"] canvas',
        '.stage canvas',
        '#stage canvas',
        'canvas'
      ];
      
      for (const selector of selectors) {
        const elements = document.querySelectorAll(selector);
        for (const el of elements) {
          if (el.tagName === 'CANVAS') {
            const rect = el.getBoundingClientRect();
            const gl = el.getContext('webgl') || el.getContext('webgl2') || el.getContext('webgpu');
            if (rect.width > 200 && rect.height > 150 && gl) {
              this.stageCanvas = el;
              this.stageElement = el;
              console.log('Stage found:', rect.width, 'x', rect.height);
              return;
            }
          }
        }
      }
      
      // フォールバック
      const canvases = document.querySelectorAll('canvas');
      for (const c of canvases) {
        const rect = c.getBoundingClientRect();
        if (rect.width > 200 && rect.height > 150) {
          this.stageCanvas = c;
          this.stageElement = c;
          console.log('Stage fallback:', rect.width, 'x', rect.height);
          return;
        }
      }

      if (!this.stageCanvas) {
        console.warn('Could not find Scratch stage canvas. 3D overlay positioning may be incorrect.');
      }
    }

    startImprovedSizeMonitoring() {
      // 既存の監視をクリア
      if (this.resizeObserver) {
        this.resizeObserver.disconnect();
        this.resizeObserver = null;
      }
      if (this.positionUpdateInterval) {
        clearInterval(this.positionUpdateInterval);
        this.positionUpdateInterval = null;
      }
      // boundメソッドで同じ参照を使ってリスナーを正しく解除（バグ修正）
      if (!this._boundResizeHandler) {
        this._boundResizeHandler = () => { setTimeout(() => this.updateSizeAndPosition(), 50); };
      }
      window.removeEventListener('resize', this._boundResizeHandler);

      if (this.stageCanvas && window.ResizeObserver) {
        this.resizeObserver = new ResizeObserver(() => {
          this.updateSizeAndPosition();
        });
        this.resizeObserver.observe(this.stageCanvas);
        if (this.stageCanvas.parentElement) {
            this.resizeObserver.observe(this.stageCanvas.parentElement);
        }
      }

      this.positionUpdateInterval = setInterval(() => {
        this.updateSizeAndPosition();
        this.refreshLuminanceSource(); // 入力元も再検索（liteから移植）
      }, 500);

      window.addEventListener('resize', this._boundResizeHandler);

      // フルスクリーン切り替え時にcontainerを正しい親に付け直す
      if (!this._boundFullscreenHandler) {
        this._boundFullscreenHandler = () => {
          // 少し待ってDOMが落ち着いてから再配置
          setTimeout(() => this._reattachContainer(), 100);
          setTimeout(() => this._reattachContainer(), 400);
        };
      }
      document.removeEventListener('fullscreenchange',       this._boundFullscreenHandler);
      document.removeEventListener('webkitfullscreenchange', this._boundFullscreenHandler);
      document.addEventListener('fullscreenchange',          this._boundFullscreenHandler);
      document.addEventListener('webkitfullscreenchange',    this._boundFullscreenHandler);

      if (window.MutationObserver) {
          const observer = new MutationObserver((mutations) => {
              let shouldUpdate = false;
              for (const mutation of mutations) {
                  if (mutation.type === 'attributes' && (mutation.attributeName === 'style' || mutation.attributeName === 'class')) {
                      shouldUpdate = true;
                      break;
                  }
              }
              if (shouldUpdate) {
                  setTimeout(() => this.updateSizeAndPosition(), 10);
              }
          });

          if (this.stageCanvas) {
              observer.observe(this.stageCanvas, { attributes: true, attributeFilter: ['style', 'class'] });
              if (this.stageCanvas.parentElement) {
                  observer.observe(this.stageCanvas.parentElement, { attributes: true, attributeFilter: ['style', 'class'] });
              }
          }
      }
      
      setTimeout(() => this.updateSizeAndPosition(), 100);
    }

    // ============================================================
    // 距離LOD：コース等のオブジェクトを、カメラから遠いメッシュほど段階的に軽くする
    //   段階0 通常 / 1 影を切る / 2 ボックスに置き換え / 3 非表示
    // 判定はメッシュのワールドAABBまでの距離（巨大な地面でも近ければ「近い」と判定）。
    // ※ コースが動かない前提（登録時のAABBを使う）。動かした/追加した場合は、このブロックをもう一度呼ぶ。
    // ============================================================
    /** 距離と現在の段階から次の段階を決める（0.92倍のヒステリシスでちらつき防止） */
    _lodStage(dist, cur, d1, d2, d3) {
      const ds = [0, d1, d2, d3];
      let st = 0;
      for (let k = 1; k <= 3; k++) {
        if (!(ds[k] > 0)) continue;
        const thr = ds[k] * (cur >= k ? 0.92 : 1);
        if (dist >= thr) st = k;
      }
      return st;
    }

    _lodMeshColor(mesh) {
      const m = Array.isArray(mesh.material) ? mesh.material[0] : mesh.material;
      const c = new THREE.Color(1, 1, 1);
      if (m && m.color) c.copy(m.color);
      try {
        const img = m && m.map && m.map.image;
        if (img) {
          const cv = document.createElement('canvas'); cv.width = cv.height = 1;
          const g = cv.getContext('2d');
          g.imageSmoothingQuality = 'high';
          g.drawImage(img, 0, 0, 1, 1);          // 1x1に縮小＝平均色
          const d = g.getImageData(0, 0, 1, 1).data;
          c.r *= d[0] / 255; c.g *= d[1] / 255; c.b *= d[2] / 255;
        }
      } catch (e) { /* 汚染キャンバス等は無視（色のみ使う） */ }
      return c;
    }

    _lodMakeProxy(mesh) {
      try {
        const g = mesh.geometry;
        if (!g.boundingBox) g.computeBoundingBox();
        const b = g.boundingBox;
        if (!b || b.isEmpty()) return null;
        const size = b.getSize(new THREE.Vector3()).max(new THREE.Vector3(0.01, 0.01, 0.01));
        const ctr = b.getCenter(new THREE.Vector3());
        if (!this._lodBoxGeo) this._lodBoxGeo = new THREE.BoxGeometry(1, 1, 1);
        const px = new THREE.Mesh(this._lodBoxGeo, new THREE.MeshLambertMaterial({ color: this._lodMeshColor(mesh) }));
        px._lodProxy = true;
        px.castShadow = false; px.receiveShadow = false;
        mesh.updateMatrix();
        px.matrixAutoUpdate = false;
        px.matrix.copy(mesh.matrix)
          .multiply(new THREE.Matrix4().makeTranslation(ctr.x, ctr.y, ctr.z))
          .multiply(new THREE.Matrix4().makeScale(size.x, size.y, size.z));
        px.matrixWorldNeedsUpdate = true;
        px.visible = false;
        (mesh.parent || this.scene).add(px);
        return px;
      } catch (e) { console.warn('LOD proxy failed', e); return null; }
    }

    _lodApply(m, st) {
      const mesh = m.mesh;
      if (st >= 1) { mesh.castShadow = false; mesh.receiveShadow = false; }
      else { mesh.castShadow = m.cast; mesh.receiveShadow = m.recv; }
      if (st === 2) {
        if (m.proxy === undefined) m.proxy = this._lodMakeProxy(mesh);
        if (m.proxy) { mesh.visible = false; m.proxy.visible = true; }
        else mesh.visible = true;                      // 置き換えできなければそのまま表示
      } else if (st === 3) {
        mesh.visible = false;
        if (m.proxy) m.proxy.visible = false;
      } else {
        mesh.visible = true;
        if (m.proxy) m.proxy.visible = false;
      }
      m.stage = st;
    }

    _lodRelease(id) {
      const e = this._lod && this._lod.get(id);
      if (!e) return;
      for (const m of e.meshes) {
        m.mesh.castShadow = m.cast; m.mesh.receiveShadow = m.recv; m.mesh.visible = true;
        if (m.proxy) {
          if (m.proxy.parent) m.proxy.parent.remove(m.proxy);
          m.proxy.material.dispose();
        }
      }
      this._lod.delete(id);
    }

    _updateLod(dt) {
      this._lodAcc = (this._lodAcc || 0) + dt;
      if (this._lodAcc < 0.2) return;           // 判定は0.2秒ごと
      this._lodAcc = 0;
      if (!this.camera) return;
      const cam = this._lodCam || (this._lodCam = new THREE.Vector3());
      this.camera.getWorldPosition(cam);
      const zoomFactor = Math.max(0.1, (this.camera && this.camera.zoom) || 1);
      const fovFactor = Math.tan((75 * Math.PI / 180) / 2) / Math.tan((((this.camera && this.camera.fov) || 75) * Math.PI / 180) / 2);
      const effectiveZoom = zoomFactor * fovFactor;
      for (const e of this._lod.values()) {
        for (const m of e.meshes) {
          const st = this._lodStage(m.box.distanceToPoint(cam) / effectiveZoom, m.stage, e.d1, e.d2, e.d3);
          if (st !== m.stage) this._lodApply(m, st);
        }
      }
    }

    setDistanceLod(args) {
      if (!this.isInitialized) return;
      const id = Scratch.Cast.toNumber(args.ID);
      const obj = this.objects.get(id);
      if (!obj) return;
      if (!this._lod) this._lod = new Map();
      this._lodRelease(id);                      // 再設定時は一度元に戻してから登録し直す
      const wheels = new Set();
      const ws = this.wheelSets.get(id);
      if (ws) ['FL', 'FR', 'RL', 'RR'].forEach(k => (ws[k] || []).forEach(w => wheels.add(w)));
      if (ws && ws.handles) ws.handles.forEach(h => wheels.add(h.mesh));
      obj.updateWorldMatrix(true, true);
      const meshes = [];
      obj.traverse(c => {
        if (!c.isMesh || c._lodProxy || c.isSkinnedMesh || c.isInstancedMesh || !c.geometry || !c.visible || wheels.has(c)) return;
        const box = new THREE.Box3().setFromObject(c);
        if (box.isEmpty()) return;
        meshes.push({ mesh: c, box, stage: 0, cast: c.castShadow, recv: c.receiveShadow, proxy: undefined });
      });
      const nz = (v) => Math.max(0, Scratch.Cast.toNumber(v) || 0);
      this._lod.set(id, { d1: nz(args.D1), d2: nz(args.D2), d3: nz(args.D3), meshes });
      this._lodAcc = 1;                           // 次フレームで即判定
    }

    clearDistanceLod(args) {
      this._lodRelease(Scratch.Cast.toNumber(args.ID));
    }

    getDistanceLodStats(args) {
      const e = this._lod && this._lod.get(Scratch.Cast.toNumber(args.ID));
      if (!e) return '未設定';
      const c = [0, 0, 0, 0];
      e.meshes.forEach(m => c[m.stage]++);
      return `通常:${c[0]} 影オフ:${c[1]} ボックス:${c[2]} 非表示:${c[3]}`;
    }

    // ============================================================
    // 動きの補間（描画だけを滑らかにする。ゲーム内の座標・物理は一切変えない）
    //  ・物理ティア  : 物理ボディは「ひとつ前のステップ→最新のステップ」を accumulator/timeStep で補間
    //                  （フレーム間隔が60Hzとずれても/120Hz以上でも、位置が階段状にならない）
    //  ・スクリプトティア: 座標指定（リプレイ等）は、前回の書き換えとの間隔(D)をかけて現在の表示位置から
    //                  新しい座標へ滑らかに移動（1回分の遅れ）。テレポート（15m超）は即時反映
    //  描画の直前に obj.position/quaternion を差し替え、描画後に元の値へ戻す。
    // ============================================================
    _ipEnsure() { return this._ip || (this._ip = new Map()); }

    _ipCreate(obj) {
      const P = obj.position, Q = obj.quaternion;
      return {
        lp: P.clone(), lq: Q.clone(),            // 前フレームの本来の姿勢
        dp: P.clone(), dq: Q.clone(),            // 直近に表示した姿勢
        p0: P.clone(), q0: Q.clone(), p1: P.clone(), q1: Q.clone(),
        ap: P.clone(), aq: Q.clone(),            // 差し替え前の本来の姿勢（復元用）
        t1: 0, D: 0, hasT: false, ext: false, scriptUntil: -1, mod: false,
      };
    }

    /** 物理ステップの前：前フレーム以降にスクリプトが物理ボディの座標を書き換えたかを検出 */
    _interpPre() {
      const ip = this._ipEnsure();
      for (const id of this.physicsBodies.keys()) {
        const v = ip.get(id); if (!v) continue;
        const obj = this.objects.get(id); if (!obj) continue;
        if (!obj.position.equals(v.lp) || !obj.quaternion.equals(v.lq)) v.ext = true;
      }
    }

    _interpApply(alpha, dt) {
      const ip = this._ipEnsure();
      const C = this._ipClock, frameDt = this._ipFrameDt || 1 / 60;
      const dtNow = dt || frameDt;
      const mods = this._ipMods || (this._ipMods = []);
      mods.length = 0;
      for (const [id, obj] of this.objects) {
        let v = ip.get(id);
        if (!v) { v = this._ipCreate(obj); ip.set(id, v); }
        const P = obj.position, Q = obj.quaternion;
        const changed = !P.equals(v.lp) || !Q.equals(v.lq);   // 前フレームから本来の姿勢が変わったか
        v.ap.copy(P); v.aq.copy(Q);
        v.lp.copy(P); v.lq.copy(Q);

        const pd = this.physicsBodies.get(id);
        let dyn = false;
        if (pd && pd._ip) { try { dyn = !pd.rigidBody.isFixed(); } catch (e) { dyn = false; } }
        const isCar = this.carControllers.has(id);
        let applied = false;

        // ---- 物理ティア ----
        if (dyn && !v.ext && C >= v.scriptUntil) {
          const sp = pd._ip;
          const okP = P.x === sp.cp.x && P.y === sp.cp.y && P.z === sp.cp.z;
          const okQ = isCar || Q.equals(sp.cq);           // 車の向きはフレームごとに積分済みなので補間しない
          if (okP && okQ && sp.pp.distanceToSquared(sp.cp) < 100) {
            P.lerpVectors(sp.pp, sp.cp, alpha);
            if (!isCar) Q.copy(sp.pq).slerp(sp.cq, alpha);
            applied = true;
          }
        }

        // ---- スクリプトティア（座標指定・リプレイ等）----
        if (!applied) {
          if (v.ext && pd && pd._ip) {                    // 物理ボディ側の履歴も新しい座標に合わせる
            const sp = pd._ip;
            sp.pp.copy(v.ap); sp.cp.copy(v.ap); sp.pq.copy(v.aq); sp.cq.copy(v.aq);
          }
          const arrived = dyn ? v.ext : changed;
          if (arrived) {
            const interval = C - v.t1;
            if (v.hasT && interval > 0.004 && interval < 0.25) v.D = v.D ? v.D * 0.6 + interval * 0.4 : interval;
            if (!v.hasT || v.dp.distanceToSquared(v.ap) > 225) { v.p0.copy(v.ap); v.q0.copy(v.aq); }   // 初回/テレポートは即時
            else { v.p0.copy(v.dp); v.q0.copy(v.dq); }
            v.p1.copy(v.ap); v.q1.copy(v.aq);
            v.t1 = C; v.hasT = true;
            if (dyn) v.scriptUntil = C + 0.3;
          }
          // 更新間隔がフレームより明確に長い場合だけ補間（毎フレーム動くものはそのまま）
          if (v.hasT && v.D > (this._ipThr ?? 1.6) * frameDt && v.D <= 0.25) {
            // 検出したフレーム自身の分(dtNow)も進めて表示する。これが無いと検出フレームで止まり、次のフレームで倍動く
            const a = Math.min(1, Math.max(0, (C - v.t1 + dtNow) / (v.D * (this._ipK ?? 1.0))));
            if (a < 1) {
              P.lerpVectors(v.p0, v.p1, a);
              Q.copy(v.q0).slerp(v.q1, a);
              applied = true;
            }
          }
        }

        v.ext = false;
        v.dp.copy(P); v.dq.copy(Q);                       // 今フレームに表示する姿勢
        v.mod = applied;
        if (applied) mods.push(id);
      }
    }

    _interpRestore() {
      const mods = this._ipMods;
      if (!mods || !mods.length) return;
      const ip = this._ip;
      for (const id of mods) {
        const v = ip.get(id), obj = this.objects.get(id);
        if (!v || !obj) continue;
        obj.position.copy(v.ap); obj.quaternion.copy(v.aq);
        v.mod = false;
      }
      mods.length = 0;
    }

    /** 表示中の姿勢を反映したワールド行列（エフェクトの発生位置を見た目の車体に合わせる用） */
    _ipDisplayMatrix(id, obj) {
      const v = this._ip && this._ip.get(id);
      if (!v || this.interpolationEnabled === false) { obj.updateWorldMatrix(true, false); return obj.matrixWorld; }
      return new THREE.Matrix4().compose(v.dp, v.dq, obj.scale);
    }

    /**
     * 動きの補間のモード。
     *  weak  : 更新間隔がフレームの1.6倍超のものだけ補間（遅れ最小。従来動作）
     *  normal: 同じ周期の書き込みも補間し、新しい座標に着くまでの時間を1.5倍に
     *  strong: 同上で2.0倍（最もなめらか。表示の遅れは1〜2フレーム増える）
     */
    setMotionInterpolationMode(args) { this.setMotionInterpolation(args); }

    setMotionInterpolation(args) {
      const mode = Scratch.Cast.toString(args.MODE ?? args.ENABLE);   // 旧ブロックの on/off も受け付ける
      this.interpolationEnabled = mode !== 'off';
      if (mode === 'normal')      { this._ipThr = 0.9; this._ipK = 1.5; }
      else if (mode === 'strong') { this._ipThr = 0.9; this._ipK = 2.0; }
      else                        { this._ipThr = 1.6; this._ipK = 1.0; }   // weak / on
      if (!this.interpolationEnabled) this._interpRestore();
    }

    /** 描画解像度（%）を指定する。画面表示サイズはそのままで内部の描画ピクセル数だけ変わる。 */
    setRenderResolution(args) {
      const pct = Math.max(10, Math.min(200, Scratch.Cast.toNumber(args.PERCENT) || 100));
      this.renderScale = pct / 100;
      this.renderPixelated = Scratch.Cast.toString(args.UPSCALE) === 'pixel';
      // 表示されるのは replacementCanvas。拡大時の補間（なめらか/ドット風）を切り替える
      const ir = this.renderPixelated ? 'pixelated' : 'auto';
      [this.replacementCanvas, this.renderer && this.renderer.domElement].forEach(c => {
        if (c) c.style.imageRendering = ir;
      });
      this.updateSizeAndPosition();
    }

    getRenderResolution() {
      return Math.round((this.renderScale ?? 1) * 100);
    }

    updateSizeAndPosition() {
      if (!this.renderer || !this.camera || !this.container) return;
      
      let width = 480;
      let height = 360;
      let rect = null;

      if (this.stageCanvas) {
        rect = this.stageCanvas.getBoundingClientRect();
        width = rect.width;
        height = rect.height;
        
        width = Math.max(width, 100);
        height = Math.max(height, 100);

        const devicePixelRatio = window.devicePixelRatio || 1;
        const q = this.renderScale ?? 1;   // 描画解像度の倍率（setRenderResolution）
        const internalWidth = Math.max(16, Math.floor(width * devicePixelRatio * q));
        const internalHeight = Math.max(16, Math.floor(height * devicePixelRatio * q));

        this.renderer.setSize(internalWidth, internalHeight, false);
        this.renderer.domElement.style.width = width + 'px';
        this.renderer.domElement.style.height = height + 'px';

        // replacementCanvas / mask canvases のサイズ同期（liteから移植）
        [this.replacementCanvas, this.luminanceMaskCanvas, this.threeMaskedCanvas, this.whiteLayerCanvas].forEach(c => {
          if (c) {
            c.width = internalWidth;
            c.height = internalHeight;
            c.style.width = width + 'px';
            c.style.height = height + 'px';
          }
        });
      } else {
        const q2 = this.renderScale ?? 1;
        this.renderer.setSize(Math.max(16, Math.floor(width * q2)), Math.max(16, Math.floor(height * q2)), false);
        this.renderer.domElement.style.width = width + 'px';
        this.renderer.domElement.style.height = height + 'px';
      }

      this.camera.aspect = width / height;
      this.camera.updateProjectionMatrix();

      this.container.style.width = width + 'px';
      this.container.style.height = height + 'px';
      
      if (rect && this.stageElement) {
        // フルスクリーン中は container が stageCanvas の直近の親にいるはずなので
        // transform ではなく top/left で合わせる。親が同じなら offset=0 になる。
        const parentRect = this.container.parentElement
          ? this.container.parentElement.getBoundingClientRect()
          : { left: 0, top: 0 };
        const offsetLeft = rect.left - parentRect.left;
        const offsetTop  = rect.top  - parentRect.top;
        this.container.style.transform = `translate(${offsetLeft}px, ${offsetTop}px)`;
        
        // zIndexの調整
        if (this.zIndexMode === 'auto') {
            const zIndex = parseInt(this.stageCanvas.style.zIndex) || 0;
            if (this.renderOrder === 'overlay') {
                this.container.style.zIndex = Math.max(10, zIndex + 1);
            } else if (this.renderOrder === 'behind') {
                // clearColorパッチ方式: 3D canvasはScratch canvasの下
                this.container.style.zIndex = '0';
                // behind モードでは Scratch canvas が必ず上に来るよう保証
                this._repatchZIndex();
            } else { // back
                this.container.style.zIndex = '0';
            }
        }
      }
    }

    // ============================================
    // liteから移植: ルミナンスソース検索・デバッグ系
    // ============================================

    findLuminanceSource() {
      if (this.stageCanvas) {
        this.luminanceSourceCanvas = this.stageCanvas;
        console.log('Luminance source: stage canvas');
        return;
      }
      
      const canvases = Array.from(document.querySelectorAll('canvas')).filter(c => {
        return c !== this.replacementCanvas && c !== this.renderer?.domElement;
      });
      
      let webglCanvases = [];
      let otherCanvases = [];
      
      for (const c of canvases) {
        const rect = c.getBoundingClientRect();
        if (rect.width < 100 || rect.height < 100) continue;
        
        const gl = c.getContext('webgl') || c.getContext('webgl2');
        if (gl) {
          webglCanvases.push({ canvas: c, area: rect.width * rect.height, info: 'WebGL' });
        } else {
          otherCanvases.push({ canvas: c, area: rect.width * rect.height, info: '2D' });
        }
      }
      
      webglCanvases.sort((a, b) => b.area - a.area);
      otherCanvases.sort((a, b) => b.area - a.area);
      
      const candidates = [...webglCanvases, ...otherCanvases];
      
      if (candidates.length > 0) {
        this.luminanceSourceCanvas = candidates[0].canvas;
        console.log('Luminance source found:', candidates[0].info, 'area:', candidates[0].area);
        this.debugCanvasInfo(candidates[0].canvas);
      } else {
        console.warn('No suitable canvas found');
      }
    }

    refreshLuminanceSource() {
      if (!this.luminanceSourceCanvas || !this.luminanceSourceCanvas.parentElement) {
        this.findLuminanceSource();
      }
    }

    debugCanvasInfo(canvas) {
      try {
        const ctx = canvas.getContext('2d');
        if (!ctx) return;
        const width = canvas.width;
        const height = canvas.height;
        const sampleSize = 10;
        const imgData = ctx.getImageData(0, 0, sampleSize, sampleSize);
        const data = imgData.data;
        console.log('=== Canvas Debug Info ===');
        console.log('Canvas size:', width, 'x', height);
        let whiteCount = 0, blackCount = 0, grayCount = 0;
        for (let i = 0; i < data.length; i += 4) {
          const r = data[i], g = data[i+1], b = data[i+2];
          if (r > 240 && g > 240 && b > 240) whiteCount++;
          else if (r < 20 && g < 20 && b < 20) blackCount++;
          else grayCount++;
        }
        let totalBrightness = 0;
        for (let i = 0; i < data.length; i += 4) {
          totalBrightness += (data[i] + data[i+1] + data[i+2]) / 3;
        }
        console.log('White:', whiteCount, 'Black:', blackCount, 'Gray:', grayCount);
        console.log('Average brightness:', (totalBrightness / (data.length / 4)).toFixed(2));
      } catch (e) {
        console.error('Canvas debug error:', e);
      }
    }

    debugSourceCanvas() {
      if (!this.luminanceSourceCanvas) this.findLuminanceSource();
      if (this.luminanceSourceCanvas) {
        this.debugCanvasInfo(this.luminanceSourceCanvas);
      } else {
        console.warn('No source canvas found for debugging');
      }
    }

    // ============================================
    // liteから移植: ルミナンスマスク制御ブロック
    // ============================================

    enableLuminanceMask(args) {
      this.luminanceMaskEnabled = args.ENABLE === 'on';
      this.lastMaskData = null;
      this.luminanceMaskLastUpdate = 0;
      
      if (this.luminanceMaskEnabled) {
        this.findLuminanceSource();
        console.log('Luminance mask enabled, source:', this.luminanceSourceCanvas ? 'found' : 'not found');
        if (this.luminanceSourceCanvas) this.debugCanvasInfo(this.luminanceSourceCanvas);
      }
      
      if (this.container) {
        if (this.luminanceMaskEnabled) {
          this.container.style.filter = 'contrast(1.2) brightness(1.1)';
          this.container.style.mixBlendMode = 'normal';
          this.container.style.opacity = '1';
        } else {
          this.container.style.filter = 'none';
          this.container.style.mixBlendMode = this.currentBlendMode;
        }
      }
    }

    setLuminanceMaskThreshold(args) {
      this.luminanceMaskThreshold = Math.max(0, Math.min(1, Scratch.Cast.toNumber(args.THRESHOLD)));
      this.luminanceMaskLastUpdate = 0;
    }

    setLuminanceMaskFeather(args) {
      this.luminanceMaskFeather = Math.max(0, Math.min(1, Scratch.Cast.toNumber(args.FEATHER)));
      this.luminanceMaskLastUpdate = 0;
    }

    setLuminanceMaskUpdateInterval(args) {
      this.luminanceMaskUpdateIntervalMs = Math.max(10, Math.min(1000, Scratch.Cast.toNumber(args.INTERVAL)));
      console.log('Mask update interval set to:', this.luminanceMaskUpdateIntervalMs, 'ms');
    }

    debugMask(args) {
      this.maskDebugEnabled = args.ENABLE === 'on';
      console.log('Mask debug:', this.maskDebugEnabled ? 'ON' : 'OFF');
    }

    // ============================================
    // liteから移植: ルミナンスマスク処理
    // ============================================

    updateMask(width, height) {
      if (!this.luminanceSourceCanvas) {
        this.findLuminanceSource();
        if (!this.luminanceSourceCanvas) return false;
      }

      const now = performance.now();
      if (now - this.luminanceMaskLastUpdate < this.luminanceMaskUpdateIntervalMs) {
        return !!this.lastMaskData;
      }
      
      try {
        if (this.luminanceMaskCanvas.width !== width || this.luminanceMaskCanvas.height !== height) {
          this.luminanceMaskCanvas.width = width;
          this.luminanceMaskCanvas.height = height;
        }
        
        const ctx = this.luminanceMaskContext;
        ctx.clearRect(0, 0, width, height);
        ctx.drawImage(this.luminanceSourceCanvas, 0, 0, width, height);
        
        const imgData = ctx.getImageData(0, 0, width, height);
        const data = imgData.data;
        
        const threshold = Math.max(0.1, Math.min(1, this.luminanceMaskThreshold));
        const feather = Math.max(0.01, Math.min(0.5, this.luminanceMaskFeather));
        
        let maxLuminance = 0, sampleCount = 0, totalLuminance = 0;
        const step = Math.max(1, Math.floor(Math.sqrt(data.length / 4 / 5000)));
        
        for (let i = 0; i < data.length; i += step * 4) {
          const r = data[i], g = data[i+1], b = data[i+2];
          const stdLum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
          const maxLum = Math.max(r, g, b);
          const lum = (stdLum * 0.7 + maxLum * 0.3) / 255;
          if (lum > maxLuminance) maxLuminance = lum;
          totalLuminance += lum;
          sampleCount++;
        }
        
        const avgLuminance = totalLuminance / sampleCount;
        const adaptiveThreshold = Math.min(threshold, Math.max(0.15, avgLuminance * 1.2));
        const t0 = Math.max(0, adaptiveThreshold - feather);
        const t1 = Math.min(1, adaptiveThreshold + feather);
        
        let whitePixelCount = 0, visiblePixelCount = 0;
        
        for (let i = 0; i < data.length; i += 4) {
          const r = data[i], g = data[i+1], b = data[i+2];
          const stdLum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
          const maxLum = Math.max(r, g, b);
          let lum = (stdLum * 0.6 + maxLum * 0.4) / 255;
          lum = Math.pow(lum, 0.9);
          
          let alpha = 0;
          if (lum >= t1) {
            alpha = 1;
          } else if (lum > t0) {
            const t = (lum - t0) / (t1 - t0);
            alpha = t * t * (3 - 2 * t);
          }
          if (alpha < 0.05) alpha = 0;
          if (alpha > 0.95) alpha = 1;
          
          if (alpha > 0) visiblePixelCount++;
          if (lum > 0.7) whitePixelCount++;
          
          data[i] = 255; data[i+1] = 255; data[i+2] = 255;
          data[i+3] = Math.round(alpha * 255);
        }
        
        const visibilityRatio = visiblePixelCount / (data.length / 4);
        if (this.maskDebugEnabled) {
          console.log('Mask stats:', {
            threshold: adaptiveThreshold.toFixed(2), t0: t0.toFixed(2), t1: t1.toFixed(2),
            maxLum: maxLuminance.toFixed(2), avgLum: avgLuminance.toFixed(2),
            whitePixels: whitePixelCount, visibleRatio: (visibilityRatio * 100).toFixed(1) + '%'
          });
        }
        
        if (visibilityRatio < 0.005) {
          if (this.maskDebugEnabled) console.warn('Mask is empty! Showing all.');
          for (let i = 3; i < data.length; i += 4) data[i] = 255;
        }
        
        ctx.putImageData(imgData, 0, 0);
        this.lastMaskData = imgData;
        this.luminanceMaskLastUpdate = now;
        return true;
        
      } catch (e) {
        console.error('Mask update error:', e);
        return false;
      }
    }

    checkWhitePixels(args) {
      if (!this.luminanceSourceCanvas) {
        this.findLuminanceSource();
        if (!this.luminanceSourceCanvas) return 0;
      }
      
      try {
        const ctx = this.luminanceMaskContext;
        const width = this.luminanceSourceCanvas.width;
        const height = this.luminanceSourceCanvas.height;
        
        if (this.luminanceMaskCanvas.width !== width || this.luminanceMaskCanvas.height !== height) {
          this.luminanceMaskCanvas.width = width;
          this.luminanceMaskCanvas.height = height;
        }
        
        ctx.clearRect(0, 0, width, height);
        ctx.drawImage(this.luminanceSourceCanvas, 0, 0, width, height);
        
        const imgData = ctx.getImageData(0, 0, width, height);
        const data = imgData.data;
        const threshold = Math.max(0.1, Math.min(1, Scratch.Cast.toNumber(args.THRESHOLD || 0.7)));
        
        let whitePixelCount = 0;
        const totalPixels = data.length / 4;
        for (let i = 0; i < data.length; i += 4) {
          const brightness = (data[i] + data[i+1] + data[i+2]) / 3;
          if (brightness > (threshold * 255)) whitePixelCount++;
        }
        return Math.round((whitePixelCount / totalPixels) * 100);
        
      } catch (e) {
        console.error('White pixel check error:', e);
        return 0;
      }
    }

    _requestScratchSnapshot() {
      if (this._snapshotPending) return;
      const scratchRenderer = Scratch?.vm?.runtime?.renderer;
      if (!scratchRenderer?.requestSnapshot) return;
      this._snapshotPending = true;
      scratchRenderer.requestSnapshot((uri) => {
        this._snapshotPending = false;
        // ImageBitmapが使えればデコードを非同期・キャッシュして高速化
        if (window.createImageBitmap) {
          fetch(uri)
            .then(r => r.blob())
            .then(blob => createImageBitmap(blob))
            .then(bmp => { this._scratchSnapshotImg = bmp; })
            .catch(() => {
              // fallback: 通常のImage
              if (!this._scratchSnapshotImg || this._scratchSnapshotImg instanceof HTMLImageElement === false) {
                this._scratchSnapshotImg = new Image();
              }
              this._scratchSnapshotImg.src = uri;
            });
        } else {
          if (!this._scratchSnapshotImg) this._scratchSnapshotImg = new Image();
          this._scratchSnapshotImg.src = uri;
        }
      });
    }

    _renderBehind() {
      const w = this.replacementCanvas.width;
      const h = this.replacementCanvas.height;
      if (!w || !h) return;

      const ctx = this.replacementContext;

      // 1. 3D を奥に描く
      ctx.clearRect(0, 0, w, h);
      ctx.drawImage(this.renderer.domElement, 0, 0, w, h);

      const img = this._scratchSnapshotImg;
      if (!img) return;
      // ImageBitmap か Image かで完了判定が異なる
      if (img instanceof ImageBitmap === false && (!img.complete || !img.naturalWidth)) return;

      // 2. Scratch画面を背景除去してから前面に描く
      if (this.bgRemovalEnabled && this.bgRemovalColors.length > 0) {
        if (!this._bgRemovalCanvas ||
            this._bgRemovalCanvas.width !== w ||
            this._bgRemovalCanvas.height !== h) {
          this._bgRemovalCanvas = document.createElement('canvas');
          this._bgRemovalCanvas.width = w;
          this._bgRemovalCanvas.height = h;
          this._bgRemovalContext = this._bgRemovalCanvas.getContext('2d', { willReadFrequently: true });
        }
        const bCtx = this._bgRemovalContext;
        bCtx.clearRect(0, 0, w, h);
        bCtx.drawImage(img, 0, 0, w, h);

        const imgData = bCtx.getImageData(0, 0, w, h);
        const d = imgData.data;
        const colors = this.bgRemovalColors;

        for (let i = 0; i < d.length; i += 4) {
          const pr = d[i], pg = d[i+1], pb = d[i+2];
          let minAlpha = d[i+3]; // 複数色のうち最も透明にするものを採用

          for (const c of colors) {
            const dist = Math.max(
              Math.abs(pr - c.r),
              Math.abs(pg - c.g),
              Math.abs(pb - c.b)
            );
            const feather = Math.min(c.feather, c.tol);
            let a;
            if (dist <= c.tol - feather) {
              a = 0;
            } else if (dist <= c.tol) {
              const t = (dist - (c.tol - feather)) / feather;
              a = Math.round(d[i+3] * t);
            } else {
              continue; // この色には該当しない
            }
            if (a < minAlpha) minAlpha = a;
          }
          d[i+3] = minAlpha;
        }
        bCtx.putImageData(imgData, 0, 0);
        ctx.drawImage(this._bgRemovalCanvas, 0, 0, w, h);
      } else {
        ctx.drawImage(img, 0, 0, w, h);
      }
    }

    renderMasked() {
      if (!this.replacementContext || !this.replacementCanvas) return;
      
      const w = this.replacementCanvas.width;
      const h = this.replacementCanvas.height;
      if (!w || !h) return;

      const threeCanvas = this.renderer.domElement;
      const maskOk = this.updateMask(w, h);
      
      if (!maskOk || !this.luminanceMaskCanvas) {
        this.replacementContext.clearRect(0, 0, w, h);
        this.replacementContext.drawImage(threeCanvas, 0, 0, w, h);
        return;
      }
      
      if (!this.threeMaskedCanvas || this.threeMaskedCanvas.width !== w || this.threeMaskedCanvas.height !== h) {
        this.threeMaskedCanvas.width = w;
        this.threeMaskedCanvas.height = h;
        this.threeMaskedContext = this.threeMaskedCanvas.getContext('2d');
      }
      
      const tempCtx = this.threeMaskedContext;
      tempCtx.clearRect(0, 0, w, h);
      tempCtx.drawImage(threeCanvas, 0, 0, w, h);
      tempCtx.globalCompositeOperation = 'destination-in';
      tempCtx.drawImage(this.luminanceMaskCanvas, 0, 0, w, h);
      tempCtx.globalCompositeOperation = 'source-over';
      
      this.replacementContext.clearRect(0, 0, w, h);
      
      if (this.maskDebugEnabled) {
        this.replacementContext.drawImage(this.threeMaskedCanvas, 0, 0, w, h);
        this.replacementContext.fillStyle = 'rgba(255, 0, 0, 0.1)';
        this.replacementContext.fillRect(0, 0, w, h);
        this.replacementContext.strokeStyle = 'yellow';
        this.replacementContext.lineWidth = 1;
        this.replacementContext.strokeRect(w - w/4, 0, w/4, h/4);
        this.replacementContext.drawImage(this.luminanceMaskCanvas, w - w/4, 0, w/4, h/4);
      } else {
        this.replacementContext.drawImage(this.threeMaskedCanvas, 0, 0, w, h);
      }
    }

    animate(now) {
      if (!this.isInitialized || !this.enable3D) return;

      this.animationId = requestAnimationFrame(this._boundAnimate);

      // デルタタイム計算（初回・復帰後はスパイクしないようリセット）
      if (this._lastFrameTime === undefined) this._lastFrameTime = now;
      const rawDelta = (now - this._lastFrameTime) / 1000;
      this._lastFrameTime = now;
      const clampedDelta = Math.min(rawDelta, this.timeStep * 3);

      // 描画補間の時間管理
      const ipOn = this.interpolationEnabled !== false;
      this._ipClock = (this._ipClock || 0) + clampedDelta;
      this._ipFrameDt = this._ipFrameDt ? this._ipFrameDt * 0.9 + clampedDelta * 0.1 : clampedDelta;
      if (ipOn) this._interpPre();   // 物理ステップの前に「スクリプトによる座標書き換え」を検出

      // 固定タイムステップ物理（accumulatorパターン）
      if (this.physicsEnabled && this.world) {
        this._physicsAccumulator = (this._physicsAccumulator || 0) + clampedDelta;
        while (this._physicsAccumulator >= this.timeStep) {
          this.updatePhysics();
          this._physicsAccumulator -= this.timeStep;
        }
      }

      // 車コントローラー更新
      if (this.carControllers.size > 0) {
        this._updateAllCars(clampedDelta);
      }

      // 描画用の姿勢へ差し替え（物理ステップ間・座標指定間を補間）。描画後に元へ戻す
      if (ipOn) {
        const aIp = (this.physicsEnabled && this.world) ? Math.min(1, (this._physicsAccumulator || 0) / this.timeStep) : 1;
        this._interpApply(aIp, clampedDelta);
      }

      // エフェクト（スモーク・バックファイヤー）更新
      if (this._fx) this._updateEffects(clampedDelta);

      // 距離LOD（奥ほど軽く）
      if (this._lod && this._lod.size) this._updateLod(clampedDelta);

      // カメラフォロー：毎フレーム適用（Scratchティックと非同期でもガタつかない）
      if (this._cameraFollow) {
        const cf  = this._cameraFollow;
        const obj = this.objects.get(cf.id);
        if (obj) {
          // --- 目標姿勢を計算 ---
          // オブジェクトのY軸回転に角度オフセットを加えたQuaternionを計算
          // 向きオフセット（度→ラジアン）。順序 YXZ：水平(Y)を最初に、その向きで上下(X)、最後に傾き(Z)。
          // X・Zはユーザー向けに符号を反転（X＋=カメラが上がる / Z＋=時計回りに傾く）。X=Z=0 なら従来のY回転のみと同一。
          const D2R = Math.PI / 180;
          const rigOffset = new THREE.Quaternion().setFromEuler(
            new THREE.Euler(-(cf.angleX || 0) * D2R, (cf.angle || 0) * D2R, -(cf.angleZ || 0) * D2R, 'YXZ')
          );
          const _fc = this.carControllers.get(cf.id);
          const _baseQ = (_fc && _fc._lastTiltedQ && _fc._yawQ) ? _fc._yawQ : obj.quaternion;   // ボディ傾き中はヨーのみ
          const followQuat = _baseQ.clone().multiply(rigOffset);

          const offset = new THREE.Vector3(cf.ox, cf.oy, cf.oz);
          offset.applyQuaternion(followQuat);
          const targetPos = obj.position.clone().add(offset);

          // --- 遅延係数から平滑化ゲインを決定 ---
          // lag=0   → 即座にスナップ（従来通り）
          // lag=1   → 時定数 約1秒のゆっくり追従
          const lagVal = cf.lag ?? 0;
          let blend = 1.0;
          if (lagVal > 0) {
            const tau = 0.001 + lagVal * lagVal * 1.0;
            blend = 1 - Math.exp(-clampedDelta / tau);
          }

          // --- 初回はスナップ ---
          if (!cf._pos)  cf._pos  = targetPos.clone();
          if (!cf._quat) cf._quat = followQuat.clone();

          // --- 位置・回転を補間（位置はlerp、回転はslerp）---
          cf._pos.lerp(targetPos, blend);
          cf._quat.slerp(followQuat, blend);

          this.camera.position.copy(cf._pos);
          this.camera.quaternion.copy(cf._quat);
        }
      }


      // CSM: カメラ移動に合わせてシャドウ分割を毎フレーム更新
      if (this.csm && this.csmEnabled) {
        this.csm.update();
      }


      try {
        this.renderer.render(this.scene, this.camera);
      } finally {
        if (ipOn) this._interpRestore();   // 例外時も必ず元の姿勢へ戻す
      }

      // replacementCanvasに転写（liteから移植: blend modeとルミナンスマスクに対応）
      if (this.replacementContext && this.replacementCanvas) {
        if (this.luminanceMaskEnabled) {
          this.renderMasked();
        } else if (this.renderOrder === 'behind') {
          // clearColorパッチ方式: Scratch canvas が透明になっているので
          // replacementCanvas には 3D だけ描けばよい
          const w = this.replacementCanvas.width;
          const h = this.replacementCanvas.height;
          this.replacementContext.clearRect(0, 0, w, h);
          this.replacementContext.drawImage(this.renderer.domElement, 0, 0, w, h);

          // 3Dレイヤーの背面に背景レイヤーを描画（空グラデーション or 白）
          if (this.whiteLayerCanvas) {
            const wlCtx = this.whiteLayerCanvas.getContext('2d');
            if (wlCtx) {
              this.whiteLayerCanvas.width = w;
              this.whiteLayerCanvas.height = h;
              if (this.skyEnabled) {
                // 空色グラデーション
                // グラデーションがかかる高さ = h * skyGradientSize（0なら全面ベタ）
                const gradH = Math.min(1.0, Math.max(0.0, this.skyGradientSize));
                const stopY  = h * gradH; // ここより下は白
                // skyColor を RGB に分解して白(255,255,255)に向かうグラデを作る
                const hex = this.skyColor.replace('#', '');
                const sr = parseInt(hex.substring(0, 2), 16);
                const sg = parseInt(hex.substring(2, 4), 16);
                const sb = parseInt(hex.substring(4, 6), 16);
                // strength: 0=グラデなし(全面ベタ白) 〜 1=空色から白へフル
                const strength = Math.min(1.0, Math.max(0.0, this.skyGradientStrength));
                // グラデーション: 上端=空色(alpha=strength), 下端(stopY)=白
                const grad = wlCtx.createLinearGradient(0, 0, 0, stopY > 0 ? stopY : h);
                grad.addColorStop(0,   `rgba(${sr},${sg},${sb},1)`);
                grad.addColorStop(1,   `rgba(255,255,255,${1 - strength})`);
                // まず白で塗りつぶし
                wlCtx.fillStyle = '#ffffff';
                wlCtx.fillRect(0, 0, w, h);
                // グラデーションを上からstopYまで重ねる
                wlCtx.fillStyle = grad;
                wlCtx.fillRect(0, 0, w, stopY > 0 ? stopY : h);
              } else {
                wlCtx.fillStyle = '#ffffff';
                wlCtx.fillRect(0, 0, w, h);
              }
            }
          }
        } else {
          const w = this.replacementCanvas.width;
          const h = this.replacementCanvas.height;
          this.replacementContext.clearRect(0, 0, w, h);
          this.replacementContext.drawImage(this.renderer.domElement, 0, 0, w, h);
        }
      }
    }

    async addCube(args) {
      await this.init();
      if (!this.isInitialized || typeof THREE === 'undefined') return;

      const size = Scratch.Cast.toNumber(args.SIZE);
      const color = args.COLOR;

      const geometry = new THREE.BoxGeometry(size, size, size);
      const material = new THREE.MeshPhongMaterial({ 
        color: parseInt(color.slice(1), 16), 
        transparent: true, 
        opacity: 1 
      });
      
      const cube = new THREE.Mesh(geometry, material);
      cube.castShadow = true;
      cube.receiveShadow = true;
      this.scene.add(cube);
      
      const id = this.nextObjectId++;
      this.objects.set(id, cube);
      // CSMが有効なら新しいマテリアルにシェーダーチャンクを適用
      if (this.csm && this.csmEnabled) {
        const mats = Array.isArray(cube.material) ? cube.material : [cube.material];
        mats.forEach(m => this.csm.setupMaterial(m));
      }
      console.log(`立方体を追加しました (ID: ${id})`);
    }

    async addSphere(args) {
      await this.init();
      if (!this.isInitialized || typeof THREE === 'undefined') return;

      const radius = Scratch.Cast.toNumber(args.RADIUS);
      const color = args.COLOR;

      const geometry = new THREE.SphereGeometry(radius, 32, 32);
      const material = new THREE.MeshPhongMaterial({ 
        color: parseInt(color.slice(1), 16), 
        transparent: true, 
        opacity: 1 
      });
      
      const sphere = new THREE.Mesh(geometry, material);
      sphere.castShadow = true;
      sphere.receiveShadow = true;
      this.scene.add(sphere);
      
      const id = this.nextObjectId++;
      this.objects.set(id, sphere);
      // CSMが有効なら新しいマテリアルにシェーダーチャンクを適用
      if (this.csm && this.csmEnabled) {
        const mats = Array.isArray(sphere.material) ? sphere.material : [sphere.material];
        mats.forEach(m => this.csm.setupMaterial(m));
      }
      console.log(`球体を追加しました (ID: ${id})`);
    }

    async addCylinder(args) {
      await this.init();
      if (!this.isInitialized || typeof THREE === 'undefined') return;

      const radius = Scratch.Cast.toNumber(args.RADIUS);
      const height = Scratch.Cast.toNumber(args.HEIGHT);
      const color = args.COLOR;

      const geometry = new THREE.CylinderGeometry(radius, radius, height, 32);
      const material = new THREE.MeshPhongMaterial({ 
        color: parseInt(color.slice(1), 16), 
        transparent: true, 
        opacity: 1 
      });
      
      const cylinder = new THREE.Mesh(geometry, material);
      cylinder.castShadow = true;
      cylinder.receiveShadow = true;
      this.scene.add(cylinder);
      
      const id = this.nextObjectId++;
      this.objects.set(id, cylinder);
      // CSMが有効なら新しいマテリアルにシェーダーチャンクを適用
      if (this.csm && this.csmEnabled) {
        const mats = Array.isArray(cylinder.material) ? cylinder.material : [cylinder.material];
        mats.forEach(m => this.csm.setupMaterial(m));
      }
      console.log(`円柱を追加しました (ID: ${id})`);
    }

    async addPlane(args) {
      await this.init();
      if (!this.isInitialized || typeof THREE === 'undefined') return;

      const width = Scratch.Cast.toNumber(args.WIDTH);
      const height = Scratch.Cast.toNumber(args.HEIGHT);
      const color = args.COLOR;

      const geometry = new THREE.PlaneGeometry(width, height);
      const material = new THREE.MeshPhongMaterial({ 
        color: parseInt(color.slice(1), 16), 
        transparent: true, 
        opacity: 1, 
        side: THREE.DoubleSide 
      });
      
      const plane = new THREE.Mesh(geometry, material);
      plane.castShadow = true;
      plane.receiveShadow = true;
      this.scene.add(plane);
      
      const id = this.nextObjectId++;
      this.objects.set(id, plane);
      // CSMが有効なら新しいマテリアルにシェーダーチャンクを適用
      if (this.csm && this.csmEnabled) {
        const mats = Array.isArray(plane.material) ? plane.material : [plane.material];
        mats.forEach(m => this.csm.setupMaterial(m));
      }
      console.log(`平面を追加しました (ID: ${id})`);
    }

    setObjectPosition(args) {
      if (!this.isInitialized) return;
      const id = Scratch.Cast.toNumber(args.ID);
      const obj = this.objects.get(id);
      if (!obj) return;

      const x = Scratch.Cast.toNumber(args.X);
      const y = Scratch.Cast.toNumber(args.Y);
      const z = Scratch.Cast.toNumber(args.Z);

      obj.position.set(x, y, z);
      
      const physicsData = this.physicsBodies.get(id);
      if (physicsData) {
        const rb = physicsData.rigidBody;
        rb.setTranslation({ x, y, z }, true);
        rb.setLinvel({ x: 0, y: 0, z: 0 }, true);
        rb.setAngvel({ x: 0, y: 0, z: 0 }, true);
      }
    }

    moveObject(args) {
      if (!this.isInitialized) return;
      const id = Scratch.Cast.toNumber(args.ID);
      const obj = this.objects.get(id);
      if (!obj) return;

      obj.position.x += Scratch.Cast.toNumber(args.X);
      obj.position.y += Scratch.Cast.toNumber(args.Y);
      obj.position.z += Scratch.Cast.toNumber(args.Z);
      
      const physicsData = this.physicsBodies.get(id);
      if (physicsData) {
        const p = obj.position;
        physicsData.rigidBody.setTranslation({ x: p.x, y: p.y, z: p.z }, true);
      }
    }

    setObjectRotation(args) {
      if (!this.isInitialized) return;
      const id = Scratch.Cast.toNumber(args.ID);
      const obj = this.objects.get(id);
      if (!obj) return;

      obj.rotation.x = Scratch.Cast.toNumber(args.X) * (Math.PI/180);
      obj.rotation.y = Scratch.Cast.toNumber(args.Y) * (Math.PI/180);
      obj.rotation.z = Scratch.Cast.toNumber(args.Z) * (Math.PI/180);
      
      const physicsData = this.physicsBodies.get(id);
      if (physicsData) {
        const q = obj.quaternion;
        physicsData.rigidBody.setRotation({ x: q.x, y: q.y, z: q.z, w: q.w }, true);
        physicsData.rigidBody.setAngvel({ x: 0, y: 0, z: 0 }, true);
        physicsData._scratchControlledRot = true;
      }
    }

    setObjectRotationY(args) {
      if (!this.isInitialized) return;
      const id = Scratch.Cast.toNumber(args.ID);
      const obj = this.objects.get(id);
      if (!obj) return;

      const yRad = Scratch.Cast.toNumber(args.Y) * (Math.PI / 180);

      // Rapierの現在quaternionを取得してYのみ差し替え
      // YXZ順で分解：Y成分だけ指定値に、X/Z（地形傾き等）はそのまま維持
      const physicsData = this.physicsBodies.get(id);
      if (physicsData) {
        const rq = physicsData.rigidBody.rotation();
        const currentQuat = new THREE.Quaternion(rq.x, rq.y, rq.z, rq.w);
        const euler = new THREE.Euler().setFromQuaternion(currentQuat, 'YXZ');
        euler.y = yRad;
        obj.quaternion.setFromEuler(euler);

        const q = obj.quaternion;
        physicsData.rigidBody.setRotation({ x: q.x, y: q.y, z: q.z, w: q.w }, true);
        physicsData.rigidBody.setAngvel({ x: 0, y: 0, z: 0 }, true);
        physicsData._scratchControlledRot = true;
      } else {
        // 物理なしの場合も同様にYXZ分解でY差し替え
        const euler = new THREE.Euler().setFromQuaternion(obj.quaternion, 'YXZ');
        euler.y = yRad;
        obj.quaternion.setFromEuler(euler);
      }
    }

    rotateObject(args) {
      if (!this.isInitialized) return;
      const id = Scratch.Cast.toNumber(args.ID);
      const obj = this.objects.get(id);
      if (!obj) return;

      obj.rotation.x += Scratch.Cast.toNumber(args.X) * (Math.PI/180);
      obj.rotation.y += Scratch.Cast.toNumber(args.Y) * (Math.PI/180);
      obj.rotation.z += Scratch.Cast.toNumber(args.Z) * (Math.PI/180);
      
      const physicsData = this.physicsBodies.get(id);
      if (physicsData) {
        const q = obj.quaternion;
        physicsData.rigidBody.setRotation({ x: q.x, y: q.y, z: q.z, w: q.w }, true);
        physicsData.rigidBody.setAngvel({ x: 0, y: 0, z: 0 }, true);
        physicsData._scratchControlledRot = true;
      }
    }

    setObjectScale(args) {
      if (!this.isInitialized) return;
      const id = Scratch.Cast.toNumber(args.ID);
      const obj = this.objects.get(id);
      if (!obj) return;

      const x = Scratch.Cast.toNumber(args.X);
      const y = Scratch.Cast.toNumber(args.Y);
      const z = Scratch.Cast.toNumber(args.Z);

      obj.scale.set(x, y, z);
    }

    setObjectColor(args) {
      if (!this.isInitialized) return;
      const id = Scratch.Cast.toNumber(args.ID);
      const obj = this.objects.get(id);
      if (!obj) return;

      const color = parseInt(args.COLOR.slice(1), 16);
      
      obj.traverse((child) => {
        if (child instanceof THREE.Mesh && child.material) {
            // マテリアルをクローン（GroupはmaterialなしなのでTypeError対策）
            child.material = child.material.clone();

            if (child.material.color) {
                child.material.color.set(color);
            }
        }
      });
    }

    setObjectOpacity(args) {
      if (!this.isInitialized) return;
      const id = Scratch.Cast.toNumber(args.ID);
      const obj = this.objects.get(id);
      if (!obj) return;

      const opacity = Scratch.Cast.toNumber(args.OPACITY);
      
      obj.traverse((child) => {
        if (child instanceof THREE.Mesh && child.material) {
            // マテリアルをクローン（GroupはmaterialなしなのでTypeError対策）
            child.material = child.material.clone();

            // GLTF由来の透明設定(alphaMode=BLEND等)を保持する。不透明度<1のときだけ透明を追加
            if (child.material.userData._origTransparent === undefined) child.material.userData._origTransparent = child.material.transparent;
            child.material.transparent = child.material.userData._origTransparent || opacity < 1;
            // GLTF由来の不透明度(baseColorFactorのα。ガラス等)を保持し、指定の透明度は掛け算にする
            if (child.material.userData._origOpacity === undefined) child.material.userData._origOpacity = child.material.opacity;
            child.material.opacity = child.material.userData._origOpacity * opacity;
        }
      });
    }

    setObjectBrightness(args) {
      if (!this.isInitialized) return;
      const id = Scratch.Cast.toNumber(args.ID);
      const obj = this.objects.get(id);
      if (!obj) return;

      const brightness = Scratch.Cast.toNumber(args.BRIGHTNESS);
      
      obj.traverse((child) => {
        if (child instanceof THREE.Mesh && child.material) {
            // マテリアルをクローン（GroupはmaterialなしなのでTypeError対策）
            child.material = child.material.clone();

            if (child.material.emissive) {
                child.material.emissive.setRGB(brightness, brightness, brightness);
            } else if (child.material.color) {
               // Emissiveがない場合はAmbientLightとColorの調整で代用 (簡易的)
               const newColor = child.material.color.clone().multiplyScalar(1 + brightness);
               child.material.color.set(newColor);
            }
        }
      });
    }

    removeObject(args) {
      if (!this.isInitialized) return;
      const id = Scratch.Cast.toNumber(args.ID);
      const obj = this.objects.get(id);
      if (!obj) return;

      // 距離LODの置き換えボックスを先に撤去（共有ジオメトリの破棄を避ける）
      this._lodRelease(id);
      if (this._ip) this._ip.delete(id);

      // 物理エンジンから削除
      this.removePhysicsFromObject(args); 

      // シーンから削除し、ジオメトリとマテリアルをクリーンアップ
      this.scene.remove(obj);
      obj.traverse((child) => {
        if (child instanceof THREE.Mesh) {
          if (child.geometry) {
            child.geometry.dispose();
          }
          if (Array.isArray(child.material)) {
            child.material.forEach(material => material.dispose());
          } else if (child.material) {
            child.material.dispose();
          }
        }
      });
      this.objects.delete(id);
      
      console.log(`オブジェクト ${id} を削除しました`);
    }

    /**
     * 追尾カメラの向きオフセット x(上下)/z(傾き) だけを設定する。既存の追尾ブロック（y=向きオフセット）はそのまま使える。
     * 値は保持され、追尾ブロックが（毎フレーム）呼び直されても維持される。追尾中なら即反映。
     */
    setCameraFollowAngleXZ(args) {
      this._followAngleXZ = { x: Scratch.Cast.toNumber(args.AX), z: Scratch.Cast.toNumber(args.AZ) };
      if (this._cameraFollow) {
        this._cameraFollow.angleX = this._followAngleXZ.x;
        this._cameraFollow.angleZ = this._followAngleXZ.z;
      }
    }

    /** 向きオフセット x/y/z 版（旧ブロックと同じ処理。旧ブロックは引数に AX/AZ が無く、0として扱われる） */
    followObjectWithCameraXYZ(args) {
      this.followObjectWithCamera(args);
    }

    followObjectWithCamera(args) {
      if (!this.camera) return;
      const id  = Scratch.Cast.toNumber(args.ID);
      const obj = this.objects.get(id);
      if (!obj) return;

      // 遅延（0=即座に追従 / 1に近いほど強い遅延）
      const lag = Math.max(0, Math.min(1, Scratch.Cast.toNumber(args.LAG ?? 0)));

      // x/z は引数があればそれを、無ければ（旧ブロック・空欄）保持値を使う
      const has = (v) => v !== undefined && v !== null && v !== '';
      const keep = this._followAngleXZ || { x: 0, z: 0 };
      const hasX = has(args.AX), hasZ = has(args.AZ);

      // 追尾先を登録するだけ。実際のカメラ移動はanimate()で毎フレーム行う
      this._cameraFollow = {
        id,
        angle: Scratch.Cast.toNumber(args.ANGLE),    // y: 水平方向（従来どおり）
        angleX: hasX ? Scratch.Cast.toNumber(args.AX) : keep.x,   // x: 上下（＋でカメラが上がる）
        angleZ: hasZ ? Scratch.Cast.toNumber(args.AZ) : keep.z,   // z: 傾き（＋でカメラが時計回りに傾く）
        ox: Scratch.Cast.toNumber(args.X),
        oy: Scratch.Cast.toNumber(args.Y),
        oz: Scratch.Cast.toNumber(args.Z),
        lag,
        // 追従用の内部状態（初回は目標にスナップ）
        _pos: null,
        _quat: null,
      };
    }

    setCameraFollowLag(args) {
      if (!this._cameraFollow) return;
      const lag = Math.max(0, Math.min(1, Scratch.Cast.toNumber(args.LAG)));
      this._cameraFollow.lag = lag;
    }

    stopFollowingWithCamera() {
      this._cameraFollow = null;
    }

    setCameraPosition(args) {
      if (!this.isInitialized) return;
      this.camera.position.set(
        Scratch.Cast.toNumber(args.X),
        Scratch.Cast.toNumber(args.Y),
        Scratch.Cast.toNumber(args.Z)
      );
    }

    moveCamera(args) {
      if (!this.isInitialized) return;
      this.camera.position.x += Scratch.Cast.toNumber(args.X);
      this.camera.position.y += Scratch.Cast.toNumber(args.Y);
      this.camera.position.z += Scratch.Cast.toNumber(args.Z);
    }

    setCameraRotation(args) {
      if (!this.isInitialized) return;
      this.camera.rotation.x = Scratch.Cast.toNumber(args.X) * (Math.PI/180);
      this.camera.rotation.y = Scratch.Cast.toNumber(args.Y) * (Math.PI/180);
      this.camera.rotation.z = Scratch.Cast.toNumber(args.Z) * (Math.PI/180);
    }

    lookAtObject(args) {
      if (!this.isInitialized) return;
      const id = Scratch.Cast.toNumber(args.ID);
      const obj = this.objects.get(id);
      if (!obj) return;
      
      this.camera.lookAt(obj.position);
    }

    lookAtPosition(args) {
      if (!this.isInitialized) return;
      this.camera.lookAt(
        new THREE.Vector3(
          Scratch.Cast.toNumber(args.X),
          Scratch.Cast.toNumber(args.Y),
          Scratch.Cast.toNumber(args.Z)
        )
      );
    }

    setCameraZoom(args) {
      const zoom = Math.max(0.05, Math.min(50, Scratch.Cast.toNumber(args.ZOOM)));
      this.cameraZoom = zoom;
      if (this.camera) {
        this.camera.zoom = zoom;
        this.camera.updateProjectionMatrix();
        this._lodAcc = 1;
      }
    }

    changeCameraZoom(args) {
      const delta = Scratch.Cast.toNumber(args.DELTA);
      const baseZoom = this.camera ? this.camera.zoom : (this.cameraZoom || 1);
      const zoom = Math.max(0.05, Math.min(50, baseZoom + delta));
      this.cameraZoom = zoom;
      if (this.camera) {
        this.camera.zoom = zoom;
        this.camera.updateProjectionMatrix();
        this._lodAcc = 1;
      }
    }

    setCameraFOV(args) {
      const fov = Math.max(5, Math.min(160, Scratch.Cast.toNumber(args.FOV)));
      this.cameraFOV = fov;
      if (this.camera) {
        this.camera.fov = fov;
        this.camera.updateProjectionMatrix();
        this._lodAcc = 1;
      }
    }

    getCameraZoom() {
      const z = this.camera ? this.camera.zoom : (this.cameraZoom || 1);
      return Math.round(z * 1000) / 1000;
    }

    getCameraFOV() {
      const f = this.camera ? this.camera.fov : (this.cameraFOV || 75);
      return Math.round(f * 1000) / 1000;
    }

    set3DDepth(args) {
      const depth = args.DEPTH;
      this.renderOrder = (depth === 'front' ? 'overlay' : (depth === 'behind' ? 'behind' : 'back'));
      this.zIndexMode = 'auto';

      if (this.container) {
        if (depth === 'front') {
          this.container.style.zIndex = '100';
          this._restoreScratchClearColor();
          if (this.whiteLayerCanvas) this.whiteLayerCanvas.style.display = 'none';
        } else if (depth === 'behind') {
          // 3D canvasをScratch canvasの下に置き、ScratchのWebGL背景を透明化
          this.container.style.zIndex = '0';
          this._patchScratchClearColor();
          if (this.whiteLayerCanvas) this.whiteLayerCanvas.style.display = 'block';
        } else { // back
          this.container.style.zIndex = '0';
          this._restoreScratchClearColor();
          this.zIndexMode = 'manual';
          if (this.whiteLayerCanvas) this.whiteLayerCanvas.style.display = 'none';
        }
      }
      this.updateSizeAndPosition();
      console.log('3D depth set to:', depth);
    }

    setSkyColor(args) {
      this.skyColor    = args.COLOR || '#87CEEB';
      this.skyGradientStrength = Math.min(1.0, Math.max(0.0, Scratch.Cast.toNumber(args.STRENGTH)));
      this.skyGradientSize     = Math.min(1.0, Math.max(0.0, Scratch.Cast.toNumber(args.SIZE)));
      // 設定と同時に空を有効化
      this.skyEnabled = true;
      if (this.whiteLayerCanvas) this.whiteLayerCanvas.style.display = 'block';
      console.log(`[sky] color=${this.skyColor} strength=${this.skyGradientStrength} size=${this.skyGradientSize}`);
    }

    setSkyEnabled(args) {
      this.skyEnabled = (args.STATE === 'on');
      if (this.whiteLayerCanvas && this.renderOrder === 'behind') {
        this.whiteLayerCanvas.style.display = this.skyEnabled ? 'block' : 'none';
      }
      console.log(`[sky] enabled=${this.skyEnabled}`);
    }

  _patchScratchClearColor() {
    const scratchRenderer = Scratch?.vm?.runtime?.renderer;
    const gl = scratchRenderer?._gl;
    if (!gl) { console.warn('[e3ot] Scratch _gl not found'); return; }
    if (this._clearColorPatched) return;

    this._origClearColorFn = gl.clearColor.bind(gl);
    gl.clearColor = (r, g, b, a) => { this._origClearColorFn(0, 0, 0, 0); };
    this._origClearFn = gl.clear.bind(gl);
    gl.clear = (mask) => { this._origClearColorFn(0, 0, 0, 0); this._origClearFn(mask); };
    gl.clearColor(0, 0, 0, 0);
    this._clearColorPatched = gl;

    if (scratchRenderer.setBackgroundColor) {
      if (scratchRenderer._backgroundColor4f) {
        this._origBgColor4f = Array.from(scratchRenderer._backgroundColor4f);
      }
      if (scratchRenderer._backgroundColor3b) {
        this._origBgColor3b = Array.from(scratchRenderer._backgroundColor3b);
      }
      scratchRenderer.setBackgroundColor(0, 0, 0, 0);
    } else {
      if (scratchRenderer._backgroundColor4f) {
        this._origBgColor4f = Array.from(scratchRenderer._backgroundColor4f);
        scratchRenderer._backgroundColor4f[0] = 0;
        scratchRenderer._backgroundColor4f[1] = 0;
        scratchRenderer._backgroundColor4f[2] = 0;
        scratchRenderer._backgroundColor4f[3] = 0;
      }
      if (scratchRenderer._backgroundColor3b) {
        this._origBgColor3b = Array.from(scratchRenderer._backgroundColor3b);
        scratchRenderer._backgroundColor3b[0] = 0;
        scratchRenderer._backgroundColor3b[1] = 0;
        scratchRenderer._backgroundColor3b[2] = 0;
      }
    }

    const c = scratchRenderer.canvas;
    if (c) {
      this._origCanvasBg = c.style.background;
      c.style.background = 'transparent';
      this._origCanvasStyle = c.style.cssText;
      c.style.setProperty('background-color', 'transparent', 'important');

      this._origPosition = c.style.position;
      this._origZIndex = c.style.zIndex;
      c.style.position = 'relative';
      c.style.zIndex = '10';
    }

    console.log('[e3ot] bg patched: clearColor + setBackgroundColor + zIndex');
  }

  _restoreScratchClearColor() {
    const scratchRenderer = Scratch?.vm?.runtime?.renderer;
    const gl = scratchRenderer?._gl;
    if (this._clearColorPatched && gl) {
      if (this._origClearColorFn) {
        gl.clearColor = this._origClearColorFn;
        gl.clearColor(1, 1, 1, 1);
        this._origClearColorFn = null;
      }
      if (this._origClearFn) {
        gl.clear = this._origClearFn;
        this._origClearFn = null;
      }
      this._clearColorPatched = null;
    }
    
    if (this._origBgColor4f && scratchRenderer._backgroundColor4f) {
      if (scratchRenderer.setBackgroundColor) {
        const o = this._origBgColor4f[3] || 1;
        scratchRenderer.setBackgroundColor(
          this._origBgColor4f[0] / o,
          this._origBgColor4f[1] / o,
          this._origBgColor4f[2] / o,
          o
        );
      } else {
        this._origBgColor4f.forEach((v, i) => scratchRenderer._backgroundColor4f[i] = v);
      }
      this._origBgColor4f = null;
    }
    if (this._origBgColor3b && scratchRenderer._backgroundColor3b) {
      this._origBgColor3b.forEach((v, i) => scratchRenderer._backgroundColor3b[i] = v);
      this._origBgColor3b = null;
    }

    const c = scratchRenderer?.canvas;
    if (c) {
      if (this._origCanvasStyle !== undefined) {
        c.style.cssText = this._origCanvasStyle;
        this._origCanvasStyle = undefined;
      } else if (this._origCanvasBg !== undefined) {
        c.style.background = this._origCanvasBg;
        this._origCanvasBg = undefined;
      }

      if (this._origPosition !== undefined) {
        c.style.position = this._origPosition;
        this._origPosition = undefined;
      }
      if (this._origZIndex !== undefined) {
        c.style.zIndex = this._origZIndex;
        this._origZIndex = undefined;
      }
    }
    console.log('[e3ot] bg restored');
  }



    setBgRemoval(args) {
      this.bgRemovalEnabled = (args.STATE === 'on');
      console.log(`背景除去: ${this.bgRemovalEnabled}, 登録色数: ${this.bgRemovalColors.length}`);
    }

    addBgRemovalColor(args) {
      const hex = (args.COLOR || '#ffffff').replace('#', '');
      const r = parseInt(hex.substring(0, 2), 16) || 0;
      const g = parseInt(hex.substring(2, 4), 16) || 0;
      const b = parseInt(hex.substring(4, 6), 16) || 0;
      const tol = Math.max(0, Math.min(255, Scratch.Cast.toNumber(args.TOL)));
      const feather = Math.max(0, Math.min(tol, Scratch.Cast.toNumber(args.FEATHER)));
      this.bgRemovalColors.push({ r, g, b, tol, feather });
      console.log(`背景除去色追加: rgb(${r},${g},${b}) tol=${tol} feather=${feather} 合計${this.bgRemovalColors.length}色`);
    }

    clearBgRemovalColors() {
      this.bgRemovalColors = [];
      console.log('背景除去色クリア');
    }

    set3DOpacity(args) {
      const opacity = Scratch.Cast.toNumber(args.OPACITY);
      this.current3DOpacity = Math.max(0, Math.min(1, opacity));
      // liteから移植: containerに適用
      if (this.container) {
        this.container.style.opacity = this.current3DOpacity;
      }
    }

    setBlendMode(args) {
      const mode = args.MODE;
      const blendModeMap = {
        'normal': 'normal',
        'multiply': 'multiply',
        'screen': 'screen',
        'overlay': 'overlay',
        'soft-light': 'soft-light',
        'hard-light': 'hard-light',
        'difference': 'difference',
        'exclusion': 'exclusion'
      };
      
      this.currentBlendMode = blendModeMap[mode] || 'normal';
      // liteから移植: luminanceMaskが有効な場合はnormalを維持
      if (this.container) {
        this.container.style.mixBlendMode = this.luminanceMaskEnabled ? 'normal' : this.currentBlendMode;
      }
    }

    enable3DRendering(args) {
      const enable = args.ENABLE === 'on';
      this.enable3D = enable;
      
      if (this.container) {
          this.container.style.display = enable ? 'block' : 'none';
      }

      if (enable) {
          this.resume3D();
      } else {
          this.pause3D();
      }
      
      console.log('3D rendering:', enable ? 'ON' : 'OFF');
    }

    addLight(args) {
      if (!this.isInitialized) return;
      
      const type = args.TYPE;
      const color = parseInt(args.COLOR.slice(1), 16);
      const intensity = Scratch.Cast.toNumber(args.INTENSITY);
      
      let light;
      let lightId = this.nextLightId++;

      if (type === 'directional') {
        light = new THREE.DirectionalLight(color, intensity);
        light.position.set(1, 1, 1);
        light.castShadow = true;
      } else if (type === 'point') {
        light = new THREE.PointLight(color, intensity, 100);
        light.position.set(0, 10, 0);
        light.castShadow = true;
      } else if (type === 'ambient') {
        light = new THREE.AmbientLight(color, intensity);
      } else {
        console.warn('Unknown light type:', type);
        this.nextLightId--;
        return;
      }

      this.scene.add(light);
      this.lights.set(lightId, light);
      console.log(`${type} light added (ID: ${lightId})`);
    }

    setLightPosition(args) {
      if (!this.isInitialized) return;
      
      const id = Scratch.Cast.toNumber(args.ID);
      const light = this.lights.get(id);
      
      if (!light || !(light instanceof THREE.PointLight || light instanceof THREE.DirectionalLight)) {
        console.warn(`Light ID ${id} not found or is not a positional light.`);
        return;
      }
      
      light.position.set(
        Scratch.Cast.toNumber(args.X),
        Scratch.Cast.toNumber(args.Y),
        Scratch.Cast.toNumber(args.Z)
      );
    }

    async loadCSM() {
      if (this.csmLoaded) return;
      // three-csm は Three.js r128 と互換性があるバージョンを試みる
      // 失敗した場合は自前の FallbackCSM を使用
      try {
        const mod = await import('https://cdn.jsdelivr.net/npm/three-csm@1.1.2/build/three-csm.module.min.js');
        const Cls = mod.CSM || mod.default;
        if (typeof Cls === 'function') {
          this.CSMClass = Cls;
          this.csmLoaded = true;
          console.log('three-csm (library) loaded');
          return;
        }
      } catch (_) { /* fallthrough */ }
      // ライブラリが使えない環境向け：純粋な自前実装
      this.CSMClass = this._buildFallbackCSM();
      this.csmLoaded = true;
      console.log('three-csm (fallback) loaded');
    }

    /**
     * three-csm が利用できない環境向けの軽量フォールバック実装。
     * DirectionalLight を cascades 個生成し、各カスケードの near/far と
     * シャドウカメラ範囲をカメラの視錐台から毎フレーム計算する。
     */
    _buildFallbackCSM() {
      class FallbackCSM {
        constructor({ camera, parent, cascades, maxFar, shadowMapSize, lightDirection }) {
          this.camera        = camera;
          this.parent        = parent;
          this.cascades      = Math.max(1, Math.min(cascades, 4));
          this.maxFar        = maxFar;
          this.shadowMapSize = shadowMapSize;
          this.lightDir      = lightDirection
            ? lightDirection.clone().normalize()
            : new THREE.Vector3(-1, -2, -1).normalize();
          this.lights        = [];

          for (let i = 0; i < this.cascades; i++) {
            const light = new THREE.DirectionalLight(0xffffff, 1.2);
            light.castShadow = true;
            light.shadow.mapSize.set(this.shadowMapSize, this.shadowMapSize);
            light.shadow.bias = -0.0005;
            parent.add(light);
            parent.add(light.target);
            this.lights.push(light);
          }
          this.update();
        }

        // 毎フレーム呼ぶ：視錐台からカスケード分割を計算してシャドウカメラを更新
        update() {
          const cam    = this.camera;
          const near   = cam.near;
          const far    = Math.min(cam.far, this.maxFar);
          const lambda = 0.85; // 対数分割と均等分割の混合係数

          const splits = [];
          for (let i = 0; i <= this.cascades; i++) {
            const p   = i / this.cascades;
            const log = near * Math.pow(far / near, p);
            const uni = near + (far - near) * p;
            splits.push(lambda * log + (1 - lambda) * uni);
          }

          const getFrustumCorners = (nearD, farD) => {
            const tanHalfFov = Math.tan((cam.fov * Math.PI / 180) / 2);
            const aspect     = cam.aspect;
            const corners    = [];
            for (const z of [nearD, farD]) {
              const h = tanHalfFov * z;
              const w = h * aspect;
              for (const [sx, sy] of [[-1,-1],[1,-1],[-1,1],[1,1]]) {
                const v = new THREE.Vector3(sx * w, sy * h, -z);
                v.applyMatrix4(cam.matrixWorld);
                corners.push(v);
              }
            }
            return corners;
          };

          for (let i = 0; i < this.cascades; i++) {
            const corners = getFrustumCorners(splits[i], splits[i + 1]);
            const center  = new THREE.Vector3();
            corners.forEach(c => center.add(c));
            center.divideScalar(corners.length);

            // テクセルスナッピング（影のちらつき防止）
            let radius = 0;
            corners.forEach(c => { radius = Math.max(radius, center.distanceTo(c)); });
            const texelSize = (radius * 2) / this.shadowMapSize;
            center.x = Math.round(center.x / texelSize) * texelSize;
            center.y = Math.round(center.y / texelSize) * texelSize;
            center.z = Math.round(center.z / texelSize) * texelSize;

            const light = this.lights[i];
            light.position.copy(center).addScaledVector(this.lightDir, -radius * 2);
            light.target.position.copy(center);
            light.target.updateMatrixWorld();

            const sc = light.shadow.camera;
            sc.left = sc.bottom = -radius;
            sc.right = sc.top   =  radius;
            sc.near  = 0.1;
            sc.far   = radius * 6;
            sc.updateProjectionMatrix();
          }
        }

        // setupMaterial は不要（通常のshadow mapで動作）
        setupMaterial(_m) {}

        dispose() {
          this.lights.forEach(l => {
            this.parent.remove(l.target);
            this.parent.remove(l);
            if (l.shadow.map) l.shadow.map.dispose();
          });
          this.lights = [];
        }
      }
      return FallbackCSM;
    }

    async setupCSM(args) {
      await this.init();
      if (!this.isInitialized) return;

      if (!this.csmLoaded) {
        try { await this.loadCSM(); } catch(e) {
          console.error('CSM load failed:', e);
          return;
        }
      }

      const cascades = Math.max(1, Math.min(4, Math.round(Scratch.Cast.toNumber(args.CASCADES))));
      const maxFar   = Scratch.Cast.toNumber(args.DISTANCE);
      const mapSize  = Math.min(4096, Math.max(64,
                         Math.pow(2, Math.round(Math.log2(Scratch.Cast.toNumber(args.MAPSIZE))))));

      // 既存のCSMを破棄
      if (this.csm) {
        this.csm.dispose();
        this.csm = null;
      }

      // デフォルトDirectionalLight(ID:1)のシャドウを無効化（CSMが代替するため）
      const defaultLight = this.lights.get(1);
      if (defaultLight) {
        defaultLight.castShadow = false;
        defaultLight.visible    = false;
      }

      this.csm = new this.CSMClass({
        maxFar,
        cascades,
        shadowMapSize: mapSize,
        lightDirection: new THREE.Vector3(1, -1, 1).normalize(),
        camera:  this.camera,
        parent:  this.scene,
        mode:    'practical',
        shadowBias: 0.0001,
      });

      // 全メッシュにCSMマテリアル設定（ライブラリ版のみ必要、fallbackはno-op）
      this.scene.traverse(obj => {
        if (obj.isMesh && obj.material) {
          const mats = Array.isArray(obj.material) ? obj.material : [obj.material];
          mats.forEach(m => this.csm.setupMaterial(m));
          obj.castShadow    = true;
          obj.receiveShadow = true;
        }
      });

      this.csmEnabled = true;
      console.log(`CSM initialized: cascades=${cascades}, maxFar=${maxFar}, mapSize=${mapSize}`);
    }

    enableCSM(args) {
      const enable = args.ENABLE === 'on';
      this.csmEnabled = enable;
      if (this.csm) {
        this.csm.lights.forEach(l => { l.visible = enable; });
      }
      // デフォルトDirectionalLight(ID:1)との切り替え
      const defaultLight = this.lights.get(1);
      if (defaultLight) {
        defaultLight.castShadow = !enable;
        defaultLight.visible    = !enable;
      }
      console.log(`CSM ${enable ? 'enabled' : 'disabled'}`);
    }

    clearScene() {
      if (!this.isInitialized) return;
      
      // オブジェクトを削除
      const idsToDelete = Array.from(this.objects.keys());
      for (const id of idsToDelete) {
        this.removeObject({ ID: id });
      }
      this.nextObjectId = 1;
      
      // ライトを削除 (デフォルトライト1, 2は残す)
      const lightsToDelete = Array.from(this.lights.keys());
      for (const id of lightsToDelete) {
        const light = this.lights.get(id);
        if (id > 2) { // Keep default lights
          this.scene.remove(light);
          this.lights.delete(id);
        }
      }
      
      // 車コントローラー・ホイールセットをクリア
      this.carControllers.clear();
      this.wheelSets.clear();
      this._fxClear();   // スモーク・バックファイヤーの粒を破棄
      if (this._ip) this._ip.clear();
      if (this._lod) this._lod.clear();   // LOD登録はオブジェクトごと削除済み

      // 子メッシュワイヤーフレームをクリア
      for (const wire of this.meshWireframes.values()) {
        this.scene.remove(wire);
        wire.geometry.dispose();
      }
      this.meshWireframes.clear();

      // 物理エンジン関連をクリア
      if (this.world) {
          this.world = null;
          this.physicsBodies.clear();
          this.collisionPairs.clear();
          this.collisionHistory.clear();
          this.lastCollisionPartner.clear();
      }
      this.initPhysicsWorld(); // 物理ワールドを再初期化
      
      // デバッグメッシュをクリア
      const debugMeshesToDelete = Array.from(this.debugMeshes.keys());
      for (const id of debugMeshesToDelete) {
          const debugMesh = this.debugMeshes.get(id);
          this.scene.remove(debugMesh);
          this.debugMeshes.delete(id);
      }

      const defaultLights = new Map();
      if (this.lights.has(1)) defaultLights.set(1, this.lights.get(1));
      if (this.lights.has(2)) defaultLights.set(2, this.lights.get(2));
      this.lights = defaultLights;
      this.nextLightId = 3;
      
      console.log('3D scene cleared');
    }

    // ============================================================
    // 車コントローラー
    // ============================================================

    setupCar(args) {
      const id         = Scratch.Cast.toNumber(args.ID);
      const maxGears   = Math.max(1, Math.round(Scratch.Cast.toNumber(args.GEARS)));
      const gearMode   = args.GEARMODE || 'auto';       // 'auto' | 'semiauto'
      const steerSpeed = Scratch.Cast.toNumber(args.STEER_SPEED);
      const speedScale = Scratch.Cast.toNumber(args.SPEED_SCALE);
      const rpmLimit   = Scratch.Cast.toNumber(args.RPM_LIMIT);

      // ギアごとの速度上限テーブル
      // speedScale の絶対値でギア速度上限を生成（符号は進行方向に使う）
      const absScale = Math.abs(speedScale);
      const direction = speedScale >= 0 ? 1 : -1;  // 前進/後退方向
      // 1速の速度上限は倍率1のときと同じ（3m/s）に保ち、高ギア側へ素直に倍率を掛ける
      const gearSpeedLimits = [];
      for (let g = 1; g <= maxGears; g++) {
        const t = maxGears === 1 ? 1 : (g - 1) / (maxGears - 1);
        gearSpeedLimits.push(3 + t * (20 * absScale - 3));
      }

      // 入力状態追跡用
      this._initKeyListeners();

      // 車体中心（ピボット）をモデルのバウンディングボックスから計算
      let pivotLocal = new THREE.Vector3(0, 0, 0);
      try {
        const obj = this.objects.get(id);
        if (obj) {
          obj.updateMatrixWorld(true);
          const box = new THREE.Box3().setFromObject(obj);
          const centerWorld = box.getCenter(new THREE.Vector3());
          pivotLocal = obj.worldToLocal(centerWorld.clone());
          // 大きすぎる値は異常なのでリセット
          if (pivotLocal.length() > 20) pivotLocal.set(0, 0, 0);
          console.log(`Car ${id} pivotLocal = (${pivotLocal.x.toFixed(2)}, ${pivotLocal.y.toFixed(2)}, ${pivotLocal.z.toFixed(2)})`);
        }
      } catch (e) {
        console.warn('setupCar: pivot calculation failed', e);
      }

      this.carControllers.set(id, {
        id,
        maxGears,
        _pivotLocal: pivotLocal,
        gearMode,
        steerSpeed,
        speedScale,
        direction,   // +1=前進方向, -1=後退方向
        rpmLimit,
        gearSpeedLimits,
        // 動的状態
        gear: 1,
        speed: 0,
        steering: 0,
        rpm: 0,
        // セミオート用シフトアップ/ダウン待機
        _shiftUpPrev: false,
        _shiftDownPrev: false,
        manualShift: true,     // Q/E・パッドLB/RBでのシフトはデフォルト無効（shiftGearブロック使用時のみ）
        _input: { accel: 0, brake: 0, steer: 0, back: 0 },  // ブロック入力（clearCarInput まで保持）
        lowSpeedTurnBoost: 3,  // 低速時の旋回倍率（デフォルト3倍）
        brakePower: 15,        // ブレーキ力（デフォルト15）
        // --- リアルドリフト関連 ---
        drivetrain: 'FR',      // 'FR' | 'FF' | '4WD'
        awdFront: 0.4,         // 4WD時の前輪トルク配分 (0〜1)
        driftPhysics: false,   // true でリアルドリフト物理を使用
        gripFront: 1,          // 前輪グリップ倍率
        gripRear: 1,           // 後輪グリップ倍率
        counterSteerAssist: 0.3, // カウンターステア補助 (0=手動のみ / 1=全自動)
        counterSteerPriority: 0, // カウンター優先度 (0=手動と加算 / 1=ドリフト中は内側への手動舵を抑える)
        handbrake: 0,          // サイドブレーキ (0/1)
        wheelbaseOverride: 0,  // 0=モデルから自動推定
        // --- シンプル版ドリフトパラメータ ---
        yawDamping: 2.5,       // 慣性減衰（大=スピンしにくい / 小=よく回る）
        gripScale: 1.0,        // タイヤグリップ（小=滑りやすい）
        steerLimit: 1,         // 高速時のハンドル制限（0=なし / 1=標準 / 2=強い）
        // --- ボディ傾き（荷重移動の見た目）---
        tiltRoll: 3.5,         // ロール量 [度/G]（旋回で外側へ傾く）
        tiltPitch: 2,          // ピッチ量 [度/G]（ブレーキで前のめり・加速で後ろ下がり）
        tiltResponse: 1,       // 傾きの追従速さ（小=ゆったり / 大=きびきび）
        suspDroop: 50,         // サスペンションの最大の伸び [タイヤ半径の%]（傾き時に接地を保つ範囲）
        suspBump: 30,          // サスペンションの最大の縮み [タイヤ半径の%]
      });

      console.log(`Car controller set on object ${id}: ${maxGears} gears, mode=${gearMode}`);
    }

    removeCar(args) {
      const id = Scratch.Cast.toNumber(args.ID);
      const _car = this.carControllers.get(id);
      if (_car) this._removeWheelColliders(_car);
      this.carControllers.delete(id);
      this.wheelSets.delete(id);
      if (this._fx) { this._fx.smokeEmit.delete(id); this._fx.smokeStyle.delete(id); }
      console.log(`Car controller removed from object ${id}`);
    }

    // ============================================================
    // ホイールメッシュ管理
    // ============================================================

    /** オブジェクト配下の全 Mesh 名をカンマ区切りで返す */
    getChildMeshNames(args) {
      const id  = Scratch.Cast.toNumber(args.ID);
      const obj = this.objects.get(id);
      if (!obj) return '';
      const names = [];
      obj.traverse(child => {
        if (child.isMesh && child.name) names.push(child.name);
      });
      return names.join(', ');
    }

    /**
     * 指定した子メッシュの上に緑ワイヤーフレームをオーバーレイ表示する
     * ENABLE='on'  → ワイヤー生成（既存なら再利用）して表示
     * ENABLE='off' → 非表示
     */
    showMeshWireframe(args) {
      const id       = Scratch.Cast.toNumber(args.ID);
      const meshName = Scratch.Cast.toString(args.MESH_NAME).trim();
      const enable   = args.ENABLE === 'on';
      const key      = `${id}::${meshName}`;
      const obj      = this.objects.get(id);
      if (!obj) { console.warn(`showMeshWireframe: object ${id} not found`); return; }

      if (!enable) {
        // 非表示
        const wire = this.meshWireframes.get(key);
        if (wire) wire.visible = false;
        return;
      }

      // 既に存在すれば再表示して終了
      if (this.meshWireframes.has(key)) {
        this.meshWireframes.get(key).visible = true;
        return;
      }

      // 対象メッシュを名前で検索
      let targetMesh = null;
      obj.traverse(child => {
        if (child.isMesh && child.name === meshName) targetMesh = child;
      });
      if (!targetMesh) { console.warn(`showMeshWireframe: mesh "${meshName}" not found in object ${id}`); return; }

      // ワイヤーフレームメッシュを生成（ターゲットの子として追加することで位置・回転が自動追従）
      const wireMat  = new THREE.MeshBasicMaterial({
        color: 0x00ff00,
        wireframe: true,
        transparent: true,
        opacity: 0.8,
        depthTest: false,
      });
      const wireMesh = new THREE.Mesh(targetMesh.geometry, wireMat);
      wireMesh.renderOrder = 999; // 常に最前面

      // ターゲットメッシュの子として追加 → 位置・回転・スケールが自動追従
      targetMesh.add(wireMesh);
      this.meshWireframes.set(key, wireMesh);
      console.log(`Wireframe ON: object ${id} / mesh "${meshName}"`);
    }

    /** 指定メッシュをタイヤポジション (FL/FR/RL/RR) に割り当てる */
    /** ホイール設定を（未作成なら）作る。軸などの設定ブロックを先に呼んでも無視されない */
    _ensureWheelSet(id) {
      if (!this.wheelSets.has(id)) {
        this.wheelSets.set(id, {
          FL: [], FR: [], RL: [], RR: [],  // 複数メッシュ対応（配列）
          rotAxis: 'x',
          rotScale: 1,
          steerAxis: 'y',
          steerInvert: false,
          steerMaxDeg: 30,
          _rotFL: 0, _rotFR: 0, _rotRL: 0, _rotRR: 0,
          _initQuatFL: [], _initQuatFR: [], _initQuatRL: [], _initQuatRR: [],
        });
      }
      const ws = this.wheelSets.get(id);
      if (!ws._initQuatRL) ws._initQuatRL = [];
      if (!ws._initQuatRR) ws._initQuatRR = [];
      return ws;
    }

    /** 前輪の操舵軸（メッシュのローカル軸）を設定する */
    setSteerAxis(args) {
      const id = Scratch.Cast.toNumber(args.ID);
      const ax = Scratch.Cast.toString(args.AXIS);
      this._ensureWheelSet(id).steerAxis = (ax === 'x' || ax === 'z') ? ax : 'y';
    }

    /** 前輪の操舵方向を反転する */
    setSteerInvert(args) {
      const id = Scratch.Cast.toNumber(args.ID);
      this._ensureWheelSet(id).steerInvert = Scratch.Cast.toString(args.ENABLE) === 'on';
    }

    assignWheelMesh(args) {
      const id       = Scratch.Cast.toNumber(args.ID);
      const meshName = Scratch.Cast.toString(args.MESH_NAME).trim();
      const pos      = args.WHEEL_POS; // 'FL'|'FR'|'RL'|'RR'
      const obj      = this.objects.get(id);
      if (!obj) { console.warn(`assignWheelMesh: object ${id} not found`); return; }

      // 名前が一致するものをすべて拾う（同名メッシュが複数ある／グループ名を指定した場合も1輪にまとめる）
      // 一致したメッシュの子は親と一緒に動くので、個別には登録しない（二重回転を防ぐ）
      const found = [];
      const collect = (node, matched) => {
        const hit = matched || node.name === meshName;
        if (hit && node.isMesh) { found.push(node); return; }
        for (const ch of node.children) collect(ch, hit);
      };
      collect(obj, false);
      if (!found.length) { console.warn(`assignWheelMesh: mesh "${meshName}" not found in object ${id}`); return; }

      this._ensureWheelSet(id);
      const ws = this.wheelSets.get(id);

      for (const mesh of found) {
        if (ws[pos].includes(mesh)) continue;   // 同じメッシュの重複追加を防ぐ
        ws[pos].push(mesh);
        // 初期クォータニオンを保存（ステア・ローリングの基準。後輪も保存して前輪と同じ「ローカル軸」で回す）
        if (ws[pos].length === ws[`_initQuat${pos}`].length + 1) ws[`_initQuat${pos}`].push(mesh.quaternion.clone());
      }

      console.log(`Wheel ${pos} assigned: "${meshName}" on object ${id} (+${found.length}, total: ${ws[pos].length})`);
    }

    /** タイヤの回転軸を設定する ('x'|'y'|'z') */
    setWheelRotationAxis(args) {
      const id   = Scratch.Cast.toNumber(args.ID);
      const axis = args.AXIS;
      this._ensureWheelSet(id);
      this.wheelSets.get(id).rotAxis = axis;
    }

    /** タイヤ回転係数を設定する（大きいほど速く回る、デフォルト1） */
    setWheelRotationScale(args) {
      const id    = Scratch.Cast.toNumber(args.ID);
      const scale = Scratch.Cast.toNumber(args.SCALE);
      this._ensureWheelSet(id);
      this.wheelSets.get(id).rotScale = scale;
    }

    /** 前輪のステアリング最大角 (度) を設定する */
    setSteeringMeshAngle(args) {
      const id      = Scratch.Cast.toNumber(args.ID);
      const degrees = Scratch.Cast.toNumber(args.DEGREES);
      this._ensureWheelSet(id);
      this.wheelSets.get(id).steerMaxDeg = degrees;
    }

    /**
     * ハンドル（ハンドルバー）メッシュを設定する。
     * 前輪の舵角に比例して、指定した回転軸まわりに最大角まで傾ける。
     * 回転軸はメッシュのローカル軸 (X,Y,Z)。向きが逆なら軸の符号を反転する。
     * 同じメッシュを再設定すると軸・最大角だけ更新。別のメッシュなら追加。
     */
    setHandle(args) {
      const id       = Scratch.Cast.toNumber(args.ID);
      const meshName = Scratch.Cast.toString(args.MESH_NAME).trim();
      const obj      = this.objects.get(id);
      if (!obj) { console.warn(`setHandle: object ${id} not found`); return; }

      let found = null;
      obj.traverse(child => { if (child.isMesh && child.name === meshName) found = child; });
      if (!found) { console.warn(`setHandle: mesh "${meshName}" not found in object ${id}`); return; }

      const axis = new THREE.Vector3(
        Scratch.Cast.toNumber(args.AX),
        Scratch.Cast.toNumber(args.AY),
        Scratch.Cast.toNumber(args.AZ)
      );
      if (axis.lengthSq() < 1e-12) { console.warn('setHandle: 回転軸が (0,0,0) です'); return; }
      axis.normalize();
      const maxRad = Math.abs(Scratch.Cast.toNumber(args.DEG)) * Math.PI / 180;

      const ws = this._ensureWheelSet(id);
      if (!ws.handles) ws.handles = [];
      const ex = ws.handles.find(h => h.mesh === found);
      if (ex) {
        ex.axis = axis; ex.maxRad = maxRad;
      } else {
        ws.handles.push({ mesh: found, initQuat: found.quaternion.clone(), axis, maxRad });
      }
    }

    /** ハンドル設定を全解除（メッシュは初期の向きに戻す） */
    clearHandles(args) {
      const ws = this.wheelSets.get(Scratch.Cast.toNumber(args.ID));
      if (!ws || !ws.handles) return;
      for (const h of ws.handles) h.mesh.quaternion.copy(h.initQuat);
      ws.handles = [];
    }

    /** タイヤごとの半径を指定する（ワールド単位。0以下で自動計算に戻す） */
    setWheelRadius(args) {
      const ws = this._ensureWheelSet(Scratch.Cast.toNumber(args.ID));
      const pos = Scratch.Cast.toString(args.WHEEL_POS);
      if (!['FL', 'FR', 'RL', 'RR'].includes(pos)) return;
      (ws.radius || (ws.radius = {}))[pos] = Math.max(0, Scratch.Cast.toNumber(args.RADIUS));
    }

    /** 判定に使うタイヤの半径（指定があればその値、なければメッシュから自動計算。未割り当ては0） */
    getWheelRadius(args) {
      const id = Scratch.Cast.toNumber(args.ID);
      const ws = this.wheelSets.get(id), obj = this.objects.get(id);
      const pos = Scratch.Cast.toString(args.WHEEL_POS);
      if (!ws) return 0;
      let r = (ws.radius && ws.radius[pos]) || 0;
      if (!r && obj && ws[pos] && ws[pos].length) {
        const g = this._suspGeom(obj, ws, pos, ws[pos], ws.rotAxis || 'x');
        if (g.ok) r = g.r * obj.scale.y;
      }
      return Math.round(r * 1000) / 1000;
    }

    /** タイヤの累積回転度(度)を取得。前=FL/FR、後=RL/RR */
    getWheelRotation(args) {
      const ws = this.wheelSets.get(Scratch.Cast.toNumber(args.ID));
      if (!ws) return 0;
      const front = Scratch.Cast.toString(args.END) !== 'rear';
      const rad = front ? (ws._rotFL ?? ws._rotFR ?? 0) : (ws._rotRL ?? ws._rotRR ?? 0);
      return Math.round(rad * 180 / Math.PI * 1000) / 1000;
    }

    /** 前輪の現在の舵角(度)。見た目に適用した値（右が正） */
    getFrontWheelSteer(args) {
      const ws = this.wheelSets.get(Scratch.Cast.toNumber(args.ID));
      if (!ws) return 0;
      return Math.round((ws._steerRad || 0) * 180 / Math.PI * 1000) / 1000;
    }

    /** タイヤの累積回転度(度)を書き換える。前=FL+FR、後=RL+RR */
    setWheelRotation(args) {
      const ws = this._ensureWheelSet(Scratch.Cast.toNumber(args.ID));
      const rad = Scratch.Cast.toNumber(args.DEG) * Math.PI / 180;
      if (Scratch.Cast.toString(args.END) === 'rear') { ws._rotRL = rad; ws._rotRR = rad; }
      else { ws._rotFL = rad; ws._rotFR = rad; }
    }

    /** 前輪の舵角(度)を書き換える（リプレイモード中のみ描画に反映） */
    setFrontWheelSteer(args) {
      const ws = this._ensureWheelSet(Scratch.Cast.toNumber(args.ID));
      ws._steerSet = Scratch.Cast.toNumber(args.DEG) * Math.PI / 180;
    }

    /** タイヤリプレイモード: ONの間は自動の回転蓄積・操舵計算を止め、設定値をそのまま描画 */
    setWheelReplayMode(args) {
      const ws = this._ensureWheelSet(Scratch.Cast.toNumber(args.ID));
      const on = Scratch.Cast.toString(args.ENABLE) === 'on';
      if (on && !ws._replay) ws._steerSet = ws._steerRad || 0;   // ONにした瞬間の角度から始める（飛びを防ぐ）
      ws._replay = on;
    }

    /** リアルドリフト物理のON/OFF */
    setDriftPhysics(args) {
      const car = this.carControllers.get(Scratch.Cast.toNumber(args.ID));
      if (!car) { console.warn('setDriftPhysics: no car controller'); return; }
      car.driftPhysics = Scratch.Cast.toString(args.ENABLE) === 'on';
      // 状態をリセット（現在の物理速度から再スタート）
      car._wvx = undefined; car._wvz = undefined; car._ds = undefined; car._wbAuto = undefined;
      car._spinF = 0; car._spinR = 0; car._hbCur = 0; car._steerVisualRad = undefined;
    }

    /** 駆動方式 FR / FF / 4WD */
    setDrivetrain(args) {
      const car = this.carControllers.get(Scratch.Cast.toNumber(args.ID));
      if (!car) { console.warn('setDrivetrain: no car controller'); return; }
      const d = Scratch.Cast.toString(args.DRIVE);
      car.drivetrain = (d === 'FF' || d === '4WD') ? d : 'FR';
    }

    /** 4WDの前輪トルク配分 (%) */
    setAwdSplit(args) {
      const car = this.carControllers.get(Scratch.Cast.toNumber(args.ID));
      if (!car) return;
      car.awdFront = Math.max(0, Math.min(1, Scratch.Cast.toNumber(args.PERCENT) / 100));
    }

    /** 前後のタイヤグリップ倍率 */
    setAxleGrip(args) {
      const car = this.carControllers.get(Scratch.Cast.toNumber(args.ID));
      if (!car) return;
      car.gripFront = Math.max(0.1, Math.min(3, Scratch.Cast.toNumber(args.FRONT)));
      car.gripRear  = Math.max(0.1, Math.min(3, Scratch.Cast.toNumber(args.REAR)));
    }

    /** カウンターステア補助 0=手動のみ / 1=全自動 */
    setCounterSteerAssist(args) {
      const car = this.carControllers.get(Scratch.Cast.toNumber(args.ID));
      if (!car) return;
      car.counterSteerAssist = Math.max(0, Math.min(1, Scratch.Cast.toNumber(args.STRENGTH)));
    }

    /** カウンターステア優先度 0=手動と加算 / 1=ドリフト中は内側への手動舵を抑えてカウンター優先 */
    setCounterSteerPriority(args) {
      const car = this.carControllers.get(Scratch.Cast.toNumber(args.ID));
      if (!car) return;
      car.counterSteerPriority = Math.max(0, Math.min(1, Scratch.Cast.toNumber(args.VALUE)));
      console.log(`Car ${car.id} counterSteerPriority = ${car.counterSteerPriority}`);
    }

    /** 慣性減衰を設定（小=よく回る / 大=安定） */
    setYawDamping(args) {
      const car = this.carControllers.get(Scratch.Cast.toNumber(args.ID));
      if (!car) return;
      car.yawDamping = Math.max(0, Scratch.Cast.toNumber(args.VALUE));
      console.log(`Car ${car.id} yawDamping = ${car.yawDamping}`);
    }

    /** タイヤグリップを設定（小=滑りやすい / 大=グリップ） */
    setSteerLimit(args) {
      const car = this.carControllers.get(Scratch.Cast.toNumber(args.ID));
      if (!car) { console.warn('setSteerLimit: no car controller'); return; }
      car.steerLimit = Math.max(0, Math.min(5, Scratch.Cast.toNumber(args.VALUE)));
      console.log(`Car ${car.id} steerLimit = ${car.steerLimit}`);
    }

    setBodyTilt(args) {
      const car = this.carControllers.get(Scratch.Cast.toNumber(args.ID));
      if (!car) { console.warn('setBodyTilt: no car controller'); return; }
      car.tiltRoll     = Math.max(0, Math.min(15, Scratch.Cast.toNumber(args.ROLL)));
      car.tiltPitch    = Math.max(0, Math.min(10, Scratch.Cast.toNumber(args.PITCH)));
      car.tiltResponse = Math.max(0.2, Math.min(5, Scratch.Cast.toNumber(args.RESPONSE) || 1));
      console.log(`Car ${car.id} bodyTilt roll=${car.tiltRoll} pitch=${car.tiltPitch} response=${car.tiltResponse}`);
    }

    setSuspensionTravel(args) {
      const car = this.carControllers.get(Scratch.Cast.toNumber(args.ID));
      if (!car) { console.warn('setSuspensionTravel: no car controller'); return; }
      car.suspDroop = Math.max(0, Math.min(200, Scratch.Cast.toNumber(args.DROOP)));
      car.suspBump  = Math.max(0, Math.min(200, Scratch.Cast.toNumber(args.BUMP)));
      console.log(`Car ${car.id} suspension droop=${car.suspDroop}% bump=${car.suspBump}%`);
    }

    /**
     * ホイール(メッシュ群)の接地計算用ジオメトリをキャッシュして返す。
     * すべて「車オブジェクトのローカル座標」で扱う（obj 自身の姿勢・傾きは含めない）。
     *  c: タイヤ中心 / r: 半径 / a: 幅の半分 / u0: 車軸方向
     */
    _suspGeom(obj, ws, pos, meshes, axisName) {
      const key = meshes.map(m => m.uuid).join(',') + '|' + axisName;
      ws._susp = ws._susp || {};
      let c = ws._susp[pos];
      // 半径の手動指定（ワールド単位）があれば、自動計算値の代わりに使う
      const applyRadius = (g) => {
        const manual = ws.radius && ws.radius[pos];
        if (g.ok) g.r = manual > 0 ? manual / (Math.abs(obj.scale.y) || 1) : g.autoR;
        return g;
      };
      if (c && c.key === key) return applyRadius(c);
      const initQuats = ws[`_initQuat${pos}`] || [];
      const lo = new THREE.Vector3(Infinity, Infinity, Infinity), hi = new THREE.Vector3(-Infinity, -Infinity, -Infinity);
      const items = [];
      let u0 = null;
      const axisLocal = new THREE.Vector3(axisName === 'x' ? 1 : 0, axisName === 'y' ? 1 : 0, axisName === 'z' ? 1 : 0);
      for (let i = 0; i < meshes.length; i++) {
        const mesh = meshes[i];
        // obj の直下までの親チェーンの行列（obj 自身は含めない）
        const chain = []; let n = mesh.parent;
        while (n && n !== obj) { chain.push(n); n = n.parent; }
        if (!n) continue;                       // obj の子孫ではない
        const M = new THREE.Matrix4();
        for (let k = chain.length - 1; k >= 0; k--) { chain[k].updateMatrix(); M.multiply(chain[k].matrix); }
        if (!mesh.userData._suspP0) mesh.userData._suspP0 = mesh.position.clone();   // 休止位置（ずらす前）
        const q0 = initQuats[i] || mesh.quaternion;
        const Mm = M.clone().multiply(new THREE.Matrix4().compose(mesh.userData._suspP0, q0, mesh.scale));
        // 割り当てたメッシュとその子メッシュ(タイヤがホイールの子など)を、まとめて1つの外形にする
        const addBounds = (node, mat) => {
          if (node.geometry) {
            if (!node.geometry.boundingBox) node.geometry.computeBoundingBox();
            const bb = node.geometry.boundingBox;
            for (let k = 0; k < 8; k++) {
              const v = new THREE.Vector3(k & 1 ? bb.max.x : bb.min.x, k & 2 ? bb.max.y : bb.min.y, k & 4 ? bb.max.z : bb.min.z).applyMatrix4(mat);
              lo.min(v); hi.max(v);
              (items.corners || (items.corners = [])).push(v);
            }
          }
          for (const ch of node.children) { ch.updateMatrix(); addBounds(ch, mat.clone().multiply(ch.matrix)); }
        };
        addBounds(mesh, Mm);
        if (!u0) u0 = axisLocal.clone().applyQuaternion(q0).transformDirection(M);   // 車軸（obj ローカル）
        const lin = new THREE.Matrix3().setFromMatrix4(M).invert();
        items.push({ mesh, p0: mesh.userData._suspP0, lin });
      }
      if (!items.length || !u0) { c = { key, ok: false }; ws._susp[pos] = c; return c; }
      let umin = Infinity, umax = -Infinity;
      for (const v of items.corners) { const d = v.dot(u0); if (d < umin) umin = d; if (d > umax) umax = d; }
      c = {
        key, ok: true, items, u0,
        c: lo.clone().add(hi).multiplyScalar(0.5),
        autoR: (hi.y - lo.y) / 2,
        a: (umax - umin) / 2,
      };
      ws._susp[pos] = c;
      return applyRadius(c);
    }

    setWheelGround(args) {
      const car = this.carControllers.get(Scratch.Cast.toNumber(args.ID));
      if (!car) { console.warn('setWheelGround: no car controller'); return; }
      car.wheelGround = (args.ENABLE === 'on');
      console.log(`Car ${car.id} wheelGround = ${car.wheelGround}`);
    }

    setWheelCollision(args) {
      const id  = Scratch.Cast.toNumber(args.ID);
      const car = this.carControllers.get(id);
      if (!car) { console.warn('setWheelCollision: no car controller'); return; }
      car.wheelCollide = (args.ENABLE === 'on');
      if (!car.wheelCollide) this._removeWheelColliders(car);
      console.log(`Car ${car.id} wheelCollide = ${car.wheelCollide}`);
    }

    /** 割り当て済みのホイール(FL/FR/RL/RR)ごとのジオメトリ一覧 */
    _wheelGeoms(obj, ws) {
      const out = [];
      for (const pos of ['FL', 'FR', 'RL', 'RR']) {
        const m = ws[pos];
        if (!m || !m.length) continue;
        const g = this._suspGeom(obj, ws, pos, m, ws.rotAxis || 'x');
        if (g.ok) out.push({ pos, g });
      }
      return out;
    }

    _removeWheelColliders(car) {
      if (car._wheelCols && this.world) {
        for (const h of car._wheelCols) {
          try { const c = this.world.getCollider(h); if (c) this.world.removeCollider(c, true); } catch (e) {}
        }
      }
      car._wheelCols = null;
      car._wheelColSig = null;
    }

    /**
     * ホイール衝突判定：各タイヤの位置・半径・幅に合わせた円柱コライダーを車の RigidBody に付ける。
     * - 地面は接地レイ(サスペンション)が担当するので、タイヤ半径の96%にして平地では地面に触れないようにする
     * - 摩擦0・密度0（走行物理・質量に影響しない）。縁石や壁に当たったときだけ効く
     */
    _syncWheelColliders(id, car, obj) {
      const pd = this.physicsBodies.get(id), ws = this.wheelSets.get(id);
      if (!pd || !ws || !this.world || !this.RAPIER) return;
      const geoms = this._wheelGeoms(obj, ws);
      const sc = obj.scale;
      const sig = geoms.map(w => `${w.pos}:${w.g.key}:${w.g.r.toFixed(4)}:${w.g.a.toFixed(4)}`).join('|')
        + `|${sc.x.toFixed(4)},${sc.y.toFixed(4)},${sc.z.toFixed(4)}|${pd.rigidBody.handle}`;
      if (car._wheelCols && car._wheelColSig === sig) return;
      this._removeWheelColliders(car);
      car._wheelCols = [];
      for (const { g } of geoms) {
        const r  = Math.max(0.01, g.r * sc.y * 0.96);
        const hh = Math.max(0.01, g.a * sc.y);
        const border = Math.min(r, hh) * 0.25;
        let desc;
        try { desc = this.RAPIER.ColliderDesc.roundCylinder(Math.max(0.005, hh - border), Math.max(0.01, r - border), border); }
        catch (e) { desc = this.RAPIER.ColliderDesc.cylinder(hh, r); }
        const q = new THREE.Quaternion().setFromUnitVectors(new THREE.Vector3(0, 1, 0), g.u0);   // 円柱の軸(Y)を車軸へ
        desc.setTranslation(g.c.x * sc.x, g.c.y * sc.y, g.c.z * sc.z)
            .setRotation({ x: q.x, y: q.y, z: q.z, w: q.w })
            .setFriction(0).setRestitution(0).setDensity(0);
        const col = this.world.createCollider(desc, pd.rigidBody);
        car._wheelCols.push(col.handle);
      }
      car._wheelColSig = sig;
      console.log(`Car ${id} wheel colliders: ` + (geoms.map(({ pos, g }) =>
        `${pos}(r=${(g.r * sc.y).toFixed(2)}, center=${g.c.clone().multiply(sc).toArray().map(v => v.toFixed(2)).join('/')})`).join(' ') || 'none'));
    }

    /** タイヤ直下の地面の高さ(ワールドY)。範囲内に地面が無ければ null */
    _wheelGroundY(car, obj, pd, g, Rr) {
      if (!this.world || !this.RAPIER || !pd) return null;
      const s = obj.scale.y;
      const cw = g.c.clone().multiply(obj.scale).applyQuaternion(Rr).add(obj.position);   // 休止姿勢でのタイヤ中心
      const bumpW  = (car.suspBump  ?? 30) / 100 * g.r * s;
      const droopW = (car.suspDroop ?? 50) / 100 * g.r * s;
      const oy = cw.y + bumpW;
      const hit = this.world.castRayAndGetNormal(
        new this.RAPIER.Ray({ x: cw.x, y: oy, z: cw.z }, { x: 0, y: -1, z: 0 }),
        bumpW + g.r * s + droopW, true,
        undefined, undefined, undefined, pd.rigidBody      // 自分の車(ボディ・ホイールコライダー)は除外
      );
      // 距離のプロパティ名: Rapier 0.12 は toi、0.13 以降は timeOfImpact
      const dist = hit ? (hit.timeOfImpact ?? hit.toi) : undefined;
      return Number.isFinite(dist) ? oy - dist : null;
    }

    /**
     * タイヤの接地：サスペンションの最大の伸び(縮み)の範囲で、タイヤを車体の上下方向にずらす。
     *  - ボディのロール/ピッチ中は、休止時と同じ高さにタイヤの底を保つ
     *  - ホイール接地判定ON：実際の地面(段差・坂)までレイで測り、タイヤごとに伸縮する
     */
    _applyWheelSuspension(id, obj, car, ws, pos, meshes, axisName) {
      const g = this._suspGeom(obj, ws, pos, meshes, axisName);
      if (!g.ok) return;
      const tilted = !!(car._lastTiltedQ && car._yawQ);
      const groundOn = !!car.wheelGround;
      let e = 0;
      if (tilted || groundOn) {
        const Rr = tilted ? car._yawQ : obj.quaternion, Rf = obj.quaternion;
        const _v = this._suspV || (this._suspV = new THREE.Vector3());
        const yr = _v.copy(g.c).applyQuaternion(Rr).y;
        const yf = _v.copy(g.c).applyQuaternion(Rf).y;
        const uy = _v.copy(g.u0).applyQuaternion(Rf).y;
        const yy = Math.max(0.3, _v.set(0, 1, 0).applyQuaternion(Rf).y);
        // 傾き後のタイヤ最下点＝中心 - (r*√(1-uy²) + a*|uy|)。休止時の最下点＝ 中心 - r
        const bottomNow = g.r * Math.sqrt(Math.max(0, 1 - uy * uy)) + g.a * Math.abs(uy);
        const droop = (car.suspDroop ?? 50) / 100 * g.r;   // 下方向(伸び)の上限
        const bump  = (car.suspBump  ?? 30) / 100 * g.r;   // 上方向(縮み)の上限
        let targetY = yr - g.r + bottomNow;                // 平らな地面を仮定：休止時と同じ高さに最下点を置く
        let air = false;
        if (groundOn) {
          const gy = this._wheelGroundY(car, obj, this.physicsBodies.get(id), g, Rr);
          if (gy === null) air = true;                     // 届く範囲に地面なし：最大まで伸ばしてぶら下げる
          else targetY = (gy - obj.position.y) / obj.scale.y + bottomNow;
        }
        e = air ? -droop : (targetY - yf) / yy;
        e = Math.max(-droop, Math.min(bump, e));
      }
      if (g.lastE === 0 && e === 0) return;
      g.lastE = e;
      for (const it of g.items) {
        const d = new THREE.Vector3(0, e, 0).applyMatrix3(it.lin);
        it.mesh.position.copy(it.p0).add(d);
      }
    }

    /**
     * 荷重移動によるボディの傾き（ロール＝左右 / ピッチ＝前後）。
     * 見た目だけを傾ける（Rapier へはヨーのみの向きを渡す）ので、走行物理・当たり判定には影響しない。
     * 毎フレームの冒頭で _updateAllCars が前フレームの傾きを外してから計算する。
     */
    _applyBodyTilt(car, obj, dt) {
      const rg = car.tiltRoll ?? 3.5, pg = car.tiltPitch ?? 2, resp = car.tiltResponse ?? 1;
      let t = car._tilt;
      if (!t) t = car._tilt = { roll: 0, rollV: 0, pitch: 0, pitchV: 0 };
      const D2R = Math.PI / 180;
      const dp = !!car.driftPhysics;
      const ayG = dp ? Math.max(-1.6, Math.min(1.6, car._ayG || 0)) : 0;   // 左が正
      const axG = dp ? Math.max(-1.2, Math.min(1.2, car._axG || 0)) : 0;   // 前が正
      // 目標角：旋回は外側へ傾く / ブレーキ(ax<0)は前のめり(ピッチ+) / 加速は後ろ下がり
      const rollT  = Math.max(-25, Math.min(25,  rg * ayG)) * D2R;
      const pitchT = Math.max(-15, Math.min(15, -pg * axG)) * D2R;
      // 減衰ばね（少しだけオーバーシュートして「ふわっ」と動く）
      const w = 2 * Math.PI * 1.8 * Math.max(0.1, resp), z = 0.5;
      const n = Math.max(1, Math.min(10, Math.ceil(dt * w / 0.4)));
      const h = dt / n;
      for (let i = 0; i < n; i++) {
        t.rollV  += (w * w * (rollT  - t.roll)  - 2 * z * w * t.rollV)  * h;
        t.roll   += t.rollV * h;
        t.pitchV += (w * w * (pitchT - t.pitch) - 2 * z * w * t.pitchV) * h;
        t.pitch  += t.pitchV * h;
      }
      if (Math.abs(t.roll) < 1e-4 && Math.abs(t.pitch) < 1e-4 && Math.abs(rollT) < 1e-4 && Math.abs(pitchT) < 1e-4) {
        car._lastTiltedQ = null;   // 傾き無し：姿勢には触れない
        return;
      }
      // モデルの前方向は +z（direction=-1 のときは -z）。ロールは前後軸(z)まわり、ピッチは左右軸(x)まわり
      const sgn = car.direction || 1;
      if (!car._yawQ) { car._yawQ = new THREE.Quaternion(); car._lastTiltedQ = new THREE.Quaternion(); car._tiltQ = new THREE.Quaternion(); car._tiltQ2 = new THREE.Quaternion(); }
      if (!car._lastTiltedQ) car._lastTiltedQ = new THREE.Quaternion();
      car._yawQ.copy(obj.quaternion);
      car._tiltQ.setFromAxisAngle(this._AX_X || (this._AX_X = new THREE.Vector3(1, 0, 0)), sgn * t.pitch);
      car._tiltQ2.setFromAxisAngle(this._AX_Z || (this._AX_Z = new THREE.Vector3(0, 0, 1)), sgn * t.roll);
      obj.quaternion.multiply(car._tiltQ).multiply(car._tiltQ2);
      car._lastTiltedQ.copy(obj.quaternion);
      car._tiltActive = true;
    }

    setDriftGrip(args) {
      const car = this.carControllers.get(Scratch.Cast.toNumber(args.ID));
      if (!car) return;
      car.gripScale = Math.max(0.5, Math.min(2, Scratch.Cast.toNumber(args.GRIP)));
      console.log(`Car ${car.id} gripScale = ${car.gripScale}`);
    }

    /** サイドブレーキ（後輪ロック） */
    setHandbrake(args) {
      const car = this.carControllers.get(Scratch.Cast.toNumber(args.ID));
      if (!car) return;
      car.handbrake = Scratch.Cast.toString(args.ENABLE) === 'on' ? 1 : 0;
    }

    /** ホイールベース手動指定 (0=自動推定) */
    setWheelbase(args) {
      const car = this.carControllers.get(Scratch.Cast.toNumber(args.ID));
      if (!car) return;
      car.wheelbaseOverride = Math.max(0, Scratch.Cast.toNumber(args.LENGTH));
    }

    /** 横滑り角（度）。+ = 進行方向が車体の右側へずれている */
    getSlipAngle(args) {
      const car = this.carControllers.get(Scratch.Cast.toNumber(args.ID));
      if (!car) return 0;
      return Math.round((car._slipRad || 0) * 180 / Math.PI * 10) / 10;
    }

    /** 横摩擦係数を設定する（0=氷・完全スライド / 1=グリップ） */
    setLateralFriction(args) {
      const id       = Scratch.Cast.toNumber(args.ID);
      const friction = Math.max(0, Math.min(1, Scratch.Cast.toNumber(args.FRICTION)));
      const car      = this.carControllers.get(id);
      if (!car) { console.warn(`setLateralFriction: no car controller for object ${id}`); return; }
      car.lateralFriction = friction;
      console.log(`Object ${id} lateral friction: ${friction}`);
    }

    /**
     * 車体中心（pivotLocal）まわりにヨー回転させる。
     * obj.position の補正のみで、rigidBody には触れない（物理と喧嘩しない）。
     */
    _yawAroundPivot(car, obj, dpsiRad) {
      const pivot = car._pivotLocal;
      if (!pivot || (pivot.x === 0 && pivot.y === 0 && pivot.z === 0) || !dpsiRad) {
        // ピボット未設定なら従来通り
        obj.quaternion.premultiply(
          new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), dpsiRad)
        );
        return;
      }
      // 回転前のピボット位置を記録
      const pivotBefore = pivot.clone().applyQuaternion(obj.quaternion).add(obj.position);
      // 回転
      obj.quaternion.premultiply(
        new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), dpsiRad)
      );
      // 回転後のピボット位置と一致するよう位置を補正
      const pivotAfter = pivot.clone().applyQuaternion(obj.quaternion).add(obj.position);
      obj.position.add(pivotBefore.sub(pivotAfter));
    }

    /** モデルのバウンディングボックスからホイールベースを推定（ホイール割り当てがあればそちらを優先） */
    _estimateWheelbase(obj, car) {
      try {
        obj.updateMatrixWorld(true);
        const ws = this.wheelSets.get(car.id);
        if (ws && ws.FL && ws.FL.length && ws.RL && ws.RL.length) {
          const avg = (arr) => {
            const v = new THREE.Vector3(), t = new THREE.Vector3();
            arr.forEach(m => { m.getWorldPosition(t); v.add(t); });
            return v.divideScalar(arr.length);
          };
          const f = avg([...(ws.FL || []), ...(ws.FR || [])]);
          const r = avg([...(ws.RL || []), ...(ws.RR || [])]);
          const d = f.distanceTo(r);
          if (d > 0.3) return Math.max(0.8, Math.min(10, d));
        }
        const inv = new THREE.Matrix4().copy(obj.matrixWorld).invert();
        const box = new THREE.Box3();
        let has = false;
        obj.traverse(ch => {
          if (ch.isMesh && ch.geometry) {
            if (!ch.geometry.boundingBox) ch.geometry.computeBoundingBox();
            const b = ch.geometry.boundingBox.clone();
            b.applyMatrix4(new THREE.Matrix4().multiplyMatrices(inv, ch.matrixWorld));
            box.union(b);
            has = true;
          }
        });
        if (has) {
          const sz = box.getSize(new THREE.Vector3());
          const sc = new THREE.Vector3().setFromMatrixScale(obj.matrixWorld);
          return Math.max(1.2, Math.min(8, sz.z * Math.abs(sc.z) * 0.6));
        }
      } catch (e) { /* フォールバックへ */ }
      return 2.6;
    }

    /** リアルドリフト物理の1フレーム分。obj の向き・car.speed・car._wvx/_wvz を更新する */
    _driftStep(car, obj, physicsData, dt) {
      const sgn = car.direction || 1;
      const L = car.wheelbaseOverride > 0
        ? car.wheelbaseOverride
        : (car._wbAuto !== undefined ? car._wbAuto : (car._wbAuto = this._estimateWheelbase(obj, car)));
      const dt3 = car.drivetrain || 'FR';
      const wf = dt3 === 'FF' ? 0.62 : (dt3 === '4WD' ? 0.56 : 0.54);   // 前軸荷重比
      const fsh = dt3 === 'FF' ? 1 : (dt3 === '4WD' ? (car.awdFront ?? 0.4) : 0); // 駆動力の前輪配分
      const a = (1 - wf) * L, b = L - a;

      // 現在の向き（水平面）
      const fwd = new THREE.Vector3(0, 0, 1).applyQuaternion(obj.quaternion);
      let fx = fwd.x, fz = fwd.z;
      const fl = Math.hypot(fx, fz) || 1; fx /= fl; fz /= fl;
      const lx = fz, lz = -fx;

      // 現在のワールド水平速度（衝突などの外力による大きな変化だけ取り込む）
      const lv = physicsData ? physicsData.rigidBody.linvel() : null;
      let wx, wz;
      if (car._wvx === undefined) {
        // 初回: 物理ボディの速度、無ければ現在の car.speed を向きに沿って引き継ぐ
        if (lv && Math.hypot(lv.x, lv.z) > 0.1) { wx = lv.x; wz = lv.z; }
        else { wx = fx * car.speed * sgn; wz = fz * car.speed * sgn; }
      }
      else {
        wx = car._wvx; wz = car._wvz;
        if (lv) {
          const dx = lv.x - car._wvx, dz = lv.z - car._wvz;
          if (Math.hypot(dx, dz) > 0.5) { wx += dx; wz += dz; }
        }
      }

      if (!car._ds) car._ds = { u: 0, v: 0, r: 0, axPrev: 0, cs: 0 };
      const st = car._ds;
      st.u = (wx * fx + wz * fz) * sgn;     // 前進速度
      st.v = (wx * lx + wz * lz) * sgn;     // 左向き横速度

      // サイドブレーキはなめらかに立ち上げる
      const hbTarget = car.handbrake ? 1 : 0;
      car._hbCur = (car._hbCur || 0) + (hbTarget - (car._hbCur || 0)) * (1 - Math.exp(-dt / 0.08));

      const wsd = this.wheelSets.get(car.id);
      const _absScale = Math.max(1, Math.abs(car.speedScale || 1));
      const p = {
        a, b, L, Iz: Math.max(0.5, a * b * 1.1), wf, mu: 1.0,
        speedScale: _absScale,
        gripF: car.gripFront ?? 1, gripR: car.gripRear ?? 1,
        latScale: Math.max(0.05, car.lateralFriction ?? 1),
        fs: fsh,
        aDrive: car._aDriveReq || 0, aBrake: car._aBrakeReq || 0,
        hb: car._hbCur,
        limit: car._gearLimit === undefined ? Infinity : car._gearLimit,
        revLimit: car._revLimit === undefined ? Infinity : car._revLimit,
        deltaLock: ((wsd && wsd.steerMaxDeg) ?? 30) * Math.PI / 180,
        steerCmd: -car.steering,
        yawDamping: car.yawDamping ?? 2.5,
        gripScale:  car.gripScale  ?? 1.0,
        csAssist:   car.counterSteerAssist ?? 0.4,
        csPriority: car.counterSteerPriority ?? 0,
        steerLimit: car.steerLimit ?? 1,
      };
      const nSub = Math.max(1, Math.min(8, Math.ceil(dt / (1 / 240))));
      let out = null, dpsiSum = 0;
      for (let i = 0; i < nSub; i++) {
        out = driftCore(st, p, dt / nSub);
        dpsiSum += out.dpsi;
      }
      out.dpsi = dpsiSum;
      car._ayG = (out.ay || 0) / DRIFT_G;   // 横G（左が正）…ボディ傾き用
      car._axG = (out.ax || 0) / DRIFT_G;   // 前後G（前が正）

      // 向きを更新（ピボット=車体中心まわり。+ = 左旋回）
      this._yawAroundPivot(car, obj, out.dpsi);

      // 新しい向きで速度をワールドへ戻す
      const fwd2 = new THREE.Vector3(0, 0, 1).applyQuaternion(obj.quaternion);
      let fx2 = fwd2.x, fz2 = fwd2.z;
      const fl2 = Math.hypot(fx2, fz2) || 1; fx2 /= fl2; fz2 /= fl2;
      const lx2 = fz2, lz2 = -fx2;
      car._wvx = (fx2 * st.u + lx2 * st.v) * sgn;
      car._wvz = (fz2 * st.u + lz2 * st.v) * sgn;

      car.speed = st.u;
      car._slipRad = Math.abs(st.u) > 0.5 ? -Math.atan2(st.v, Math.abs(st.u)) : 0;
      car._steerVisualRad = -out.delta;     // 見た目の前輪角（右が正）。カウンターステア込み
      car._spinF = (car._spinF || 0) + (out.spinF - (car._spinF || 0)) * 0.3;
      car._spinR = (car._spinR || 0) + (out.spinR - (car._spinR || 0)) * 0.3;
      car._hbVis = car._hbCur;
    }

    /**
     * 毎フレーム呼ばれるホイールアニメーション更新
     * _updateAllCars() の末尾から呼ばれる
     */
    _updateWheelAnimations(dt) {
      for (const [id, ws] of this.wheelSets) {
        const car = this.carControllers.get(id);
        if (!car) continue;

        const axis  = ws.rotAxis || 'x';
        const scale = ws.rotScale ?? 1;
        const dp    = !!car.driftPhysics;
        const hbk   = dp ? (car._hbVis || 0) : 0;
        // 前輪/後輪で回転量を分ける（ホイールスピン・サイドブレーキロックを反映）
        const rp = !!ws._replay;   // リプレイ中は自動回転を止め、_rotXX を書き換え値のまま描画
        const dRotF = rp ? 0 : (car.speed + (dp ? (car._spinF || 0) : 0)) * scale * dt * 5;
        const dRotR = rp ? 0 : (car.speed * (1 - hbk) + (dp ? (car._spinR || 0) : 0)) * scale * dt * 5;

        const axisVec = new THREE.Vector3(
          axis === 'x' ? 1 : 0,
          axis === 'y' ? 1 : 0,
          axis === 'z' ? 1 : 0
        );

        const sAx = ws.steerAxis || 'y';
        const steerVec = new THREE.Vector3(sAx === 'x' ? 1 : 0, sAx === 'y' ? 1 : 0, sAx === 'z' ? 1 : 0);
        const steerSign = ws.steerInvert ? -1 : 1;
        const steerMaxRad = (ws.steerMaxDeg ?? 30) * Math.PI / 180;
        let steerRad = car.steering * steerMaxRad; // 速度ゼロでも有効
        if (dp && car._steerVisualRad !== undefined) {
          steerRad = car._steerVisualRad;       // 物理で計算した実際の前輪角（カウンターステア込み）
        } else {
          // 従来方式でも、横滑り中は進行方向へ前輪を向けて見せる
          const as   = car.counterSteerAssist ?? 0.5;
          const slip = car._slipRad || 0;
          const lam  = Math.max(0, Math.min(1, (Math.abs(slip) - 0.05) / 0.11));
          steerRad += as * lam * 1.1 * slip;
        }
        steerRad = Math.max(-steerMaxRad, Math.min(steerMaxRad, steerRad));
        if (rp) steerRad = ws._steerSet || 0;   // リプレイ中は設定値をそのまま使う（上限クランプなし）
        ws._steerRad = steerRad;                // 取得ブロック用に現在の舵角を保存

        // ハンドル：前輪舵角の割合(-1〜1) × 最大角 だけ、指定軸まわりに傾ける
        if (ws.handles && ws.handles.length) {
          const ratio = steerMaxRad > 1e-6 ? Math.max(-1, Math.min(1, steerRad / steerMaxRad)) : 0;
          for (const h of ws.handles) {
            const hq = new THREE.Quaternion().setFromAxisAngle(h.axis, ratio * h.maxRad);
            h.mesh.quaternion.copy(h.initQuat).multiply(hq);
          }
        }

        for (const pos of ['FL', 'FR', 'RL', 'RR']) {
          const meshes = ws[pos];
          if (!meshes || meshes.length === 0) continue;

          const isFront = pos === 'FL' || pos === 'FR';
          const dRot = isFront ? dRotF : dRotR;
          ws[`_rot${pos}`] = (ws[`_rot${pos}`] || 0) + dRot;
          const totalRot = ws[`_rot${pos}`];

          const initQuats = ws[`_initQuat${pos}`];

          meshes.forEach((mesh, i) => {
            if (isFront && initQuats && initQuats[i]) {
              // 前輪：速度ゼロでもステアリングは常に反映（操舵軸・回転軸はどちらもメッシュのローカル軸）
              const steerQ = new THREE.Quaternion().setFromAxisAngle(steerVec, steerRad * steerSign);
              const rollQ  = new THREE.Quaternion().setFromAxisAngle(axisVec, totalRot);
              mesh.quaternion.copy(initQuats[i]).multiply(steerQ).multiply(rollQ);
            } else if (!isFront && initQuats && initQuats[i]) {
              // 後輪：前輪と同じ「ローカル軸」でローリング（Euler加算だと軸の意味がずれるため）
              const rollQ = new THREE.Quaternion().setFromAxisAngle(axisVec, totalRot);
              mesh.quaternion.copy(initQuats[i]).multiply(rollQ);
            } else {
              mesh.rotation[axis] += dRot;
            }
          });

          // ボディのロール/ピッチ中もタイヤを接地させる（サスペンションの伸び/縮みの範囲内）
          const _obj = this.objects.get(id);
          if (_obj) this._applyWheelSuspension(id, _obj, car, ws, pos, meshes, axis);
        }
      }
    }


    // ============================================================
    // エフェクト（スモーク / バックファイヤー）共通パーティクル基盤
    // THREE.Sprite のプールを使い、毎フレーム _updateEffects() で更新する
    // ============================================================
    _fxEnsure() {
      if (this._fx) return this._fx;
      const mk = (stops) => {
        const c = document.createElement('canvas'); c.width = c.height = 64;
        const g = c.getContext('2d');
        const gr = g.createRadialGradient(32, 32, 0, 32, 32, 32);
        stops.forEach(([o, a]) => gr.addColorStop(o, `rgba(255,255,255,${a})`));
        g.fillStyle = gr; g.fillRect(0, 0, 64, 64);
        return new THREE.CanvasTexture(c);
      };
      this._fx = {
        MAX: 700,
        pool: [],
        texSoft: mk([[0, 0.9], [0.35, 0.55], [0.7, 0.18], [1, 0]]),   // ふんわり（煙）
        texCore: mk([[0, 1.0], [0.5, 0.7], [1, 0]]),                   // 芯が強い（炎・火花）
        smokeStyle: new Map(),   // id -> 設定
        smokeEmit: new Map(),    // id -> { RL:{amt,until,acc}, RR:{...} }
        warned: new Set(),
      };
      return this._fx;
    }

    _fxAcquire() {
      const fx = this._fx;
      for (const p of fx.pool) if (!p.active) return p;
      if (fx.pool.length < fx.MAX) {
        const mat = new THREE.SpriteMaterial({ map: fx.texSoft, transparent: true, depthWrite: false, opacity: 0 });
        const sprite = new THREE.Sprite(mat);
        sprite.visible = false;
        sprite.frustumCulled = false;
        this.scene.add(sprite);
        const p = { sprite, active: false };
        fx.pool.push(p);
        return p;
      }
      // 満杯：最も寿命が進んだ粒を再利用
      let best = null, bestR = -1;
      for (const p of fx.pool) { const r = p.age / p.life; if (r > bestR) { bestR = r; best = p; } }
      return best;
    }

    /** 粒を1つ生成。o: {x,y,z,vx,vy,vz,s0,s1,life,op,fadeIn,drag,grav,spin,color,additive,core,shrinkFade} */
    _fxSpawn(o) {
      if (this._fxFrozen) return;                 // 固定中は新しい粒を出さない
      const p = this._fxAcquire(); if (!p) return;
      const fx = this._fx, sp = p.sprite, m = sp.material;
      p.active = true; p.age = 0; p.life = Math.max(0.05, o.life);
      p.vx = o.vx; p.vy = o.vy; p.vz = o.vz;
      p.s0 = o.s0; p.s1 = o.s1; p.op = o.op;
      p.fadeIn = o.fadeIn ?? 0.08; p.drag = o.drag ?? 1.5; p.grav = o.grav ?? 0;
      p.spin = o.spin ?? 0; p.fadePow = o.fadePow ?? 1.2;
      m.map = o.core ? fx.texCore : fx.texSoft;
      m.color.set(o.color);
      m.blending = o.additive ? THREE.AdditiveBlending : THREE.NormalBlending;
      m.rotation = Math.random() * Math.PI * 2;
      m.opacity = 0;
      sp.position.set(o.x, o.y, o.z);
      sp.scale.set(o.s0, o.s0, 1);
      sp.visible = true;
    }

    _fxClear() {
      if (!this._fx) return;
      for (const p of this._fx.pool) {
        this.scene.remove(p.sprite);
        p.sprite.material.dispose();
      }
      this._fx.pool.length = 0;
      this._fx.smokeEmit.clear();
      this._fx.smokeStyle.clear();
      this._fx.texSoft.dispose(); this._fx.texCore.dispose();
      this._fx = null;
      this._fxFrozen = false;
    }

    /** 後輪メッシュ群のワールド座標（接地点付近）。メッシュ未登録なら null */
    _fxWheelPos(meshes) {
      if (!meshes || meshes.length === 0) return null;
      const box = new THREE.Box3();
      for (const m of meshes) { m.updateWorldMatrix(true, false); box.expandByObject(m); }
      if (box.isEmpty()) return null;
      const c = box.getCenter(new THREE.Vector3());
      const h = box.max.y - box.min.y;
      return new THREE.Vector3(c.x, box.min.y + h * 0.1, c.z);
    }

    _fxCarVelocity(id) {
      const car = this.carControllers.get(id);
      const obj = this.objects.get(id);
      if (!car || !obj) return { x: 0, z: 0 };
      if (car.driftPhysics && car._wvx !== undefined) return { x: car._wvx, z: car._wvz };
      const f = new THREE.Vector3(0, 0, 1).applyQuaternion(obj.quaternion);
      const sp = (car.speed || 0) * (car.direction || 1);
      return { x: f.x * sp, z: f.z * sp };
    }

    _updateEffects(dt) {
      const fx = this._fx;
      if (!fx || !dt) return;
      if (this._fxFrozen) return;                 // 固定中：寿命・移動・透明化をすべて止める

      // --- スモーク連続放出（emitSmoke 呼び出しから一定時間だけ有効）---
      for (const [id, st] of fx.smokeEmit) {
        const ws = this.wheelSets.get(id);
        if (!ws) continue;
        const style = fx.smokeStyle.get(id) || {};
        const size = style.size ?? 2, life = style.life ?? 1.5, rise = style.rise ?? 0.6;
        const opac = style.opacity ?? 0.5, color = style.color ?? '#e6e6e6';
        const cv = this._fxCarVelocity(id);
        for (const key of ['RL', 'RR']) {
          const e = st[key];
          if (!e) continue;
          e.hold -= dt;                            // 保持時間はシミュレーション時間で数える
          if (e.amt <= 0 || e.hold <= 0) { e.acc = 0; continue; }
          const pos = this._fxWheelPos(ws[key]);
          if (!pos) {
            if (!fx.warned.has(id + key)) { fx.warned.add(id + key); console.warn(`スモーク: オブジェクト ${id} の ${key} タイヤが未指定です`); }
            continue;
          }
          e.acc += e.amt * 60 * dt;                // 強さ1で毎秒60粒/輪
          let n = Math.floor(e.acc); e.acc -= n;
          n = Math.min(n, 12);
          for (let i = 0; i < n; i++) {
            const j = () => (Math.random() - 0.5);
            this._fxSpawn({
              x: pos.x + j() * size * 0.15, y: pos.y + Math.random() * size * 0.05, z: pos.z + j() * size * 0.15,
              vx: cv.x * 0.35 + j() * 1.2, vy: rise * (0.7 + Math.random() * 0.6), vz: cv.z * 0.35 + j() * 1.2,
              s0: size * 0.25, s1: size * (0.9 + Math.random() * 0.3),
              life: life * (0.8 + Math.random() * 0.4), op: opac * (0.8 + Math.random() * 0.4),
              fadeIn: 0.08, drag: 1.6, grav: 0, spin: j() * 1.2, fadePow: 1.3,
              color, additive: false, core: false,
            });
          }
        }
      }

      // --- 粒の更新 ---
      for (const p of fx.pool) {
        if (!p.active) continue;
        p.age += dt;
        const t = p.age / p.life;
        if (t >= 1) { p.active = false; p.sprite.visible = false; continue; }
        const d = Math.exp(-p.drag * dt);
        p.vx *= d; p.vz *= d; p.vy = p.vy * d - p.grav * dt;
        const sp = p.sprite;
        sp.position.x += p.vx * dt; sp.position.y += p.vy * dt; sp.position.z += p.vz * dt;
        const k = 1 - Math.pow(1 - t, 2);                 // 早く広がり、後半ゆるやかに
        const s = p.s0 + (p.s1 - p.s0) * k;
        sp.scale.set(s, s, 1);
        const fi = p.fadeIn > 0 ? Math.min(1, t / p.fadeIn) : 1;
        sp.material.opacity = p.op * fi * Math.pow(1 - t, p.fadePow);
        sp.material.rotation += p.spin * dt;
      }
    }

    /**
     * 消去オフ＝今ある煙・炎をその場に固定（撮影用）。カメラは自由に動かせる。
     * 固定中は新しい粒も出ない。オンに戻すと固定した時点の続きから動き出す。
     */
    setSmokeHold(args) {
      this._fxFrozen = Scratch.Cast.toString(args.MODE) === 'hold';
    }

    /** スモークの見た目設定（オブジェクトごと） */
    setSmokeStyle(args) {
      if (!this.isInitialized) return;
      const id = Scratch.Cast.toNumber(args.ID);
      const fx = this._fxEnsure();
      fx.smokeStyle.set(id, {
        color:   Scratch.Cast.toString(args.COLOR) || '#e6e6e6',
        size:    Math.max(0.05, Scratch.Cast.toNumber(args.SIZE)),
        life:    Math.max(0.1,  Scratch.Cast.toNumber(args.LIFE)),
        rise:    Scratch.Cast.toNumber(args.RISE),
        opacity: Math.max(0, Math.min(1, Scratch.Cast.toNumber(args.OPACITY))),
      });
    }

    /**
     * 後輪（assignWheelMesh で RL / RR に指定したメッシュ）の位置からスモークを出す。
     * 呼ぶたびに約0.15秒間放出を延長する → 毎フレーム呼べば出続け、1回呼べば一瞬だけ出る。強さ0で停止。
     */
    emitSmoke(args) {
      if (!this.isInitialized) return;
      const id = Scratch.Cast.toNumber(args.ID);
      const amt = Math.max(0, Math.min(1, Scratch.Cast.toNumber(args.AMOUNT)));
      const which = args.WHEEL;
      const fx = this._fxEnsure();
      let st = fx.smokeEmit.get(id);
      if (!st) { st = { RL: { amt: 0, hold: 0, acc: 0 }, RR: { amt: 0, hold: 0, acc: 0 } }; fx.smokeEmit.set(id, st); }
      for (const key of ['RL', 'RR']) {
        if (which === 'both' || which === key) { st[key].amt = amt; st[key].hold = 0.15; }
      }
    }

    /**
     * バックファイヤー（炎＋火花）。
     * 位置: オブジェクトからの相対座標（オブジェクトの向きに追従）。ID=0 ならワールド座標。
     * 方向: 水平角（後ろ=0°、左が＋）、上下角（上が＋）。オブジェクトの向きに追従。大きさ: 1で炎の長さ約0.8。
     */
    fireBackfire(args) {
      if (!this.isInitialized) return;
      const id = Scratch.Cast.toNumber(args.ID);
      const size = Math.max(0.05, Scratch.Cast.toNumber(args.SIZE));
      const yaw = Scratch.Cast.toNumber(args.YAW) * Math.PI / 180;
      const pit = Scratch.Cast.toNumber(args.PITCH) * Math.PI / 180;
      const lp = new THREE.Vector3(Scratch.Cast.toNumber(args.X), Scratch.Cast.toNumber(args.Y), Scratch.Cast.toNumber(args.Z));
      // 方向（ローカル）：後ろ(-Z)基準、左(+X)が正
      const ld = new THREE.Vector3(Math.sin(yaw) * Math.cos(pit), Math.sin(pit), -Math.cos(yaw) * Math.cos(pit));
      let pos = lp, dir = ld;
      if (id !== 0) {
        const obj = this.objects.get(id);
        if (!obj) return;
        const M = this._ipDisplayMatrix(id, obj);               // 補間後（見えている）姿勢を基準にする
        pos = lp.clone().applyMatrix4(M);
        dir = ld.clone().transformDirection(M);                 // 回転・スケールを反映し正規化
      } else {
        dir.normalize();
      }
      const cv = id !== 0 ? this._fxCarVelocity(id) : { x: 0, z: 0 };
      this._fxEnsure();
      const R = Math.random;

      // 炎：方向に沿って並べた加算合成の粒（芯=白黄 → 外=橙〜赤）
      const nF = 9;
      for (let i = 0; i < nF; i++) {
        const f = i / (nF - 1);                         // 0=根元 1=先端
        const dist = f * 0.8 * size;
        const col = f < 0.25 ? '#fff6c0' : (f < 0.6 ? '#ffb22e' : '#ff5a14');
        this._fxSpawn({
          x: pos.x + dir.x * dist + (R() - 0.5) * 0.05 * size,
          y: pos.y + dir.y * dist + (R() - 0.5) * 0.05 * size,
          z: pos.z + dir.z * dist + (R() - 0.5) * 0.05 * size,
          vx: cv.x + dir.x * 2.5 * size, vy: dir.y * 2.5 * size, vz: cv.z + dir.z * 2.5 * size,
          s0: (0.30 - 0.12 * f) * size, s1: (0.12 + 0.10 * (1 - f)) * size,
          life: 0.10 + R() * 0.06, op: 1.0, fadeIn: 0.0, drag: 3, grav: 0, spin: 0, fadePow: 1.0,
          color: col, additive: true, core: true,
        });
      }
      // 火花：方向を中心に散らす。重力で落ちる
      const nS = Math.round(10 + 8 * size);
      for (let i = 0; i < nS; i++) {
        const sp = (4 + R() * 7) * size;
        this._fxSpawn({
          x: pos.x, y: pos.y, z: pos.z,
          vx: cv.x + (dir.x + (R() - 0.5) * 0.9) * sp,
          vy: (dir.y + (R() - 0.5) * 0.9) * sp,
          vz: cv.z + (dir.z + (R() - 0.5) * 0.9) * sp,
          s0: (0.06 + R() * 0.05) * size, s1: 0.02 * size,
          life: 0.25 + R() * 0.35, op: 1.0, fadeIn: 0.0, drag: 1.2, grav: 9.8, spin: 0, fadePow: 0.8,
          color: R() < 0.5 ? '#ffd35a' : '#ff8a2a', additive: true, core: true,
        });
      }
      // 根元の一瞬の閃光（青白）
      this._fxSpawn({
        x: pos.x, y: pos.y, z: pos.z, vx: cv.x, vy: 0, vz: cv.z,
        s0: 0.35 * size, s1: 0.55 * size, life: 0.07, op: 0.9, fadeIn: 0, drag: 0, grav: 0, spin: 0, fadePow: 1,
        color: '#9fc8ff', additive: true, core: true,
      });
    }

    setCarInput(args) {
      const id     = Scratch.Cast.toNumber(args.ID);
      const action = args.ACTION;
      const value  = Math.max(0, Math.min(1, Scratch.Cast.toNumber(args.VALUE)));
      const car    = this.carControllers.get(id);
      if (!car) return;
      if (!car._input) car._input = { accel: 0, brake: 0, steer: 0, back: 0 };
      switch (action) {
        case 'accel': car._input.accel = value; break;
        case 'brake': car._input.brake = value; break;
        case 'back':  car._input.back  = value; break;
        case 'right': car._input.steer = Math.min(1,  value); break;
        case 'left':  car._input.steer = Math.max(-1, -value); break;
      }
    }

    clearCarInput(args) {
      const id  = Scratch.Cast.toNumber(args.ID);
      const car = this.carControllers.get(id);
      if (!car) return;
      car._input = { accel: 0, brake: 0, steer: 0, back: 0 };
    }

    getCarSpeed(args) {
      const id = Scratch.Cast.toNumber(args.ID);
      const car = this.carControllers.get(id);
      return car ? car.speed : 0;
    }

    shiftGear(args) {
      const id  = Scratch.Cast.toNumber(args.ID);
      const dir = args.DIRECTION;
      const car = this.carControllers.get(id);
      if (!car) return;

      // このブロックを使ったらキー入力によるシフトを無効化
      car.manualShift = true;

      if (dir === 'up' && car.gear < car.maxGears) {
        car.gear++;
        const newLimit = car.gearSpeedLimits[car.gear - 1];
        car.rpm = (Math.abs(car.speed) / Math.max(newLimit, 0.001)) * car.rpmLimit;
      } else if (dir === 'down' && car.gear > 1) {
        car.gear--;
        const newLimit = car.gearSpeedLimits[car.gear - 1];
        car.rpm = (Math.abs(car.speed) / Math.max(newLimit, 0.001)) * car.rpmLimit;
      }
    }

    setCarGear(args) {
      const id   = Scratch.Cast.toNumber(args.ID);
      const gear = Math.round(Scratch.Cast.toNumber(args.GEAR));
      const car  = this.carControllers.get(id);
      if (!car) return;
      car.manualShift = true;
      // 0 = ニュートラル、1〜maxGears = 通常ギア
      car.gear = Math.max(0, Math.min(car.maxGears, gear));
      if (car.gear >= 1) {
        const newLimit = car.gearSpeedLimits[car.gear - 1];
        car.rpm = (Math.abs(car.speed) / Math.max(newLimit, 0.001)) * car.rpmLimit;
      }
      // gear=0(N)のときはRPMはアクセル踏み量で上がるが駆動力は伝わらない（_updateAllCarsで制御）
    }

    setGearShiftPoint(args) {
      const gear    = Math.round(Scratch.Cast.toNumber(args.GEAR));
      const percent = Scratch.Cast.toNumber(args.PERCENT) / 100;
      const dir     = args.DIRECTION; // 'up' | 'down'

      // 全車コントローラーに適用（どの車IDにも反映）
      // ※ setupCar後に呼ぶ想定なので全コントローラーに設定する
      for (const car of this.carControllers.values()) {
        if (!car.shiftPoints) car.shiftPoints = {};
        // キー例: "3_up" → 3速でのシフトアップ閾値
        car.shiftPoints[`${gear}_${dir}`] = Math.max(0, Math.min(1, percent));
      }
      console.log(`Shift point set: gear ${gear} ${dir} at ${Math.round(percent*100)}%`);
    }

    getCarRPM(args) {
      const id = Scratch.Cast.toNumber(args.ID);
      const car = this.carControllers.get(id);
      return car ? Math.round(car.rpm) : 0;
    }

    getCarGear(args) {
      const id = Scratch.Cast.toNumber(args.ID);
      const car = this.carControllers.get(id);
      return car ? car.gear : 0;
    }

    setLowSpeedTurnBoost(args) {
      const id    = Scratch.Cast.toNumber(args.ID);
      const boost = Math.max(1, Scratch.Cast.toNumber(args.BOOST));
      const car   = this.carControllers.get(id);
      if (!car) { console.warn('No car controller found for object:', id); return; }
      car.lowSpeedTurnBoost = boost;
      console.log(`Object ${id} lowSpeedTurnBoost set to: ${boost}`);
    }

    setBrakePower(args) {
      const id    = Scratch.Cast.toNumber(args.ID);
      const power = Math.max(0, Scratch.Cast.toNumber(args.POWER));
      const car   = this.carControllers.get(id);
      if (!car) { console.warn('No car controller found for object:', id); return; }
      car.brakePower = power;
      console.log(`Object ${id} brakePower set to: ${power}`);
    }

    // キーの押下状態をグローバルに追跡（一度だけ登録）
    _initKeyListeners() {
      if (this._keysTracked) return;
      this._keys = {};
      window.addEventListener('keydown', e => { this._keys[e.code] = true; });
      window.addEventListener('keyup',   e => { this._keys[e.code] = false; });
      this._keysTracked = true;

      // ゲームパッド入力は拡張機能側では行わない（コード側で制御すること）
    }

    _isKeyDown(code) {
      return !!(this._keys && this._keys[code]);
    }


    _updateAllCars(dt) {
      if (!dt || dt <= 0) return;

      for (const [id, car] of this.carControllers) {
        const obj = this.objects.get(id);
        if (!obj) continue;
        const physicsData = this.physicsBodies.get(id);

        // 前フレームで見た目用に掛けたボディ傾きを外し、ヨーのみの姿勢で物理を計算する
        // （物理ステップが Rapier の姿勢で上書き済みなら、すでにヨーのみなので何もしない）
        if (car._lastTiltedQ && car._yawQ) {
          if (obj.quaternion.angleTo(car._lastTiltedQ) < 1e-3) obj.quaternion.copy(car._yawQ);
          car._lastTiltedQ = null;
        }

        // ホイール衝突判定：コライダーの作成・更新（無効なら撤去）
        if (car.wheelCollide) this._syncWheelColliders(id, car, obj);
        else if (car._wheelCols) this._removeWheelColliders(car);

        // --- ブロック入力（矢印キーの代わり）---
        const blockAccel = car._input ? car._input.accel : 0;
        const blockBrake = car._input ? car._input.brake : 0;
        const blockBack  = car._input ? (car._input.back || 0) : 0;
        const blockSteer = car._input ? car._input.steer : 0;
        // セミオート: Q=シフトアップ、E=シフトダウン（↑↓はアクセル/ブレーキと兼用なので別キー）
        const shiftUpKey = false;
        const shiftDnKey = false;

        // ブロック入力のみ使用
        const accelInput = blockAccel;
        const brakeInput = blockBrake;
        const accelClamped = Math.min(accelInput, 1);
        const brakeClamped = Math.min(brakeInput, 1);
        const backClamped  = Math.min(blockBack, 1);

        // --- ステアリング ---
        let steerInput = blockSteer;

        // 入力は保持される。明示的に clearCarInput を呼ぶまでリセットしない

        // ステアリングを滑らかに変化・センタリング（dt正規化）
        const steerRate = car.steerSpeed * dt * 60;
        if (Math.abs(steerInput) > 0.01) {
          // 強さ(steerInput)＝最大舵角の割合。0.5 なら最大舵角の半分で止まる（切る速さは従来どおり）
          const steerTarget = Math.max(-1, Math.min(1, steerInput));
          const steerStep   = steerRate * 0.1;
          const steerDiff   = steerTarget - car.steering;
          car.steering += Math.max(-steerStep, Math.min(steerStep, steerDiff));
        } else {
          // 入力なし → 自動センタリング
          car.steering *= Math.pow(0.85, dt * 60);
        }
        car.steering = Math.max(-1, Math.min(1, car.steering));


        const _spBefore = car.speed;
        car._aDriveReq = 0; car._aBrakeReq = 0; car._gearLimit = Infinity; car._revLimit = Infinity;
        // --- 速度計算 ---
        // ニュートラル(gear=0)は駆動力なし・RPMのみアクセルに反応
        if (car.gear === 0) {
          car.rpm = accelClamped * car.rpmLimit;
          // ブレーキは効く、自然減衰のみ
          const brakeForce = (car.brakePower ?? 15) * brakeClamped * dt;
          car._aBrakeReq = brakeForce / dt;
          if (car.speed > 0) car.speed = Math.max(0, car.speed - brakeForce);
          else               car.speed = Math.min(0, car.speed + brakeForce);
          car.speed *= Math.pow(0.998, dt * 60);
        } else {

        const currentLimit = car.gearSpeedLimits[car.gear - 1];

        // ギア比：1速は加速力が強く、高速ギアほど弱くなる（逆数で計算）
        // 1速=最大トルク、最終速=1速の1/maxGears のトルク
        const gearRatio = car.maxGears / car.gear;  // 1速=6, 6速=1 (6段の場合)

        // RPMを先に計算（速度/ギア速度上限 × RPMリミット）
        car.rpm = (Math.abs(car.speed) / Math.max(currentLimit, 0.001)) * car.rpmLimit;

        // トルク係数：RPMが低いと加速力も弱い（エンジンのトルクカーブを模倣）
        // 0〜30%RPMは弱め、30〜80%が最大、80%以上で頭打ち感
        const rpmRatio = car.rpm / car.rpmLimit;
        const torqueCurve = rpmRatio < 0.3
          ? rpmRatio / 0.3 * 0.7 + 0.3          // 低RPM：0.3〜1.0
          : rpmRatio < 0.8
            ? 1.0                                 // 中RPM：最大
            : 1.0 - (rpmRatio - 0.8) / 0.2 * 0.3; // 高RPM：1.0〜0.7

        // 加速力 = ベース × ギア比 × トルクカーブ × speedScale
        const accelForce = 8.0 * Math.abs(car.speedScale) * accelClamped * dt
                         * gearRatio * torqueCurve / car.maxGears;
        const brakeForce = (car.brakePower ?? 15) * brakeClamped * dt;
        // リアルドリフト物理用に「要求加速度」を記録（実際の加減速はタイヤのグリップで決まる）
        // バック：ギアに依らない一定の後退駆動力（1速加速の約6割）
        const backForce = 8.0 * Math.abs(car.speedScale) * backClamped * dt * 0.6;
        const revLimit  = car.reverseLimit ?? (car.gearSpeedLimits[0] * 1.5);
        car._aDriveReq = (accelForce - backForce) / dt;   // 負なら後退駆動
        car._aBrakeReq = brakeForce / dt;
        car._gearLimit = currentLimit;
        car._revLimit  = revLimit;

        car.speed += accelForce - backForce;
        // ブレーキは速度を0に近づける
        if (car.speed > 0) {
          car.speed = Math.max(0, car.speed - brakeForce);
        } else {
          car.speed = Math.min(0, car.speed + brakeForce);
        }
        // 自然減衰
        car.speed *= Math.pow(0.998, dt * 60);

        // ギアによる速度上限
        if (car.speed > currentLimit) car.speed = currentLimit;
        if (car.speed < -revLimit) car.speed = -revLimit;

        // RPMを速度上限クランプ後に再計算
        car.rpm = (Math.abs(car.speed) / Math.max(currentLimit, 0.001)) * car.rpmLimit;

        } // end of gear !== 0 block
        if (car.driftPhysics) car.speed = _spBefore; // 速度はドリフト物理側で更新する

        // --- ギアチェンジ ---
        if (car.gear !== 0 && car.gearMode === 'auto') {
          const sp = car.shiftPoints || {};
          // シフトアップ閾値：カスタム設定があればそれを使う、なければデフォルト92%
          const upThresh   = sp[`${car.gear}_up`]   ?? 0.92;
          // シフトダウン閾値：カスタム設定があればそれを使う、なければデフォルト60%
          const downThresh = sp[`${car.gear}_down`] ?? 0.60;
          // rpmRatioはgear !== 0ブロックの外でも参照できるよう再計算（バグ修正）
          const currentGearLimit = car.gearSpeedLimits[car.gear - 1];
          const rpmRatio = (Math.abs(car.speed) / Math.max(currentGearLimit, 0.001));

          if (car.gear < car.maxGears && rpmRatio >= upThresh && car.speed > 0) {
            car.gear++;
            const newLimit = car.gearSpeedLimits[car.gear - 1];
            car.rpm = (Math.abs(car.speed) / Math.max(newLimit, 0.001)) * car.rpmLimit;
          } else if (car.gear > 1) {
            const prevLimit = car.gearSpeedLimits[car.gear - 2];
            if (car.speed < prevLimit * downThresh) {
              car.gear--;
              const newLimit = car.gearSpeedLimits[car.gear - 1];
              car.rpm = (Math.abs(car.speed) / Math.max(newLimit, 0.001)) * car.rpmLimit;
            }
          }
        } else {
          // manualShift=true のときはキー入力を無視
          if (!car.manualShift) {
            const shiftUpNow  = shiftUpKey;
            const shiftDnNow  = shiftDnKey;
            if (shiftUpNow && !car._shiftUpPrev && car.gear < car.maxGears) {
              car.gear++;
              const newLimit = car.gearSpeedLimits[car.gear - 1];
              car.rpm = (Math.abs(car.speed) / Math.max(newLimit, 0.001)) * car.rpmLimit;
            }
            if (shiftDnNow && !car._shiftDownPrev && car.gear > 1) {
              car.gear--;
              const newLimit = car.gearSpeedLimits[car.gear - 1];
              car.rpm = (Math.abs(car.speed) / Math.max(newLimit, 0.001)) * car.rpmLimit;
            }
            car._shiftUpPrev   = shiftUpNow;
            car._shiftDownPrev = shiftDnNow;
          }
        }

        // --- 向きの更新（クォータニオンでY軸だけ回転）---
        // rotation.y 直接操作はEuler干渉でおかしくなるのでQuaternionを使う
        if (!car.driftPhysics && Math.abs(car.speed) > 0.001) {
          const speedFactor = Math.min(Math.abs(car.speed) / (car.gearSpeedLimits[car.maxGears - 1] * 0.3), 1.0);
          // 低速時は lowSpeedTurnBoost 倍まで旋回力を補強（高速では等倍に近づく）
          const boost = car.lowSpeedTurnBoost ?? 3;
          const turnBoost = 1.0 + (boost - 1.0) * (1.0 - speedFactor);
          const turnRad = car.steering * car.steerSpeed * dt * 0.25 * speedFactor * turnBoost * (car.speed < 0 ? -1 : 1);
          // ピボット（車体中心）まわりにヨー回転
          this._yawAroundPivot(car, obj, -turnRad);
        }

        // --- リアルドリフト物理（向き・速度を更新）---
        if (car.driftPhysics) this._driftStep(car, obj, physicsData, dt);

        // --- 進行方向ベクトルをQuaternionから取得 ---
        // car.direction が -1 のとき逆方向に進む（speedScaleをマイナスにすると後退）
        const forward = new THREE.Vector3(0, 0, 1).applyQuaternion(obj.quaternion);
        const right   = new THREE.Vector3(1, 0, 0).applyQuaternion(obj.quaternion);

        // --- 横摩擦（ドリフト）処理 ---
        // 横方向の速度成分を摩擦係数で減衰させる（0=氷 1=グリップ）
        let vx = forward.x * car.speed * car.direction;
        let vz = forward.z * car.speed * car.direction;

        const friction = car.lateralFriction ?? 1.0;
        if (car.driftPhysics) { vx = car._wvx; vz = car._wvz; }
        if (!car.driftPhysics && friction < 1.0 && physicsData) {
          const currentVel = physicsData.rigidBody.linvel();
          // 現在の水平速度の横成分を取得
          const velX   = currentVel.x;
          const velZ   = currentVel.z;
          const latVel = right.x * velX + right.z * velZ; // 横方向射影
          // 横速度を摩擦分だけ残してブレンド
          const slideX = right.x * latVel;
          const slideZ = right.z * latVel;
          vx = vx + slideX * (1.0 - friction);
          vz = vz + slideZ * (1.0 - friction);
        }
        if (!car.driftPhysics) {
          // 従来方式でも横滑り角を算出（レポーター・見た目のカウンターステア用）
          const fl0 = Math.hypot(forward.x, forward.z) || 1;
          const fx0 = forward.x / fl0, fz0 = forward.z / fl0;
          const d0 = car.direction || 1;
          const uu = (vx * fx0 + vz * fz0) * d0;
          const vv = (vx * fz0 - vz * fx0) * d0;
          car._slipRad = Math.abs(uu) > 0.5 ? -Math.atan2(vv, Math.abs(uu)) : 0;
        }

        if (physicsData) {
          const currentVel = physicsData.rigidBody.linvel();

          // --- レイキャストサスペンション（WheelCollider相当） ---
          // 車体の4隅から真下にレイを飛ばし、地面との距離でY速度を補正する
          let suspensionY = currentVel.y;
          let groundNormal = new THREE.Vector3(0, 1, 0); // デフォルトは水平
          if (this.world && this.RAPIER) {
            const bodyPos   = physicsData.rigidBody.translation();
            const bodyQuat  = physicsData.rigidBody.rotation();
            const threeQuat = new THREE.Quaternion(bodyQuat.x, bodyQuat.y, bodyQuat.z, bodyQuat.w);

            // コライダーのAABBから車体サイズを推定（なければデフォルト値）
            let halfW = 0.8, halfL = 1.4, suspNatural = 0.35, suspRange = 0.5;
            try {
              const aabb = physicsData.collider.computeAabb();
              halfW = (aabb.maxs.x - aabb.mins.x) * 0.5 * 0.85;
              halfL = (aabb.maxs.z - aabb.mins.z) * 0.5 * 0.85;
              const halfH = (aabb.maxs.y - aabb.mins.y) * 0.5;
              suspNatural = halfH * 0.6;
              suspRange   = halfH * 0.8;
            } catch(e) {}

            // 4輪のローカルオフセット
            const wheelOffsets = [
              new THREE.Vector3( halfW, 0,  halfL), // FL
              new THREE.Vector3(-halfW, 0,  halfL), // FR
              new THREE.Vector3( halfW, 0, -halfL), // RL
              new THREE.Vector3(-halfW, 0, -halfL), // RR
            ];

            const rayDir    = { x: 0, y: -1, z: 0 };
            const rayLen    = suspNatural + suspRange;
            const stiffness = 18;
            const damping   = 6;

            let hitCount    = 0;
            let totalPush   = 0;
            const normalSum = new THREE.Vector3();

            // 既定：車体の四隅。ホイール接地判定ON＋ホイール割り当て済みなら、実際のタイヤ中心・半径を使う
            let wheelRays = wheelOffsets.map(o => ({ offset: o, len: rayLen, nat: suspNatural, range: suspRange }));
            if (car.wheelGround) {
              const ws2 = this.wheelSets.get(id);
              const geoms = ws2 ? this._wheelGeoms(obj, ws2) : [];
              if (geoms.length >= 2) {
                wheelRays = geoms.map(({ g }) => {
                  const nat = g.r * obj.scale.y;                                   // 接地時：タイヤ中心から地面まで＝半径
                  const rng = Math.max(0.02, (car.suspDroop ?? 50) / 100 * nat);   // 伸びの上限
                  return { offset: g.c.clone().multiply(obj.scale), len: nat + rng, nat, range: rng };
                });
              }
            }

            for (const wr of wheelRays) {
              const worldOffset = wr.offset.clone().applyQuaternion(threeQuat);
              const rayOrigin = {
                x: bodyPos.x + worldOffset.x,
                y: bodyPos.y + worldOffset.y,
                z: bodyPos.z + worldOffset.z,
              };

              // castRayAndGetNormal で法線も同時取得
              const hit = this.world.castRayAndGetNormal(
                new this.RAPIER.Ray(rayOrigin, rayDir),
                wr.len,
                true,
                undefined,
                undefined,
                physicsData.collider,
                physicsData.rigidBody      // ホイールコライダーも含め、自分の車は除外
              );

              if (hit) {
                const dist     = hit.timeOfImpact;
                const compress = wr.nat - dist;
                if (compress > -wr.range) {
                  const spring = compress * stiffness;
                  const damp   = -currentVel.y * damping;
                  totalPush += spring + damp;
                  hitCount++;
                  // 法線を累積（平均を取るため）
                  normalSum.add(new THREE.Vector3(hit.normal.x, hit.normal.y, hit.normal.z));
                }
              }
            }

            if (hitCount > 0) {
              const avgPush = totalPush / hitCount;
              // 法線平均を正規化→地面の傾き方向
              groundNormal = normalSum.divideScalar(hitCount).normalize();
              // 坂道を登っているときの斜面上向き速度を計算（ジャンプの踏み切り初速）
              const slopeDot = -(vx * groundNormal.x + vz * groundNormal.z) / Math.max(groundNormal.y, 0.3);
              const targetY  = Math.max(currentVel.y, slopeDot);
              suspensionY = targetY + avgPush * dt;
              suspensionY = Math.max(-20, Math.min(18, suspensionY));
            }
          }

          // 壁・衝突による「予期せぬ速度低下」だけを拾う。
          // 加速中（inputSpd が増加中）は減速判定を発動させない。
          {
            const physVx = currentVel.x, physVz = currentVel.z;
            const inputSpd = Math.hypot(vx, vz);
            const physSpd  = Math.hypot(physVx, physVz);
            const prevSpd  = car._prevSpd || 0;
            const fwdDot   = forward.x * physVx + forward.z * physVz;
            const dirSign  = Math.sign(fwdDot || 1) * (car.direction || 1);
            const latX = physVx - forward.x * fwdDot;
            const latZ = physVz - forward.z * fwdDot;
            const latSpd = Math.hypot(latX, latZ);

            const isAccelerating = inputSpd >= prevSpd - 0.01;

            const bigLat   = inputSpd > 1.0 && latSpd > inputSpd * 0.4;
            const bigDecel = !isAccelerating && inputSpd > 1.0 && physSpd < inputSpd * 0.5;
            const reversed = !isAccelerating && inputSpd > 1.0 && dirSign < 0;

            if (!car.driftPhysics && (bigLat || bigDecel || reversed)) {
              car.speed = Math.hypot(physVx, physVz) * dirSign;
              if (car.driftPhysics) { car._wvx = physVx; car._wvz = physVz; }
              vx = physVx; vz = physVz;
            }
            car._prevSpd = inputSpd;
          }

          physicsData.rigidBody.setLinvel({ x: vx, y: suspensionY, z: vz }, true);

          // THREE の向きを Rapier に書き込む（物理がヨーを上書きしないよう）
          physicsData.rigidBody.setRotation(
            { x: obj.quaternion.x, y: obj.quaternion.y, z: obj.quaternion.z, w: obj.quaternion.w }, false
          );

          // Rapierの位置・向きをTHREEに反映
          const pos = physicsData.rigidBody.translation();
          obj.position.set(pos.x, pos.y, pos.z);
          const rot = physicsData.rigidBody.rotation();
          obj.quaternion.set(rot.x, rot.y, rot.z, rot.w);
        } else {
          // 物理なし：直接座標移動
          obj.position.x += vx * dt;
          obj.position.z += vz * dt;
        }

        // 荷重移動によるボディの傾き（見た目のみ）
        this._applyBodyTilt(car, obj, dt);
      }

      // ホイールメッシュアニメーション（全車共通）
      this._updateWheelAnimations(dt);
    }

    pause3D() {
      if (this.animationId) {
        cancelAnimationFrame(this.animationId);
        this.animationId = null;
      }
    }

    resume3D() {
      if (!this.animationId && this.isInitialized && this.enable3D) {
        this._lastFrameTime = undefined;
        this._physicsAccumulator = 0;
        this.animate();
      }
    }

    dispose() {
      this.pause3D();
      
      if (this.resizeObserver) {
        this.resizeObserver.disconnect();
        this.resizeObserver = null;
      }
      
      if (this.positionUpdateInterval) {
        clearInterval(this.positionUpdateInterval);
        this.positionUpdateInterval = null;
      }
      
      this.clearScene();
      
      if (this.renderer) {
        this.renderer.dispose();
      }
      
      if (this.container && this.container.parentNode) {
        this.container.parentNode.removeChild(this.container);
      }
      
      this.modelAssets.clear();
      this.world = null;
    }
  }

  Scratch.extensions.register(new ThreeDExtension());
})(Scratch);
