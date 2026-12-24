(function(Scratch) {
  'use strict';

  // ============================================================
  // Bicycle model for real drift (FIALA/PACEJKA-style tire + friction circle + load transfer)
  // Standard coordinate system: U = forward speed, v = left lateral speed, R = yaw rate (positive left turning), delta = front wheel steering angle (positive on the left)
  // All calculations are performed with the acceleration [m/s^2] that is normalized to "vehicle mass = 1".
  // ============================================================
  const DRIFT_G = 9.81;
  const _clamp = (x, lo, hi) => Math.max(lo, Math.min(hi, x));
  const _smooth01 = (t) => { t = _clamp(t, 0, 1); return t * t * (3 - 2 * t); };
  // Tire lateral force curve (parameterized with Peak, Fall)
  const _tireCurve = (alpha, peak, fall) => Math.sin(fall * Math.atan(peak * alpha));

  // ============================================================
  // V3.8 Drift Physics (Adjusted toward Real)
  //  - Squeeze the steering wheel angle at high speed (the countersteer side during drift opens) + delay of the steering angle → Easy to go straight
  //  - Relaxation of tire lateral force (depending on the rise) + Grip drop due to left and right load → Smooth and natural under tendency
  //  - Reduce the yaw decay and leave it to the behavior of the tire itself → The tail comes out properly instead of "on the rail"
  //  - Outputs the side g/rear g/ front and back g, and is used for the roll/pitch representation of the body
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

    // Find "Drift Degree LAM(0 to 1)" from the side slide angle of the rear wheel
    const aRear = Math.atan2(s.v - b * s.r, Math.max(u0, 0.5));
    const lam = _smooth01((Math.abs(aRear) - 0.04) / 0.10) * wDyn;
    const dAlign = _clamp(1.2 * Math.atan2(s.v, Math.max(u0, 0.5)), -p.deltaLock, p.deltaLock);

    // --- The angle of the rudder ---
    // At high speed, the angle that can be cut is narrowed down.
    // However, the countersteer direction during drifting is open to almost all the steering angles.
    const steerRef = 11 * sc;
    const sl = Math.max(0, p.steerLimit ?? 1);
    const limited = p.deltaLock / (1 + sl * (uPos / steerRef) * (uPos / steerRef));
    const csDir = (p.steerCmd * dAlign > 0) ? 1 : 0.35;
    const lim = limited + (p.deltaLock - limited) * lam * csDir;
    const deltaCmd = _clamp(p.steerCmd * lim, -p.deltaLock, p.deltaLock);
    // Steering delays (that is heavier, faster when drifting). Easier to go straight ahead by softening sudden cuts in key input
    const tau = (0.012 + 0.03 * _clamp(uPos / (15 * sc), 0, 1)) * (1 - 0.6 * lam);
    s.dSt = (s.dSt === undefined) ? deltaCmd : s.dSt + (deltaCmd - s.dSt) * (1 - Math.exp(-dt / tau));
    let delta = s.dSt;

    // Counter steer aid (while drifting, point the front wheel in the direction of travel)
    const csAssist = p.csAssist ?? 0.4;
    s.cs = (s.cs || 0) + ((csAssist * lam * dAlign) - (s.cs || 0)) * (1 - Math.exp(-dt / 0.05));
    const csPriority = _clamp(p.csPriority ?? 0, 0, 1);
    const _opp = (delta * dAlign < 0) ? 1 : 0;   // When the manual rudder is reversed from the counter direction (cut inward inside the turning)
    delta *= 1 - _opp * csPriority * lam;         // LAM = degree of drift (0 to 1). Priority 1 + deep drift, the internal rudder to 0
    delta = _clamp(delta + s.cs, -p.deltaLock, p.deltaLock);

    // --- Load ---
    // Move forward and backward load (accelerate backwards, brake forward)
    const Nf = _clamp(p.wf - 0.20 * s.axPrev / g, 0.2, 0.8);
    const Nr = 1 - Nf;
    // Left and right load transfer: If the load is uneven on the outer tire, the total grip will drop (the front shaft is more likely to fall = it tends to be a natural understeer)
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

    // --- Tire lateral force ---
    const vfY = s.v + a * s.r;                                   // Horizontal velocity of the front axle
    const fLat  = vfY * Math.cos(delta) - u0 * Math.sin(delta);  // Horizontal speed of front wheel coordinates
    const fLong = u0  * Math.cos(delta) + vfY * Math.sin(delta); // Front and back speed of front wheel coordinates
    const alphaFraw = Math.atan2(fLat, Math.max(Math.abs(fLong), 0.5));
    const alphaRraw = Math.atan2(s.v - b * s.r, Math.max(Math.abs(u0), 0.5));
    // The lateral force of the tire stands up according to the "distance you ran" (relaxation length). Sudden slip angle change does not immediately become a force, and the behavior becomes smooth and stable
    const sigma = 0.4 * sc;
    const kRel = 1 - Math.exp(-Math.max(Math.hypot(u0, s.v), 1.5) * dt / sigma);
    if (s.alF === undefined) { s.alF = alphaFraw; s.alR = alphaRraw; }
    s.alF += (alphaFraw - s.alF) * kRel;
    s.alR += (alphaRraw - s.alR) * kRel;
    const alphaF = s.alF, alphaR = s.alR;

    // Maximum lateral force (friction circle: corrects vertical scale to maintain original slippage)
    const rF = Math.min(Math.abs(FxF) / Math.max(FmF * _longScale, 0.001), 0.85);
    const rR = Math.min(Math.abs(FxR) / Math.max(FmR * _longScale, 0.001), 0.85);
    const capF = Math.sqrt(1 - rF * rF);
    const capR = Math.sqrt(1 - rR * rR);
    const FyMaxF = FmF * p.latScale * capF;
    const FyMaxR = FmR * p.latScale * capR * (1 - 0.9 * p.hb);

    // Lateral force (People peak at about 9 degrees of slip angle, and drop to about 80% if you slip further)
    // Slow fade is determined not by "advance speed" but "to ground speed" (while it is sliding to the side, even with U≈0, the sliding friction works well)
    const lowSpd = 0.2 + 0.8 * _smooth01((Math.hypot(u0, s.v) - 0.3) / 2.5);
    const Fyf = -FyMaxF * lowSpd * Math.sin(1.4 * Math.atan(12 * alphaF));
    const Fyr = -FyMaxR * lowSpd * Math.sin(1.4 * Math.atan(12 * alphaR));

    const FyFt = Fyf * Math.cos(delta) + FxF * Math.sin(delta);
    const FxT  = FxR + FxF * Math.cos(delta) - Fyf * Math.sin(delta);

    // Reduces drag while drifting (scaling resistance in proportion to speed multipliers, preventing a peak)
    const _sc = sc;
    const drag = (0.121 + (0.04 - 0.121) * _smooth01((lam - 0.1) / 0.2)) / _sc;
    // The yaw decay: Leave the high speed range to the damping of the tires themselves (there was always a constant strong damping and a feeling of "on the rails"), leaving only for stabilization only near the stop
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
    // Horizontal acceleration of the vehicle (left is positive). Used to represent the role of the body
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
      // "Behind Sprite" Mode: Scratch 2D Background Color Removal
      this.bgRemovalEnabled = false;
      this.bgRemovalColors = []; // {r, g, b, tol, feather} array
      // For backward compatibility (default when monochromatic)
      this.bgRemovalTolerance = 30;
      this.bgRemovalFeather = 15;
      this._bgRemovalCanvas = null;
      this._bgRemovalContext = null;
      // Scratch screen acquired with RequestSnapshot
      this._scratchSnapshotImg = null;
      this._snapshotPending = false;
      
      // From lite: 2D canvas for final compositing
      this.replacementCanvas = null;
      this.replacementContext = null;
      
      // A pure white layer on the back of 3D in "back" mode
      this.whiteLayerCanvas = null;

      // Sky (gradient background) settings
      this.skyEnabled = false;
      this.skyColor = '#87CEEB';       // The color of the sky (top)
      this.skyGradientStrength = 1.0;  // Gradient Strength (0-1)
      this.skyGradientSize = 1.0;      // Gradient range (0 to 1)
      
      // From lite: luminance mask settings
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
      this._shadowFollowLights = undefined; // legacy follow mode removed
      // CSM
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
      
      // Physics engine (Rapier)
      this.rapierLoaded = false;
      this.RAPIER = null;           // Rapier module ref
      this.world = null;
      // objectId -> { rigidBody, collider, mesh, _originalMass }
      this.physicsBodies = new Map();
      this.physicsEnabled = false;
      this.timeStep = 1/60;
      this.debugMeshes = new Map();
      // handle → objectId map for collision events
      this.colliderHandleToId = new Map();
      
      // Collision detection
      this.collisionPairs = new Set();
      this.collisionHistory = new Map();
      this.lastCollisionPartner = new Map();
      
      // 3D model asset management
      this.modelAssets = new Map();
      this.nextAssetId = 1;

      // Car Controller Management ObjectID -> CarState
      this.carControllers = new Map();
      this._boundCarUpdate = this._updateAllCars.bind(this);
      this._carUpdateInterval = null;

      // Wheelset Management ObjectID -> {FL, FR, RL, RR, RR, ROTAXIS, Rotscale, SteerMaxDeg, ... }
      this.wheelSets = new Map();

      // Child mesh wire frame management `${objectId}::${meshName}` -> Three.mesh (wire)
      this.meshWireframes = new Map();
      
      // Camera zoom, FOV management
      this.cameraZoom = 1;
      this.cameraFOV = 75;

      // WebGPU/WebGL backend management
      this.usingWebGPU = false;       // Is it actually running on the webgpu?
      this.webgpuAvailable = null;    // NULL = untested, true/false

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
        // rapier3d-compat: ESM with inline WASM base64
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
     * Check if WebGPU is available, and if it's available, use Three.WebGurenderer
     * Initialize and return asynchronously. Returns null if unavailable or fails.
     *
     * Since THREE.JS R128 does not come with a WebGPurenderer,
     * Dynamically loads Three-WebGPU-Renderer (@unofficial shim).
     * However, since there are no public CDNs that are realistically stable,
     * Here, "I just check if there is a WebGPU native API,
     * Real renderer runs Three.WebGlRenderer with WebGPU Context
     * Adopt an approach.
     *
     * Specifically:
     *   1. Navigator.gpu exists → WebGPU-enabled browser
     *   2. Generate by passing { PowerPreference:'High-performance' to Three.WebGlRenderer
     *   3. Try to get the context of Renderer.domeElement with WebGPU
     *      → Success → WebGPU mode (this.usingWebGPU = True)
     *      → Failed → Continue in WebGL mode (Transparent Fallback)
     *
     * Three.js officially supports the WebGPU backend because of R163+
     * This R128-based project "WebGPU Context Priority Get" as above
     * + WebGL Fallback is the safest implementation.
     */
    async _detectWebGPU() {
      if (this.webgpuAvailable !== null) return this.webgpuAvailable;

      // STEP1: API Existence Check
      if (!navigator.gpu) {
        console.log('[WebGPU] navigator.gpu not found → WebGL fallback');
        this.webgpuAvailable = false;
        return false;
      }

      // STEP2: Attempt to get adapter
      try {
        const adapter = await navigator.gpu.requestAdapter({ powerPreference: 'high-performance' });
        if (!adapter) {
          console.log('[WebGPU] No adapter available → WebGL fallback');
          this.webgpuAvailable = false;
          return false;
        }
        // STEP3: Device acquisition attempt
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
     * Generate a renderer. If you can use WebGPU, give priority to the WebGPU context,
     * If it doesn't work, it will seamlessly fall back to the normal WebGL renderer.
     *
     * The WebGlRenderer of Three.js R128 internally uses Canvas.getContext('WebGL2')
     * I've tried, but with a WebGPU-enabled browser (Chrome 113+) it's a Canvas
     * By securing the 'webgpu' context first, use the best path on the GPU side.
     */
    async _createRenderer() {
      const gpuOk = await this._detectWebGPU();

      let canvas = document.createElement('canvas');

      if (gpuOk) {
        // Prevent WebGPU contexts to prevent WebGL from using the same Canvas.
        // WebglRenderer in Three.js R128 accepts the Canvas option,
        // Passing existing canvas saves no context conflicts.
        try {
          // Associate a WebGPU device with Canvas
          const adapter = await navigator.gpu.requestAdapter({ powerPreference: 'high-performance' });
          const device  = await adapter.requestDevice();
          const gpuCtx  = canvas.getContext('webgpu');

          if (gpuCtx) {
            const format = navigator.gpu.getPreferredCanvasFormat();
            gpuCtx.configure({ device, format, alphaMode: 'premultiplied' });

            // Since the WebGPU Context cannot be passed directly to the Three.js R128 WebglRenderer,
            // Here we build the minimum wrapper for the WebGPU native drawing loop.
            // The wrapper is the Renderer interface of Three.js (setSize/Render/Domelement
            // Imitation of /shadowmap/setclecolor/dispose).
            const renderer = this._buildWebGPURendererShim(canvas, device, gpuCtx, format);
            this.usingWebGPU = true;
            console.log('[WebGPU] Using WebGPU renderer shim ✓');
            return renderer;
          }
        } catch (e) {
          console.warn('[WebGPU] WebGPU context setup failed, falling back to WebGL', e);
        }
      }

      // --- WebGL Fallback ---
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
     * WebGPU native drawing wrapper.
     *
     * While continuing to use the scene graph of Three.js R128,
     * We adopt the "hybrid" method of synthesizing the final frame buffer with WebGPU.
     *
     * Implementation policy:
     *  - Drawing Three.js is done on the WebGL off-screen canvas (existing code is unchanged)
     *  - Convert completed frames to ImageBitmap and transcribe with copyExternalMaGetTexture of WebGPU
     *  - BLIT (copy drawing) on the final output canvas with the WebGPU Render Pass
     *
     * With this:
     *  - You can use all the functions (Shadow, CSM, Physics, etc.) of THREE.JS R128 as is
     *  - Easy to replace with WebGPurenderer when you raise Three.js to R163+ in the future
     *  - Only WebGL is fallback in _CreaterEnder() in a non-WebGPU environment
     */
    _buildWebGPURendererShim(outputCanvas, device, gpuCtx, format) {
      // --- Off-screen WebGL renderer (for Three.js drawing) ---
      const offscreenCanvas = document.createElement('canvas');
      const glRenderer = new THREE.WebGLRenderer({
        canvas: offscreenCanvas,
        antialias: true,
        alpha: true,
        preserveDrawingBuffer: true,
        powerPreference: 'high-performance',
      });

      // --- WebGPU BLIT Pipeline ---
      // A simple configuration that just sticks the sampler2d texture on the screen with a fragment shader
      const shaderModule = device.createShaderModule({ code: `@group(0) @binding(0) var s: sampler; @group(0) @binding(1) var t: texture_2d<f32>; @Builtin(Position) POS: vec4f, @location(0) uv: vec2f }; { // Full-screen Triangle Strip (4 vertexes) var xy = array<vec2f,4> (vec2f(-1.0, 1.0), vec2f( 1.0, 1.0), vec2f(-1.0, -1.0), vec2f( 1.0, -1.0) ); vec2f(1.0, 0.0), vec2f(0.0, 1.0), vec2f(1.0, 1.0) ); var o: vert; o.pos = vec4f(xy[vi], 0.0, 1.0); o.uv = uv[vi]; return o; vec4f { return texturesample(t, s, v.uv);`});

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

      // A wrapper object that mimics a Three.js Renderer interface
      const shim = {
        domElement: outputCanvas,
        shadowMap: glRenderer.shadowMap,   // Exposing the ShadowMap setting in Three.js as it is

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
          // 1. Off-screen drawing in Three.js
          glRenderer.render(scene, camera);

          // 2. Upload off-screen canvas to WebGPU texture
          const src = glRenderer.domElement;
          const w = src.width, h = src.height;

          if (w === 0 || h === 0) return;

          // If the texture size changes, regenerate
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

          // CopyExternalMaGetTexture is a browser that best transfers a Canvas → GPU
          device.queue.copyExternalImageToTexture(
            { source: src, flipY: false },
            { texture: _gpuTexture },
            [w, h]
          );

          // 3. WebGPU BLIT: Draw texture on canvas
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

        // The set of properties referenced by Three.js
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
        id: 'threedeeen',
        name: 'e3oT-GTpro EN',
        color1: '#FF6B6B',
        color2: '#FF5252',
        blocks: [
          {
            opcode: 'init',
            blockType: Scratch.BlockType.COMMAND,
            text: 'initialize 3D'
          },
          '---',
          {
            opcode: 'addCube',
            blockType: Scratch.BlockType.COMMAND,
            text: 'add cube size [SIZE] color [COLOR]',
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
            text: 'add sphere radius [RADIUS] color [COLOR]',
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
            text: 'add cylinder radius [RADIUS] height [HEIGHT] color [COLOR]',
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
            text: 'add plane width [WIDTH] height [HEIGHT] color [COLOR]',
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
            text: 'load 3D model file name [NAME]',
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
            text: 'add model from asset [ASSET_ID] scale [SCALE] color [COLOR] opacity [OPACITY] brightness [BRIGHTNESS]',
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
            text: 'add model from URL [URL] scale [SCALE] color [COLOR] opacity [OPACITY] brightness [BRIGHTNESS]',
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
            text: 'set physics engine [ENABLE]',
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
            text: 'set gravity to x:[X] y:[Y] z:[Z]',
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
            text: 'add physics to object [ID] type [TYPE] mass [MASS] shape [SHAPE]',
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
            text: 'set object [ID] physics type to [TYPE]',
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
            text: 'remove physics from object [ID]',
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
            text: 'set object [ID] Y rotation to [Y] degrees',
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
            text: 'set object [ID] rotation inertia [ENABLE]',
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
            text: 'set object [ID] velocity to x:[X] y:[Y] z:[Z]',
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
            text: 'set object [ID] XZ position to x:[X] z:[Z] (keep Y)',
            arguments: {
              ID: { type: Scratch.ArgumentType.NUMBER, defaultValue: 1 },
              X:  { type: Scratch.ArgumentType.NUMBER, defaultValue: 0 },
              Z:  { type: Scratch.ArgumentType.NUMBER, defaultValue: 0 }
            }
          },
          {
            opcode: 'setObjectVelocityXZ',
            blockType: Scratch.BlockType.COMMAND,
            text: 'set object [ID] XZ velocity to x:[X] z:[Z] (keep Y velocity)',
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
            text: 'apply force to object [ID] x:[X] y:[Y] z:[Z]',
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
            text: 'apply impulse to object [ID] x:[X] y:[Y] z:[Z]',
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
            text: 'set object [ID] mass to [MASS]',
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
            text: 'set object [ID] friction to [FRICTION]',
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
            text: 'set object [ID] restitution to [RESTITUTION]',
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
            text: 'set object [ID] collider position offset to x:[X] y:[Y] z:[Z]',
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
            text: 'object [ID] collider offset [AXIS]',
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
            text: 'set object [ID] collider size to x:[X] y:[Y] z:[Z]',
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
            text: 'object [ID] collider size [AXIS]',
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
            text: 'set the round radius of the object [ID] to [RADIUS] (0-0.5)',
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
            text: 'round radius of object [ID]',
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
            text: 'show object [ID] collider [SHOW]',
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
            text: 'object [ID1] is colliding with [ID2]',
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
            text: 'object [ID] is colliding with something',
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
            text: 'object [ID] last collision partner ID',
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
            text: 'clear collision history'
          },
          '---',
          {
            opcode: 'setObjectPosition',
            blockType: Scratch.BlockType.COMMAND,
            text: 'set object [ID] position to x:[X] y:[Y] z:[Z]',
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
            text: 'move object [ID] by x:[X] y:[Y] z:[Z]',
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
            text: 'set object [ID] rotation to x:[X] y:[Y] z:[Z] degrees',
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
            text: 'rotate object [ID] by x:[X] y:[Y] z:[Z] degrees',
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
            text: 'set object [ID] scale to x:[X] y:[Y] z:[Z] times',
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
            text: 'set object [ID] color to [COLOR]',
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
            text: 'set object [ID] opacity to [OPACITY]',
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
            text: 'set object [ID] brightness to [BRIGHTNESS]',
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
            text: 'delete object [ID]',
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
            text: 'tracking Camera Orientation Offset X:[AX]°Z:[AZ]° (up/down/sloping)',
            arguments: {
              AX: { type: Scratch.ArgumentType.NUMBER, defaultValue: 0 },
              AZ: { type: Scratch.ArgumentType.NUMBER, defaultValue: 0 }
            }
          },
          {
            opcode: 'followObjectWithCameraXYZ',
            blockType: Scratch.BlockType.COMMAND,
            text: 'orient the object [ID] with the camera to point the offset x:[AX]°y:[ANGLE]°z:[AZ]° position offset x:[X] y:[Y] z:[Z] Tracking with delay [LAG]',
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
            text: 'camera object [ID] oriental offset +x[ANGLE] x:[X] Y:[Y] Z:[Z] offset delay [LAG]',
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
            text: 'set the tracking camera delay to [LAG] (0=immediate/1=maximum)',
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
            text: 'stop camera follow'
          },
          {
            opcode: 'setCameraPosition',
            blockType: Scratch.BlockType.COMMAND,
            text: 'set camera position to x:[X] y:[Y] z:[Z]',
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
            text: 'move camera by x:[X] y:[Y] z:[Z]',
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
            text: 'set camera rotation to x:[X] y:[Y] z:[Z] degrees',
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
            text: 'point camera at object [ID]',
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
            text: 'point camera at x:[X] y:[Y] z:[Z]',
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
            text: 'double [ZOOM] camera zoom magnification',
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
            text: 'change the zoom magnification of the camera [DELTA]',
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
            text: 'set the viewing angle (FOV) of the camera to the [FOV] degree',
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
            text: 'set 3D depth to [DEPTH]',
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
            text: 'object [ID] to the deepest Shadow Cutting Distance [D1] Boxing Distance [D2] Hide Distance [D3] (0=Do not use that stage)',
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
            text: 'stop setting to lighter the depth of object [ID]',
            arguments: { ID: { type: Scratch.ArgumentType.NUMBER, defaultValue: 1 } }
          },
          {
            opcode: 'getDistanceLodStats',
            blockType: Scratch.BlockType.REPORTER,
            text: 'lightweight status of objects [ID]',
            arguments: { ID: { type: Scratch.ArgumentType.NUMBER, defaultValue: 1 } }
          },
          '---',
          {
            opcode: 'setSmokeHold',
            blockType: Scratch.BlockType.COMMAND,
            text: 'erase Smoke Backfire to [MODE]',
            arguments: {
              MODE: { type: Scratch.ArgumentType.STRING, menu: 'smokeHoldModes', defaultValue: 'hold' }
            }
          },
          {
            opcode: 'setMotionInterpolationMode',
            blockType: Scratch.BlockType.COMMAND,
            text: 'set motion interpolation (camera follow-up and replay prevention) to [MODE]',
            arguments: {
              MODE: { type: Scratch.ArgumentType.STRING, menu: 'motionInterpModes', defaultValue: 'weak' }
            }
          },
          {
            opcode: 'setMotionInterpolation',
            blockType: Scratch.BlockType.COMMAND,
            hideFromPalette: true,
            text: 'set motion interpolation (camera follow-up and replay prevention) to [ENABLE]',
            arguments: {
              ENABLE: { type: Scratch.ArgumentType.STRING, menu: 'enableOptions', defaultValue: 'on' }
            }
          },
          {
            opcode: 'setRenderResolution',
            blockType: Scratch.BlockType.COMMAND,
            text: 'set the drawing resolution to [PERCENT] % Enlarged view [UPSCALE]',
            arguments: {
              PERCENT: { type: Scratch.ArgumentType.NUMBER, defaultValue: 100 },
              UPSCALE: { type: Scratch.ArgumentType.STRING, menu: 'renderUpscaleModes', defaultValue: 'smooth' }
            }
          },
          {
            opcode: 'getRenderResolution',
            blockType: Scratch.BlockType.REPORTER,
            text: 'drawing resolution (%)',
            arguments: {}
          },
          '---',
          {
            opcode: 'setSkyColor',
            blockType: Scratch.BlockType.COMMAND,
            text: 'set sky color [COLOR] gradient strength [STRENGTH] size [SIZE]',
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
            text: 'set sky visible [STATE]',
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
            text: 'set background removal to [STATE]',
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
            text: 'added background removal color Color: [COLOR] Allowable Value: [TOL] Fade: [FEATHER]',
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
            text: 'clear all background removal colors'
          },
          {
            opcode: 'set3DOpacity',
            blockType: Scratch.BlockType.COMMAND,
            text: 'set 3D opacity to [OPACITY]',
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
            text: 'set 3D blend mode to [MODE]',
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
            text: 'set 3D rendering [ENABLE]',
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
            text: 'show 3D with white (luminance) mask [ENABLE]',
            arguments: {
              ENABLE: { type: Scratch.ArgumentType.STRING, menu: 'enableOptions', defaultValue: 'off' }
            }
          },
          {
            opcode: 'setLuminanceMaskThreshold',
            blockType: Scratch.BlockType.COMMAND,
            hideFromPalette: true,
            text: 'set white threshold (0~1) to [THRESHOLD]',
            arguments: {
              THRESHOLD: { type: Scratch.ArgumentType.NUMBER, defaultValue: 0.8 }
            }
          },
          {
            opcode: 'setLuminanceMaskFeather',
            blockType: Scratch.BlockType.COMMAND,
            hideFromPalette: true,
            text: 'set edge softness (0~1) to [FEATHER]',
            arguments: {
              FEATHER: { type: Scratch.ArgumentType.NUMBER, defaultValue: 0.1 }
            }
          },
          {
            opcode: 'setLuminanceMaskUpdateInterval',
            blockType: Scratch.BlockType.COMMAND,
            hideFromPalette: true,
            text: 'set white-detect update interval (ms) to [INTERVAL]',
            arguments: {
              INTERVAL: { type: Scratch.ArgumentType.NUMBER, defaultValue: 50 }
            }
          },
          {
            opcode: 'debugMask',
            blockType: Scratch.BlockType.COMMAND,
            hideFromPalette: true,
            text: 'mask debug overlay [ENABLE]',
            arguments: {
              ENABLE: { type: Scratch.ArgumentType.STRING, menu: 'enableOptions', defaultValue: 'off' }
            }
          },
          {
            opcode: 'checkWhitePixels',
            blockType: Scratch.BlockType.REPORTER,
            hideFromPalette: true,
            text: 'white pixel ratio (%) threshold:[THRESHOLD]',
            arguments: {
              THRESHOLD: { type: Scratch.ArgumentType.NUMBER, defaultValue: 0.7 }
            }
          },
          {
            opcode: 'debugSourceCanvas',
            blockType: Scratch.BlockType.COMMAND,
            hideFromPalette: true,
            text: 'debug-print source canvas info'
          },
          '---',
          {
            opcode: 'addLight',
            blockType: Scratch.BlockType.COMMAND,
            text: 'add [TYPE] light color [COLOR] intensity [INTENSITY]',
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
            text: 'set light [ID] position to x:[X] y:[Y] z:[Z]',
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
            text: 'setup CSM shadows cascades:[CASCADES] max distance:[DISTANCE] map size:[MAPSIZE]',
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
            text: 'set CSM shadows [ENABLE]',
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
            text: 'delete asset [ASSET_ID]',
            arguments: {
              // change: removed menu 'modelAssets', type is NUMBER
              ASSET_ID: {
                type: Scratch.ArgumentType.NUMBER,
                defaultValue: 1
              }
            }
          },
          {
            opcode: 'listModelAssets',
            blockType: Scratch.BlockType.REPORTER,
            text: 'list of model assets'
          },
          {
            opcode: 'getModelAssetName',
            blockType: Scratch.BlockType.REPORTER,
            text: 'name of asset [ASSET_ID]',
            arguments: {
              // change: removed menu 'modelAssets', type is NUMBER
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
            text: 'export project data'
          },
          {
            opcode: 'importProjectData',
            blockType: Scratch.BlockType.COMMAND,
            hideFromPalette: true,
            text: 'import project data [DATA]',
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
            text: 'drawing backend'
          },
          {
            opcode: 'getObjectCount',
            blockType: Scratch.BlockType.REPORTER,
            text: 'object count'
          },
          {
            opcode: 'getLastObjectId',
            blockType: Scratch.BlockType.REPORTER,
            text: 'ID of last created object'
          },
          {
            opcode: 'getObjectRotation',
            blockType: Scratch.BlockType.REPORTER,
            text: 'object [ID] Orientation [AXIS] (degrees)',
            arguments: {
              ID:   { type: Scratch.ArgumentType.NUMBER, defaultValue: 1 },
              AXIS: { type: Scratch.ArgumentType.STRING, menu: 'axes', defaultValue: 'y' }
            }
          },
          {
            opcode: 'getObjectRotationY',
            blockType: Scratch.BlockType.REPORTER,
            text: 'object [ID] Y orientation (degrees)',
            arguments: {
              ID: { type: Scratch.ArgumentType.NUMBER, defaultValue: 1 }
            }
          },
          {
            opcode: 'getObjectPosition',
            blockType: Scratch.BlockType.REPORTER,
            text: 'object [ID] [AXIS] position',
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
            text: 'object [ID] [AXIS] velocity',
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
            text: 'camera [AXIS] position',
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
            text: 'camera zoom magnification'
          },
          {
            opcode: 'getCameraFOV',
            blockType: Scratch.BlockType.REPORTER,
            text: 'camera viewing angle (FOV)'
          },
          '---',
          {
            opcode: 'setupCar',
            blockType: Scratch.BlockType.COMMAND,
            text: 'set Object [ID] as a Car Gear [GEARS] Stage [GEARMODE] Rotation Speed [STEER_SPEED] Speed Magnification [SPEED_SCALE] RPM Limit [RPM_LIMIT]',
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
            text: 'unset car settings for object [ID]',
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
            text: 'object [ID] [ACTION] Strength [VALUE]',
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
            text: 'reset input for object [ID]',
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
            text: 'speed of object [ID]',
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
            text: 'current RPM of Object [ID]',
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
            text: 'object [ID] Current Gear',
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
            text: 'object [ID] Smoke Setting Color [COLOR] Size [SIZE] Life [LIFE] Seconds Rising [RISE] Darkness [OPACITY]',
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
            text: 'smoke from [WHEEL] object [ID] Strength [AMOUNT]',
            arguments: {
              ID:     { type: Scratch.ArgumentType.NUMBER, defaultValue: 1 },
              WHEEL:  { type: Scratch.ArgumentType.STRING, menu: 'smokeWheels', defaultValue: 'both' },
              AMOUNT: { type: Scratch.ArgumentType.NUMBER, defaultValue: 1 }
            }
          },
          {
            opcode: 'fireBackfire',
            blockType: Scratch.BlockType.COMMAND,
            text: 'backfire Object [ID] Position X [X] Y [Y] Z [Z] Direction Horizontal [YAW]° Up and Down [PITCH]° [SIZE]',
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
            text: 'set the slow turning magnification of the object [ID] to [BOOST]',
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
            text: 'make the brake force of the object [ID] [POWER]',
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
            text: 'list of child mesh names of objects [ID]',
            arguments: {
              ID: { type: Scratch.ArgumentType.NUMBER, defaultValue: 1 }
            }
          },
          {
            opcode: 'showMeshWireframe',
            blockType: Scratch.BlockType.COMMAND,
            text: 'wireframe Mesh [MESH_NAME] Object [ID] [ENABLE]',
            arguments: {
              ID:        { type: Scratch.ArgumentType.NUMBER, defaultValue: 1 },
              MESH_NAME: { type: Scratch.ArgumentType.STRING, defaultValue: 'Object_5' },
              ENABLE:    { type: Scratch.ArgumentType.STRING, menu: 'enableOptions', defaultValue: 'on' }
            }
          },
          {
            opcode: 'assignWheelMesh',
            blockType: Scratch.BlockType.COMMAND,
            text: 'assign Mesh [MESH_NAME] of Object [ID] to Tire [WHEEL_POS]',
            arguments: {
              ID:        { type: Scratch.ArgumentType.NUMBER, defaultValue: 1 },
              MESH_NAME: { type: Scratch.ArgumentType.STRING, defaultValue: 'Wheel_FL' },
              WHEEL_POS: { type: Scratch.ArgumentType.STRING, menu: 'wheelPositions', defaultValue: 'FL' }
            }
          },
          {
            opcode: 'setWheelRotationAxis',
            blockType: Scratch.BlockType.COMMAND,
            text: 'set the tire rotation axis to [AXIS] on the object [ID]',
            arguments: {
              ID:   { type: Scratch.ArgumentType.NUMBER, defaultValue: 1 },
              AXIS: { type: Scratch.ArgumentType.STRING, menu: 'wheelAxes', defaultValue: 'x' }
            }
          },
          {
            opcode: 'setWheelRotationScale',
            blockType: Scratch.BlockType.COMMAND,
            text: 'set the tire rotation coefficient of object [ID] to [SCALE]',
            arguments: {
              ID:    { type: Scratch.ArgumentType.NUMBER, defaultValue: 1 },
              SCALE: { type: Scratch.ArgumentType.NUMBER, defaultValue: 1 }
            }
          },
          {
            opcode: 'setSteeringMeshAngle',
            blockType: Scratch.BlockType.COMMAND,
            text: 'set the maximum front wheel steering angle of the object [ID] to [DEGREES] degrees',
            arguments: {
              ID:      { type: Scratch.ArgumentType.NUMBER, defaultValue: 1 },
              DEGREES: { type: Scratch.ArgumentType.NUMBER, defaultValue: 30 }
            }
          },
          {
            opcode: 'setHandle',
            blockType: Scratch.BlockType.COMMAND,
            text: 'sets the handle [MESH_NAME] object [ID] Rotating axis: X[AX] Y [AY] Z [AZ] Maximum angle: [DEG] degree',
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
            text: 'unscrew all handles for object [ID]',
            arguments: {
              ID: { type: Scratch.ArgumentType.NUMBER, defaultValue: 1 }
            }
          },
          {
            opcode: 'setLateralFriction',
            blockType: Scratch.BlockType.COMMAND,
            text: 'make Object [ID] Side Friction [FRICTION] (0=Ice/1=Grip)',
            arguments: {
              ID:      { type: Scratch.ArgumentType.NUMBER, defaultValue: 1 },
              FRICTION: { type: Scratch.ArgumentType.NUMBER, defaultValue: 1 }
            }
          },
          {
            opcode: 'setSteerAxis',
            blockType: Scratch.BlockType.COMMAND,
            text: 'set the steering axis of the front wheel of the object [ID] to [AXIS]',
            arguments: {
              ID:   { type: Scratch.ArgumentType.NUMBER, defaultValue: 1 },
              AXIS: { type: Scratch.ArgumentType.STRING, menu: 'wheelAxes', defaultValue: 'y' }
            }
          },
          {
            opcode: 'setSteerInvert',
            blockType: Scratch.BlockType.COMMAND,
            text: 'invert the steering direction of the front wheel of the object [ID] [ENABLE]',
            arguments: {
              ID:     { type: Scratch.ArgumentType.NUMBER, defaultValue: 1 },
              ENABLE: { type: Scratch.ArgumentType.STRING, menu: 'enableOptions', defaultValue: 'on' }
            }
          },
          {
            opcode: 'setWheelRadius',
            blockType: Scratch.BlockType.COMMAND,
            text: 'set the radius of the tire [WHEEL_POS] of the object [ID] to [RADIUS] (0=automatic)',
            arguments: {
              ID:        { type: Scratch.ArgumentType.NUMBER, defaultValue: 1 },
              WHEEL_POS: { type: Scratch.ArgumentType.STRING, menu: 'wheelPositions', defaultValue: 'FL' },
              RADIUS:    { type: Scratch.ArgumentType.NUMBER, defaultValue: 0.35 }
            }
          },
          {
            opcode: 'getWheelRadius',
            blockType: Scratch.BlockType.REPORTER,
            text: 'tire [WHEEL_POS] radius of object [ID]',
            arguments: {
              ID:        { type: Scratch.ArgumentType.NUMBER, defaultValue: 1 },
              WHEEL_POS: { type: Scratch.ArgumentType.STRING, menu: 'wheelPositions', defaultValue: 'FL' }
            }
          },
          {
            opcode: 'getWheelRotation',
            blockType: Scratch.BlockType.REPORTER,
            text: 'the rotation degree (degrees) of the [END] tire of the object [ID]',
            arguments: {
              ID:  { type: Scratch.ArgumentType.NUMBER, defaultValue: 1 },
              END: { type: Scratch.ArgumentType.STRING, menu: 'wheelEnds', defaultValue: 'front' }
            }
          },
          {
            opcode: 'getFrontWheelSteer',
            blockType: Scratch.BlockType.REPORTER,
            text: 'the angle (degree) of the front wheel of the object [ID]',
            arguments: {
              ID: { type: Scratch.ArgumentType.NUMBER, defaultValue: 1 }
            }
          },
          {
            opcode: 'setWheelRotation',
            blockType: Scratch.BlockType.COMMAND,
            text: 'revs [END] tires to [DEG] degrees of object [ID]',
            arguments: {
              ID:  { type: Scratch.ArgumentType.NUMBER, defaultValue: 1 },
              END: { type: Scratch.ArgumentType.STRING, menu: 'wheelEnds', defaultValue: 'front' },
              DEG: { type: Scratch.ArgumentType.NUMBER, defaultValue: 0 }
            }
          },
          {
            opcode: 'setFrontWheelSteer',
            blockType: Scratch.BlockType.COMMAND,
            text: 'the angle of the front wheel of the object [ID] is [DEG] degrees (reflected during replay mode)',
            arguments: {
              ID:  { type: Scratch.ArgumentType.NUMBER, defaultValue: 1 },
              DEG: { type: Scratch.ArgumentType.NUMBER, defaultValue: 0 }
            }
          },
          {
            opcode: 'setWheelReplayMode',
            blockType: Scratch.BlockType.COMMAND,
            text: 'set the tire replay mode of object [ID] to [ENABLE] (Automatic rotation/stop steering)',
            arguments: {
              ID:     { type: Scratch.ArgumentType.NUMBER, defaultValue: 1 },
              ENABLE: { type: Scratch.ArgumentType.STRING, menu: 'enableOptions', defaultValue: 'on' }
            }
          },
          {
            opcode: 'setDriftPhysics',
            blockType: Scratch.BlockType.COMMAND,
            text: 'set real drift physical for object [ID] to [ENABLE]',
            arguments: {
              ID:     { type: Scratch.ArgumentType.NUMBER, defaultValue: 1 },
              ENABLE: { type: Scratch.ArgumentType.STRING, menu: 'enableOptions', defaultValue: 'on' }
            }
          },
          {
            opcode: 'setDrivetrain',
            blockType: Scratch.BlockType.COMMAND,
            text: 'make the drive method of object [ID] [DRIVE]',
            arguments: {
              ID:    { type: Scratch.ArgumentType.NUMBER, defaultValue: 1 },
              DRIVE: { type: Scratch.ArgumentType.STRING, menu: 'drivetrains', defaultValue: 'FR' }
            }
          },
          {
            opcode: 'setAwdSplit',
            blockType: Scratch.BlockType.COMMAND,
            text: 'set the 4WD front wheel torque distribution of the object [ID] to [PERCENT] %',
            arguments: {
              ID:      { type: Scratch.ArgumentType.NUMBER, defaultValue: 1 },
              PERCENT: { type: Scratch.ArgumentType.NUMBER, defaultValue: 40 }
            }
          },
          {
            opcode: 'setAxleGrip',
            blockType: Scratch.BlockType.COMMAND,
            text: 'object [ID] Tire Grip Front Wheel [FRONT] Rear Wheel [REAR] (1=Standard)',
            arguments: {
              ID:    { type: Scratch.ArgumentType.NUMBER, defaultValue: 1 },
              FRONT: { type: Scratch.ArgumentType.NUMBER, defaultValue: 1 },
              REAR:  { type: Scratch.ArgumentType.NUMBER, defaultValue: 1 }
            }
          },
          {
            opcode: 'setCounterSteerAssist',
            blockType: Scratch.BlockType.COMMAND,
            text: 'set the countersteer aid of the object [ID] to [STRENGTH] (0=manual only/1=full automatic)',
            arguments: {
              ID:       { type: Scratch.ArgumentType.NUMBER, defaultValue: 1 },
              STRENGTH: { type: Scratch.ArgumentType.NUMBER, defaultValue: 0.3 }
            }
          },
          {
            opcode: 'setCounterSteerPriority',
            blockType: Scratch.BlockType.COMMAND,
            text: 'set the countersteer priority of the object [ID] to [VALUE] (0=Manual and Add/1=Counter Priority with Suppressing Inward Manual Rudders While Drifting)',
            arguments: {
              ID:    { type: Scratch.ArgumentType.NUMBER, defaultValue: 1 },
              VALUE: { type: Scratch.ArgumentType.NUMBER, defaultValue: 0.5 }
            }
          },
          {
            opcode: 'setYawDamping',
            blockType: Scratch.BlockType.COMMAND,
            text: 'set inertia attenuation of object [ID] to [VALUE] (small = well rotated / large = stable)',
            arguments: {
              ID:    { type: Scratch.ArgumentType.NUMBER, defaultValue: 1 },
              VALUE: { type: Scratch.ArgumentType.NUMBER, defaultValue: 2.5 }
            }
          },
          {
            opcode: 'setSteerLimit',
            blockType: Scratch.BlockType.COMMAND,
            text: 'set the high speed handle limit of object [ID] to [VALUE] (0=no limit/1=standard/2=strong=straight forward)',
            arguments: {
              ID:    { type: Scratch.ArgumentType.NUMBER, defaultValue: 1 },
              VALUE: { type: Scratch.ArgumentType.NUMBER, defaultValue: 1 }
            }
          },
          {
            opcode: 'setBodyTilt',
            blockType: Scratch.BlockType.COMMAND,
            text: 'object [ID] Body Tilt Roll [ROLL]°/G Pitch [PITCH]°/G Following [RESPONSE] (0=Not tilted)',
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
            text: 'object [ID] Suspension Maximum Extension [DROOP] % Maximum Shrink [BUMP] % (Tire Radius / 0 = Fixed to the Body)',
            arguments: {
              ID:    { type: Scratch.ArgumentType.NUMBER, defaultValue: 1 },
              DROOP: { type: Scratch.ArgumentType.NUMBER, defaultValue: 50 },
              BUMP:  { type: Scratch.ArgumentType.NUMBER, defaultValue: 30 }
            }
          },
          {
            opcode: 'setWheelGround',
            blockType: Scratch.BlockType.COMMAND,
            text: 'set the wheel grounding of the object [ID] to [ENABLE] (determine the ground by the actual tire position and radius)',
            arguments: {
              ID:     { type: Scratch.ArgumentType.NUMBER, defaultValue: 1 },
              ENABLE: { type: Scratch.ArgumentType.STRING, menu: 'enableOptions', defaultValue: 'on' }
            }
          },
          {
            opcode: 'setWheelCollision',
            blockType: Scratch.BlockType.COMMAND,
            text: 'set the wheel collision detection on the object [ID] to [ENABLE] (trenches on curbs, walls, and obstacles)',
            arguments: {
              ID:     { type: Scratch.ArgumentType.NUMBER, defaultValue: 1 },
              ENABLE: { type: Scratch.ArgumentType.STRING, menu: 'enableOptions', defaultValue: 'on' }
            }
          },
          {
            opcode: 'setDriftGrip',
            blockType: Scratch.BlockType.COMMAND,
            hideFromPalette: true,
            text: 'make the tire grip of the object [ID] [GRIP] (1=standard)',
            arguments: {
              ID:    { type: Scratch.ArgumentType.NUMBER, defaultValue: 1 },
              GRIP:  { type: Scratch.ArgumentType.NUMBER, defaultValue: 1.0 }
            }
          },
          {
            opcode: 'setHandbrake',
            blockType: Scratch.BlockType.COMMAND,
            text: 'set the side brake of object [ID] to [ENABLE]',
            arguments: {
              ID:     { type: Scratch.ArgumentType.NUMBER, defaultValue: 1 },
              ENABLE: { type: Scratch.ArgumentType.STRING, menu: 'enableOptions', defaultValue: 'off' }
            }
          },
          {
            opcode: 'setWheelbase',
            blockType: Scratch.BlockType.COMMAND,
            text: 'set the wheelbase of the object [ID] to [LENGTH] (0=automatic)',
            arguments: {
              ID:     { type: Scratch.ArgumentType.NUMBER, defaultValue: 1 },
              LENGTH: { type: Scratch.ArgumentType.NUMBER, defaultValue: 0 }
            }
          },
          {
            opcode: 'getSlipAngle',
            blockType: Scratch.BlockType.REPORTER,
            text: 'object [ID] Side-slip angle (degree) (+= sliding to the right)',
            arguments: {
              ID: { type: Scratch.ArgumentType.NUMBER, defaultValue: 1 }
            }
          },
          '---',
          {
            opcode: 'setGearShiftPoint',
            blockType: Scratch.BlockType.COMMAND,
            text: '[GEAR] speed [DIRECTION] with [PERCENT] %',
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
            text: '[DIRECTION] Gear Object [ID]',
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
            text: 'set the gear of the object [ID] to [GEAR] (0=N)',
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
            text: 'delete all 3D objects'
          },
          {
            opcode: 'pause3D',
            blockType: Scratch.BlockType.COMMAND,
            hideFromPalette: true,
            text: 'pause 3D rendering'
          },
          {
            opcode: 'resume3D',
            blockType: Scratch.BlockType.COMMAND,
            hideFromPalette: true,
            text: 'resume 3D rendering'
          }
        ],
        menus: {
          depthModes: {
            acceptReporters: false,
            items: [
              { text: 'front', value: 'front' },
              { text: 'back', value: 'back' },
              { text: 'behind sprites', value: 'behind' }
            ]
          },
          blendModes: {
            acceptReporters: false,
            items: [
              { text: 'normal', value: 'normal' },
              { text: 'multiply', value: 'multiply' },
              { text: 'screen', value: 'screen' },
              { text: 'overlay', value: 'overlay' },
              { text: 'soft light', value: 'soft-light' },
              { text: 'hard light', value: 'hard-light' },
              { text: 'difference', value: 'difference' },
              { text: 'exclusion', value: 'exclusion' }
            ]
          },
          enableOptions: {
            acceptReporters: false,
            items: [
              { text: 'on', value: 'on' },
              { text: 'off', value: 'off' }
            ]
          },
          wheelEnds: {
            acceptReporters: false,
            items: [
              { text: 'before', value: 'front' },
              { text: 'rear', value: 'rear' }
            ]
          },
          drivetrains: {
            acceptReporters: false,
            items: [
              { text: 'FR (rear-wheel drive)', value: 'FR' },
              { text: 'FF (front wheel drive)', value: 'FF' },
              { text: '4WD (four-wheel drive)', value: '4WD' }
            ]
          },
          lightTypes: {
            acceptReporters: false,
            items: [
              { text: 'directional', value: 'directional' },
              { text: 'point', value: 'point' },
              { text: 'ambient', value: 'ambient' }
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
              { text: 'original color', value: 'default' },
              { text: 'custom', value: 'custom' }
            ]
          },
          physicsShapes: {
            acceptReporters: false,
            items: [
              { text: 'box', value: 'box' },
              { text: 'round box shape', value: 'roundedBox' },
              { text: 'sphere', value: 'sphere' },
              { text: 'cylinder', value: 'cylinder' },
              { text: 'convex hull (for GLTF models)', value: 'convexHull' },
              { text: 'plane', value: 'plane' },
              { text: 'mesh (static)', value: 'trimesh' }
            ]
          },
          physicsTypes: {
            acceptReporters: false,
            items: [
              { text: 'dynamic', value: 'dynamic' },
              { text: 'static', value: 'static' }
            ]
          },
          gearModes: {
            acceptReporters: false,
            items: [
              { text: 'auto', value: 'auto' },
              { text: 'semi-automatic', value: 'semiauto' }
            ]
          },
          carInputActions: {
            acceptReporters: false,
            items: [
              { text: 'to accelerate', value: 'accel' },
              { text: 'brake', value: 'brake' },
              { text: 'back up', value: 'back' },
              { text: 'turn right', value: 'right' },
              { text: 'turn left', value: 'left' }
            ]
          },
          smokeHoldModes: {
            acceptReporters: false,
            items: [
              { text: 'off (Fix the existing smoke/flame on the spot)', value: 'hold' },
              { text: 'on (disappears as usual)', value: 'normal' }
            ]
          },
          motionInterpModes: {
            acceptReporters: false,
            items: [
              { text: 'off', value: 'off' },
              { text: 'weak (minimum lag)', value: 'weak' },
              { text: 'standard', value: 'normal' },
              { text: 'strong (the smoothest/large lag)', value: 'strong' }
            ]
          },
          renderUpscaleModes: {
            acceptReporters: false,
            items: [
              { text: 'smooth', value: 'smooth' },
              { text: 'dot style', value: 'pixel' }
            ]
          },
          smokeWheels: {
            acceptReporters: false,
            items: [
              { text: 'both rear wheels', value: 'both' },
              { text: 'back left (RL)', value: 'RL' },
              { text: 'rear right (RR)', value: 'RR' }
            ]
          },
          shiftDirections: {
            acceptReporters: false,
            items: [
              { text: 'i\'ll give', value: 'up' },
              { text: 'lower', value: 'down' }
            ]
          },
          wheelPositions: {
            acceptReporters: false,
            items: [
              { text: 'front left (FL)', value: 'FL' },
              { text: 'front right (FR)', value: 'FR' },
              { text: 'back left (RL)', value: 'RL' },
              { text: 'rear right (RR)', value: 'RR' }
            ]
          },
          wheelAxes: {
            acceptReporters: false,
            items: [
              { text: 'x axis', value: 'x' },
              { text: 'y-axis', value: 'y' },
              { text: 'z-axis', value: 'z' }
            ]
          }
        }
      };
    }

    // removed: _getModelAssetItems() (unused)

    initPhysicsWorld() {
      if (this.world) return;
      const RAPIER = this.RAPIER;

      const gravity = { x: 0.0, y: -9.82, z: 0.0 };
      this.world = new RAPIER.World(gravity);

      // detect collision start/end via Rapier event queue
      this.eventQueue = new RAPIER.EventQueue(true);

      console.log('Physics world initialized with Rapier');
    }

    // collision events handled in updatePhysics() drainCollisionEvents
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

    // Rapier version
    addPhysicsToObject(args) {
        if (!this.isInitialized || !this.world) return;
        const RAPIER = this.RAPIER;

        const id    = Scratch.Cast.toNumber(args.ID);
        const type  = args.TYPE;          // 'dynamic' | 'static'
        const mass  = type === 'static' ? 0 : Math.max(Scratch.Cast.toNumber(args.MASS), 1);
        const shapeType = args.SHAPE;

        const mesh = this.objects.get(id);
        if (!mesh) { console.warn('Object not found:', id); return; }

        // remove existing physics then re-register
        if (this.physicsBodies.has(id)) this.removePhysicsFromObject({ ID: id });

        // size from THREE.js bounding box
        const box3 = new THREE.Box3().setFromObject(mesh);
        const size = new THREE.Vector3(); box3.getSize(size);
        const sphereBounds = new THREE.Sphere(); box3.getBoundingSphere(sphereBounds);

        // --- build Rapier collider descriptor by shape ---
        let colliderDesc;
        if (shapeType === 'box') {
            colliderDesc = RAPIER.ColliderDesc.cuboid(size.x/2, size.y/2, size.z/2);

        } else if (shapeType === 'roundedBox') {
            // BorderRadius = 25% of the short sides. Rapier's RoundCuboid is
            // Because "Innerhalf + BorderRadius = Outerhalf",
            // Innerhalf = Outerhalf - Pass with BorderRadius.
            // Changed to 25% because it is difficult to feel at 10%.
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
            // Rapier halfspace (infinite plane) is static only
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
            // Rapier fully supports Box/Sphere vs static Trimesh
            // static Trimesh: vertices in world space, RigidBody at origin
            // avoids double offset from body translation/rotation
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

        // enable collision events
        colliderDesc.setActiveEvents(RAPIER.ActiveEvents.COLLISION_EVENTS);

        // --- RigidBody descriptor ---
        const rbDesc = type === 'static'
            ? RAPIER.RigidBodyDesc.fixed()
            : RAPIER.RigidBodyDesc.dynamic();

        if (type === 'static' && shapeType === 'trimesh') {
            // Trimesh verts in world space: pin RigidBody at origin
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

        // handle → objectId mapping for collision resolution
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
     * Collect vertex arrays for convex hulls from the mesh and thin them back to maxverts.
     * Thinning is implemented by "equally spaced sampling". Priority is given to the generation speed over the accuracy of the convex hull.
     * Return value: float32Array (x,y,z,x,y,z, ...) local coordinates
     */
    _collectConvexPoints(mesh, maxVerts = 256) {
        const allVerts = [];

        try {
        // All three.js world matrices are finalized first.
        // If you don't do this, an UpdateMatrixWorld will run during traverse
        // Re-entering error when called during the Rapier's Wasm step.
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

        // Thinning out to maxVerts vertices with evenly spaced sampling
        const step = totalVerts / maxVerts;
        const sampled = [];
        for (let i = 0; i < maxVerts; i++) {
            const idx = Math.floor(i * step) * 3;
            sampled.push(allVerts[idx], allVerts[idx + 1], allVerts[idx + 2]);
        }
        console.log(`convexHull: ${totalVerts} verts → sampled ${maxVerts}`);
        return new Float32Array(sampled);
    }

    // merge all child mesh verts/indices of GLB in body-local space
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

    // static Trimesh: collect vertices in world space
    // RigidBody at origin; bake world transform into vertex coords
    // prevents double application of translation/rotation
    _collectMeshGeometryWorld(mesh) {
        const allVerts   = [];
        const allIndices = [];
        let vertOffset   = 0;

        const collect = (tm) => {
            const geo = tm.geometry;
            if (!geo || !geo.attributes.position) return;

            // matrix to transform vertices to world space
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

        // Rapier: changing body type is safest via remove → re-create
        // here we simply toggle bodyType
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

        // also remove from colliderHandleToId
        this.colliderHandleToId.delete(physicsData.collider.handle);
        this.world.removeRigidBody(physicsData.rigidBody); // collider released with body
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

        // off = no inertia (Scratch owns rotation); on = normal physics inertia
        const enable = args.ENABLE === 'on';
        physicsData._scratchControlledRot = !enable;
        if (!enable) {
            // reset angular velocity immediately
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
        // read and preserve current Y velocity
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
        // Rapier can override mass via MassProperties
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

        // Rapier: set collider translation in rigidBody local space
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

        // Rapier: remove collider and recreate at new size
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

        // It does not apply to shapes other than Roundcuboid
        if (oldCollider.shapeType() !== RAPIER.ShapeType.RoundCuboid) {
            console.warn(`Object ${id} is not a roundedbox shape.`);
            return;
        }

        // Accurately restored shape from current Innerhalf + Saved BorderRadius
        const he = oldCollider.halfExtents(); // inner half extents
        const oldBorderRadius = physicsData._roundBorderRadius || 0;
        // outerHalf = innerHalf + oldBorderRadius
        const outerHalfX = he.x + oldBorderRadius;
        const outerHalfY = he.y + oldBorderRadius;
        const outerHalfZ = he.z + oldBorderRadius;

        // New BorderRadius = short sides * Ratio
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
                    // RoundCuboid: Innerhalfextents + BorderRadius is the size of the outside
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
                    // Outline box (guide to tie sides)
                    const boxGeo = new THREE.BoxGeometry(ox*2, oy*2, oz*2);
                    group.add(new THREE.Mesh(boxGeo, mat2));
                    // Place Sphere on 8 corners to represent rounded corners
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
                    geometry = null; // Skip subsequent general-purpose Mesh generation
                } else if (st === RAPIER.ShapeType.Ball) {
                    geometry = new THREE.SphereGeometry(collider.radius(), 16, 16);
                } else if (st === RAPIER.ShapeType.Cylinder) {
                    geometry = new THREE.CylinderGeometry(
                        collider.radius(), collider.radius(), collider.halfHeight()*2, 16);
                } else if (st === RAPIER.ShapeType.TriMesh) {
                    // Trimesh wireframe debug
                    const verts   = collider.vertices();
                    const indices = collider.indices();
                    geometry = new THREE.BufferGeometry();
                    geometry.setAttribute('position', new THREE.BufferAttribute(new Float32Array(verts), 3));
                    geometry.setIndex(new THREE.BufferAttribute(new Uint32Array(indices), 1));
                } else {
                    // HalfSpace, etc.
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
      if (!this.isInitialized) return 'Uninitialized';
      return this.usingWebGPU ? 'WebGPU' : 'WebGL';
    }

    getObjectCount() {
      return this.objects.size;
    }

    getLastObjectId() {
      return this.nextObjectId - 1;
    }

    /** Orientation (degree). "Open to XYZ degree" and pair (OBJ.ROTATION XYZ Euler). If you write it back, it will return to the same posture */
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

    /** Y direction (degree). "Yoth direction" is paired (YXZ disassembly Y. -180-180, for car yaw) */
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

    // Rapier version
    updatePhysics() {
        if (!this.physicsEnabled || !this.world) return;

        // before step: sync static (non-trimesh) body pos THREE → Rapier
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

        // objects whose rotation is driven from Scratch:
        // before step write rotation back and zero angular velocity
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

        // drain collision events and update collisionPairs
        this.eventQueue.drainCollisionEvents((handle1, handle2, started) => {
            this._processCollisionEvent(handle1, handle2, started);
        });

        // sync dynamic body pos/rot Rapier → THREE
        for (const [id, physicsData] of this.physicsBodies) {
            const { rigidBody, mesh } = physicsData;
            let fixed = false;
            try { fixed = rigidBody.isFixed(); } catch(e) { continue; }
            if (fixed) continue;

            const pos  = rigidBody.translation();
            const quat = rigidBody.rotation();
            mesh.position.set(pos.x, pos.y, pos.z);
            mesh.quaternion.set(quat.x, quat.y, quat.z, quat.w);

            // For drawing interpolation: save the postures before and after the step (PP/PQ = one step before, CP/CQ = latest step)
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
            console.warn('No file selected');
            return;
          }

          try {
            const reader = new FileReader();
            const fileData = await new Promise((resolve, reject) => {
              reader.onload = () => resolve(reader.result);
              reader.onerror = () => reject(new Error('File read error'));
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
            
            // this._updateModelAssetMenu(); // removed, not needed
            console.log(`Loaded 3D model file ${file.name} as asset ${assetId}: ${name}`);

          } catch (error) {
            console.error('Error while reading file:', error);
          }
        };

        input.click();

      } catch (error) {
        console.error('Error in load model file block:', error);
      }
    }

    async addModelFromAsset(args) {
      await this.init();
      if (!this.isInitialized || typeof THREE === 'undefined' || !this.GLTFLoader) return;

      const assetId = parseInt(Scratch.Cast.toString(args.ASSET_ID)) || 0;
      const asset = this.modelAssets.get(assetId);

      if (!asset) {
        console.warn(`Asset ID ${assetId} not found`);
        return;
      }
      
      const scale = Scratch.Cast.toNumber(args.SCALE);
      const colorOption = Scratch.Cast.toString(args.COLOR);
      const opacity = Scratch.Cast.toNumber(args.OPACITY);
      const brightness = Scratch.Cast.toNumber(args.BRIGHTNESS);

      try {
        const loader = new this.GLTFLoader();
        const arrayBuffer = asset.data;
        
        // convert ArrayBuffer to Blob, create URL and load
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
                // clone materials so each object can be configured
                const originalMaterial = child.material;
                child.material = originalMaterial.clone();
                
                // Holds a transparent setting (alphaMode=Blend, etc.) derived from GLTF. Add transparency only when opacity < 1
                if (child.material.userData._origTransparent === undefined) child.material.userData._origTransparent = child.material.transparent;
                child.material.transparent = child.material.userData._origTransparent || opacity < 1;
                // Holds the opacity (basecolorfactor alpha, etc.) derived from GLTF, and multiply the specified transparency by multiplying
                if (child.material.userData._origOpacity === undefined) child.material.userData._origOpacity = child.material.opacity;
                child.material.opacity = child.material.userData._origOpacity * opacity;
                
                // brightness (emissive)
                if (child.material.emissive) {
                  child.material.emissive.setRGB(brightness, brightness, brightness);
                } else if (child.material.color) {
                   // if no emissive, tweak ambient + color (simple)
                   const newColor = child.material.color.clone().multiplyScalar(1 + brightness);
                   child.material.color.set(newColor);
                }
                
                // custom color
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
          // if CSM on, apply shader chunk to new materials
          if (this.csm && this.csmEnabled) {
            model.traverse(child => {
              if (child.isMesh && child.material) {
                const mats = Array.isArray(child.material) ? child.material : [child.material];
                mats.forEach(m => this.csm.setupMaterial(m));
              }
            });
          }
          console.log(`Added model from asset ${asset.name} (ID: ${id})`);
          URL.revokeObjectURL(url); // revoke object URL
        }, undefined, (error) => {
          console.error(`GLTF/GLB parse error for asset: ${asset.name}`, error);
          URL.revokeObjectURL(url);
        });

      } catch (error) {
        console.error(`Asset load error: ${asset.name}`, error);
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
                // clone materials so each object can be configured
                const originalMaterial = child.material;
                child.material = originalMaterial.clone();
                
                // Holds a transparent setting (alphaMode=Blend, etc.) derived from GLTF. Add transparency only when opacity < 1
                if (child.material.userData._origTransparent === undefined) child.material.userData._origTransparent = child.material.transparent;
                child.material.transparent = child.material.userData._origTransparent || opacity < 1;
                // Holds the opacity (basecolorfactor alpha, etc.) derived from GLTF, and multiply the specified transparency by multiplying
                if (child.material.userData._origOpacity === undefined) child.material.userData._origOpacity = child.material.opacity;
                child.material.opacity = child.material.userData._origOpacity * opacity;
                
                // brightness (emissive)
                if (child.material.emissive) {
                  child.material.emissive.setRGB(brightness, brightness, brightness);
                } else if (child.material.color) {
                   // if no emissive, tweak ambient + color (simple)
                   const newColor = child.material.color.clone().multiplyScalar(1 + brightness);
                   child.material.color.set(newColor);
                }

                // custom color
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
          // if CSM on, apply shader chunk to new materials
          if (this.csm && this.csmEnabled) {
            model.traverse(child => {
              if (child.isMesh && child.material) {
                const mats = Array.isArray(child.material) ? child.material : [child.material];
                mats.forEach(m => this.csm.setupMaterial(m));
              }
            });
          }
          console.log(`Added model from URL (ID: ${id})`);
        }, undefined, (error) => {
          console.error('GLTF/GLB load error:', error);
        });

      } catch (error) {
        console.error('Error in add model block:', error);
      }
    }

    removeModelAsset(args) {
      const assetId = parseInt(Scratch.Cast.toString(args.ASSET_ID)) || 0;
      if (this.modelAssets.has(assetId)) {
        const asset = this.modelAssets.get(assetId);
        this.modelAssets.delete(assetId);
        console.log(`Deleted asset ${asset.name} (ID: ${assetId})`);
        // this._updateModelAssetMenu(); // removed, not needed
      } else {
        console.warn(`Asset ID ${assetId} not found`);
      }
    }

    listModelAssets() {
      const assetList = [];
      for (const [id, asset] of this.modelAssets) {
        assetList.push(`${id}: ${asset.name}`);
      }
      return assetList.join(', ') || 'no assets';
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
            console.warn('Data is empty');
            return;
        }

        try {
            const projectData = JSON.parse(dataStr);
            if (!projectData.version || !projectData.modelAssets) {
                throw new Error('Invalid data format');
            }

            // clear existing assets (optional)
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
            // this._updateModelAssetMenu(); // removed, not needed
            console.log('Project data imported successfully');

        } catch (error) {
            console.error('Error importing project data:', error);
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

          // WebGPU priority, non-supported browsers automatically fallback to WebGL
          this.renderer = await this._createRenderer();
          this.renderer.setSize(480, 360);
          this.renderer.setClearColor(0x000000, 0);
          this.renderer.shadowMap.enabled = true;
          this.renderer.shadowMap.type = THREE.PCFSoftShadowMap;

          // add default lights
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

    // on fullscreen toggle, re-parent container
    _reattachContainer() {
      if (!this.container) return;

      // Determine if it's full screen
      const fsEl = document.fullscreenElement || document.webkitFullscreenElement;

      let newParent = null;
      if (fsEl) {
        // Check if there is a Scratch Canvas in the full screen element
        if (fsEl.contains(this.stageCanvas)) {
          newParent = this.stageCanvas?.parentElement || fsEl;
        } else {
          // When StageCanvas itself becomes a full-screen element
          newParent = fsEl.parentElement || document.body;
        }
      } else {
        // Back to normal screen: return to the original StageCanvas parent
        newParent = this.stageCanvas?.parentElement || null;
      }

      if (!newParent) return;
      if (this.container.parentNode === newParent) {
        // Parents are the same → update only size Z-index
        this.updateSizeAndPosition();
        // Repatch Z-Index from Scratch Canvas in Behind mode
        if (this.renderOrder === 'behind') this._repatchZIndex();
        return;
      }

      newParent.style.position = newParent.style.position || 'relative';
      newParent.appendChild(this.container);
      this.updateSizeAndPosition();
      if (this.renderOrder === 'behind') this._repatchZIndex();
      console.log('[e3ot] container reattached for fullscreen change');
    }

    // reset Scratch canvas z-index for behind mode
    _repatchZIndex() {
      const scratchRenderer = Scratch?.vm?.runtime?.renderer;
      const c = scratchRenderer?.canvas;
      if (c) {
        c.style.position = 'relative';
        c.style.zIndex   = '10';
      }
      // Container itself to the back
      if (this.container) this.container.style.zIndex = '0';
    }

    setupImprovedOverlay() {
      this.findAndSetupStageElement();

      this.container = document.createElement('div');
      this.container.style.cssText = 'position:absolute;top:0;left:0;width:100%;height:100%;pointer-events:none;z-index:10;overflow:hidden;';

      // A pure white layer on the back of 3D in "back" mode (Z-Index: 0, the back side)
      this.whiteLayerCanvas = document.createElement('canvas');
      this.whiteLayerCanvas.style.cssText = 'position:absolute;top:0;left:0;width:100%;height:100%;display:none;z-index:0;pointer-events:none;';
      this.container.appendChild(this.whiteLayerCanvas);

      // final 2D canvas (from lite)
      this.replacementCanvas = document.createElement('canvas');
      this.replacementCanvas.style.cssText = 'position:absolute;top:0;left:0;width:100%;height:100%;display:block;z-index:1;';
      this.replacementContext = this.replacementCanvas.getContext('2d', { willReadFrequently: true, alpha: true });
      this.container.appendChild(this.replacementCanvas);

      // Three.js renderer (hidden but active; blit to replacementCanvas)
      this.renderer.domElement.style.cssText = 'position:absolute;top:0;left:0;width:100%;height:100%;opacity:0;pointer-events:none;z-index:0;';
      this.container.appendChild(this.renderer.domElement);

      // offscreen canvas for mask
      this.luminanceMaskCanvas = document.createElement('canvas');
      this.luminanceMaskContext = this.luminanceMaskCanvas.getContext('2d', { willReadFrequently: true });

      // temp compositing canvas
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

      // immediate source lookup (green-flag spam guard)
      setTimeout(() => {
        this.findLuminanceSource();
        this.updateSizeAndPosition();
      }, 100);

      console.log('Improved overlay setup complete (with replacement canvas)');
    }

    findAndSetupStageElement() {
      // prefer TurboWarp-specific selectors (from lite)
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
      
      // fallback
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
      // clear existing observers
      if (this.resizeObserver) {
        this.resizeObserver.disconnect();
        this.resizeObserver = null;
      }
      if (this.positionUpdateInterval) {
        clearInterval(this.positionUpdateInterval);
        this.positionUpdateInterval = null;
      }
      // Unlock Listener Correctly (Bug Fix) Using Same Reference in Bound Method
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
        this.refreshLuminanceSource(); // refresh luminance source (from lite)
      }, 500);

      window.addEventListener('resize', this._boundResizeHandler);

      // re-parent container on fullscreen toggle
      if (!this._boundFullscreenHandler) {
        this._boundFullscreenHandler = () => {
          // Wait a minute and relocate after the DOM has calmed down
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
    // Distance LOD: Objects such as courses are stepped in step by step with the distance from the camera
    //   Stage 0 Normal / 1 Shadow / 2 Replace with 2 Box / Hide 3
    // The judgment is the distance to the mesh world AABB (judgment is "close" if it's close if it's a huge ground).
    // * Assuming that the course does not move (use AABB at the time of registration). Call this block again if you have moved/added it.
    // ============================================================
    /** Determine the next step from distance and the current stage (0.92 times more hysteresis to prevent flickering) */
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
          g.drawImage(img, 0, 0, 1, 1);          // Reduced to 1x1 = average color
          const d = g.getImageData(0, 0, 1, 1).data;
          c.r *= d[0] / 255; c.g *= d[1] / 255; c.b *= d[2] / 255;
        }
      } catch (e) { /* Ignore contaminated canvas (only color is used) */ }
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
        else mesh.visible = true;                      // If it cannot be replaced, it will be displayed as it is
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
      if (this._lodAcc < 0.2) return;           // Judgment is every 0.2 seconds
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
      this._lodRelease(id);                      // When resetting, put it back and then re-register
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
      this._lodAcc = 1;                           // Immediate judgment in the next frame
    }

    clearDistanceLod(args) {
      this._lodRelease(Scratch.Cast.toNumber(args.ID));
    }

    getDistanceLodStats(args) {
      const e = this._lod && this._lod.get(Scratch.Cast.toNumber(args.ID));
      if (!e) return 'Not set';
      const c = [0, 0, 0, 0];
      e.meshes.forEach(m => c[m.stage]++);
      return `Usually: ${c[0]} Shadow Off: ${c[1]} Box: ${c[2]} Hide: ${c[3]}`;
    }

    // ============================================================
    // Motion interpolation
    //  Physical Tier: Physical body interpolates "one step before → latest step" with accumulator/timestep
    //                  (Even if the frame spacing is off 60 Hz/120 Hz, the position will not be stepped.)
    //  Script tier: Coordinate designation (replay, etc.) is set from the current display position over the interval (d) from the previous rewrite
    //                  Smooth moves to new coordinates (one delay). Teleport (more than 15m) is immediately reflected
    //  Replace obj.position/quaternion just before drawing and return to the original value after drawing.
    // ============================================================
    _ipEnsure() { return this._ip || (this._ip = new Map()); }

    _ipCreate(obj) {
      const P = obj.position, Q = obj.quaternion;
      return {
        lp: P.clone(), lq: Q.clone(),            // The original posture of the previous frame
        dp: P.clone(), dq: Q.clone(),            // Post-displayed posture
        p0: P.clone(), q0: Q.clone(), p1: P.clone(), q1: Q.clone(),
        ap: P.clone(), aq: Q.clone(),            // Original posture before replacement (for restoration)
        t1: 0, D: 0, hasT: false, ext: false, scriptUntil: -1, mod: false,
      };
    }

    /** Before Physical Steps: Detects Whether the Script Rewrites the Coordinates of the Physical Body Behind the Last Frame */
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
        const changed = !P.equals(v.lp) || !Q.equals(v.lq);   // Has the original posture changed since the previous frame?
        v.ap.copy(P); v.aq.copy(Q);
        v.lp.copy(P); v.lq.copy(Q);

        const pd = this.physicsBodies.get(id);
        let dyn = false;
        if (pd && pd._ip) { try { dyn = !pd.rigidBody.isFixed(); } catch (e) { dyn = false; } }
        const isCar = this.carControllers.has(id);
        let applied = false;

        // ---- Physical Tier ----
        if (dyn && !v.ext && C >= v.scriptUntil) {
          const sp = pd._ip;
          const okP = P.x === sp.cp.x && P.y === sp.cp.y && P.z === sp.cp.z;
          const okQ = isCar || Q.equals(sp.cq);           // Since the direction of the car is already integrated for each frame, it is not interpolated
          if (okP && okQ && sp.pp.distanceToSquared(sp.cp) < 100) {
            P.lerpVectors(sp.pp, sp.cp, alpha);
            if (!isCar) Q.copy(sp.pq).slerp(sp.cq, alpha);
            applied = true;
          }
        }

        // ---- Script Tier (Coordinate designation, replay, etc.)----
        if (!applied) {
          if (v.ext && pd && pd._ip) {                    // Align the history of the physical body side with the new coordinates
            const sp = pd._ip;
            sp.pp.copy(v.ap); sp.cp.copy(v.ap); sp.pq.copy(v.aq); sp.cq.copy(v.aq);
          }
          const arrived = dyn ? v.ext : changed;
          if (arrived) {
            const interval = C - v.t1;
            if (v.hasT && interval > 0.004 && interval < 0.25) v.D = v.D ? v.D * 0.6 + interval * 0.4 : interval;
            if (!v.hasT || v.dp.distanceToSquared(v.ap) > 225) { v.p0.copy(v.ap); v.q0.copy(v.aq); }   // First time / teleport immediately
            else { v.p0.copy(v.dp); v.q0.copy(v.dq); }
            v.p1.copy(v.ap); v.q1.copy(v.aq);
            v.t1 = C; v.hasT = true;
            if (dyn) v.scriptUntil = C + 0.3;
          }
          // Interpolation only when the update interval is clearly longer than the frame (if it works every frame, it's still there)
          if (v.hasT && v.D > (this._ipThr ?? 1.6) * frameDt && v.D <= 0.25) {
            // The detected frame itself (dtNow) is also displayed. Without this, it stops at the detection frame and doubles in the next frame
            const a = Math.min(1, Math.max(0, (C - v.t1 + dtNow) / (v.D * (this._ipK ?? 1.0))));
            if (a < 1) {
              P.lerpVectors(v.p0, v.p1, a);
              Q.copy(v.q0).slerp(v.q1, a);
              applied = true;
            }
          }
        }

        v.ext = false;
        v.dp.copy(P); v.dq.copy(Q);                       // Posture to display on the frame now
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

    /** The world matrix that reflects the displayed posture (for matching the position of the effect to match the vehicle body) */
    _ipDisplayMatrix(id, obj) {
      const v = this._ip && this._ip.get(id);
      if (!v || this.interpolationEnabled === false) { obj.updateWorldMatrix(true, false); return obj.matrixWorld; }
      return new THREE.Matrix4().compose(v.dp, v.dq, obj.scale);
    }

    /**
     * Interpolation mode of motion.
     *  Weak : Interpolation only (minimum lag. Traditional operation)
     *  Normal: Interpolate writes of the same cycle, multiplying the time to reach new coordinates by 1.5 times
     *  Strong: 2.0x on the same (smooth; display delay increases by 1-2 frames)
     */
    setMotionInterpolationMode(args) { this.setMotionInterpolation(args); }

    setMotionInterpolation(args) {
      const mode = Scratch.Cast.toString(args.MODE ?? args.ENABLE);   // Also accepts ON/OFF of the old block
      this.interpolationEnabled = mode !== 'off';
      if (mode === 'normal')      { this._ipThr = 0.9; this._ipK = 1.5; }
      else if (mode === 'strong') { this._ipThr = 0.9; this._ipK = 2.0; }
      else                        { this._ipThr = 1.6; this._ipK = 1.0; }   // weak / on
      if (!this.interpolationEnabled) this._interpRestore();
    }

    /** Specify drawing resolution (%). The screen display size changes by the number of pixels inside the drawing. */
    setRenderResolution(args) {
      const pct = Math.max(10, Math.min(200, Scratch.Cast.toNumber(args.PERCENT) || 100));
      this.renderScale = pct / 100;
      this.renderPixelated = Scratch.Cast.toString(args.UPSCALE) === 'pixel';
      // ReplacementCanvas is displayed. Switch interpolation (smooth/dot style) when expanding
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
        const q = this.renderScale ?? 1;   // Draw resolution magnification (setRenderResolution)
        const internalWidth = Math.max(16, Math.floor(width * devicePixelRatio * q));
        const internalHeight = Math.max(16, Math.floor(height * devicePixelRatio * q));

        this.renderer.setSize(internalWidth, internalHeight, false);
        this.renderer.domElement.style.width = width + 'px';
        this.renderer.domElement.style.height = height + 'px';

        // sync replacementCanvas / mask sizes (from lite)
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
        // During full screen, Container should be the immediate parent of StageCanvas
        // Match with Top/Left instead of Transform. If the parent is the same, then offset=0.
        const parentRect = this.container.parentElement
          ? this.container.parentElement.getBoundingClientRect()
          : { left: 0, top: 0 };
        const offsetLeft = rect.left - parentRect.left;
        const offsetTop  = rect.top  - parentRect.top;
        this.container.style.transform = `translate(${offsetLeft}px, ${offsetTop}px)`;
        
        // z-index adjustment
        if (this.zIndexMode === 'auto') {
            const zIndex = parseInt(this.stageCanvas.style.zIndex) || 0;
            if (this.renderOrder === 'overlay') {
                this.container.style.zIndex = Math.max(10, zIndex + 1);
            } else if (this.renderOrder === 'behind') {
                // ClearColor Patch Method: 3D Canvas Under Scratch Canvas
                this.container.style.zIndex = '0';
                // Behind mode ensures that the Scratch Canvas always come up
                this._repatchZIndex();
            } else { // back
                this.container.style.zIndex = '0';
            }
        }
      }
    }

    // ============================================
    // from lite: luminance source search / debug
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
    // from lite: luminance mask control blocks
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
    // from lite: luminance mask processing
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
        // If you can use ImageBitmap, decode asynchronous/cache speed to speed up decoding
        if (window.createImageBitmap) {
          fetch(uri)
            .then(r => r.blob())
            .then(blob => createImageBitmap(blob))
            .then(bmp => { this._scratchSnapshotImg = bmp; })
            .catch(() => {
              // Fallback: Normal Image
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

      // 1. Draw 3D in the back
      ctx.clearRect(0, 0, w, h);
      ctx.drawImage(this.renderer.domElement, 0, 0, w, h);

      const img = this._scratchSnapshotImg;
      if (!img) return;
      // ImageBitmap or Image has a different completion judgment
      if (img instanceof ImageBitmap === false && (!img.complete || !img.naturalWidth)) return;

      // 2. Remove the background of the Scratch screen and then draw it on the front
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
          let minAlpha = d[i+3]; // Adopt the one that makes it the most transparent of multiple colors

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
              continue; // This color does not apply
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

      // delta time; reset on first frame / resume to avoid spikes
      if (this._lastFrameTime === undefined) this._lastFrameTime = now;
      const rawDelta = (now - this._lastFrameTime) / 1000;
      this._lastFrameTime = now;
      const clampedDelta = Math.min(rawDelta, this.timeStep * 3);

      // Drawing interpolation time management
      const ipOn = this.interpolationEnabled !== false;
      this._ipClock = (this._ipClock || 0) + clampedDelta;
      this._ipFrameDt = this._ipFrameDt ? this._ipFrameDt * 0.9 + clampedDelta * 0.1 : clampedDelta;
      if (ipOn) this._interpPre();   // Detect "Rewrite Coordinates by Script" before the physical step

      // fixed timestep physics (accumulator)
      if (this.physicsEnabled && this.world) {
        this._physicsAccumulator = (this._physicsAccumulator || 0) + clampedDelta;
        while (this._physicsAccumulator >= this.timeStep) {
          this.updatePhysics();
          this._physicsAccumulator -= this.timeStep;
        }
      }

      // car controller update
      if (this.carControllers.size > 0) {
        this._updateAllCars(clampedDelta);
      }

      // Replaced with drawing posture (interpolation between physical steps and coordinates). Put back after drawing
      if (ipOn) {
        const aIp = (this.physicsEnabled && this.world) ? Math.min(1, (this._physicsAccumulator || 0) / this.timeStep) : 1;
        this._interpApply(aIp, clampedDelta);
      }

      // Effect (smoke backfire) update
      if (this._fx) this._updateEffects(clampedDelta);

      // Distance LOD (light as far as the back)
      if (this._lod && this._lod.size) this._updateLod(clampedDelta);

      // Camera follow: Apply every frame (scratch tick and asynchronous with no rattling)
      if (this._cameraFollow) {
        const cf  = this._cameraFollow;
        const obj = this.objects.get(cf.id);
        if (obj) {
          // --- Calculate the target posture ---
          // quaternion from object Y rotation + angle offset
          // Orientation offset (degree → radian). Order YXZ: Horizontal (Y) first, up and down (X) and tilted at the end (Z).
          // X and Z invert the sign for the user (X+= the camera goes up / Z+= tilts clockwise). If x=z=0, it is the same as the conventional Y rotation only.
          const D2R = Math.PI / 180;
          const rigOffset = new THREE.Quaternion().setFromEuler(
            new THREE.Euler(-(cf.angleX || 0) * D2R, (cf.angle || 0) * D2R, -(cf.angleZ || 0) * D2R, 'YXZ')
          );
          const _fc = this.carControllers.get(cf.id);
          const _baseQ = (_fc && _fc._lastTiltedQ && _fc._yawQ) ? _fc._yawQ : obj.quaternion;   // Yo only when the body is tilted
          const followQuat = _baseQ.clone().multiply(rigOffset);

          const offset = new THREE.Vector3(cf.ox, cf.oy, cf.oz);
          offset.applyQuaternion(followQuat);
          const targetPos = obj.position.clone().add(offset);

          // --- Determine the smoothing gain from the delay factor ---
          // LAG=0 → Instant snap (as before)
          // Lag=1 → Time constant Slowly tracking about 1 second
          const lagVal = cf.lag ?? 0;
          let blend = 1.0;
          if (lagVal > 0) {
            const tau = 0.001 + lagVal * lagVal * 1.0;
            blend = 1 - Math.exp(-clampedDelta / tau);
          }

          // --- Snap for the first time ---
          if (!cf._pos)  cf._pos  = targetPos.clone();
          if (!cf._quat) cf._quat = followQuat.clone();

          // --- Interpolate position/rotation (Lerp is position, rotation is Slerp)---
          cf._pos.lerp(targetPos, blend);
          cf._quat.slerp(followQuat, blend);

          this.camera.position.copy(cf._pos);
          this.camera.quaternion.copy(cf._quat);
        }
      }


      // CSM: update cascades each frame with camera
      if (this.csm && this.csmEnabled) {
        this.csm.update();
      }


      try {
        this.renderer.render(this.scene, this.camera);
      } finally {
        if (ipOn) this._interpRestore();   // Be sure to return to the original position even in exceptions
      }

      // blit to replacementCanvas (blend + luminance mask, from lite)
      if (this.replacementContext && this.replacementCanvas) {
        if (this.luminanceMaskEnabled) {
          this.renderMasked();
        } else if (this.renderOrder === 'behind') {
          // ClearColor Patch Method: Because the Scratch Canvas is transparent
          // Just draw 3D on ReplacementCanvas
          const w = this.replacementCanvas.width;
          const h = this.replacementCanvas.height;
          this.replacementContext.clearRect(0, 0, w, h);
          this.replacementContext.drawImage(this.renderer.domElement, 0, 0, w, h);

          // Draw a background layer on the back of the 3D layer (empty gradient or white)
          if (this.whiteLayerCanvas) {
            const wlCtx = this.whiteLayerCanvas.getContext('2d');
            if (wlCtx) {
              this.whiteLayerCanvas.width = w;
              this.whiteLayerCanvas.height = h;
              if (this.skyEnabled) {
                // sky blue gradient
                // Gradient Height = H* SkyGradientSize (0)
                const gradH = Math.min(1.0, Math.max(0.0, this.skyGradientSize));
                const stopY  = h * gradH; // White below this
                // Decompose SkyColor into RGB and create a gradient toward white (255,255,255)
                const hex = this.skyColor.replace('#', '');
                const sr = parseInt(hex.substring(0, 2), 16);
                const sg = parseInt(hex.substring(2, 4), 16);
                const sb = parseInt(hex.substring(4, 6), 16);
                // Strength: 0 = no gradient (all white) ~ 1 = full from white to white
                const strength = Math.min(1.0, Math.max(0.0, this.skyGradientStrength));
                // Gradient: Top end = sky blue (alpha=strength), bottom edge (STOPY) = white
                const grad = wlCtx.createLinearGradient(0, 0, 0, stopY > 0 ? stopY : h);
                grad.addColorStop(0,   `rgba(${sr},${sg},${sb},1)`);
                grad.addColorStop(1,   `rgba(255,255,255,${1 - strength})`);
                // First, fill in white
                wlCtx.fillStyle = '#ffffff';
                wlCtx.fillRect(0, 0, w, h);
                // Overlay the gradation from the top to the STOPY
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
      // if CSM on, apply shader chunk to new materials
      if (this.csm && this.csmEnabled) {
        const mats = Array.isArray(cube.material) ? cube.material : [cube.material];
        mats.forEach(m => this.csm.setupMaterial(m));
      }
      console.log(`Added cube (ID: ${id})`);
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
      // if CSM on, apply shader chunk to new materials
      if (this.csm && this.csmEnabled) {
        const mats = Array.isArray(sphere.material) ? sphere.material : [sphere.material];
        mats.forEach(m => this.csm.setupMaterial(m));
      }
      console.log(`Added sphere (ID: ${id})`);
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
      // if CSM on, apply shader chunk to new materials
      if (this.csm && this.csmEnabled) {
        const mats = Array.isArray(cylinder.material) ? cylinder.material : [cylinder.material];
        mats.forEach(m => this.csm.setupMaterial(m));
      }
      console.log(`Added cylinder (ID: ${id})`);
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
      // if CSM on, apply shader chunk to new materials
      if (this.csm && this.csmEnabled) {
        const mats = Array.isArray(plane.material) ? plane.material : [plane.material];
        mats.forEach(m => this.csm.setupMaterial(m));
      }
      console.log(`Added plane (ID: ${id})`);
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

      // take Rapier quaternion, replace Y only
      // YXZ euler: set Y only, keep X/Z (slope, etc.)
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
        // no physics: same YXZ replace for Y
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
            // Clones of materials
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
            // Clones of materials
            child.material = child.material.clone();

            // Holds a transparent setting (alphaMode=Blend, etc.) derived from GLTF. Add transparency only when opacity < 1
            if (child.material.userData._origTransparent === undefined) child.material.userData._origTransparent = child.material.transparent;
            child.material.transparent = child.material.userData._origTransparent || opacity < 1;
            // Holds the opacity (basecolorfactor alpha, etc.) derived from GLTF, and multiply the specified transparency by multiplying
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
            // Clones of materials
            child.material = child.material.clone();

            if (child.material.emissive) {
                child.material.emissive.setRGB(brightness, brightness, brightness);
            } else if (child.material.color) {
               // if no emissive, tweak ambient + color (simple)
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

      // Remove the distance LOD replacement box first (avoiding shared geometry discarding)
      this._lodRelease(id);
      if (this._ip) this._ip.delete(id);

      // remove from physics
      this.removePhysicsFromObject(args); 

      // remove from scene; dispose geometry/materials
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
      
      console.log(`Deleted object ${id}`);
    }

    /**
     * Set the orientation offset X (up/down)/Z (tip) of the tracking camera. The existing tracking block (Y = oriented offset) can be used as is.
     * The values are retained and the tracking blocks are maintained even if the tracking block is recalled (every frame). Reflect immediately if you are tracking.
     */
    setCameraFollowAngleXZ(args) {
      this._followAngleXZ = { x: Scratch.Cast.toNumber(args.AX), z: Scratch.Cast.toNumber(args.AZ) };
      if (this._cameraFollow) {
        this._cameraFollow.angleX = this._followAngleXZ.x;
        this._cameraFollow.angleZ = this._followAngleXZ.z;
      }
    }

    /** Orientation offset X/Y/Z version (same processing as the old block; the old block has no ax/AZ in its argument and is treated as 0) */
    followObjectWithCameraXYZ(args) {
      this.followObjectWithCamera(args);
    }

    followObjectWithCamera(args) {
      if (!this.camera) return;
      const id  = Scratch.Cast.toNumber(args.ID);
      const obj = this.objects.get(id);
      if (!obj) return;

      // Delay (0 = Immediately follow / 1 is a stronger delay)
      const lag = Math.max(0, Math.min(1, Scratch.Cast.toNumber(args.LAG ?? 0)));

      // If x/z has arguments, use the retained value if there is no (old block, blank)
      const has = (v) => v !== undefined && v !== null && v !== '';
      const keep = this._followAngleXZ || { x: 0, z: 0 };
      const hasX = has(args.AX), hasZ = has(args.AZ);

      // only register follow target; animate() moves camera each frame
      this._cameraFollow = {
        id,
        angle: Scratch.Cast.toNumber(args.ANGLE),    // Y: Horizontal (as before)
        angleX: hasX ? Scratch.Cast.toNumber(args.AX) : keep.x,   // X: Up and down (+ the camera goes up)
        angleZ: hasZ ? Scratch.Cast.toNumber(args.AZ) : keep.z,   // Z: Tilt (+ to tilt the camera clockwise)
        ox: Scratch.Cast.toNumber(args.X),
        oy: Scratch.Cast.toNumber(args.Y),
        oz: Scratch.Cast.toNumber(args.Z),
        lag,
        // Internal state for follow-up (snap to target for the first time)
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
          // Put 3D Canvas under Scratch Canvas and Transparent Scratch WebGL Background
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
      // Activate the sky at the same time as setting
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
      console.log(`Background Removal: ${this.bgRemovalEnabled}, Number of Registered Colors: ${this.bgRemovalColors.length}`);
    }

    addBgRemovalColor(args) {
      const hex = (args.COLOR || '#ffffff').replace('#', '');
      const r = parseInt(hex.substring(0, 2), 16) || 0;
      const g = parseInt(hex.substring(2, 4), 16) || 0;
      const b = parseInt(hex.substring(4, 6), 16) || 0;
      const tol = Math.max(0, Math.min(255, Scratch.Cast.toNumber(args.TOL)));
      const feather = Math.max(0, Math.min(tol, Scratch.Cast.toNumber(args.FEATHER)));
      this.bgRemovalColors.push({ r, g, b, tol, feather });
      console.log(`Added background color: RGB(${r},${g},${b}) TOL=${tol} FEATHER=${feather} Total ${this.bgRemovalColors.length} color`);
    }

    clearBgRemovalColors() {
      this.bgRemovalColors = [];
      console.log('background removal color clear');
    }

    set3DOpacity(args) {
      const opacity = Scratch.Cast.toNumber(args.OPACITY);
      this.current3DOpacity = Math.max(0, Math.min(1, opacity));
      // from lite: apply to container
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
      // from lite: keep normal blend when luminance mask on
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
      // try three-csm build compatible with Three r128
      // on failure use built-in FallbackCSM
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
      // pure fallback when library unavailable
      this.CSMClass = this._buildFallbackCSM();
      this.csmLoaded = true;
      console.log('three-csm (fallback) loaded');
    }

    /**
     * Lightweight fallback when three-csm is unavailable.
     * Creates `cascades` directional lights; per-cascade near/far and
     * shadow camera bounds are computed from the view frustum each frame.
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

        // each frame: split cascades from frustum, update shadow cameras
        update() {
          const cam    = this.camera;
          const near   = cam.near;
          const far    = Math.min(cam.far, this.maxFar);
          const lambda = 0.85; // blend log vs linear split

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

            // texel snapping (reduce shadow shimmer)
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

        // setupMaterial not needed (standard shadow maps)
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

      // dispose existing CSM
      if (this.csm) {
        this.csm.dispose();
        this.csm = null;
      }

      // disable default dir light (1) shadows; CSM replaces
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

      // CSM material on meshes (library path only; fallback no-op)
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
      // toggle vs default DirectionalLight (ID:1)
      const defaultLight = this.lights.get(1);
      if (defaultLight) {
        defaultLight.castShadow = !enable;
        defaultLight.visible    = !enable;
      }
      console.log(`CSM ${enable ? 'enabled' : 'disabled'}`);
    }

    clearScene() {
      if (!this.isInitialized) return;
      
      // remove objects
      const idsToDelete = Array.from(this.objects.keys());
      for (const id of idsToDelete) {
        this.removeObject({ ID: id });
      }
      this.nextObjectId = 1;
      
      // remove lights (keep default 1, 2)
      const lightsToDelete = Array.from(this.lights.keys());
      for (const id of lightsToDelete) {
        const light = this.lights.get(id);
        if (id > 2) { // Keep default lights
          this.scene.remove(light);
          this.lights.delete(id);
        }
      }
      
      // Clear car controller wheelset
      this.carControllers.clear();
      this.wheelSets.clear();
      this._fxClear();   // Discard the grains of the smoked backfire
      if (this._ip) this._ip.clear();
      if (this._lod) this._lod.clear();   // LOD registration has been deleted per object

      // Clear child mesh wire frame
      for (const wire of this.meshWireframes.values()) {
        this.scene.remove(wire);
        wire.geometry.dispose();
      }
      this.meshWireframes.clear();

      // clear physics state
      if (this.world) {
          this.world = null;
          this.physicsBodies.clear();
          this.collisionPairs.clear();
          this.collisionHistory.clear();
          this.lastCollisionPartner.clear();
      }
      this.initPhysicsWorld(); // re-init physics world
      
      // clear debug meshes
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
    // car controller
    // ============================================================

    setupCar(args) {
      const id         = Scratch.Cast.toNumber(args.ID);
      const maxGears   = Math.max(1, Math.round(Scratch.Cast.toNumber(args.GEARS)));
      const gearMode   = args.GEARMODE || 'auto';       // 'auto' | 'semiauto'
      const steerSpeed = Scratch.Cast.toNumber(args.STEER_SPEED);
      const speedScale = Scratch.Cast.toNumber(args.SPEED_SCALE);
      const rpmLimit   = Scratch.Cast.toNumber(args.RPM_LIMIT);

      // Speed upper limit table per gear
      // Generate the upper gear speed limit with the absolute value of SpeedScale (sign is used in the direction of travel)
      const absScale = Math.abs(speedScale);
      const direction = speedScale >= 0 ? 1 : -1;  // Forward/backward direction
      // Keep the upper speed limit of 1st speed at 1 (3 m/s) and multiply the high gear side with magnification
      const gearSpeedLimits = [];
      for (let g = 1; g <= maxGears; g++) {
        const t = maxGears === 1 ? 1 : (g - 1) / (maxGears - 1);
        gearSpeedLimits.push(3 + t * (20 * absScale - 3));
      }

      // For input status tracking
      this._initKeyListeners();

      // Car body center (pivot) is calculated from the model bounding box
      let pivotLocal = new THREE.Vector3(0, 0, 0);
      try {
        const obj = this.objects.get(id);
        if (obj) {
          obj.updateMatrixWorld(true);
          const box = new THREE.Box3().setFromObject(obj);
          const centerWorld = box.getCenter(new THREE.Vector3());
          pivotLocal = obj.worldToLocal(centerWorld.clone());
          // A value that is too large is reset, so reset it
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
        direction,   // +1 = forward direction, -1 = backward direction
        rpmLimit,
        gearSpeedLimits,
        // dynamic state
        gear: 1,
        speed: 0,
        steering: 0,
        rpm: 0,
        // Semi-auto shift up/down standby
        _shiftUpPrev: false,
        _shiftDownPrev: false,
        manualShift: true,     // Shifting at Q/E pad LB/RB is disabled (only when using ShiftGear block)
        _input: { accel: 0, brake: 0, steer: 0, back: 0 },  // Block input (hold until clearCarInput)
        lowSpeedTurnBoost: 3,  // Rotating magnification at low speed (3 times the default)
        brakePower: 15,        // Brake force (default 15)
        // --- Real drift related ---
        drivetrain: 'FR',      // 'FR' | 'FF' | '4WD'
        awdFront: 0.4,         // Front wheel torque distribution at 4WD (0 to 1)
        driftPhysics: false,   // True with real drift physics
        gripFront: 1,          // Front wheel grip magnification
        gripRear: 1,           // Rear wheel grip magnification
        counterSteerAssist: 0.3, // Counter steer aid (0=manual only/1=full automatic)
        counterSteerPriority: 0, // Counter Priority (0=Manual and Add/1=Suppresses Inward Manual Rudders While Drifting)
        handbrake: 0,          // side brake (0/1)
        wheelbaseOverride: 0,  // 0=Automatic Estimate From Model
        // --- Simple Drift Parameters ---
        yawDamping: 2.5,       // Inertia attenuation
        gripScale: 1.0,        // Tire grip (small = slippery)
        steerLimit: 1,         // Handle limit at high speed (0 = none / 1 = standard / 2 = strong)
        // --- Body tilt (look for load movement) ---
        tiltRoll: 3.5,         // Roll amount [degree/g] (tides outward by turning)
        tiltPitch: 2,          // Amount of pitch [degree/g]
        tiltResponse: 1,       // Following speed of tilt (small = loose / large = brisk)
        suspDroop: 50,         // Maximum extension of suspension [% of tire radius] (range to keep ground when tilted)
        suspBump: 30,          // Maximum shrinkage of suspension [% of tire radius]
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
    // Wheel mesh management
    // ============================================================

    /** Returns all Mesh names under object separated by commas */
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
     * Overlay the green wire frame on top of the specified child mesh
     * Enable='on' → Wire generation (reused if existing)
     * ENABLE='OFF' → Hide
     */
    showMeshWireframe(args) {
      const id       = Scratch.Cast.toNumber(args.ID);
      const meshName = Scratch.Cast.toString(args.MESH_NAME).trim();
      const enable   = args.ENABLE === 'on';
      const key      = `${id}::${meshName}`;
      const obj      = this.objects.get(id);
      if (!obj) { console.warn(`showMeshWireframe: object ${id} not found`); return; }

      if (!enable) {
        // Hidden
        const wire = this.meshWireframes.get(key);
        if (wire) wire.visible = false;
        return;
      }

      // If it already exists, redisplay it and exit
      if (this.meshWireframes.has(key)) {
        this.meshWireframes.get(key).visible = true;
        return;
      }

      // Search target mesh by name
      let targetMesh = null;
      obj.traverse(child => {
        if (child.isMesh && child.name === meshName) targetMesh = child;
      });
      if (!targetMesh) { console.warn(`showMeshWireframe: mesh "${meshName}" not found in object ${id}`); return; }

      // Generate a wireframe mesh (position and rotation automatically follow by adding it as a target child)
      const wireMat  = new THREE.MeshBasicMaterial({
        color: 0x00ff00,
        wireframe: true,
        transparent: true,
        opacity: 0.8,
        depthTest: false,
      });
      const wireMesh = new THREE.Mesh(targetMesh.geometry, wireMat);
      wireMesh.renderOrder = 999; // Always the front

      // Added as a target mesh child → Position, rotation and scale automatically follow
      targetMesh.add(wireMesh);
      this.meshWireframes.set(key, wireMesh);
      console.log(`Wireframe ON: object ${id} / mesh "${meshName}"`);
    }

    /** Assign the specified mesh to the tire position (FL/FR/RL/RR) */
    /** Make wheel settings (if not created). Even if you call a setting block such as an axis first, it will not be ignored */
    _ensureWheelSet(id) {
      if (!this.wheelSets.has(id)) {
        this.wheelSets.set(id, {
          FL: [], FR: [], RL: [], RR: [],  // Supports multiple meshes (array)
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

    /** Setting the steering axis of the front wheel (local axle of the mesh) */
    setSteerAxis(args) {
      const id = Scratch.Cast.toNumber(args.ID);
      const ax = Scratch.Cast.toString(args.AXIS);
      this._ensureWheelSet(id).steerAxis = (ax === 'x' || ax === 'z') ? ax : 'y';
    }

    /** Flip the steering direction of the front wheels */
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

      // Pick up all the ones with a matching name (multiple meshes with the same name, or group names to be grouped together)
      // Matched mesh children move with their parents, so do not register them individually (prevent double rotation)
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
        if (ws[pos].includes(mesh)) continue;   // Prevent duplication of the same mesh
        ws[pos].push(mesh);
        // Save the initial quaternion (standard for steer rolling, save the rear wheel and turn it with the same "local" axle as the front wheel)
        if (ws[pos].length === ws[`_initQuat${pos}`].length + 1) ws[`_initQuat${pos}`].push(mesh.quaternion.clone());
      }

      console.log(`Wheel ${pos} assigned: "${meshName}" on object ${id} (+${found.length}, total: ${ws[pos].length})`);
    }

    /** Set the rotation axis of the tire ('X'|'Y'|'Z') */
    setWheelRotationAxis(args) {
      const id   = Scratch.Cast.toNumber(args.ID);
      const axis = args.AXIS;
      this._ensureWheelSet(id);
      this.wheelSets.get(id).rotAxis = axis;
    }

    /** Set the tire rotation coefficient (the larger the faster, the default 1) */
    setWheelRotationScale(args) {
      const id    = Scratch.Cast.toNumber(args.ID);
      const scale = Scratch.Cast.toNumber(args.SCALE);
      this._ensureWheelSet(id);
      this.wheelSets.get(id).rotScale = scale;
    }

    /** Set the maximum angle (degree) of the front wheel steering wheel */
    setSteeringMeshAngle(args) {
      const id      = Scratch.Cast.toNumber(args.ID);
      const degrees = Scratch.Cast.toNumber(args.DEGREES);
      this._ensureWheelSet(id);
      this.wheelSets.get(id).steerMaxDeg = degrees;
    }

    /**
     * Set the handle (handlebar) mesh.
     * Incline to the maximum angle around the specified rotation axis in proportion to the steering angle of the front wheel.
     * The rotation axis is the local axle of the mesh (x, y, z). If the direction is reversed, the sign of the axis is inverted.
     * If you reset the same mesh, only the axes and maximum angles will be updated. Add another mesh.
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
      if (axis.lengthSq() < 1e-12) { console.warn('SetHandle: Rotation axis is (0,0,0)'); return; }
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

    /** Clear all handle settings (return the mesh to the initial orientation) */
    clearHandles(args) {
      const ws = this.wheelSets.get(Scratch.Cast.toNumber(args.ID));
      if (!ws || !ws.handles) return;
      for (const h of ws.handles) h.mesh.quaternion.copy(h.initQuat);
      ws.handles = [];
    }

    /** Specify the radius for each tire (world unit. Return to automatic calculation below 0) */
    setWheelRadius(args) {
      const ws = this._ensureWheelSet(Scratch.Cast.toNumber(args.ID));
      const pos = Scratch.Cast.toString(args.WHEEL_POS);
      if (!['FL', 'FR', 'RL', 'RR'].includes(pos)) return;
      (ws.radius || (ws.radius = {}))[pos] = Math.max(0, Scratch.Cast.toNumber(args.RADIUS));
    }

    /** The radius of the tire used for judgment (if specified, the value is automatically calculated from the mesh; 0 for unassigned) */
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

    /** Acquired the cumulative rotation degree (degree) of the tire. Front = FL/FR, rear = RL/RR */
    getWheelRotation(args) {
      const ws = this.wheelSets.get(Scratch.Cast.toNumber(args.ID));
      if (!ws) return 0;
      const front = Scratch.Cast.toString(args.END) !== 'rear';
      const rad = front ? (ws._rotFL ?? ws._rotFR ?? 0) : (ws._rotRL ?? ws._rotRR ?? 0);
      return Math.round(rad * 180 / Math.PI * 1000) / 1000;
    }

    /** The current steering angle (degree) of the front wheel. Applicable value (right is positive) */
    getFrontWheelSteer(args) {
      const ws = this.wheelSets.get(Scratch.Cast.toNumber(args.ID));
      if (!ws) return 0;
      return Math.round((ws._steerRad || 0) * 180 / Math.PI * 1000) / 1000;
    }

    /** Rewrite the cumulative rotation degree (degree) of the tire. Front = FL+FR, rear = RL+RR */
    setWheelRotation(args) {
      const ws = this._ensureWheelSet(Scratch.Cast.toNumber(args.ID));
      const rad = Scratch.Cast.toNumber(args.DEG) * Math.PI / 180;
      if (Scratch.Cast.toString(args.END) === 'rear') { ws._rotRL = rad; ws._rotRR = rad; }
      else { ws._rotFL = rad; ws._rotFR = rad; }
    }

    /** Rewrite the steering angle (degree) of the front wheel (reflected in drawing only during replay mode) */
    setFrontWheelSteer(args) {
      const ws = this._ensureWheelSet(Scratch.Cast.toNumber(args.ID));
      ws._steerSet = Scratch.Cast.toNumber(args.DEG) * Math.PI / 180;
    }

    /** Tire replay mode: Stop automatic rotation accumulation and steering calculation during ON, and draw the set value as it is */
    setWheelReplayMode(args) {
      const ws = this._ensureWheelSet(Scratch.Cast.toNumber(args.ID));
      const on = Scratch.Cast.toString(args.ENABLE) === 'on';
      if (on && !ws._replay) ws._steerSet = ws._steerRad || 0;   // Start from the angle at the moment you turn it on (prevents jumping)
      ws._replay = on;
    }

    /** ON/OFF of Real Drift Physics */
    setDriftPhysics(args) {
      const car = this.carControllers.get(Scratch.Cast.toNumber(args.ID));
      if (!car) { console.warn('setDriftPhysics: no car controller'); return; }
      car.driftPhysics = Scratch.Cast.toString(args.ENABLE) === 'on';
      // Reset state (restart from current physical speed)
      car._wvx = undefined; car._wvz = undefined; car._ds = undefined; car._wbAuto = undefined;
      car._spinF = 0; car._spinR = 0; car._hbCur = 0; car._steerVisualRad = undefined;
    }

    /** Drive method FR / FF / 4WD */
    setDrivetrain(args) {
      const car = this.carControllers.get(Scratch.Cast.toNumber(args.ID));
      if (!car) { console.warn('setDrivetrain: no car controller'); return; }
      const d = Scratch.Cast.toString(args.DRIVE);
      car.drivetrain = (d === 'FF' || d === '4WD') ? d : 'FR';
    }

    /** 4WD front wheel torque distribution (%) */
    setAwdSplit(args) {
      const car = this.carControllers.get(Scratch.Cast.toNumber(args.ID));
      if (!car) return;
      car.awdFront = Math.max(0, Math.min(1, Scratch.Cast.toNumber(args.PERCENT) / 100));
    }

    /** Front and rear tire grip magnification */
    setAxleGrip(args) {
      const car = this.carControllers.get(Scratch.Cast.toNumber(args.ID));
      if (!car) return;
      car.gripFront = Math.max(0.1, Math.min(3, Scratch.Cast.toNumber(args.FRONT)));
      car.gripRear  = Math.max(0.1, Math.min(3, Scratch.Cast.toNumber(args.REAR)));
    }

    /** Countersteer aid 0 = Manual only / 1 = Fully automatic */
    setCounterSteerAssist(args) {
      const car = this.carControllers.get(Scratch.Cast.toNumber(args.ID));
      if (!car) return;
      car.counterSteerAssist = Math.max(0, Math.min(1, Scratch.Cast.toNumber(args.STRENGTH)));
    }

    /** Counter steer priority 0 = manual and addition / 1 = Counter priority while drifting holds manual rudder inward */
    setCounterSteerPriority(args) {
      const car = this.carControllers.get(Scratch.Cast.toNumber(args.ID));
      if (!car) return;
      car.counterSteerPriority = Math.max(0, Math.min(1, Scratch.Cast.toNumber(args.VALUE)));
      console.log(`Car ${car.id} counterSteerPriority = ${car.counterSteerPriority}`);
    }

    /** Set inertia attenuation (small = well rotated / large = stable) */
    setYawDamping(args) {
      const car = this.carControllers.get(Scratch.Cast.toNumber(args.ID));
      if (!car) return;
      car.yawDamping = Math.max(0, Scratch.Cast.toNumber(args.VALUE));
      console.log(`Car ${car.id} yawDamping = ${car.yawDamping}`);
    }

    /** Set tire grip (small = slippery / large = grip) */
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
     * Cache and return the grounding geometry of the wheel (mesh group).
     * All are handled by "local coordinates of car objects" (OBJ's own posture and tilt are not included).
     *  C: Tire center / R: Radius / A: Half width / U0: Axle direction
     */
    _suspGeom(obj, ws, pos, meshes, axisName) {
      const key = meshes.map(m => m.uuid).join(',') + '|' + axisName;
      ws._susp = ws._susp || {};
      let c = ws._susp[pos];
      // If there is a manual radius (world unit), it can be used instead of the automatic calculated value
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
        // Matrix of parent chains directly below OBJ (OBJ itself is not included)
        const chain = []; let n = mesh.parent;
        while (n && n !== obj) { chain.push(n); n = n.parent; }
        if (!n) continue;                       // Not a descendant of OBJ
        const M = new THREE.Matrix4();
        for (let k = chain.length - 1; k >= 0; k--) { chain[k].updateMatrix(); M.multiply(chain[k].matrix); }
        if (!mesh.userData._suspP0) mesh.userData._suspP0 = mesh.position.clone();   // Stop position (before shifting)
        const q0 = initQuats[i] || mesh.quaternion;
        const Mm = M.clone().multiply(new THREE.Matrix4().compose(mesh.userData._suspP0, q0, mesh.scale));
        // Put the assigned mesh and its child mesh together (such as a child with a wheel) in one appearance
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
        if (!u0) u0 = axisLocal.clone().applyQuaternion(q0).transformDirection(M);   // Axle (OBJ local)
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

    /** Geometry list for each assigned wheel (FL/FR/RL/RR) */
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
     * Wheel collision determination: A cylindrical collider that matches the position, radius and width of each tire is attached to the Rigidbody of the car.
     * - The ground is in charge of the ground ray (suspension), so set it to 96% of the tire radius so that it does not touch the ground on flat ground
     * - Friction 0, density 0 (does not affect running physical/mass). Works only when it hits a curb or wall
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
        const q = new THREE.Quaternion().setFromUnitVectors(new THREE.Vector3(0, 1, 0), g.u0);   // The axle (Y) of the cylinder to the axle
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

    /** The height of the ground under the tire (World Y). NULL if there is no ground in the range */
    _wheelGroundY(car, obj, pd, g, Rr) {
      if (!this.world || !this.RAPIER || !pd) return null;
      const s = obj.scale.y;
      const cw = g.c.clone().multiply(obj.scale).applyQuaternion(Rr).add(obj.position);   // Tire center in a resting position
      const bumpW  = (car.suspBump  ?? 30) / 100 * g.r * s;
      const droopW = (car.suspDroop ?? 50) / 100 * g.r * s;
      const oy = cw.y + bumpW;
      const hit = this.world.castRayAndGetNormal(
        new this.RAPIER.Ray({ x: cw.x, y: oy, z: cw.z }, { x: 0, y: -1, z: 0 }),
        bumpW + g.r * s + droopW, true,
        undefined, undefined, undefined, pd.rigidBody      // Excludes my car (body wheel collider)
      );
      // Distance property name: Rapier 0.12 is TOI, 0.13 or later is TimeOfimpact
      const dist = hit ? (hit.timeOfImpact ?? hit.toi) : undefined;
      return Number.isFinite(dist) ? oy - dist : null;
    }

    /**
     * Tire grounding: Slide the tire up and down in the range of maximum elongation (shrinkage) of the suspension.
     *  - Keep the bottom of the tire at the same height as the rest during the roll/pitch of the body
     *  - Wheel grounding judgment ON: Measures to the actual ground (step/slope) and expands and contracts with each tire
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
        // Tire bottom point after tilt = center - (R*√(1-UY²) + a*|uy|). Lowest point at rest = center - R
        const bottomNow = g.r * Math.sqrt(Math.max(0, 1 - uy * uy)) + g.a * Math.abs(uy);
        const droop = (car.suspDroop ?? 50) / 100 * g.r;   // Upper limit of downward (extend)
        const bump  = (car.suspBump  ?? 30) / 100 * g.r;   // Upper limit (shrinkage)
        let targetY = yr - g.r + bottomNow;                // Assuming a flat ground: Place the bottom point at the same height as when you do not rest
        let air = false;
        if (groundOn) {
          const gy = this._wheelGroundY(car, obj, this.physicsBodies.get(id), g, Rr);
          if (gy === null) air = true;                     // No ground in reach: hanging to the maximum and hanging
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
     * The tilt of the body due to the load movement (roll = left/right / pitch = front and back).
     * Since it tilts only the appearance (passes the direction of the yaw to the RAPIER), it does not affect the running physics and hit judgment.
     * At the beginning of each frame, _updateAllCars is calculated after removing the tilt of the previous frame.
     */
    _applyBodyTilt(car, obj, dt) {
      const rg = car.tiltRoll ?? 3.5, pg = car.tiltPitch ?? 2, resp = car.tiltResponse ?? 1;
      let t = car._tilt;
      if (!t) t = car._tilt = { roll: 0, rollV: 0, pitch: 0, pitchV: 0 };
      const D2R = Math.PI / 180;
      const dp = !!car.driftPhysics;
      const ayG = dp ? Math.max(-1.6, Math.min(1.6, car._ayG || 0)) : 0;   // Left is positive
      const axG = dp ? Math.max(-1.2, Math.min(1.2, car._axG || 0)) : 0;   // The front is correct
      // Target angle: Turn tilts outward / Brake (Ax<0) leans forward (pitch +) / Acceleration goes downward
      const rollT  = Math.max(-25, Math.min(25,  rg * ayG)) * D2R;
      const pitchT = Math.max(-15, Math.min(15, -pg * axG)) * D2R;
      // Damping spring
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
        car._lastTiltedQ = null;   // No tilting: Don't touch your posture
        return;
      }
      // The front direction of the model is +Z (-Z when direction=-1). Rolls are around the front and rear axes (Z), and the pitch is around the left and right axis (X)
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

    /** side brake (rear wheel lock) */
    setHandbrake(args) {
      const car = this.carControllers.get(Scratch.Cast.toNumber(args.ID));
      if (!car) return;
      car.handbrake = Scratch.Cast.toString(args.ENABLE) === 'on' ? 1 : 0;
    }

    /** Wheelbase manual specification (0=Automatic estimation) */
    setWheelbase(args) {
      const car = this.carControllers.get(Scratch.Cast.toNumber(args.ID));
      if (!car) return;
      car.wheelbaseOverride = Math.max(0, Scratch.Cast.toNumber(args.LENGTH));
    }

    /** Slip angle (degree). + = The direction of travel is shifted to the right side of the vehicle */
    getSlipAngle(args) {
      const car = this.carControllers.get(Scratch.Cast.toNumber(args.ID));
      if (!car) return 0;
      return Math.round((car._slipRad || 0) * 180 / Math.PI * 10) / 10;
    }

    /** Set the lateral friction coefficient (0 = complete slide / 1 = grip) */
    setLateralFriction(args) {
      const id       = Scratch.Cast.toNumber(args.ID);
      const friction = Math.max(0, Math.min(1, Scratch.Cast.toNumber(args.FRICTION)));
      const car      = this.carControllers.get(id);
      if (!car) { console.warn(`setLateralFriction: no car controller for object ${id}`); return; }
      car.lateralFriction = friction;
      console.log(`Object ${id} lateral friction: ${friction}`);
    }

    /**
     * Rotate around the center of the car body (pivotlocal).
     * Only correction of obj.position does not touch Rigidbody (do not fight with physics).
     */
    _yawAroundPivot(car, obj, dpsiRad) {
      const pivot = car._pivotLocal;
      if (!pivot || (pivot.x === 0 && pivot.y === 0 && pivot.z === 0) || !dpsiRad) {
        // If pivot is not set, as before
        obj.quaternion.premultiply(
          new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), dpsiRad)
        );
        return;
      }
      // Record the pivot position before rotation
      const pivotBefore = pivot.clone().applyQuaternion(obj.quaternion).add(obj.position);
      // Rotation
      obj.quaternion.premultiply(
        new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), dpsiRad)
      );
      // Correct the position to match the pivot position after rotation
      const pivotAfter = pivot.clone().applyQuaternion(obj.quaternion).add(obj.position);
      obj.position.add(pivotBefore.sub(pivotAfter));
    }

    /** Estimate the wheelbase from the model bounding box (prioritizes it if you have a wheel assignment) */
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
      } catch (e) { /* To Fallback */ }
      return 2.6;
    }

    /** 1 frame of Real Drift Physical. Update OBJ orientation, car.speed, car._wvx/_wvz */
    _driftStep(car, obj, physicsData, dt) {
      const sgn = car.direction || 1;
      const L = car.wheelbaseOverride > 0
        ? car.wheelbaseOverride
        : (car._wbAuto !== undefined ? car._wbAuto : (car._wbAuto = this._estimateWheelbase(obj, car)));
      const dt3 = car.drivetrain || 'FR';
      const wf = dt3 === 'FF' ? 0.62 : (dt3 === '4WD' ? 0.56 : 0.54);   // Front shaft load ratio
      const fsh = dt3 === 'FF' ? 1 : (dt3 === '4WD' ? (car.awdFront ?? 0.4) : 0); // Front wheel distribution of driving force
      const a = (1 - wf) * L, b = L - a;

      // Current orientation (horizontal plane)
      const fwd = new THREE.Vector3(0, 0, 1).applyQuaternion(obj.quaternion);
      let fx = fwd.x, fz = fwd.z;
      const fl = Math.hypot(fx, fz) || 1; fx /= fl; fz /= fl;
      const lx = fz, lz = -fx;

      // Current world horizontal velocity
      const lv = physicsData ? physicsData.rigidBody.linvel() : null;
      let wx, wz;
      if (car._wvx === undefined) {
        // First time: The speed of the physical body, if not, take over the current Car.Speed along the direction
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
      st.u = (wx * fx + wz * fz) * sgn;     // Advance speed
      st.v = (wx * lx + wz * lz) * sgn;     // Leftward lateral speed

      // Smooth up side brake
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
      car._ayG = (out.ay || 0) / DRIFT_G;   // Horizontal G (Left positive)…For tilting the body
      car._axG = (out.ax || 0) / DRIFT_G;   // Front and back G (positive front)

      // Updated direction (pivot = around the center of the car body. + = Left turn)
      this._yawAroundPivot(car, obj, out.dpsi);

      // Bring speed back to the world in a new orientation
      const fwd2 = new THREE.Vector3(0, 0, 1).applyQuaternion(obj.quaternion);
      let fx2 = fwd2.x, fz2 = fwd2.z;
      const fl2 = Math.hypot(fx2, fz2) || 1; fx2 /= fl2; fz2 /= fl2;
      const lx2 = fz2, lz2 = -fx2;
      car._wvx = (fx2 * st.u + lx2 * st.v) * sgn;
      car._wvz = (fz2 * st.u + lz2 * st.v) * sgn;

      car.speed = st.u;
      car._slipRad = Math.abs(st.u) > 0.5 ? -Math.atan2(st.v, Math.abs(st.u)) : 0;
      car._steerVisualRad = -out.delta;     // Front wheel angle (right on the right). Includes countersteer
      car._spinF = (car._spinF || 0) + (out.spinF - (car._spinF || 0)) * 0.3;
      car._spinR = (car._spinR || 0) + (out.spinR - (car._spinR || 0)) * 0.3;
      car._hbVis = car._hbCur;
    }

    /**
     * Wheel animations called every frame
     * Called from the end of _updateAllCars()
     */
    _updateWheelAnimations(dt) {
      for (const [id, ws] of this.wheelSets) {
        const car = this.carControllers.get(id);
        if (!car) continue;

        const axis  = ws.rotAxis || 'x';
        const scale = ws.rotScale ?? 1;
        const dp    = !!car.driftPhysics;
        const hbk   = dp ? (car._hbVis || 0) : 0;
        // Divide the amount of rotation by the front/rear wheels (reflects the wheel spin/side brake lock)
        const rp = !!ws._replay;   // Stop auto-rotation during replay and draw _rotxx with the rewritten value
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
        let steerRad = car.steering * steerMaxRad; // Effective even with zero speed
        if (dp && car._steerVisualRad !== undefined) {
          steerRad = car._steerVisualRad;       // The actual front wheel angle calculated by physics (including countersteer)
        } else {
          // Even with the conventional method, the front wheels are shown in the direction of travel while sideways
          const as   = car.counterSteerAssist ?? 0.5;
          const slip = car._slipRad || 0;
          const lam  = Math.max(0, Math.min(1, (Math.abs(slip) - 0.05) / 0.11));
          steerRad += as * lam * 1.1 * slip;
        }
        steerRad = Math.max(-steerMaxRad, Math.min(steerMaxRad, steerRad));
        if (rp) steerRad = ws._steerSet || 0;   // Use the set values as they are during replay (no upper limit clamp)
        ws._steerRad = steerRad;                // Save current rudder angle for acquisition block

        // Handle: Ratio of front wheel angle (-1 to 1) x Maximum angle, tilt around the specified axis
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
              // Front wheel: Steering is always reflected even with zero speed (the steering and rotation axes are both local axes of mesh)
              const steerQ = new THREE.Quaternion().setFromAxisAngle(steerVec, steerRad * steerSign);
              const rollQ  = new THREE.Quaternion().setFromAxisAngle(axisVec, totalRot);
              mesh.quaternion.copy(initQuats[i]).multiply(steerQ).multiply(rollQ);
            } else if (!isFront && initQuats && initQuats[i]) {
              // Rear wheel: Rolling with the same "local axle" as the front wheel (because the meaning of the axes is off when Euler is added)
              const rollQ = new THREE.Quaternion().setFromAxisAngle(axisVec, totalRot);
              mesh.quaternion.copy(initQuats[i]).multiply(rollQ);
            } else {
              mesh.rotation[axis] += dRot;
            }
          });

          // Ground the tires even during the roll/pitch of the body (within the stretch/shrinkage range of the suspension)
          const _obj = this.objects.get(id);
          if (_obj) this._applyWheelSuspension(id, _obj, car, ws, pos, meshes, axis);
        }
      }
    }


    // ============================================================
    // Effect (smoke / backfire) common particle board
    // Update with _updateEffects() every frame using the pool of Three.Sprite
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
        texSoft: mk([[0, 0.9], [0.35, 0.55], [0.7, 0.18], [1, 0]]),   // Soft (smoke)
        texCore: mk([[0, 1.0], [0.5, 0.7], [1, 0]]),                   // Strong core (flame, spark)
        smokeStyle: new Map(),   // ID -> Settings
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
      // Filled: Reuses the Lifespans
      let best = null, bestR = -1;
      for (const p of fx.pool) { const r = p.age / p.life; if (r > bestR) { bestR = r; best = p; } }
      return best;
    }

    /** Generate one grain. O: {X,Y,Z,VX,VX,VY,VZ,S0,S1, LIFE,OP,FADEIN,DRAG,GRAV,SPIN,Color,Additive,Core,Shrinkfade} */
    _fxSpawn(o) {
      if (this._fxFrozen) return;                 // Do not produce new particles while fixing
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

    /** World coordinates of the rear mesh group (near ground point). NULL if no mesh is registered */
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
      if (this._fxFrozen) return;                 // Fixed: Stopping all lifespan, movement, and transparency

      // --- Smoke Continuous Emission (Valid for a certain amount of time from Emitsmoke call)---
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
          e.hold -= dt;                            // Retention time is counted by simulation time
          if (e.amt <= 0 || e.hold <= 0) { e.acc = 0; continue; }
          const pos = this._fxWheelPos(ws[key]);
          if (!pos) {
            if (!fx.warned.has(id + key)) { fx.warned.add(id + key); console.warn(`Smoke: ${key} tires for object ${id} are not specified`); }
            continue;
          }
          e.acc += e.amt * 60 * dt;                // 60 grains per second with strength 1 / ring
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

      // --- Grain update ---
      for (const p of fx.pool) {
        if (!p.active) continue;
        p.age += dt;
        const t = p.age / p.life;
        if (t >= 1) { p.active = false; p.sprite.visible = false; continue; }
        const d = Math.exp(-p.drag * dt);
        p.vx *= d; p.vz *= d; p.vy = p.vy * d - p.grav * dt;
        const sp = p.sprite;
        sp.position.x += p.vx * dt; sp.position.y += p.vy * dt; sp.position.z += p.vz * dt;
        const k = 1 - Math.pow(1 - t, 2);                 // It spreads quickly, slowly in the second half
        const s = p.s0 + (p.s1 - p.s0) * k;
        sp.scale.set(s, s, 1);
        const fi = p.fadeIn > 0 ? Math.min(1, t / p.fadeIn) : 1;
        sp.material.opacity = p.op * fi * Math.pow(1 - t, p.fadePow);
        sp.material.rotation += p.spin * dt;
      }
    }

    /**
     * Erase off = Fixed smoke and flames that exist now (for shooting). The camera can move freely.
     * There are no new grains when fixing. If you turn it back on, it will start moving from the continuation of the fixed point.
     */
    setSmokeHold(args) {
      this._fxFrozen = Scratch.Cast.toString(args.MODE) === 'hold';
    }

    /** Smoke appearance settings (per object) */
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
     * Smoke from the position of the rear wheel (mesh specified in RL/RR by ASSIGNWHEELMESH).
     * Extends the release for about 0.15 seconds each time you call it → If you call it every frame, it will keep coming out, and if you call it once, it will come out for a moment. Stop with 0 strength.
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
     * Backfire (flame + spark).
     * Position: Relative coordinates from the object (following the orientation of the object). If id=0, then world coordinates.
     * Direction: Horizontal angle (back = 0°, left +), top and bottom angle (+++). Follows the orientation of the object. Size: 1 at 1 the length of the flame.
     */
    fireBackfire(args) {
      if (!this.isInitialized) return;
      const id = Scratch.Cast.toNumber(args.ID);
      const size = Math.max(0.05, Scratch.Cast.toNumber(args.SIZE));
      const yaw = Scratch.Cast.toNumber(args.YAW) * Math.PI / 180;
      const pit = Scratch.Cast.toNumber(args.PITCH) * Math.PI / 180;
      const lp = new THREE.Vector3(Scratch.Cast.toNumber(args.X), Scratch.Cast.toNumber(args.Y), Scratch.Cast.toNumber(args.Z));
      // Direction (local): back (-Z) reference, left (+x) positive
      const ld = new THREE.Vector3(Math.sin(yaw) * Math.cos(pit), Math.sin(pit), -Math.cos(yaw) * Math.cos(pit));
      let pos = lp, dir = ld;
      if (id !== 0) {
        const obj = this.objects.get(id);
        if (!obj) return;
        const M = this._ipDisplayMatrix(id, obj);               // Based on the posture after interpolation (visible)
        pos = lp.clone().applyMatrix4(M);
        dir = ld.clone().transformDirection(M);                 // Reflects rotation and scale and normalizes
      } else {
        dir.normalize();
      }
      const cv = id !== 0 ? this._fxCarVelocity(id) : { x: 0, z: 0 };
      this._fxEnsure();
      const R = Math.random;

      // Flame: Added synthesis grains lined up along the direction (core = white yellow → outer = orange to red)
      const nF = 9;
      for (let i = 0; i < nF; i++) {
        const f = i / (nF - 1);                         // 0 = root 1 = tip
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
      // Sparks: Scatters the direction in the center. It falls with gravity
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
      // A flash of light at the root (blue and white)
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

      // Use this block to disable shifting by key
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
      // 0 = neutral, 1 to maxgears = normal gear
      car.gear = Math.max(0, Math.min(car.maxGears, gear));
      if (car.gear >= 1) {
        const newLimit = car.gearSpeedLimits[car.gear - 1];
        car.rpm = (Math.abs(car.speed) / Math.max(newLimit, 0.001)) * car.rpmLimit;
      }
      // When Gear = 0(n), the rpm increases with the amount of accelerator stepped, but the driving force is not transmitted (controlled by _updateAllCars)
    }

    setGearShiftPoint(args) {
      const gear    = Math.round(Scratch.Cast.toNumber(args.GEAR));
      const percent = Scratch.Cast.toNumber(args.PERCENT) / 100;
      const dir     = args.DIRECTION; // 'up' | 'down'

      // Applicable to all vehicle controllers (reflected to any vehicle ID)
      // * Since it is assumed to be called after SETUPcar, it will be set for all controllers
      for (const car of this.carControllers.values()) {
        if (!car.shiftPoints) car.shiftPoints = {};
        // Key example: "3_UP" → Shift-up threshold in 3rd gear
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

    // Global tracking key press status (register only once)
    _initKeyListeners() {
      if (this._keysTracked) return;
      this._keys = {};
      window.addEventListener('keydown', e => { this._keys[e.code] = true; });
      window.addEventListener('keyup',   e => { this._keys[e.code] = false; });
      this._keysTracked = true;

      // Gamepad input is not done on the extension side (controlled by the code side)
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

        // Remove the body inclination that is hanging for the appearance in the previous frame and calculate the physics with a yaw position only
        // (If the physical step has already been overwritten with a Rapier pose, do nothing because it is already only a yaw.)
        if (car._lastTiltedQ && car._yawQ) {
          if (obj.quaternion.angleTo(car._lastTiltedQ) < 1e-3) obj.quaternion.copy(car._yawQ);
          car._lastTiltedQ = null;
        }

        // Wheel collision detection: Create/Update Collider (removed if invalid)
        if (car.wheelCollide) this._syncWheelColliders(id, car, obj);
        else if (car._wheelCols) this._removeWheelColliders(car);

        // --- Block input (instead of arrow keys) ---
        const blockAccel = car._input ? car._input.accel : 0;
        const blockBrake = car._input ? car._input.brake : 0;
        const blockBack  = car._input ? (car._input.back || 0) : 0;
        const blockSteer = car._input ? car._input.steer : 0;
        // Semi-auto: Q=shift up, e=shift down
        const shiftUpKey = false;
        const shiftDnKey = false;

        // Use only block input
        const accelInput = blockAccel;
        const brakeInput = blockBrake;
        const accelClamped = Math.min(accelInput, 1);
        const brakeClamped = Math.min(brakeInput, 1);
        const backClamped  = Math.min(blockBack, 1);

        // --- Steering ---
        let steerInput = blockSteer;

        // Inputs are retained. Do not reset until you explicitly call ClearCarInput

        // Smooth steering wheel change (DT normalization)
        const steerRate = car.steerSpeed * dt * 60;
        if (Math.abs(steerInput) > 0.01) {
          // Strength (STEERINPUT) = Percentage of maximum steering angle. If it is 0.5, it stops at half the maximum steering angle (cutting speed is as before)
          const steerTarget = Math.max(-1, Math.min(1, steerInput));
          const steerStep   = steerRate * 0.1;
          const steerDiff   = steerTarget - car.steering;
          car.steering += Math.max(-steerStep, Math.min(steerStep, steerDiff));
        } else {
          // No input → Auto centering
          car.steering *= Math.pow(0.85, dt * 60);
        }
        car.steering = Math.max(-1, Math.min(1, car.steering));


        const _spBefore = car.speed;
        car._aDriveReq = 0; car._aBrakeReq = 0; car._gearLimit = Infinity; car._revLimit = Infinity;
        // --- Speed calculation ---
        // Neutral (GEAR=0) reacts to the accelerator without driving force only RPM
        if (car.gear === 0) {
          car.rpm = accelClamped * car.rpmLimit;
          // Brakes work, only natural decay
          const brakeForce = (car.brakePower ?? 15) * brakeClamped * dt;
          car._aBrakeReq = brakeForce / dt;
          if (car.speed > 0) car.speed = Math.max(0, car.speed - brakeForce);
          else               car.speed = Math.min(0, car.speed + brakeForce);
          car.speed *= Math.pow(0.998, dt * 60);
        } else {

        const currentLimit = car.gearSpeedLimits[car.gear - 1];

        // Gear Ratio: 1st gear has a strong acceleration force, and the higher the gear, the weaker it is (calculated by the reciprocal number)
        // 1st speed = maximum torque, final speed = 1 speed 1/maxgears torque
        const gearRatio = car.maxGears / car.gear;  // 1st speed = 6, 6 speed = 1 (6 speeds)

        // Calculate rpm first (speed/gear upper limit x rpm limit)
        car.rpm = (Math.abs(car.speed) / Math.max(currentLimit, 0.001)) * car.rpmLimit;

        // Torque coefficient: Low rpm also has a weak acceleration (similar the torque curve of the engine)
        // 0-30% rpm is weak, 30-80% maximum, 80% or more
        const rpmRatio = car.rpm / car.rpmLimit;
        const torqueCurve = rpmRatio < 0.3
          ? rpmRatio / 0.3 * 0.7 + 0.3          // Low RPM: 0.3-1.0
          : rpmRatio < 0.8
            ? 1.0                                 // Medium RPM: Maximum
            : 1.0 - (rpmRatio - 0.8) / 0.2 * 0.3; // High RPM: 1.0-0.7

        // Acceleration force = base x gear ratio x torque curve x speedscale
        const accelForce = 8.0 * Math.abs(car.speedScale) * accelClamped * dt
                         * gearRatio * torqueCurve / car.maxGears;
        const brakeForce = (car.brakePower ?? 15) * brakeClamped * dt;
        // Record "required acceleration" for real drift physical (actual acceleration/deceleration is determined by tire grip)
        // Back: Constant backward driving force that does not depend on the gear (approximately 60% of 1st speed acceleration)
        const backForce = 8.0 * Math.abs(car.speedScale) * backClamped * dt * 0.6;
        const revLimit  = car.reverseLimit ?? (car.gearSpeedLimits[0] * 1.5);
        car._aDriveReq = (accelForce - backForce) / dt;   // If negative, drive backwards
        car._aBrakeReq = brakeForce / dt;
        car._gearLimit = currentLimit;
        car._revLimit  = revLimit;

        car.speed += accelForce - backForce;
        // Brakes get closer to 0
        if (car.speed > 0) {
          car.speed = Math.max(0, car.speed - brakeForce);
        } else {
          car.speed = Math.min(0, car.speed + brakeForce);
        }
        // natural decay
        car.speed *= Math.pow(0.998, dt * 60);

        // Gear speed upper limit
        if (car.speed > currentLimit) car.speed = currentLimit;
        if (car.speed < -revLimit) car.speed = -revLimit;

        // Recalculate RPM after speed upper limit clamp
        car.rpm = (Math.abs(car.speed) / Math.max(currentLimit, 0.001)) * car.rpmLimit;

        } // end of gear !== 0 block
        if (car.driftPhysics) car.speed = _spBefore; // The speed is updated on the drift physical side

        // --- Gear change ---
        if (car.gear !== 0 && car.gearMode === 'auto') {
          const sp = car.shiftPoints || {};
          // Shift-up threshold: use it if you have custom settings, if not default 92%
          const upThresh   = sp[`${car.gear}_up`]   ?? 0.92;
          // Shift Down Threshold: Use it if you have custom settings, if not 60% default
          const downThresh = sp[`${car.gear}_down`] ?? 0.60;
          // RPMRatio recalculates to be referenced outside of GEAR !== 0 blocks (bug fix)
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
          // Ignore key input when ManualShift=True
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

        // --- Occurrence update (Rotate only the Y-axis in quaternion)---
        // Rotation.y Direct operation can be messed up due to Euler interference, so use Quaternion
        if (!car.driftPhysics && Math.abs(car.speed) > 0.001) {
          const speedFactor = Math.min(Math.abs(car.speed) / (car.gearSpeedLimits[car.maxGears - 1] * 0.3), 1.0);
          // Reinforces turning forces up to double Low Speed Turnboost (close to 1x at high speed)
          const boost = car.lowSpeedTurnBoost ?? 3;
          const turnBoost = 1.0 + (boost - 1.0) * (1.0 - speedFactor);
          const turnRad = car.steering * car.steerSpeed * dt * 0.25 * speedFactor * turnBoost * (car.speed < 0 ? -1 : 1);
          // Rotate around the pivot (center body)
          this._yawAroundPivot(car, obj, -turnRad);
        }

        // --- Real drift physics (updated direction/speed)---
        if (car.driftPhysics) this._driftStep(car, obj, physicsData, dt);

        // --- Get the direction of travel vector from quaternion ---
        // Go in the opposite direction when car.direction is -1 (retreat if you set the speedscale negative)
        const forward = new THREE.Vector3(0, 0, 1).applyQuaternion(obj.quaternion);
        const right   = new THREE.Vector3(1, 0, 0).applyQuaternion(obj.quaternion);

        // --- Side friction (drift) processing ---
        // Attenuation of the lateral velocity component by the coefficient of friction (0 = ice 1 = grip)
        let vx = forward.x * car.speed * car.direction;
        let vz = forward.z * car.speed * car.direction;

        const friction = car.lateralFriction ?? 1.0;
        if (car.driftPhysics) { vx = car._wvx; vz = car._wvz; }
        if (!car.driftPhysics && friction < 1.0 && physicsData) {
          const currentVel = physicsData.rigidBody.linvel();
          // Get the horizontal component of the current horizontal velocity
          const velX   = currentVel.x;
          const velZ   = currentVel.z;
          const latVel = right.x * velX + right.z * velZ; // Lateral projection
          // Blend the lateral speed with only the friction
          const slideX = right.x * latVel;
          const slideZ = right.z * latVel;
          vx = vx + slideX * (1.0 - friction);
          vz = vz + slideZ * (1.0 - friction);
        }
        if (!car.driftPhysics) {
          // Calculate the sideskid angle even with the conventional method (for reporters, for the appearance of counter steers)
          const fl0 = Math.hypot(forward.x, forward.z) || 1;
          const fx0 = forward.x / fl0, fz0 = forward.z / fl0;
          const d0 = car.direction || 1;
          const uu = (vx * fx0 + vz * fz0) * d0;
          const vv = (vx * fz0 - vz * fx0) * d0;
          car._slipRad = Math.abs(uu) > 0.5 ? -Math.atan2(vv, Math.abs(uu)) : 0;
        }

        if (physicsData) {
          const currentVel = physicsData.rigidBody.linvel();

          // --- Raycast suspension (equivalent to Wheelcollider) ---
          // Skip the ray from the four corners of the car body directly below and correct the Y speed with the distance from the ground
          let suspensionY = currentVel.y;
          let groundNormal = new THREE.Vector3(0, 1, 0); // Default is horizontal
          if (this.world && this.RAPIER) {
            const bodyPos   = physicsData.rigidBody.translation();
            const bodyQuat  = physicsData.rigidBody.rotation();
            const threeQuat = new THREE.Quaternion(bodyQuat.x, bodyQuat.y, bodyQuat.z, bodyQuat.w);

            // Estimate the body size from the collider's AABB (if it's not the default value)
            let halfW = 0.8, halfL = 1.4, suspNatural = 0.35, suspRange = 0.5;
            try {
              const aabb = physicsData.collider.computeAabb();
              halfW = (aabb.maxs.x - aabb.mins.x) * 0.5 * 0.85;
              halfL = (aabb.maxs.z - aabb.mins.z) * 0.5 * 0.85;
              const halfH = (aabb.maxs.y - aabb.mins.y) * 0.5;
              suspNatural = halfH * 0.6;
              suspRange   = halfH * 0.8;
            } catch(e) {}

            // 4-wheel local offset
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

            // Default: Four corners of the car body. Wheel grounding judgment ON + If the wheel has already been assigned, use the actual tire center and radius
            let wheelRays = wheelOffsets.map(o => ({ offset: o, len: rayLen, nat: suspNatural, range: suspRange }));
            if (car.wheelGround) {
              const ws2 = this.wheelSets.get(id);
              const geoms = ws2 ? this._wheelGeoms(obj, ws2) : [];
              if (geoms.length >= 2) {
                wheelRays = geoms.map(({ g }) => {
                  const nat = g.r * obj.scale.y;                                   // Grounding: From the center of the tire to the ground = radius
                  const rng = Math.max(0.02, (car.suspDroop ?? 50) / 100 * nat);   // Extension upper limit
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

              // Simultaneous acquisition of normals with CastrayAndGetNormal
              const hit = this.world.castRayAndGetNormal(
                new this.RAPIER.Ray(rayOrigin, rayDir),
                wr.len,
                true,
                undefined,
                undefined,
                physicsData.collider,
                physicsData.rigidBody      // Excludes car, including wheel colliders
              );

              if (hit) {
                const dist     = hit.timeOfImpact;
                const compress = wr.nat - dist;
                if (compress > -wr.range) {
                  const spring = compress * stiffness;
                  const damp   = -currentVel.y * damping;
                  totalPush += spring + damp;
                  hitCount++;
                  // Cumulative (to take average)
                  normalSum.add(new THREE.Vector3(hit.normal.x, hit.normal.y, hit.normal.z));
                }
              }
            }

            if (hitCount > 0) {
              const avgPush = totalPush / hitCount;
              // Normalize normal average → Ground tilt direction
              groundNormal = normalSum.divideScalar(hitCount).normalize();
              // Calculate the speed upward speed when climbing a slope (first speed of jumping off)
              const slopeDot = -(vx * groundNormal.x + vz * groundNormal.z) / Math.max(groundNormal.y, 0.3);
              const targetY  = Math.max(currentVel.y, slopeDot);
              suspensionY = targetY + avgPush * dt;
              suspensionY = Math.max(-20, Math.min(18, suspensionY));
            }
          }

          // Pick up only "unexpected slowdown" caused by walls and collisions.
          // Do not activate deceleration judgment during acceleration (increasing INPUTSPD).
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

          // Write Three Orientation to Rapier (Physical does not overwrite yaw)
          physicsData.rigidBody.setRotation(
            { x: obj.quaternion.x, y: obj.quaternion.y, z: obj.quaternion.z, w: obj.quaternion.w }, false
          );

          // The position and orientation of the Rapier is reflected in Three
          const pos = physicsData.rigidBody.translation();
          obj.position.set(pos.x, pos.y, pos.z);
          const rot = physicsData.rigidBody.rotation();
          obj.quaternion.set(rot.x, rot.y, rot.z, rot.w);
        } else {
          // No physical: direct coordinate movement
          obj.position.x += vx * dt;
          obj.position.z += vz * dt;
        }

        // Body tilt due to load movement (appearance only)
        this._applyBodyTilt(car, obj, dt);
      }

      // Wheel mesh animation (all cars are common)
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
