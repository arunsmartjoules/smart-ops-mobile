/**
 * Some Expo packages ship their Android code already compiled, as an .aar in
 * `local-maven-repo`. expo-sqlite 57.0.5 was published with its native library
 * for arm64 only: the build still passed, and on 32 bit phones the app opened
 * with no local database (4 Dec 2026, app 1.2.0). Nothing else catches that
 * before release, so check the packages that are installed.
 */
import fs from "fs";
import path from "path";

/** Every processor type the Android build targets (reactNativeArchitectures). */
const ABIS = ["arm64-v8a", "armeabi-v7a", "x86", "x86_64"];

const modules = path.join(__dirname, "..", "node_modules");

function packageDirs() {
  return fs.readdirSync(modules).flatMap((name) =>
    name.startsWith("@")
      ? fs.readdirSync(path.join(modules, name)).map((sub) => path.join(name, sub))
      : [name],
  );
}

function findAars(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return findAars(full);
    return entry.name.endsWith(".aar") ? [full] : [];
  });
}

/** File names inside a zip, read from its central directory. */
function zipEntries(file: string): string[] {
  const buf = fs.readFileSync(file);
  const end = buf.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  if (end < 0) throw new Error(`Not a zip file: ${file}`);
  const count = buf.readUInt16LE(end + 10);
  let at = buf.readUInt32LE(end + 16);
  return Array.from({ length: count }, () => {
    const nameLength = buf.readUInt16LE(at + 28);
    const name = buf.toString("utf8", at + 46, at + 46 + nameLength);
    at += 46 + nameLength + buf.readUInt16LE(at + 30) + buf.readUInt16LE(at + 32);
    return name;
  });
}

/** "expo-sqlite/libexpo-sqlite.so" → the processor types it is shipped for. */
function shippedLibraries() {
  const libraries = new Map<string, Set<string>>();
  for (const pkg of packageDirs()) {
    for (const aar of findAars(path.join(modules, pkg, "local-maven-repo"))) {
      for (const entry of zipEntries(aar)) {
        const match = /^jni\/([^/]+)\/([^/]+\.so)$/.exec(entry);
        if (!match) continue;
        const key = `${pkg}/${match[2]}`;
        libraries.set(key, (libraries.get(key) ?? new Set()).add(match[1]!));
      }
    }
  }
  return libraries;
}

describe("precompiled Android libraries", () => {
  const libraries = shippedLibraries();

  it("include the local database library", () => {
    expect([...libraries.keys()]).toContain("expo-sqlite/libexpo-sqlite.so");
  });

  it("are shipped for every processor type", () => {
    const incomplete = [...libraries]
      .map(([library, abis]) => ({ library, missing: ABIS.filter((abi) => !abis.has(abi)) }))
      .filter(({ missing }) => missing.length > 0);
    expect(incomplete).toEqual([]);
  });
});
