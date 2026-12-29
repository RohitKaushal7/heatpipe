import { heat } from "../../../src/status/colors.ts";
import type { Scene } from "./scene.ts";
import { CELL, type Warmth } from "./warmth.ts";

// The picture: each spot's warmth in the colours of the heat scale. What a thing is made of decides how much of its warmth a thermal
// camera sees, and that alone draws the keys, the pipes and the cores.

export type Painter = { fit(s: Scene, w: Warmth): void; paint(w: Warmth): void };

/** In red: how much of its warmth shows. In green: the print on the keys, which shows less. */
function materials(s: Scene, dpr: number): HTMLCanvasElement {
  const canvas = document.createElement("canvas");
  canvas.width = Math.round(s.w * dpr);
  canvas.height = Math.round(s.h * dpr);
  const c = canvas.getContext("2d", { willReadFrequently: true })!;
  c.scale(dpr, dpr);
  c.fillStyle = "#000";
  c.fillRect(0, 0, s.w, s.h);
  const box = (b: { x: number; y: number; w: number; h: number }, radius: number) => {
    c.beginPath();
    c.roundRect(b.x, b.y, b.w, b.h, radius);
    c.fill();
  };
  c.fillStyle = "rgb(70 0 0)";
  box(s.deck, s.pitch * 0.3);
  c.strokeStyle = "rgb(225 0 0)";
  c.lineWidth = s.pipeWidth;
  c.lineCap = "round";
  for (const pipe of s.pipes) {
    c.beginPath();
    for (const [x, y] of pipe) c.lineTo(x, y);
    c.stroke();
  }
  c.fillStyle = "rgb(255 0 0)";
  for (const key of s.keys) box(key, s.pitch * 0.13);
  for (const core of s.cores) box(core, s.core * 0.17);
  box(s.manifold, s.core * 0.12);
  c.fillStyle = "rgb(255 255 0)";
  c.textBaseline = "middle";
  for (const k of s.keys) {
    const isOne = k.label.length === 1;
    c.font = `500 ${s.pitch * (isOne ? 0.3 : 0.2)}px "Host Grotesk Variable", sans-serif`;
    c.textAlign = isOne ? "center" : "left";
    c.fillText(k.label, isOne ? k.x + k.w / 2 : k.x + s.pitch * 0.14, k.y + k.h * (isOne ? 0.52 : 0.7));
  }
  return canvas;
}
/** How bright a spot is, by its warmth, what it is made of and the print on it. The shader has the same three lines. */
const seen = (warmth: number, material: number, print: number) => {
  const x = warmth * (0.5 + 0.5 * material) + material * 0.062;
  return x * (1 - 0.3 * print) + 0.045 * print;
};

const STOPS = [0, 0.12, 0.28, 0.45, 0.6, 0.75, 0.88, 1];
const glsl = (n: number) => n.toFixed(4);
const color = (v: number) =>
  `vec3(${[1, 3, 5].map((i) => glsl(Number.parseInt(heat(v).slice(i, i + 2), 16) / 255)).join(",")})`;
const scale = STOPS.slice(1)
  .map((at, i) => `c = mix(c, ${color(at)}, clamp((x - ${glsl(STOPS[i]!)}) / ${glsl(at - STOPS[i]!)}, 0., 1.));`)
  .join("\n  ");
const VERTEX = `#version 300 es
in vec2 corner; out vec2 at;
void main() { at = vec2(corner.x * .5 + .5, .5 - corner.y * .5); gl_Position = vec4(corner, 0, 1); }`;
const FRAGMENT = `#version 300 es
precision highp float;
in vec2 at; out vec4 color;
uniform sampler2D warmth, material;
uniform vec2 cells, size;
// Smooth between the cells of the grid, or its squares would show.
float smoothly(vec2 p) {
  p = p * cells - .5;
  vec2 f = fract(p), i = p - f;
  vec2 a = (1. - f) * (1. - f) * (1. - f) / 6., b = (4. - 6. * f * f + 3. * f * f * f) / 6., d = f * f * f / 6., c = 1. - a - b - d;
  vec2 g0 = a + b, g1 = c + d, h0 = (i - .5 + b / g0) / cells, h1 = (i + 1.5 + d / g1) / cells;
  return g0.y * (g0.x * texture(warmth, h0).r + g1.x * texture(warmth, vec2(h1.x, h0.y)).r)
       + g1.y * (g0.x * texture(warmth, vec2(h0.x, h1.y)).r + g1.x * texture(warmth, h1).r);
}
float noise(vec2 p) { return fract(sin(dot(p, vec2(12.9898, 78.233))) * 43758.5453); }
void main() {
  vec2 m = texture(material, at).rg;
  float x = smoothly((at * size + ${CELL / 2}.) / (cells * ${CELL}.)) * (.5 + .5 * m.r) + m.r * .062;
  x = x * (1. - .3 * m.g) + .045 * m.g;
  x += (noise(gl_FragCoord.xy) - .5) * .007 * step(.004, x); // (against bands in the dark colours)
  vec3 c = vec3(0);
  ${scale}
  color = vec4(c, 1);
}`;

function withGpu(gl: WebGL2RenderingContext, canvas: HTMLCanvasElement): Painter {
  const program = gl.createProgram();
  for (const [kind, text] of [
    [gl.VERTEX_SHADER, VERTEX],
    [gl.FRAGMENT_SHADER, FRAGMENT],
  ] as const) {
    const shader = gl.createShader(kind)!;
    gl.shaderSource(shader, text);
    gl.compileShader(shader);
    gl.attachShader(program, shader);
  }
  gl.linkProgram(program);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw new Error("the shader doesn't link");
  gl.useProgram(program);
  gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
  const corner = gl.getAttribLocation(program, "corner");
  gl.enableVertexAttribArray(corner);
  gl.vertexAttribPointer(corner, 2, gl.FLOAT, false, 0, 0);
  const at = (name: string) => gl.getUniformLocation(program, name);
  for (const [unit, name] of ["warmth", "material"].entries()) {
    gl.activeTexture(gl.TEXTURE0 + unit);
    gl.bindTexture(gl.TEXTURE_2D, gl.createTexture());
    for (const what of [gl.TEXTURE_MIN_FILTER, gl.TEXTURE_MAG_FILTER]) gl.texParameteri(gl.TEXTURE_2D, what, gl.LINEAR);
    for (const what of [gl.TEXTURE_WRAP_S, gl.TEXTURE_WRAP_T]) gl.texParameteri(gl.TEXTURE_2D, what, gl.CLAMP_TO_EDGE);
    gl.uniform1i(at(name), unit);
  }
  return {
    fit(s, w) {
      const made = materials(s, Math.min(devicePixelRatio || 1, 1.75));
      canvas.width = made.width;
      canvas.height = made.height;
      gl.viewport(0, 0, made.width, made.height);
      gl.activeTexture(gl.TEXTURE1);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, made);
      gl.uniform2f(at("cells"), w.nx, w.ny);
      gl.uniform2f(at("size"), s.w, s.h);
    },
    paint(w) {
      gl.activeTexture(gl.TEXTURE0);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.R16F, w.nx, w.ny, 0, gl.RED, gl.FLOAT, w.now);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
    },
  };
}

/** The same at half the size, dot by dot, where there is no WebGL. */
function byHand(canvas: HTMLCanvasElement): Painter {
  const c = canvas.getContext("2d")!;
  const colors = new Uint32Array(1025);
  for (let i = 0; i < colors.length; i++) {
    const [r, g, b] = [1, 3, 5].map((k) => Number.parseInt(heat(i / 1024).slice(k, k + 2), 16)) as [
      number,
      number,
      number,
    ];
    colors[i] = (255 << 24) | (b << 16) | (g << 8) | r;
  }
  let image: ImageData;
  let dots: Uint32Array;
  let made: Uint8ClampedArray;
  return {
    fit(s) {
      const from = materials(s, 0.5);
      canvas.width = from.width;
      canvas.height = from.height;
      made = from.getContext("2d")!.getImageData(0, 0, from.width, from.height).data;
      image = c.createImageData(from.width, from.height);
      dots = new Uint32Array(image.data.buffer);
    },
    paint({ nx, ny, now }) {
      for (let y = 0, dot = 0; y < image.height; y++) {
        const v = (y * 2) / CELL;
        const j = Math.min(ny - 2, Math.floor(v));
        for (let x = 0; x < image.width; x++, dot++) {
          const u = (x * 2) / CELL;
          const i = Math.min(nx - 2, Math.floor(u));
          const q = j * nx + i;
          const above = now[q]! + (now[q + 1]! - now[q]!) * (u - i);
          const below = now[q + nx]! + (now[q + nx + 1]! - now[q + nx]!) * (u - i);
          const lit = seen(above + (below - above) * (v - j), made[dot * 4]! / 255, made[dot * 4 + 1]! / 255);
          dots[dot] = colors[Math.min(1024, Math.max(0, Math.round(lit * 1024)))]!;
        }
      }
      c.putImageData(image, 0, 0);
    },
  };
}

export function painterFor(canvas: HTMLCanvasElement): Painter {
  const gl = canvas.getContext("webgl2", { alpha: false, antialias: false, powerPreference: "low-power" });
  return gl ? withGpu(gl, canvas) : byHand(canvas);
}
