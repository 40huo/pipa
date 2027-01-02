import { RepoError, scanRepo, type RepoAccess, type RepoSearchOptions } from "./repo-fs.ts";

self.onmessage = ({ data }: MessageEvent<{ access: RepoAccess; options: RepoSearchOptions }>) => {
  try {
    self.postMessage({ text: scanRepo(data.access, data.options) });
  } catch (error) {
    self.postMessage({ error: error instanceof RepoError ? error.message : "无法检索，请检查相对路径与文件权限" });
  }
};
