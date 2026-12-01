// The outlines people are drawn with on the map: pebbles, not discs. Each is a circle pulled a
// little out of true, the way a dot of paint dries, so that no two neighbours look stamped from
// the same die.

/** Points along one outline. The curve passes between them, so this many is already smooth. */
const CORNERS = 10;

/** How many different outlines there are. A person always gets the same one. */
const OUTLINES = 16;

interface Outline {
  /** Points on the outline of a shape of radius 1 around the origin. */
  xs: Float32Array;
  ys: Float32Array;
}

/** A small deterministic generator, so the outlines are the same on every device and in every poster. */
function random(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function outline(seed: number): Outline {
  const next = random(seed);
  const turn = Math.PI * 2;
  // Three slow waves around the rim: one makes it longer than wide, the others take the symmetry
  // out of that. Kept small enough that the shape still reads as a dot at any size.
  const waves = [
    { lobes: 2, height: 0.05 + 0.07 * next(), phase: turn * next() },
    { lobes: 3, height: 0.03 + 0.05 * next(), phase: turn * next() },
    { lobes: 4, height: 0.03 * next(), phase: turn * next() },
  ];
  const xs = new Float32Array(CORNERS);
  const ys = new Float32Array(CORNERS);
  for (let k = 0; k < CORNERS; k++) {
    const angle = (turn * (k + 0.3 * (next() - 0.5))) / CORNERS;
    const reach = waves.reduce((sum, wave) => sum + wave.height * Math.cos(wave.lobes * angle + wave.phase), 1);
    xs[k] = Math.cos(angle) * reach;
    ys[k] = Math.sin(angle) * reach;
  }
  return { xs, ys };
}

const ALL: Outline[] = Array.from({ length: OUTLINES }, (_, i) => outline(i * 7919 + 17));

/** Which outline something called `id` is drawn with. The same id always gives the same one. */
export function shapeOf(id: string): number {
  let hash = 2166136261;
  for (let i = 0; i < id.length; i++) hash = Math.imul(hash ^ id.charCodeAt(i), 16777619);
  return (hash >>> 0) % OUTLINES;
}

/**
 * Adds outline `shape`, `radius` across at its middle and centred on (x, y), to the current path.
 * The caller begins the path and fills or strokes it.
 */
export function traceShape(ctx: CanvasRenderingContext2D, shape: number, x: number, y: number, radius: number): void {
  const { xs, ys } = ALL[shape % OUTLINES];
  // A closed curve through the midpoints between corners, each corner pulling it outwards.
  let fromX = x + xs[CORNERS - 1] * radius;
  let fromY = y + ys[CORNERS - 1] * radius;
  let toX = x + xs[0] * radius;
  let toY = y + ys[0] * radius;
  ctx.moveTo((fromX + toX) / 2, (fromY + toY) / 2);
  for (let k = 0; k < CORNERS; k++) {
    fromX = toX;
    fromY = toY;
    const next = (k + 1) % CORNERS;
    toX = x + xs[next] * radius;
    toY = y + ys[next] * radius;
    ctx.quadraticCurveTo(fromX, fromY, (fromX + toX) / 2, (fromY + toY) / 2);
  }
  ctx.closePath();
}
