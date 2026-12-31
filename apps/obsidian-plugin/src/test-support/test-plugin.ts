import type { Plugin } from "obsidian";

// Deliberately not ".obsidian" (nor an ".obsidian" prefix): Obsidian's config
// folder is user-configurable (Vault#configDir), so tests fail if production
// code hardcodes ".obsidian".
const TEST_CONFIG_DIR = ".test-config";

export function createTestPlugin(
  options: {
    configDir?: string;
    onFileChange?: (path: string, size: number | null, previousPath?: string) => void;
  } = {},
): Plugin {
  const configDir = options.configDir ?? TEST_CONFIG_DIR;
  const pluginDir = `${configDir}/plugins/synch`;
  let data: unknown = null;
  const localStorage = new Map<string, unknown>();
  const directories = new Set([pluginDir]);
  const files = new Map<string, string | Uint8Array>();

  function size(file: string | Uint8Array) {
    return typeof file === "string" ? new TextEncoder().encode(file).byteLength : file.byteLength;
  }

  function put(path: string, file: string | Uint8Array, previousPath?: string) {
    files.set(path, file);
    options.onFileChange?.(path, size(file), previousPath);
  }

  return {
    manifest: {
      dir: pluginDir,
    },
    app: {
      loadLocalStorage(key: string): unknown {
        return localStorage.get(key) ?? null;
      },
      saveLocalStorage(key: string, value: unknown): void {
        if (value === null) {
          localStorage.delete(key);
          return;
        }

        localStorage.set(key, value);
      },
      vault: {
        configDir,
        getFiles(): [] {
          return [];
        },
        adapter: {
          async exists(path: string): Promise<boolean> {
            return directories.has(path) || files.has(path);
          },
          async stat(path: string): Promise<{
            type: "file" | "folder";
            ctime: number;
            mtime: number;
            size: number;
          } | null> {
            const file = files.get(path);
            if (file !== undefined) {
              return {
                type: "file",
                ctime: 1,
                mtime: 1,
                size: size(file),
              };
            }

            if (directories.has(path)) {
              return {
                type: "folder",
                ctime: 1,
                mtime: 1,
                size: 0,
              };
            }

            return null;
          },
          async list(path: string): Promise<{ files: string[]; folders: string[] }> {
            const prefix = path ? `${path}/` : "";
            const childFiles = new Set<string>();
            const childFolders = new Set<string>();

            for (const filePath of files.keys()) {
              if (!filePath.startsWith(prefix)) {
                continue;
              }

              const rest = filePath.slice(prefix.length);
              const slashIndex = rest.indexOf("/");
              if (slashIndex < 0) {
                childFiles.add(filePath);
              } else {
                childFolders.add(`${prefix}${rest.slice(0, slashIndex)}`);
              }
            }

            for (const folderPath of directories) {
              if (folderPath === path || !folderPath.startsWith(prefix)) {
                continue;
              }

              const rest = folderPath.slice(prefix.length);
              const slashIndex = rest.indexOf("/");
              childFolders.add(
                slashIndex < 0
                  ? folderPath
                  : `${prefix}${rest.slice(0, slashIndex)}`,
              );
            }

            return {
              files: [...childFiles].sort((left, right) => left.localeCompare(right)),
              folders: [...childFolders].sort((left, right) => left.localeCompare(right)),
            };
          },
          async read(path: string): Promise<string> {
            const file = files.get(path);
            if (typeof file !== "string") {
              throw new Error(`missing test file: ${path}`);
            }

            return file;
          },
          async readBinary(path: string): Promise<ArrayBuffer> {
            const file = files.get(path);
            if (typeof file === "string") return new TextEncoder().encode(file).buffer;
            if (!(file instanceof Uint8Array)) {
              throw new Error(`missing test file: ${path}`);
            }

            return file.slice().buffer;
          },
          async write(path: string, value: string): Promise<void> {
            put(path, value);
          },
          async process(path: string, transform: (value: string) => string): Promise<string> {
            const current = files.get(path);
            if (current === undefined) throw new Error(`missing test file: ${path}`);
            const replacement = transform(typeof current === "string" ? current :
              new TextDecoder("utf-8", { ignoreBOM: true }).decode(current));
            put(path, replacement);
            return replacement;
          },
          async writeBinary(path: string, value: ArrayBuffer): Promise<void> {
            put(path, new Uint8Array(value));
          },
          async copy(source: string, destination: string): Promise<void> {
            const value = files.get(source);
            if (value === undefined) throw new Error(`missing test file: ${source}`);
            if (files.has(destination) || directories.has(destination)) {
              throw Object.assign(new Error("Destination exists"), { code: "EEXIST" });
            }
            put(destination, typeof value === "string" ? value : value.slice());
          },
          async rename(oldPath: string, newPath: string): Promise<void> {
            const value = files.get(oldPath);
            if (value === undefined) {
              throw new Error(`missing test file: ${oldPath}`);
            }
            files.delete(oldPath);
            put(newPath, value, oldPath);
          },
          async remove(path: string): Promise<void> {
            if (files.delete(path)) options.onFileChange?.(path, null);
          },
          async mkdir(path: string): Promise<void> {
            directories.add(path);
          },
          async rmdir(path: string, recursive: boolean): Promise<void> {
            const prefix = `${path}/`;
            const hasFile = [...files.keys()].some((filePath) => filePath.startsWith(prefix));
            const hasSubdir = [...directories].some((dirPath) => dirPath !== path && dirPath.startsWith(prefix));
            if (!directories.has(path) && !hasFile && !hasSubdir) {
              throw Object.assign(new Error(`missing test folder: ${path}`), { code: "ENOENT" });
            }
            if (!recursive && (hasFile || hasSubdir)) {
              throw Object.assign(new Error(`folder not empty: ${path}`), { code: "ENOTEMPTY" });
            }
            directories.delete(path);
            if (recursive) {
              for (const dirPath of directories) {
                if (dirPath.startsWith(prefix)) directories.delete(dirPath);
              }
              for (const filePath of files.keys()) {
                if (filePath.startsWith(prefix)) {
                  files.delete(filePath);
                  options.onFileChange?.(filePath, null);
                }
              }
            }
          },
        },
      },
    },
    async loadData(): Promise<unknown> {
      return data;
    },
    async saveData(value: unknown): Promise<void> {
      data = value;
    },
  } as unknown as Plugin;
}
