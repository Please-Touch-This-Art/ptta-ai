import { useEffect, useRef, useState } from "react";

/* Two scanning passes drawn from the relief's real depth rather than from a
 * painted-on effect. The depth map was taken from the Van Gogh model itself, so
 * the contours and the point cloud both follow the shape that gets printed.
 *
 *   contour: height lines climb the relief from the background to the nose,
 *            then keep flowing upward.
 *   cloud:   the portrait breaks into points, lifts off the canvas, turns, and
 *            settles flat again in register with the painting.
 *
 * The depth map holds 16 bits, high byte in red and low byte in green: eight
 * would make the contour lines visibly stepped.
 */
export type ReliefMode = "contour" | "cloud";

const QUAD_VS = `#version 300 es
in vec2 a;
out vec2 p;
void main() { p = a; gl_Position = vec4(a * 2.0 - 1.0, 0.0, 1.0); }`;

/* uCover maps the frame to the image the way object-fit: cover does. */
const CONTOUR_FS = `#version 300 es
precision highp float;
in vec2 p;
uniform sampler2D uDepth;
uniform vec2 uCover;
uniform float uTime, uAlpha;
out vec4 o;
float line(float v, float px) {
  float d = abs(fract(v - 0.5) - 0.5) / max(fwidth(v), 1e-4);
  return 1.0 - smoothstep(px - 0.5, px + 0.9, d);
}
void main() {
  vec2 uv = (p - 0.5) * uCover + 0.5;
  vec2 s = texture(uDepth, vec2(uv.x, 1.0 - uv.y)).rg;
  float h = (s.r * 65280.0 + s.g * 255.0) / 65535.0;
  float front = smoothstep(0.0, 1.0, uTime / 2.2) * 1.15;
  float shown = 1.0 - smoothstep(front - 0.03, front, h);
  float body = smoothstep(0.015, 0.06, h);
  float v = h * 18.0 - uTime * 0.55;
  float fine = line(v, 0.7);
  float bold = line(v / 3.0, 1.3);
  vec3 c = mix(vec3(0.84, 0.16, 0.08), vec3(1.0, 0.55, 0.12), smoothstep(0.05, 0.5, h));
  c = mix(c, vec3(1.0, 0.95, 0.62), smoothstep(0.5, 0.95, h));
  float glow = exp(-abs(h - front) * 26.0) * (1.0 - smoothstep(1.0, 1.15, front));
  float pulse = pow(0.5 + 0.5 * sin(h * 9.0 - uTime * 3.2), 4.0);
  float a = shown * body * (fine * (0.6 + 0.4 * pulse) + bold * 0.6 + 0.10 + 0.14 * pulse) + glow * body * 0.85;
  a = clamp(a, 0.0, 1.0) * uAlpha;
  o = vec4(c * a, a);
}`;

const CLOUD_VS = `#version 300 es
in vec2 a;
uniform sampler2D uDepth, uPaint;
uniform vec2 uCover;
uniform float uTime, uSize, uAspect;
out vec3 vColor;
out float vAlpha;
void main() {
  vec2 s = texture(uDepth, vec2(a.x, 1.0 - a.y)).rg;
  float h = (s.r * 65280.0 + s.g * 255.0) / 65535.0;
  float lum = dot(texture(uPaint, vec2(a.x, 1.0 - a.y)).rgb, vec3(0.3, 0.59, 0.11));
  /* Up over the first second, back down over the last. */
  float lift = smoothstep(0.2, 1.4, uTime) * (1.0 - smoothstep(4.6, 5.6, uTime));
  float yaw = 0.62 * sin((uTime - 0.2) * 1.43) * lift;
  float pitch = 0.16 * sin(uTime * 1.1) * lift;
  float wave = exp(-pow((a.y - (1.15 - fract(uTime / 1.9) * 1.3)) * 16.0, 2.0)) * lift;
  vec3 q = vec3((a - 0.5) / uCover * 2.0, (h - 0.35) * 0.5 * lift + wave * 0.07);
  q.x *= uAspect;
  q = vec3(q.x * cos(yaw) + q.z * sin(yaw), q.y, q.z * cos(yaw) - q.x * sin(yaw));
  q = vec3(q.x, q.y * cos(pitch) - q.z * sin(pitch), q.z * cos(pitch) + q.y * sin(pitch));
  float w = 1.0 - q.z * 0.28;
  gl_Position = vec4(q.x / uAspect, q.y, 0.0, w);
  gl_Position.xy *= 1.0 - 0.1 * lift;
  gl_PointSize = uSize * (0.75 + 0.5 * h + wave * 0.9) / w;
  vec3 c = mix(vec3(0.30, 0.16, 0.85), vec3(0.10, 0.72, 1.0), smoothstep(0.03, 0.55, h));
  c = mix(c, vec3(0.72, 1.0, 0.92), smoothstep(0.55, 1.0, h));
  vColor = mix(c * (0.35 + 1.15 * lum), vec3(1.0, 0.45, 0.85), wave * 0.75);
  vAlpha = 0.45 + 0.5 * smoothstep(0.0, 0.3, h) + wave * 0.5;
}`;

const CLOUD_FS = `#version 300 es
precision highp float;
in vec3 vColor;
in float vAlpha;
uniform float uAlpha;
out vec4 o;
void main() {
  float d = length(gl_PointCoord - 0.5);
  float a = min(vAlpha, 1.0) * (1.0 - smoothstep(0.32, 0.5, d)) * uAlpha;
  o = vec4(vColor * a, a);
}`;

const COLS = 150;
const ROWS = 182;
const FADE_SECONDS = 0.6;

function program(gl: WebGL2RenderingContext, vs: string, fs: string) {
  const prog = gl.createProgram()!;
  for (const [type, source] of [
    [gl.VERTEX_SHADER, vs],
    [gl.FRAGMENT_SHADER, fs],
  ] as const) {
    const shader = gl.createShader(type)!;
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    gl.attachShader(prog, shader);
  }
  gl.bindAttribLocation(prog, 0, "a");
  gl.linkProgram(prog);
  if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) throw new Error("ReliefScan shader failed");
  return { prog, at: (name: string) => gl.getUniformLocation(prog, name) };
}

async function texture(gl: WebGL2RenderingContext, unit: number, src: string) {
  const img = new Image();
  img.src = src;
  await img.decode();
  gl.activeTexture(gl.TEXTURE0 + unit);
  gl.bindTexture(gl.TEXTURE_2D, gl.createTexture());
  gl.pixelStorei(gl.UNPACK_COLORSPACE_CONVERSION_WEBGL, gl.NONE);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, img);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  return img.naturalWidth / img.naturalHeight;
}

export function ReliefScan({
  mode,
  running,
  depthSrc,
  paintingSrc,
  onReady,
  onFail,
}: {
  mode: ReliefMode | null;
  /* False while the stage is off screen, so nothing is drawn for nobody. */
  running: boolean;
  depthSrc: string;
  paintingSrc: string;
  onReady: () => void;
  onFail: () => void;
}) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const modeRef = useRef(mode);
  modeRef.current = mode;
  const runningRef = useRef(running);
  runningRef.current = running;
  /* Set up once, the first time the stage is seen, and kept from then on. */
  const [started, setStarted] = useState(false);
  useEffect(() => {
    if (running) setStarted(true);
  }, [running]);
  const callbacks = useRef({ onReady, onFail });
  callbacks.current = { onReady, onFail };

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || !started) return;
    let raf = 0;
    let stopped = false;
    const fail = () => {
      stopped = true;
      cancelAnimationFrame(raf);
      callbacks.current.onFail();
    };
    canvas.addEventListener("webglcontextlost", fail);

    const start = async () => {
      const gl = canvas.getContext("webgl2", { antialias: false, premultipliedAlpha: true });
      if (!gl) throw new Error("WebGL2 unavailable");
      const contour = program(gl, QUAD_VS, CONTOUR_FS);
      const cloud = program(gl, CLOUD_VS, CLOUD_FS);
      await texture(gl, 0, depthSrc);
      if (stopped) return;
      const imageAspect = await texture(gl, 1, paintingSrc);
      if (stopped) return;

      const quad = gl.createBuffer();
      gl.bindBuffer(gl.ARRAY_BUFFER, quad);
      gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([0, 0, 1, 0, 0, 1, 1, 1]), gl.STATIC_DRAW);
      const grid = new Float32Array(COLS * ROWS * 2);
      for (let i = 0; i < COLS * ROWS; i++) {
        grid[i * 2] = ((i % COLS) + 0.5) / COLS;
        grid[i * 2 + 1] = (Math.floor(i / COLS) + 0.5) / ROWS;
      }
      const points = gl.createBuffer();
      gl.bindBuffer(gl.ARRAY_BUFFER, points);
      gl.bufferData(gl.ARRAY_BUFFER, grid, gl.STATIC_DRAW);
      gl.enableVertexAttribArray(0);
      gl.enable(gl.BLEND);

      /* Each pass keeps its own clock and opacity, so one can fade out while
         the next fades in. */
      const passes = {
        contour: { time: 0, alpha: 0 },
        cloud: { time: 0, alpha: 0 },
      };
      let last = performance.now();

      const frame = (now: number) => {
        if (stopped) return;
        raf = requestAnimationFrame(frame);
        const dt = Math.min((now - last) / 1000, 0.1);
        last = now;
        if (!runningRef.current) return;
        for (const key of ["contour", "cloud"] as const) {
          const pass = passes[key];
          const on = modeRef.current === key;
          if (on && pass.alpha === 0) pass.time = 0;
          pass.alpha = Math.min(1, Math.max(0, pass.alpha + (on ? dt : -dt) / FADE_SECONDS));
          pass.time += dt;
        }

        const dpr = Math.min(window.devicePixelRatio || 1, 2);
        const w = Math.round(canvas.clientWidth * dpr);
        const h = Math.round(canvas.clientHeight * dpr);
        if (!w || !h) return;
        if (canvas.width !== w || canvas.height !== h) {
          canvas.width = w;
          canvas.height = h;
        }
        const aspect = w / h;
        const coverX = Math.min(1, aspect / imageAspect);
        const coverY = Math.min(1, imageAspect / aspect);
        gl.viewport(0, 0, w, h);
        gl.clearColor(0, 0, 0, 0);
        gl.clear(gl.COLOR_BUFFER_BIT);

        if (passes.contour.alpha > 0) {
          gl.useProgram(contour.prog);
          gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
          gl.bindBuffer(gl.ARRAY_BUFFER, quad);
          gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
          gl.uniform1i(contour.at("uDepth"), 0);
          gl.uniform2f(contour.at("uCover"), coverX, coverY);
          gl.uniform1f(contour.at("uTime"), passes.contour.time);
          gl.uniform1f(contour.at("uAlpha"), passes.contour.alpha);
          gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
        }
        if (passes.cloud.alpha > 0) {
          gl.useProgram(cloud.prog);
          gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
          gl.bindBuffer(gl.ARRAY_BUFFER, points);
          gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
          gl.uniform1i(cloud.at("uDepth"), 0);
          gl.uniform1i(cloud.at("uPaint"), 1);
          gl.uniform2f(cloud.at("uCover"), coverX, coverY);
          gl.uniform1f(cloud.at("uAspect"), aspect);
          gl.uniform1f(cloud.at("uSize"), (w / coverX / COLS) * 0.92);
          gl.uniform1f(cloud.at("uTime"), passes.cloud.time);
          gl.uniform1f(cloud.at("uAlpha"), passes.cloud.alpha);
          gl.drawArrays(gl.POINTS, 0, COLS * ROWS);
        }
      };
      callbacks.current.onReady();
      raf = requestAnimationFrame(frame);
    };

    start().catch(() => {
      if (!stopped) fail();
    });
    return () => {
      stopped = true;
      cancelAnimationFrame(raf);
      canvas.removeEventListener("webglcontextlost", fail);
    };
  }, [started, depthSrc, paintingSrc]);

  return (
    <canvas
      ref={canvasRef}
      aria-hidden="true"
      className="absolute inset-0 w-full h-full pointer-events-none"
    />
  );
}
