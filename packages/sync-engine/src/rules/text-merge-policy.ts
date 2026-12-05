import type { RemoteEntry } from "../contracts/entries";

export function isAutoMergeTextPath(path: string): boolean {
  const fileName = path.slice(path.lastIndexOf("/") + 1);
  const extension = ".md";
  return fileName.length > extension.length && fileName.slice(-extension.length).toLowerCase() === extension;
}

export function shouldRequireBaseBlob(
  path: string,
  remote: RemoteEntry | null,
): boolean {
  return !!remote && !remote.deleted && !!remote.blobId && isAutoMergeTextPath(path);
}
