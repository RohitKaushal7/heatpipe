import type { Holds } from "../shared/protocol.ts";
import { times } from "../shared/times.ts";
import type { Size } from "./cloud.ts";
import type { ImageEntry } from "./db.ts";
import type { Tools } from "./make.ts";
import { removeImage } from "./remove.ts";

export const imageName = (tag: string, now: number) =>
  `${tag}-${new Date(now).toISOString().slice(0, 19).replaceAll(/[-:]/g, "").replace("T", "-")}`;

const newestFirst = (images: ImageEntry[]) =>
  images.filter((i) => i.state === "ready").sort((a, b) => b.madeAt - a.madeAt);

/** Whether a machine has anything that the newest image lacks, of those that fit on a disk of this size. */
export function isWorthSaving(holds: Holds, images: ImageEntry[], disk = Number.POSITIVE_INFINITY): boolean {
  const [newest] = newestFirst(images).filter((i) => !i.bad && i.minDisk <= disk);
  const lacks = (kind: keyof Holds) =>
    Object.entries(holds[kind]).some(([key, what]) => newest?.holds[kind][key] !== what);
  return lacks("bases") || lacks("setup");
}

/** The image a new machine starts from, by its id, or null for the cloud's plain system. */
export async function pickImage(
  d: Tools,
  account: string,
  o: { size: Size; region: string },
): Promise<{ id: string | null; tooLarge: boolean }> {
  const ours = newestFirst(d.db.images(account));
  if (ours.length === 0) return { id: null, tooLarge: false };
  const there = await d.cloud.images();
  let tooLarge = false;
  for (const i of ours) {
    const image = there.find((t) => t.id === i.id);
    if (!image || image.name !== i.name)
      d.db.dropImage(i.name); // (deleted or renamed in the cloud's own pages)
    else if (i.bad || !image.ready || !image.regions.includes(o.region)) continue;
    else if (image.minDisk > o.size.disk) tooLarge = true;
    else return { id: image.id, tooLarge: false };
  }
  return { id: null, tooLarge };
}

/** Notes which images are complete by now, gives up those that don't come, and deletes old ones. */
export async function tendImages(d: Tools, account: string): Promise<void> {
  const saving = d.db.images(account).filter((i) => i.state === "saving");
  if (saving.length > 0) {
    const there = await d.cloud.images();
    for (const i of saving) {
      const image = there.find((t) => t.name === i.name);
      if (image?.ready)
        d.db.changeImage(i.name, { state: "ready", id: image.id, bytes: image.bytes, minDisk: image.minDisk });
      else if (d.clock.now() - i.madeAt >= times().maybe) await removeImage(i.name, d);
    }
  }
  for (const old of newestFirst(d.db.images(account)).slice(d.cloud.keeps)) await removeImage(old.name, d);
}
