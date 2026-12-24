(function(Scratch) {
  'use strict';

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

      // v3.3: Settings ported from GTPRO
      this.cameraZoom = 1;
      this.cameraFOV = 75;
      this.renderScale = 1;            // Draw resolution magnification (setRenderResolution)
      this.renderPixelated = false;
      this.interpolationEnabled = true; // Movement interpolation (default: weak)
      this.meshWireframes = new Map();
      this.meshXforms = new Map();     // Recording rotation and movement of mesh
      
      // From lite: 2D canvas for final compositing
      this.replacementCanvas = null;
      this.replacementContext = null;

      // Layer behind 3D in "behind" depth mode
      this.whiteLayerCanvas = null;

      // Sky (gradient background) settings
      this.skyEnabled = false;
      this.skyColor = '#87CEEB';
      this.skyGradientStrength = 1.0;
      this.skyGradientSize = 1.0;

      // Scratch WebGL background transparency patch
      this._clearColorPatched = null;
      this._origClearColorFn = null;
      this._origClearFn = null;
      this._origBgColor4f = null;
      this._origBgColor3b = null;
      this._origCanvasBg = undefined;
      this._origCanvasStyle = undefined;
      this._origPosition = undefined;
      this._origZIndex = undefined;
      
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
        name: 'e3oT-v3.7 EN',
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
            text: 'show 3D with white (luminance) mask [ENABLE]',
            arguments: {
              ENABLE: { type: Scratch.ArgumentType.STRING, menu: 'enableOptions', defaultValue: 'off' }
            }
          },
          {
            opcode: 'setLuminanceMaskThreshold',
            blockType: Scratch.BlockType.COMMAND,
            text: 'set white threshold (0~1) to [THRESHOLD]',
            arguments: {
              THRESHOLD: { type: Scratch.ArgumentType.NUMBER, defaultValue: 0.8 }
            }
          },
          {
            opcode: 'setLuminanceMaskFeather',
            blockType: Scratch.BlockType.COMMAND,
            text: 'set edge softness (0~1) to [FEATHER]',
            arguments: {
              FEATHER: { type: Scratch.ArgumentType.NUMBER, defaultValue: 0.1 }
            }
          },
          {
            opcode: 'setLuminanceMaskUpdateInterval',
            blockType: Scratch.BlockType.COMMAND,
            text: 'set white-detect update interval (ms) to [INTERVAL]',
            arguments: {
              INTERVAL: { type: Scratch.ArgumentType.NUMBER, defaultValue: 50 }
            }
          },
          {
            opcode: 'debugMask',
            blockType: Scratch.BlockType.COMMAND,
            text: 'mask debug overlay [ENABLE]',
            arguments: {
              ENABLE: { type: Scratch.ArgumentType.STRING, menu: 'enableOptions', defaultValue: 'off' }
            }
          },
          {
            opcode: 'checkWhitePixels',
            blockType: Scratch.BlockType.REPORTER,
            text: 'white pixel ratio (%) threshold:[THRESHOLD]',
            arguments: {
              THRESHOLD: { type: Scratch.ArgumentType.NUMBER, defaultValue: 0.7 }
            }
          },
          {
            opcode: 'debugSourceCanvas',
            blockType: Scratch.BlockType.COMMAND,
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
            text: 'export project data'
          },
          {
            opcode: 'importProjectData',
            blockType: Scratch.BlockType.COMMAND,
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
            opcode: 'setMeshPosition',
            blockType: Scratch.BlockType.COMMAND,
            text: 'set the position of the mesh [MESH_NAME] of the object [ID] to X:[X] Y:[Y] Z:[Z]',
            arguments: {
              ID:        { type: Scratch.ArgumentType.NUMBER, defaultValue: 1 },
              MESH_NAME: { type: Scratch.ArgumentType.STRING, defaultValue: 'Object_5' },
              X: { type: Scratch.ArgumentType.NUMBER, defaultValue: 0 },
              Y: { type: Scratch.ArgumentType.NUMBER, defaultValue: 0 },
              Z: { type: Scratch.ArgumentType.NUMBER, defaultValue: 0 }
            }
          },
          {
            opcode: 'moveMesh',
            blockType: Scratch.BlockType.COMMAND,
            text: 'move the mesh [MESH_NAME] of object [ID] by X:[X] Y:[Y] Z:[Z]',
            arguments: {
              ID:        { type: Scratch.ArgumentType.NUMBER, defaultValue: 1 },
              MESH_NAME: { type: Scratch.ArgumentType.STRING, defaultValue: 'Object_5' },
              X: { type: Scratch.ArgumentType.NUMBER, defaultValue: 0 },
              Y: { type: Scratch.ArgumentType.NUMBER, defaultValue: 0 },
              Z: { type: Scratch.ArgumentType.NUMBER, defaultValue: 0 }
            }
          },
          {
            opcode: 'setMeshRotation',
            blockType: Scratch.BlockType.COMMAND,
            text: 'set the orientation of the mesh [MESH_NAME] of the object [ID] to X:[X] Y:[Y] Z:[Z] Degree',
            arguments: {
              ID:        { type: Scratch.ArgumentType.NUMBER, defaultValue: 1 },
              MESH_NAME: { type: Scratch.ArgumentType.STRING, defaultValue: 'Object_5' },
              X: { type: Scratch.ArgumentType.NUMBER, defaultValue: 0 },
              Y: { type: Scratch.ArgumentType.NUMBER, defaultValue: 0 },
              Z: { type: Scratch.ArgumentType.NUMBER, defaultValue: 0 }
            }
          },
          {
            opcode: 'rotateMesh',
            blockType: Scratch.BlockType.COMMAND,
            text: 'rotate the mesh [MESH_NAME] of object [ID] X:[X] Y:[Y] Z:[Z]',
            arguments: {
              ID:        { type: Scratch.ArgumentType.NUMBER, defaultValue: 1 },
              MESH_NAME: { type: Scratch.ArgumentType.STRING, defaultValue: 'Object_5' },
              X: { type: Scratch.ArgumentType.NUMBER, defaultValue: 0 },
              Y: { type: Scratch.ArgumentType.NUMBER, defaultValue: 0 },
              Z: { type: Scratch.ArgumentType.NUMBER, defaultValue: 0 }
            }
          },
          {
            opcode: 'resetMesh',
            blockType: Scratch.BlockType.COMMAND,
            text: 'return the mesh [MESH_NAME] of the object [ID] to its original position and orientation',
            arguments: {
              ID:        { type: Scratch.ArgumentType.NUMBER, defaultValue: 1 },
              MESH_NAME: { type: Scratch.ArgumentType.STRING, defaultValue: 'Object_5' }
            }
          },
          {
            opcode: 'getMeshPosition',
            blockType: Scratch.BlockType.REPORTER,
            text: 'position of mesh [MESH_NAME] of object [ID] (from reference) [AXIS]',
            arguments: {
              ID:        { type: Scratch.ArgumentType.NUMBER, defaultValue: 1 },
              MESH_NAME: { type: Scratch.ArgumentType.STRING, defaultValue: 'Object_5' },
              AXIS: { type: Scratch.ArgumentType.STRING, menu: 'axes', defaultValue: 'x' }
            }
          },
          {
            opcode: 'getMeshRotation',
            blockType: Scratch.BlockType.REPORTER,
            text: 'mesh [MESH_NAME] orientation (from reference) [AXIS] (degrees) of object [ID]',
            arguments: {
              ID:        { type: Scratch.ArgumentType.NUMBER, defaultValue: 1 },
              MESH_NAME: { type: Scratch.ArgumentType.STRING, defaultValue: 'Object_5' },
              AXIS: { type: Scratch.ArgumentType.STRING, menu: 'axes', defaultValue: 'x' }
            }
          },
          '---',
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
            opcode: 'getCameraRotation',
            blockType: Scratch.BlockType.REPORTER,
            text: 'camera orientation [AXIS] (degrees)',
            arguments: {
              AXIS: { type: Scratch.ArgumentType.STRING, menu: 'axes', defaultValue: 'y' }
            }
          },
          {
            opcode: 'getCameraRotationY',
            blockType: Scratch.BlockType.REPORTER,
            text: 'y direction of the camera (degrees)'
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
          {
            opcode: 'getRendererBackend',
            blockType: Scratch.BlockType.REPORTER,
            text: 'drawing backend'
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
            text: 'pause 3D rendering'
          },
          {
            opcode: 'resume3D',
            blockType: Scratch.BlockType.COMMAND,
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
              { text: 'sphere', value: 'sphere' },
              { text: 'cylinder', value: 'cylinder' },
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

        } else if (shapeType === 'sphere') {
            colliderDesc = RAPIER.ColliderDesc.ball(sphereBounds.radius);

        } else if (shapeType === 'cylinder') {
            const radius = Math.max(size.x, size.z) / 2;
            colliderDesc = RAPIER.ColliderDesc.cylinder(size.y/2, radius);

        } else if (shapeType === 'plane') {
            // Rapier halfspace (infinite plane) is static only
            colliderDesc = RAPIER.ColliderDesc.halfspace({ x:0, y:1, z:0 });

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
            _isTrimeshStatic: (shapeType === 'trimesh' && type === 'static')
        });

        console.log(`Physics added (Rapier) to object ${id}. Type: ${type}, Shape: ${shapeType}`);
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
                debugMesh = new THREE.Mesh(geometry, mat);
                this.scene.add(debugMesh);
                this.debugMeshes.set(id, debugMesh);
                console.log(`Collision debug shown for object ${id}`);
            }
            debugMesh.visible = true;
        } else {
            if (debugMesh) { debugMesh.visible = false; }
        }
    }

    getObjectCount() {
      return this.objects.size;
    }

    getLastObjectId() {
      return this.nextObjectId - 1;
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
        // (when mesh moved from Scratch blocks, collider follows)
        // trimesh: verts baked in world space, do not sync
        for (const [id, physicsData] of this.physicsBodies) {
            const { rigidBody, mesh, _isTrimeshStatic } = physicsData;
            if (!rigidBody.isFixed() || _isTrimeshStatic) continue;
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
            rigidBody.setRotation(
                { x: mesh.quaternion.x, y: mesh.quaternion.y,
                  z: mesh.quaternion.z, w: mesh.quaternion.w }, false
            );
            rigidBody.setAngvel({ x: 0, y: 0, z: 0 }, false);
        }

        this.world.step(this.eventQueue);

        // drain collision events and update collisionPairs
        this.eventQueue.drainCollisionEvents((handle1, handle2, started) => {
            this._processCollisionEvent(handle1, handle2, started);
        });

        // sync dynamic body pos/rot Rapier → THREE
        for (const [id, physicsData] of this.physicsBodies) {
            const { rigidBody, mesh } = physicsData;
            if (rigidBody.isFixed()) continue;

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
                
                child.material.transparent = opacity < 1;
                child.material.opacity = opacity;
                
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
                
                child.material.transparent = opacity < 1;
                child.material.opacity = opacity;
                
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

          this.renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true, preserveDrawingBuffer: true });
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

    // on fullscreen toggle, re-parent container
    _reattachContainer() {
      if (!this.container) return;
      const fsEl = document.fullscreenElement || document.webkitFullscreenElement;
      let newParent = null;
      if (fsEl) {
        if (fsEl.contains(this.stageCanvas)) {
          newParent = this.stageCanvas?.parentElement || fsEl;
        } else {
          newParent = fsEl.parentElement || document.body;
        }
      } else {
        newParent = this.stageCanvas?.parentElement || null;
      }
      if (!newParent) return;
      if (this.container.parentNode === newParent) {
        this.updateSizeAndPosition();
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
      if (this.container) this.container.style.zIndex = '0';
    }

    setupImprovedOverlay() {
      this.findAndSetupStageElement();

      this.container = document.createElement('div');
      this.container.style.cssText = 'position:absolute;top:0;left:0;width:100%;height:100%;pointer-events:none;z-index:10;overflow:hidden;';

      // behind mode: layer under 3D (z-index 0)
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
            const gl = el.getContext('webgl') || el.getContext('webgl2');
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
      window.removeEventListener('resize', () => { setTimeout(() => this.updateSizeAndPosition(), 50); });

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

      window.addEventListener('resize', () => {
        setTimeout(() => this.updateSizeAndPosition(), 50);
      });

      // re-parent container on fullscreen toggle
      if (!this._boundFullscreenHandler) {
        this._boundFullscreenHandler = () => {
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
                this.container.style.zIndex = '0';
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

      // Replaced with drawing posture (interpolation between physical steps and coordinates). Put back after drawing
      if (ipOn) {
        const aIp = (this.physicsEnabled && this.world) ? Math.min(1, (this._physicsAccumulator || 0) / this.timeStep) : 1;
        this._interpApply(aIp, clampedDelta);
      }

      // Distance LOD (light as far as the back)
      if (this._lod && this._lod.size) this._updateLod(clampedDelta);

      // camera follow each frame (smooth vs Scratch ticks)
      if (this._cameraFollow) {
        const cf  = this._cameraFollow;
        const obj = this.objects.get(cf.id);
        if (obj) {
          // --- Calculate the target posture ---
          // Orientation offset (degree → radian). Order YXZ: Horizontal (Y) first, up and down (X) and tilted at the end (Z).
          // X and Z invert the sign for the user (X+= the camera goes up / Z+= tilts clockwise). If x=z=0, it is the same as the conventional Y rotation only.
          const D2R = Math.PI / 180;
          const rigOffset = new THREE.Quaternion().setFromEuler(
            new THREE.Euler(-(cf.angleX || 0) * D2R, (cf.angle || 0) * D2R, -(cf.angleZ || 0) * D2R, 'YXZ')
          );
          const followQuat = obj.quaternion.clone().multiply(rigOffset);

          const offset = new THREE.Vector3(cf.ox, cf.oy, cf.oz);
          offset.applyQuaternion(followQuat);
          const targetPos = obj.position.clone().add(offset);

          // --- Determine the smoothing gain from the delay factor ---
          // Lag=0 → Snap instantly (as before) / LAG=1 → Time constant Slowly tracks about 1 second
          const lagVal = cf.lag ?? 0;
          let blend = 1.0;
          if (lagVal > 0) {
            const tau = 0.001 + lagVal * lagVal * 1.0;
            blend = 1 - Math.exp(-clampedDelta / tau);
          }

          // --- Snap for the first time ---
          if (!cf._pos)  cf._pos  = targetPos.clone();
          if (!cf._quat) cf._quat = followQuat.clone();

          // --- Position is lerp, rotation is slerp ---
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
        } else {
          const w = this.replacementCanvas.width;
          const h = this.replacementCanvas.height;
          this.replacementContext.clearRect(0, 0, w, h);
          this.replacementContext.drawImage(this.renderer.domElement, 0, 0, w, h);
        }
      }

      // behind mode: draw sky gradient or white on whiteLayerCanvas
      if (this.renderOrder === 'behind' && this.whiteLayerCanvas) {
        const wlCtx = this.whiteLayerCanvas.getContext('2d');
        if (wlCtx) {
          const w = this.whiteLayerCanvas.width || this.replacementCanvas?.width || 480;
          const h = this.whiteLayerCanvas.height || this.replacementCanvas?.height || 360;
          if (this.skyEnabled) {
            const gradH    = Math.min(1.0, Math.max(0.0, this.skyGradientSize));
            const stopY    = h * gradH;
            const hex      = this.skyColor.replace('#', '');
            const sr       = parseInt(hex.substring(0, 2), 16);
            const sg       = parseInt(hex.substring(2, 4), 16);
            const sb       = parseInt(hex.substring(4, 6), 16);
            const strength = Math.min(1.0, Math.max(0.0, this.skyGradientStrength));
            const grad     = wlCtx.createLinearGradient(0, 0, 0, stopY > 0 ? stopY : h);
            grad.addColorStop(0, `rgba(${sr},${sg},${sb},1)`);
            grad.addColorStop(1, `rgba(255,255,255,${1 - strength})`);
            wlCtx.fillStyle = '#ffffff';
            wlCtx.fillRect(0, 0, w, h);
            wlCtx.fillStyle = grad;
            wlCtx.fillRect(0, 0, w, stopY > 0 ? stopY : h);
          } else {
            wlCtx.fillStyle = '#ffffff';
            wlCtx.fillRect(0, 0, w, h);
          }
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
            // clone material if not already cloned
            if (!child.material.isMaterial || (child.material.uuid === obj.material.uuid)) {
                child.material = child.material.clone();
            }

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
            // clone material if not already cloned
            if (!child.material.isMaterial || (child.material.uuid === obj.material.uuid)) {
                child.material = child.material.clone();
            }

            child.material.transparent = opacity < 1;
            child.material.opacity = opacity;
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
            // clone material if not already cloned
            if (!child.material.isMaterial || (child.material.uuid === obj.material.uuid)) {
                child.material = child.material.clone();
            }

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

      // Distance LOD Replacement Box, Mesh Operation, Interpolation Recording First
      this._cleanupObjectExtras(id);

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

    // ---- V3.3: Porting from Gtpro (drawing distance, interpolation, image quality, zoom, FOV, tracking camera, mesh operation, etc.) ----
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
      const wheels = new Set();   // (Excluding car tires. Empty in the regular version)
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
    //  Physical Tier: Physical body interpolates "one step before latest step" with accumulator/timestep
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
        const isCar = false;   // (For car orientation, interpolation is always used in the regular version.)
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

      const prevCf = this._cameraFollow;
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
        // Internal status for follow-up (snap to target for the first time. Recall the same target will take over, so you can call every frame with a delay.)
        _pos: (prevCf && prevCf.id === id && prevCf._pos) ? prevCf._pos : null,
        _quat: (prevCf && prevCf.id === id && prevCf._quat) ? prevCf._quat : null,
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


    // ============================================================
    // Rotation and movement of mesh (part of the model)
    //   Specified relative to the object's "reference" (the position/orientation as seen from the parent object when the model is read).
    //   The position is the coordinate system of the object (following the direction and size of the object), and the rotation is around the origin of the mesh itself.
    //   Even if the mesh moves, the range of hit detection (physical) and the judgment range of "Make it as lighter as the back" is not updated.
    // ============================================================
    _findNodeByName(obj, name) {
      const nm = Scratch.Cast.toString(name).trim();
      if (!nm) return null;
      let found = null;
      obj.traverse(c => { if (!found && c !== obj && c.name === nm) found = c; });
      return found;
    }

    /** Get the operating status of the mesh (record the reference posture at the first time). If not found null */
    _meshXf(args, create = true) {
      if (!this.isInitialized) return null;
      const id = Scratch.Cast.toNumber(args.ID);
      const obj = this.objects.get(id);
      if (!obj) return null;
      const nm = Scratch.Cast.toString(args.MESH_NAME).trim();
      const key = `${id}::${nm}`;
      let e = this.meshXforms.get(key);
      if (e && !e.node.parent) { this.meshXforms.delete(key); e = null; }   // Remake it if it's removed
      if (!e && create) {
        const node = this._findNodeByName(obj, nm);
        if (!node) { console.warn(`Mesh "${nm}" not found in object ${id}`); return null; }
        e = {
          node, rp: node.position.clone(), rq: node.quaternion.clone(),
          px: 0, py: 0, pz: 0, rx: 0, ry: 0, rz: 0,
        };
        this.meshXforms.set(key, e);
      }
      return e || null;
    }

    _applyMeshXf(e) {
      const D2R = Math.PI / 180;
      e.node.position.set(e.rp.x + e.px, e.rp.y + e.py, e.rp.z + e.pz);
      const q = this._tmpMeshQ || (this._tmpMeshQ = new THREE.Quaternion());
      const eu = this._tmpMeshE || (this._tmpMeshE = new THREE.Euler());
      q.setFromEuler(eu.set(e.rx * D2R, e.ry * D2R, e.rz * D2R, 'XYZ'));
      e.node.quaternion.copy(e.rq).multiply(q);   // Turn around the mesh's own axis relative to the reference orientation
    }

    setMeshPosition(args) {
      const e = this._meshXf(args); if (!e) return;
      e.px = Scratch.Cast.toNumber(args.X); e.py = Scratch.Cast.toNumber(args.Y); e.pz = Scratch.Cast.toNumber(args.Z);
      this._applyMeshXf(e);
    }

    moveMesh(args) {
      const e = this._meshXf(args); if (!e) return;
      e.px += Scratch.Cast.toNumber(args.X); e.py += Scratch.Cast.toNumber(args.Y); e.pz += Scratch.Cast.toNumber(args.Z);
      this._applyMeshXf(e);
    }

    setMeshRotation(args) {
      const e = this._meshXf(args); if (!e) return;
      e.rx = Scratch.Cast.toNumber(args.X); e.ry = Scratch.Cast.toNumber(args.Y); e.rz = Scratch.Cast.toNumber(args.Z);
      this._applyMeshXf(e);
    }

    rotateMesh(args) {
      const e = this._meshXf(args); if (!e) return;
      e.rx += Scratch.Cast.toNumber(args.X); e.ry += Scratch.Cast.toNumber(args.Y); e.rz += Scratch.Cast.toNumber(args.Z);
      this._applyMeshXf(e);
    }

    resetMesh(args) {
      const e = this._meshXf(args, false); if (!e) return;
      e.px = e.py = e.pz = 0; e.rx = e.ry = e.rz = 0;
      this._applyMeshXf(e);
    }

    getMeshPosition(args) {
      const e = this._meshXf(args, false); if (!e) return 0;
      const v = { x: e.px, y: e.py, z: e.pz }[args.AXIS];
      return v === undefined ? 0 : Math.round(v * 1000) / 1000;
    }

    getMeshRotation(args) {
      const e = this._meshXf(args, false); if (!e) return 0;
      const v = { x: e.rx, y: e.ry, z: e.rz }[args.AXIS];
      return v === undefined ? 0 : Math.round(v * 1000) / 1000;
    }

    /** When deleting an object: Clean up mesh operations, wireframes, LODs, and interpolation records for that object */
    _cleanupObjectExtras(id) {
      const pre = `${id}::`;
      for (const k of Array.from(this.meshXforms.keys())) if (k.startsWith(pre)) this.meshXforms.delete(k);
      for (const k of Array.from(this.meshWireframes.keys())) {
        if (!k.startsWith(pre)) continue;
        const w = this.meshWireframes.get(k);
        if (w) { if (w.parent) w.parent.remove(w); if (w.material) w.material.dispose(); }
        this.meshWireframes.delete(k);
      }
      this._lodRelease(id);
      if (this._ip) this._ip.delete(id);
    }

    // ============================================================
    // Acquisition of camera orientation and drawing backend
    // ============================================================
    /** The direction of the camera (degrees). "Make the direction of the camera x y z" and pair (XYZ Euler) */
    getCameraRotation(args) {
      if (!this.isInitialized || !this.camera) return 0;
      const e = new THREE.Euler().setFromQuaternion(this.camera.quaternion, 'XYZ');
      const v = { x: e.x, y: e.y, z: e.z }[args.AXIS];
      return v === undefined ? 0 : Math.round(v * 180 / Math.PI * 1000) / 1000;
    }

    /** Horizontal orientation (degrees) of the camera. Y XZ decomposition Y (-180-180). Convenient for checking the orientation of the tracking camera */
    getCameraRotationY() {
      if (!this.isInitialized || !this.camera) return 0;
      const e = new THREE.Euler().setFromQuaternion(this.camera.quaternion, 'YXZ');
      return Math.round(e.y * 180 / Math.PI * 1000) / 1000;
    }

    getRendererBackend() {
      if (!this.isInitialized) return 'Uninitialized';
      return (this.renderer && this.renderer.capabilities && this.renderer.capabilities.isWebGL2) ? 'WebGL2' : 'WebGL';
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

    set3DDepth(args) {
      const depth = args.DEPTH;
      this.renderOrder = (depth === 'front' ? 'overlay' : (depth === 'behind' ? 'behind' : 'back'));
      this.zIndexMode = (depth === 'front' || depth === 'behind') ? 'auto' : 'manual';
      
      if (this.container) {
          if (depth === 'front') {
              this.container.style.zIndex = '100';
              this.zIndexMode = 'auto';
              this._restoreScratchClearColor();
              if (this.whiteLayerCanvas) this.whiteLayerCanvas.style.display = 'none';
          } else if (depth === 'behind') {
              this.container.style.zIndex = '0';
              this.zIndexMode = 'auto';
              this._patchScratchClearColor();
              if (this.whiteLayerCanvas) this.whiteLayerCanvas.style.display = 'block';
          } else { // back
              this.container.style.zIndex = '0';
              this.zIndexMode = 'manual';
              this._restoreScratchClearColor();
              if (this.whiteLayerCanvas) this.whiteLayerCanvas.style.display = 'none';
          }
      }
      this.updateSizeAndPosition(); // trigger z-index update
      console.log('3D depth set to:', depth);
    }

    setSkyColor(args) {
      this.skyColor            = args.COLOR || '#87CEEB';
      this.skyGradientStrength = Math.min(1.0, Math.max(0.0, Scratch.Cast.toNumber(args.STRENGTH)));
      this.skyGradientSize     = Math.min(1.0, Math.max(0.0, Scratch.Cast.toNumber(args.SIZE)));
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
      
      // clear physics state
      if (this.world) {
          this.world = null;
          this.physicsBodies.clear();
          this.collisionPairs.clear();
          this.collisionHistory.clear();
          this.lastCollisionPartner.clear();
      }
      this.initPhysicsWorld(); // re-init physics world
      if (this._lod) this._lod.clear();
      if (this._ip) this._ip.clear();
      this.meshXforms.clear();
      this.meshWireframes.clear();
      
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
