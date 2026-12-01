/** One line of a unified diff. `hunk` separates non-adjacent edit blocks in one file. */
export interface DiffLine {
  type: "add" | "del" | "ctx" | "hunk";
  old?: number;
  new?: number;
  text: string;
}

export interface FileChange {
  path: string;
  /** A new file or an edit to an existing one. */
  status: "added" | "modified";
  lines: DiffLine[];
}

export interface ProposedChange {
  id: string;
  summary?: string;
  files: FileChange[];
}
