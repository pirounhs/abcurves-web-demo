// Dependency-free WebGL2 renderer: a gridded arena box plus shaded target spheres.

import { mat4, perspective, viewFromYawPitch, vec3 } from './math.js';

const ROOM_VS = `#version 300 es
precision highp float;
layout(location = 0) in vec3 aPosition;
layout(location = 1) in vec3 aNormal;
uniform mat4 uProjection;
uniform mat4 uView;
out vec3 vWorld;
out vec3 vNormal;
void main() {
  vWorld = aPosition;
  vNormal = aNormal;
  gl_Position = uProjection * uView * vec4(aPosition, 1.0);
}`;

const ROOM_FS = `#version 300 es
precision highp float;
in vec3 vWorld;
in vec3 vNormal;
uniform vec3 uEye;
uniform vec3 uBase;
uniform vec3 uLine;
out vec4 fragColor;

float gridMask(vec2 uv, float spacing, float width) {
  vec2 cell = abs(fract(uv / spacing - 0.5) - 0.5) * spacing;
  vec2 fw = fwidth(uv) * width;
  vec2 line = smoothstep(fw, vec2(0.0), cell);
  return max(line.x, line.y);
}

void main() {
  // Project onto the plane of this face so the grid never smears.
  vec3 n = abs(vNormal);
  vec2 uv = n.y > 0.5 ? vWorld.xz : (n.x > 0.5 ? vWorld.zy : vWorld.xy);
  // Fixed world spacing: the wall is a ruler, so changing the FOV has to look
  // like changing the FOV.
  float minor = gridMask(uv, 2.0, 1.0) * 0.45;
  float major = gridMask(uv, 10.0, 1.6) * 0.9;
  vec3 color = mix(uBase, uLine, clamp(minor + major, 0.0, 1.0));
  // Gentle vertical shading plus distance fade keeps the box readable.
  color *= 0.72 + 0.28 * clamp(vNormal.y * 0.5 + 0.75, 0.0, 1.0);
  float dist = length(vWorld - uEye);
  color = mix(color, uBase * 0.5, clamp((dist - 22.0) / 34.0, 0.0, 0.72));
  fragColor = vec4(color, 1.0);
}`;

const TARGET_VS = `#version 300 es
precision highp float;
layout(location = 0) in vec3 aPosition;
layout(location = 1) in vec3 aNormal;
uniform mat4 uProjection;
uniform mat4 uView;
uniform vec3 uCenter;
uniform float uRadius;
out vec3 vNormal;
out vec3 vWorld;
void main() {
  vWorld = uCenter + aPosition * uRadius;
  vNormal = aNormal;
  gl_Position = uProjection * uView * vec4(vWorld, 1.0);
}`;

const TARGET_FS = `#version 300 es
precision highp float;
in vec3 vNormal;
in vec3 vWorld;
uniform vec3 uEye;
uniform vec3 uColor;
uniform float uGlow;
out vec4 fragColor;
void main() {
  vec3 n = normalize(vNormal);
  vec3 viewDir = normalize(uEye - vWorld);
  vec3 lightDir = normalize(vec3(0.35, 0.8, 0.5));
  float lambert = clamp(dot(n, lightDir), 0.0, 1.0);
  float wrap = clamp(dot(n, viewDir), 0.0, 1.0);
  float rim = pow(1.0 - wrap, 2.4);
  vec3 color = uColor * (0.42 + 0.58 * lambert);
  color += uColor * rim * 0.85;
  color += vec3(1.0) * pow(lambert, 28.0) * 0.35;
  color *= (1.0 + uGlow);
  fragColor = vec4(color, 1.0);
}`;

function compile(gl, type, source) {
  const shader = gl.createShader(type);
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    const log = gl.getShaderInfoLog(shader);
    gl.deleteShader(shader);
    throw new Error(`shader compile failed: ${log}`);
  }
  return shader;
}

function link(gl, vsSource, fsSource) {
  const program = gl.createProgram();
  const vs = compile(gl, gl.VERTEX_SHADER, vsSource);
  const fs = compile(gl, gl.FRAGMENT_SHADER, fsSource);
  gl.attachShader(program, vs);
  gl.attachShader(program, fs);
  gl.linkProgram(program);
  gl.deleteShader(vs);
  gl.deleteShader(fs);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    throw new Error(`program link failed: ${gl.getProgramInfoLog(program)}`);
  }
  return program;
}

function uniforms(gl, program, names) {
  const table = {};
  for (const name of names) table[name] = gl.getUniformLocation(program, name);
  return table;
}

function sphereMesh(segments = 40, rings = 24) {
  const positions = [];
  const indices = [];
  for (let ring = 0; ring <= rings; ring += 1) {
    const phi = (ring / rings) * Math.PI;
    const sinPhi = Math.sin(phi);
    const cosPhi = Math.cos(phi);
    for (let segment = 0; segment <= segments; segment += 1) {
      const theta = (segment / segments) * Math.PI * 2;
      positions.push(sinPhi * Math.cos(theta), cosPhi, sinPhi * Math.sin(theta));
    }
  }
  const stride = segments + 1;
  for (let ring = 0; ring < rings; ring += 1) {
    for (let segment = 0; segment < segments; segment += 1) {
      const a = ring * stride + segment;
      const b = a + stride;
      indices.push(a, b, a + 1, a + 1, b, b + 1);
    }
  }
  // A unit sphere's position doubles as its normal.
  return { positions: new Float32Array(positions), normals: new Float32Array(positions), indices: new Uint16Array(indices) };
}

function roomMesh(min, max) {
  const positions = [];
  const normals = [];
  const indices = [];
  const faces = [
    { normal: [0, 0, 1], corners: [[min[0], min[1], min[2]], [max[0], min[1], min[2]], [max[0], max[1], min[2]], [min[0], max[1], min[2]]] },
    { normal: [0, 0, -1], corners: [[max[0], min[1], max[2]], [min[0], min[1], max[2]], [min[0], max[1], max[2]], [max[0], max[1], max[2]]] },
    { normal: [1, 0, 0], corners: [[min[0], min[1], max[2]], [min[0], min[1], min[2]], [min[0], max[1], min[2]], [min[0], max[1], max[2]]] },
    { normal: [-1, 0, 0], corners: [[max[0], min[1], min[2]], [max[0], min[1], max[2]], [max[0], max[1], max[2]], [max[0], max[1], min[2]]] },
    { normal: [0, 1, 0], corners: [[min[0], min[1], max[2]], [max[0], min[1], max[2]], [max[0], min[1], min[2]], [min[0], min[1], min[2]]] },
    { normal: [0, -1, 0], corners: [[min[0], max[1], min[2]], [max[0], max[1], min[2]], [max[0], max[1], max[2]], [min[0], max[1], max[2]]] },
  ];
  for (const face of faces) {
    const base = positions.length / 3;
    for (const corner of face.corners) {
      positions.push(corner[0], corner[1], corner[2]);
      normals.push(face.normal[0], face.normal[1], face.normal[2]);
    }
    indices.push(base, base + 1, base + 2, base, base + 2, base + 3);
  }
  return { positions: new Float32Array(positions), normals: new Float32Array(normals), indices: new Uint16Array(indices) };
}

function uploadMesh(gl, mesh) {
  const vao = gl.createVertexArray();
  gl.bindVertexArray(vao);
  const positionBuffer = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, positionBuffer);
  gl.bufferData(gl.ARRAY_BUFFER, mesh.positions, gl.STATIC_DRAW);
  gl.enableVertexAttribArray(0);
  gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 0, 0);
  const normalBuffer = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, normalBuffer);
  gl.bufferData(gl.ARRAY_BUFFER, mesh.normals, gl.STATIC_DRAW);
  gl.enableVertexAttribArray(1);
  gl.vertexAttribPointer(1, 3, gl.FLOAT, false, 0, 0);
  const indexBuffer = gl.createBuffer();
  gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, indexBuffer);
  gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, mesh.indices, gl.STATIC_DRAW);
  gl.bindVertexArray(null);
  return { vao, count: mesh.indices.length };
}

export const ARENA_MIN = [-34, -14, -34];
export const ARENA_MAX = [34, 14, 34];

// CS2's own projection at 16:9 (fov_cs_debug 90, Hor+), used when nothing
// better is supplied.
const DEFAULT_HFOV_DEG = 106.26;

export class Renderer {
  constructor(canvas) {
    const gl = canvas.getContext('webgl2', {
      antialias: true,
      alpha: false,
      depth: true,
      powerPreference: 'high-performance',
      desynchronized: true,
    });
    if (!gl) throw new Error('WebGL2 is not available in this browser');
    this.canvas = canvas;
    this.gl = gl;
    this.projection = mat4();
    this.view = mat4();
    this.eye = vec3(0, 0, 0);
    this._dir = vec3();
    this.aspect = 1;
    this.dpr = 1;
    // CSS size is cached from a ResizeObserver: reading clientWidth every frame
    // (and for every trail point) forces layout whenever the HUD has changed.
    this.cssWidth = canvas.clientWidth || 1;
    this.cssHeight = canvas.clientHeight || 1;
    if (typeof ResizeObserver !== 'undefined') {
      new ResizeObserver(() => this.measure()).observe(canvas);
    }
    window.addEventListener('resize', () => this.measure());
    // Internal resolution of the 3D scene relative to the display. Lowered
    // automatically on machines that cannot hold the frame rate.
    this.scale = 1;
    this.adaptive = true;

    this.roomProgram = link(gl, ROOM_VS, ROOM_FS);
    this.roomUniforms = uniforms(gl, this.roomProgram, [
      'uProjection', 'uView', 'uEye', 'uBase', 'uLine',
    ]);
    this.targetProgram = link(gl, TARGET_VS, TARGET_FS);
    this.targetUniforms = uniforms(gl, this.targetProgram, [
      'uProjection', 'uView', 'uEye', 'uCenter', 'uRadius', 'uColor', 'uGlow',
    ]);

    this.room = uploadMesh(gl, roomMesh(ARENA_MIN, ARENA_MAX));
    this.sphere = uploadMesh(gl, sphereMesh());

    gl.enable(gl.DEPTH_TEST);
    gl.depthFunc(gl.LEQUAL);
    // Everything here is closed and opaque, and the arena box is viewed from
    // the inside, so culling buys nothing and only risks inverted winding.
    gl.disable(gl.CULL_FACE);
    gl.clearColor(0.047, 0.045, 0.043, 1);
    gl.viewport(0, 0, canvas.width, canvas.height);
  }

  measure() {
    this.cssWidth = this.canvas.clientWidth || 1;
    this.cssHeight = this.canvas.clientHeight || 1;
  }

  resetScale(adaptive = true) {
    this.adaptive = adaptive;
    this.scale = 1;
  }

  /** Drop one quality step. Returns false once the floor is reached. */
  stepDown() {
    const steps = [1, 0.8, 0.65, 0.5];
    const next = steps[steps.indexOf(this.scale) + 1];
    if (!this.adaptive || next === undefined) return false;
    this.scale = next;
    return true;
  }

  resize() {
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const width = Math.max(1, Math.round(this.cssWidth * dpr * this.scale));
    const height = Math.max(1, Math.round(this.cssHeight * dpr * this.scale));
    if (this.canvas.width !== width || this.canvas.height !== height) {
      this.canvas.width = width;
      this.canvas.height = height;
      this.gl.viewport(0, 0, width, height);
    }
    this.dpr = dpr;
    this.aspect = this.cssWidth / this.cssHeight;
  }

  /** Vertical FOV derived from a horizontal FOV so sensitivity feel is aspect-stable. */
  verticalFov(horizontalFovDeg) {
    const h = (horizontalFovDeg * Math.PI) / 180;
    return 2 * Math.atan(Math.tan(h / 2) / this.aspect);
  }

  render(camera, targets, options = {}) {
    const gl = this.gl;
    this.resize();
    const fovy = this.verticalFov(options.horizontalFovDeg ?? DEFAULT_HFOV_DEG);
    perspective(this.projection, fovy, this.aspect, 0.05, 200);
    this.eye[0] = camera.eye[0];
    this.eye[1] = camera.eye[1];
    this.eye[2] = camera.eye[2];
    viewFromYawPitch(this.view, this.eye, camera.yaw, camera.pitch);

    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);

    gl.useProgram(this.roomProgram);
    gl.uniformMatrix4fv(this.roomUniforms.uProjection, false, this.projection);
    gl.uniformMatrix4fv(this.roomUniforms.uView, false, this.view);
    gl.uniform3fv(this.roomUniforms.uEye, this.eye);
    gl.uniform3f(this.roomUniforms.uBase, 0.086, 0.082, 0.078);
    gl.uniform3f(this.roomUniforms.uLine, 0.216, 0.208, 0.196);
    gl.bindVertexArray(this.room.vao);
    gl.drawElements(gl.TRIANGLES, this.room.count, gl.UNSIGNED_SHORT, 0);

    gl.useProgram(this.targetProgram);
    gl.uniformMatrix4fv(this.targetUniforms.uProjection, false, this.projection);
    gl.uniformMatrix4fv(this.targetUniforms.uView, false, this.view);
    gl.uniform3fv(this.targetUniforms.uEye, this.eye);
    gl.bindVertexArray(this.sphere.vao);
    for (const target of targets) {
      gl.uniform3fv(this.targetUniforms.uCenter, target.position);
      gl.uniform1f(this.targetUniforms.uRadius, target.radius);
      gl.uniform3fv(this.targetUniforms.uColor, target.color);
      gl.uniform1f(this.targetUniforms.uGlow, target.glow ?? 0);
      gl.drawElements(gl.TRIANGLES, this.sphere.count, gl.UNSIGNED_SHORT, 0);
    }
    gl.bindVertexArray(null);
  }

  /** Project a world point to CSS pixels in `out`; false when behind the eye. */
  projectToScreenInto(world, out) {
    const v = this.view;
    const p = this.projection;
    const x = world[0];
    const y = world[1];
    const z = world[2];
    const ex = v[0] * x + v[4] * y + v[8] * z + v[12];
    const ey = v[1] * x + v[5] * y + v[9] * z + v[13];
    const ez = v[2] * x + v[6] * y + v[10] * z + v[14];
    const cw = -ez;
    if (cw <= 0.001) return false;
    out[0] = ((p[0] * ex) / cw * 0.5 + 0.5) * this.cssWidth;
    out[1] = (0.5 - ((p[5] * ey) / cw) * 0.5) * this.cssHeight;
    return true;
  }

  /** Project an aim direction (yaw, pitch) to CSS pixels in `out`. */
  projectAngles(yaw, pitch, out) {
    const cp = Math.cos(pitch);
    const world = this._dir;
    world[0] = Math.sin(yaw) * cp * 26;
    world[1] = Math.sin(pitch) * 26;
    world[2] = -Math.cos(yaw) * cp * 26;
    return this.projectToScreenInto(world, out);
  }

  /** Project a world point to CSS pixel coordinates, or null when behind the eye. */
  projectToScreen(world) {
    const out = [0, 0];
    return this.projectToScreenInto(world, out) ? { x: out[0], y: out[1] } : null;
  }
}
