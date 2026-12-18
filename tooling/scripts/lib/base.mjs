// The branch a change merges into, and where HEAD left it: one answer for every
// script that compares a change with its base (check-protected, review).
//
// The base is the one given, else the pull request's target (GITHUB_BASE_REF in
// GitHub Actions), else the remote's default branch (origin/HEAD). Never a
// guessed "main": a repository may release from another branch.

import { spawnSync } from "node:child_process";

// { base, mergeBase } on success, { base, error } when git can't find the base.
export function resolveBase(root, given) {
  const base = given ?? (process.env.GITHUB_BASE_REF ? `origin/${process.env.GITHUB_BASE_REF}` : "origin/HEAD");
  const r = spawnSync("git", ["merge-base", "HEAD", base], { cwd: root, encoding: "utf8" });
  const mergeBase = r.status === 0 ? r.stdout.trim() : "";
  if (mergeBase) return { base, mergeBase };
  const hint = base === "origin/HEAD" ? ", or set the remote's default branch: git remote set-head origin --auto" : "";
  return { base, error: `can't find the base branch ${base}. Pass the base explicitly${hint}.` };
}
