/** What people call the clouds there are. */
export const TITLES = { digitalocean: "DigitalOcean", oracle: "Oracle Cloud" };
export type CloudName = keyof typeof TITLES;

/** What heatpipe needs of a cloud. One adapter per provider. */
export type Cloud = {
  /** What people call it. */
  readonly title: string;
  /** Whether it notices when a machine switches itself off. If not, one goes on as before, and costs the same, until it is stopped
   * from outside. */
  readonly seesOff: boolean;
  /** How many saved machines are worth what it costs to keep them: the newest, and perhaps one to fall back on. */
  readonly keeps: number;
  /** The disks that nothing uses at this moment: the saved ones, and those whose machine went without them. None where a disk always goes
   * with its machine. `name` is the saved machine's, or the machine's. */
  idleDisks(): Promise<IdleDisk[]>;
  /** Only src/laptop/remove.ts may call this. */
  removeDisk(id: string): Promise<void>;
  /** Resolves once the account can have one more machine of this size. Where only a few fit, one that is on its way out holds its place
   * until it is gone: then `late` is called, and it takes a minute or more. To be asked before a machine is in the record, which
   * gives one up that takes long to appear. */
  room(size: string, tag: string, late: () => void): Promise<void>;
  /** A server of its own in that region, to tell by how far that is. */
  near(region: string): string;
  /** Where a person sees a machine. */
  page(id: string): string;
  /** Its plain Ubuntu 24.04, which machine/setup.sh is written for. */
  plain(): Promise<string>;
  /** `id` tells one team from another, whatever they are called. Null where there are no teams. */
  account(): Promise<{ id: string; team: string | null; machines: number }>;
  /** The permissions the token lacks of those heatpipe needs, deletion first. Asking changes nothing in the cloud. */
  missing(): Promise<string[]>;
  sizes(): Promise<Size[]>;
  regions(): Promise<{ slug: string; name: string }[]>;
  /** Makes a tag, unless it is there. */
  addTag(name: string): Promise<void>;
  hasTag(name: string): Promise<boolean>;
  /** Registers a public SSH key, or finds it if it is there already. */
  addKey(name: string, publicKey: string): Promise<string>;
  create(o: NewMachine): Promise<string>;
  get(id: string): Promise<CloudMachine | null>;
  list(tag: string): Promise<CloudMachine[]>;
  /** Only src/laptop/remove.ts may call this. A machine that is gone already is no error. */
  remove(id: string): Promise<void>;
  off(id: string): Promise<void>;
  /** Asks for an image and doesn't wait for it: images() says when it is ready. */
  save(id: string, name: string): Promise<void>;
  images(): Promise<CloudImage[]>;
  /** Only src/laptop/remove.ts may call this. */
  removeImage(id: string): Promise<void>;
};
export type NewMachine = {
  name: string;
  tags: string[];
  size: string;
  region: string;
  /** An image's id, or the cloud's name for a plain system. */
  image: string;
  keys: string[];
  userData: string;
};
export type CloudMachine = {
  id: string;
  name: string;
  tags: string[];
  /** going: it is being deleted. */
  status: "new" | "active" | "off" | "archive" | "going";
  address: string | null;
  size: string;
  region: string;
  createdAt: number;
};
export type IdleDisk = { id: string; name: string; bytes: number; isSaved: boolean };
export type CloudImage = {
  id: string;
  name: string;
  bytes: number;
  minDisk: number;
  regions: string[];
  ready: boolean;
};
/** Memory in MB, disk in GB, price in dollars an hour. */
export type Size = {
  slug: string;
  cpus: number;
  memory: number;
  disk: number;
  price: number;
  regions: string[];
  /** Has CPUs of its own, which a test suite needs all the time, and so is one to choose from. */
  isOffered?: boolean;
};

/** The cloud understood and said no. */
export class CloudRefused extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}
/** No answer, or an answer that isn't the cloud's, as from a hotel's login page. What was asked may or may not have happened. */
export class CloudUnreachable extends Error {}

/** Oracle sells any number of CPUs and any memory, of a few kinds of machines. */
export type Kind = "e4" | "e5" | "e6";
/** "e5-16-32" is 16 CPUs and 32 GB. Null if it isn't anything like that. */
export function readSize(slug: string): { kind: Kind; cpus: number; memory: number } | null {
  const [, kind, cpus, memory] = slug.match(/^(e[456])-(\d+)-(\d+)$/) ?? [];
  if (!kind || Number(cpus) < 2 || Number(cpus) % 2 !== 0 || Number(memory) < Number(cpus) / 2) return null;
  return { kind: kind as Kind, cpus: Number(cpus), memory: Number(memory) };
}
