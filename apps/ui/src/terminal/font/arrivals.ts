// Says when a file of a web font has arrived.

/** The part of `document.fonts` that is used here. */
export interface Faces extends Iterable<Pick<FontFace, "status">> {
  addEventListener(type: "loading", listener: () => void): void;
}

/** How often to look while files are on their way, and for how long after the last sign of one. */
const LOOK_MS = 50;
const WAIT_MS = 5000;

/**
 * What is listened to. WebKit lets go of `document.fonts`, and of every
 * listener on it, as soon as no script holds it.
 */
const held = new Set<Faces>();

/**
 * Call `arrived` each time files of fonts that the page needs are there.
 *
 * WebKit says over and over that loading has begun, at a moment when the face
 * does not say so yet, and never that it is done (`loadingdone`). Its `ready`
 * promise is settled before the file is there as often as after it. What can
 * be relied on is the state of the faces, so that is looked at, for a while
 * after each beginning.
 */
export function onFacesArrived(faces: Faces, arrived: () => void): void {
  const there = () => [...faces].filter(({ status }) => status === "loaded").length;
  let known = there();
  let looking: ReturnType<typeof setInterval> | undefined;
  let until = 0;
  held.add(faces);
  faces.addEventListener("loading", () => {
    until = Date.now() + WAIT_MS;
    looking ??= setInterval(() => {
      const now = there();
      const more = now > known;
      known = now;
      if (Date.now() >= until) {
        clearInterval(looking);
        looking = undefined;
      }
      if (more) arrived();
    }, LOOK_MS);
  });
}
