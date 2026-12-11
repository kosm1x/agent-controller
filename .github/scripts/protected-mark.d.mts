// Types for protected-mark.mjs (imported by scripts/protected-mark.test.ts).
export interface ProtectedList {
  files: string[];
  prefixes: string[];
}
export interface ChangedFile {
  filename: string;
  previous_filename?: string;
  status?: string;
}
export interface IssueComment {
  id: number;
  body?: string;
  user?: { login?: string; type?: string } | null;
}
export interface PullRequest {
  changed_files: number;
  labels?: { name?: string }[];
  head?: { sha?: string };
}
export interface MarkPlan {
  touched: string[];
  label: "add" | "remove" | "keep";
  comment: "create" | "update" | "none";
  commentId: number | null;
  body: string;
}
export declare const MARKER: string;
export declare const LABEL: string;
export declare const BOT_LOGIN: string;
export declare const MAX_FILES: number;
export declare const LISTING_CAP: number;
export declare class CouldNotCheck extends Error {}
export declare function isProtected(list: ProtectedList, path: string): boolean;
export declare function touchedPaths(list: ProtectedList, files: ChangedFile[]): string[];
export declare function stripControls(s: string): string;
export declare function codeSpan(name: string): string;
export declare function commentBody(touched: string[], headSha?: string): string;
export declare function findMarkComment(comments: IssueComment[]): IssueComment | null;
export declare function main(dir: string, out?: string): void;
export declare function planMark(input: {
  list: ProtectedList;
  pr: PullRequest;
  files: ChangedFile[];
  comments: IssueComment[];
}): MarkPlan;
