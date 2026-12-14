import {
  Group,
  Matrix4,
  PackedSplats,
  PerspectiveCamera,
  Scene,
  SparkRenderer,
  SplatMesh,
  Vector3,
  WebGLRenderer
} from "./vendor.js";

async function loadModel(url, signal) {
  const response = await fetch(url, { signal });
  if (!response.ok) throw new Error("Scene download failed");
  const data = await response.arrayBuffer();
  const view = new DataView(data);
  if (view.byteLength < 9 || view.getUint32(0) !== 0x44473344) {
    throw new Error("Invalid scene header");
  }
  const headerEnd = 8 + view.getUint32(4, true);
  if (headerEnd >= data.byteLength) throw new Error("Truncated scene");
  const meta = JSON.parse(new TextDecoder().decode(new Uint8Array(data, 8, headerEnd - 8)));
  if (!Number.isSafeInteger(meta.count) || meta.count <= 0) throw new Error("Invalid scene count");
  const stream = new Blob([new Uint8Array(data, headerEnd)]).stream();
  const planes = new Uint8Array(await new Response(
    stream.pipeThrough(new DecompressionStream("deflate"))
  ).arrayBuffer());
  if (planes.length !== meta.count * 16) throw new Error("Invalid scene payload");

  const packed = new PackedSplats();
  const words = packed.ensureSplats(meta.count);
  const values = new Uint8Array(words.buffer, words.byteOffset, words.byteLength);
  for (let row = 0; row < meta.count; row++) {
    for (let column = 0; column < 16; column++) {
      values[row * 16 + column] = planes[column * meta.count + row];
    }
  }
  packed.numSplats = meta.count;
  packed.needsUpdate = true;
  return { meta, packed };
}

const directionKey = new Map([
  ["w", "forward"], ["arrowup", "forward"],
  ["s", "back"], ["arrowdown", "back"],
  ["a", "left"], ["arrowleft", "left"],
  ["d", "right"], ["arrowright", "right"],
  ["q", "down"], ["e", "up"]
]);

export async function openViewer(canvas, modelUrl, signal, onError, onMarks) {
  if (!window.WebGL2RenderingContext || !window.DecompressionStream) {
    throw new Error("This browser cannot open the model");
  }
  const { meta, packed } = await loadModel(modelUrl, signal);
  if (signal.aborted) {
    packed.dispose();
    throw new DOMException("Loading cancelled", "AbortError");
  }

  let renderer, spark, mesh, resize, visibility;
  let disposed = false;
  let visible = true;
  let raf = 0;
  let previousTime = 0;
  const events = new AbortController();
  const keys = new Map();
  const touches = new Map();

  function dispose() {
    if (disposed) return;
    disposed = true;
    cancelAnimationFrame(raf);
    events.abort();
    resize?.disconnect();
    visibility?.disconnect();
    signal.removeEventListener("abort", dispose);
    spark?.dispose();
    if (mesh) mesh.dispose();
    else packed.dispose();
    renderer?.dispose();
    // Release the context when changing a scene instead of relying on GC.
    renderer?.forceContextLoss();
  }

  signal.addEventListener("abort", dispose, { once: true });

  try {
    renderer = new WebGLRenderer({ canvas, alpha: false, antialias: false });
    renderer.setClearColor(0x10130f, 1);
    const scene = new Scene();
    const camera = new PerspectiveCamera(meta.camera.fov, 1, .035, 120);
    const forward = new Vector3();
    const right = new Vector3();
    const velocity = new Vector3();
    const roomUp = new Vector3(0, 1, 0);
    const minimum = new Vector3(...meta.bounds.map(bound => bound[0]));
    const maximum = new Vector3(...meta.bounds.map(bound => bound[1]));
    // A scene may have marks: places in the room that the page hangs a note on. Each
    // comes with how far one sees from it in every direction (a table by height and
    // bearing, in steps of a few centimetres), which says what it can be seen from.
    const marks = (Array.isArray(meta.marks) ? meta.marks : []).map(mark => ({
      at: new Vector3(...mark.at),
      reach: mark.reach ?? 9,
      rows: mark.sight?.rows ?? 0,
      step: mark.sight?.step ?? 0,
      far: mark.sight ? Uint8Array.from(atob(mark.sight.far), letter => letter.charCodeAt(0)) : null
    }));
    const seen = new Vector3();

    function inSight(mark) {
      seen.copy(camera.position).sub(mark.at);
      const away = seen.length();
      if (away > mark.reach) return false;
      if (!mark.far || away < .5) return true;
      const row = Math.min(mark.rows - 1, Math.floor((.5 - Math.asin(seen.y / away) / Math.PI) * mark.rows));
      const column = Math.floor((Math.atan2(seen.x, seen.z) / (2 * Math.PI) + .5) * 2 * mark.rows) % (2 * mark.rows);
      const far = mark.far[row * 2 * mark.rows + column];
      return far === 255 || away < far * mark.step + .4;
    }

    // Where each mark is in the picture just drawn, and whether it is to be seen in it.
    function tellMarks() {
      if (!onMarks || !marks.length) return;
      onMarks(marks.map(mark => {
        const clear = inSight(mark);
        seen.copy(mark.at).applyMatrix4(camera.matrixWorldInverse);
        const ahead = -seen.z;
        seen.applyMatrix4(camera.projectionMatrix);
        return {
          x: (seen.x + 1) / 2,
          y: (1 - seen.y) / 2,
          shown: clear && ahead > .3 && Math.abs(seen.x) < 1 && Math.abs(seen.y) < 1
        };
      }));
    }

    function requestFrame() {
      if (!disposed && visible && !raf) raf = requestAnimationFrame(render);
    }

    function walk(directions, distance) {
      camera.getWorldDirection(forward);
      forward.y = 0;
      forward.normalize();
      right.crossVectors(forward, roomUp);
      velocity.set(0, 0, 0);
      for (const direction of directions) {
        if (direction === "forward") velocity.add(forward);
        if (direction === "back") velocity.sub(forward);
        if (direction === "right") velocity.add(right);
        if (direction === "left") velocity.sub(right);
        if (direction === "up") velocity.add(roomUp);
        if (direction === "down") velocity.sub(roomUp);
      }
      camera.position.addScaledVector(velocity.normalize(), distance).clamp(minimum, maximum);
    }

    function render(time) {
      raf = 0;
      const elapsed = previousTime ? Math.min((time - previousTime) / 1000, .045) : 1 / 60;
      previousTime = time;
      try {
        if (keys.size) walk(new Set(keys.values()), elapsed * 2);
        renderer.render(scene, camera);
        tellMarks();
        if (keys.size) requestFrame();
      } catch (error) {
        dispose();
        onError(error);
      }
    }

    function resizeView() {
      const { width, height } = canvas.getBoundingClientRect();
      if (disposed || width < 2 || height < 2) return;
      // Bound GPU cost on high-DPI phones and wide desktop displays.
      const ratio = Math.min(devicePixelRatio || 1, 1.5, Math.sqrt(1100000 / (width * height)));
      renderer.setPixelRatio(ratio);
      renderer.setSize(width, height, false);
      camera.aspect = width / height;
      camera.updateProjectionMatrix();
      requestFrame();
    }

    function reset() {
      camera.position.fromArray(meta.camera.position);
      camera.rotation.order = "YXZ";
      camera.quaternion.fromArray(meta.camera.rotation);
      camera.rotation.z = 0;
      camera.fov = meta.camera.fov;
      camera.updateProjectionMatrix();
      requestFrame();
    }

    function zoom(factor) {
      camera.fov = Math.max(22, Math.min(82, camera.fov * factor));
      camera.updateProjectionMatrix();
      requestFrame();
    }

    function drag(x, y) {
      const scale = .0035 * (camera.fov / meta.camera.fov);
      camera.rotation.y -= x * scale;
      camera.rotation.x = Math.max(-1.48, Math.min(1.48, camera.rotation.x - y * scale));
      requestFrame();
    }

    spark = new SparkRenderer({
      renderer, autoUpdate: false, enableLod: false, maxPixelRadius: 2048,
      onDirty: requestFrame
    });
    scene.add(spark);
    const fit = new Group();
    const toRoom = new Matrix4().set(...meta.matrix)
      .premultiply(new Matrix4().makeScale(1, -1, -1));
    toRoom.decompose(fit.position, fit.quaternion, fit.scale);
    mesh = new SplatMesh({ packedSplats: packed, raycastable: false, editable: false });
    fit.add(mesh);
    scene.add(fit);

    // Wait for the first sorted model before exchanging the loading poster for it.
    resizeView();
    reset();
    await mesh.initialized;
    if (disposed) throw new DOMException("Loading cancelled", "AbortError");
    scene.updateMatrixWorld(true);
    await spark.update({ scene, camera });
    if (disposed) throw new DOMException("Loading cancelled", "AbortError");
    renderer.render(scene, camera);
    tellMarks();
    spark.autoUpdate = true;

    resize = new ResizeObserver(resizeView);
    resize.observe(canvas);
    visibility = new IntersectionObserver(([entry]) => {
      visible = entry.isIntersecting;
      if (visible) requestFrame();
      else keys.clear();
    });
    visibility.observe(canvas);

    const listener = { signal: events.signal };
    canvas.addEventListener("keydown", (event) => {
      if (event.ctrlKey || event.metaKey || event.altKey) return;
      const key = event.key.toLowerCase();
      const direction = directionKey.get(key);
      if (direction) {
        keys.set(key, direction);
        requestFrame();
      } else if (key === "+" || key === "=" || key === "-") {
        zoom(key === "-" ? 1.15 : 1 / 1.15);
      } else return;
      event.preventDefault();
    }, listener);
    canvas.addEventListener("keyup", (event) => keys.delete(event.key.toLowerCase()), listener);
    canvas.addEventListener("blur", () => keys.clear(), listener);
    canvas.addEventListener("wheel", (event) => {
      if (document.activeElement !== canvas || event.ctrlKey || event.metaKey) return;
      event.preventDefault();
      const delta = event.deltaMode === 1 ? event.deltaY * 16 : event.deltaY;
      zoom(Math.exp(Math.max(-180, Math.min(180, delta)) * .002));
    }, { ...listener, passive: false });
    canvas.addEventListener("pointerdown", (event) => {
      if (event.button !== 0) return;
      canvas.focus({ preventScroll: true });
      canvas.setPointerCapture(event.pointerId);
      touches.set(event.pointerId, [event.clientX, event.clientY]);
    }, listener);
    canvas.addEventListener("pointermove", (event) => {
      const point = touches.get(event.pointerId);
      if (!point) return;
      const next = [event.clientX, event.clientY];
      if (touches.size === 2) {
        const other = [...touches.entries()].find(([id]) => id !== event.pointerId)[1];
        const previous = Math.hypot(point[0] - other[0], point[1] - other[1]);
        const distance = Math.hypot(next[0] - other[0], next[1] - other[1]);
        if (previous > 6 && distance > 6) zoom(previous / distance);
      } else if (touches.size === 1) drag(next[0] - point[0], next[1] - point[1]);
      touches.set(event.pointerId, next);
    }, listener);
    const release = (event) => touches.delete(event.pointerId);
    for (const type of ["pointerup", "pointercancel", "lostpointercapture"]) {
      canvas.addEventListener(type, release, listener);
    }
    canvas.addEventListener("webglcontextlost", (event) => {
      event.preventDefault();
      dispose();
      onError(new Error("WebGL context lost"));
    }, listener);

    return {
      move(direction) { walk([direction], direction === "up" || direction === "down" ? .28 : .45); requestFrame(); },
      zoom,
      reset,
      dispose,
      marks: marks.length
    };
  } catch (error) {
    dispose();
    throw error;
  }
}
