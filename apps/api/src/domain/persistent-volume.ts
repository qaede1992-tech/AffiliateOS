import { isAbsolute, relative, resolve, sep } from "node:path";

const isInside = (root: string, candidate: string): boolean => {
  const path = relative(root, candidate);
  return path === "" || (!path.startsWith(`..${sep}`) && path !== ".." && !isAbsolute(path));
};

/**
 * Fail closed unless a storage directory is covered by a non-root,
 * non-ephemeral mount. A Dockerfile VOLUME declaration is not proof that the
 * deployment runtime attached durable storage.
 */
export const assertPersistentStorageMount = (
  rootDirectory: string,
  mountInfo: string,
  storageLabel = "Persistent storage"
): void => {
  const root = resolve(rootDirectory);
  const ephemeralFilesystems = new Set([
    "overlay", "tmpfs", "ramfs", "proc", "sysfs", "devtmpfs", "cgroup", "cgroup2",
    "mqueue", "fusectl", "debugfs", "securityfs", "pstore", "tracefs", "configfs", "autofs"
  ]);
  const mountPoints = mountInfo.split("\n").flatMap((line) => {
    const [mountFields, filesystemFields] = line.split(" - ");
    const raw = mountFields?.split(" ")[4];
    const filesystemType = filesystemFields?.split(" ")[0];
    if (!raw || !filesystemType || ephemeralFilesystems.has(filesystemType)) return [];
    const decoded = raw.replace(/\\(040|011|012|134)/g, (_match, code: string) => ({
      "040": " ", "011": "\t", "012": "\n", "134": "\\"
    })[code] ?? _match);
    return [resolve(decoded)];
  });
  const durableMount = mountPoints
    .filter((mountPoint) => mountPoint !== "/" && isInside(mountPoint, root))
    .sort((left, right) => right.length - left.length)[0];
  if (!durableMount) {
    throw new Error(`${storageLabel} directory is not inside a mounted persistent volume.`);
  }
};
