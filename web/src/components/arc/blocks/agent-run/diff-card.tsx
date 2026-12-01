"use client";

import { useId, useRef, useState, type KeyboardEvent } from "react";
import type { FileChange, ProposedChange } from "./agent-run-types";
import styles from "./agent-run.module.css";

export const countLines = (file: FileChange) => ({
  additions: file.lines.filter((line) => line.type === "add").length,
  deletions: file.lines.filter((line) => line.type === "del").length,
});

const basename = (path: string) => path.split("/").pop() ?? path;

/** Additions and deletions as signed counts. Deletions are left out when there are none. */
export function DiffCount({ additions, deletions }: { additions: number; deletions: number }) {
  return (
    <span className={styles.diffCount}>
      {additions > 0 && (
        <span className={styles.add}>
          <span className={styles.srOnly}>新增 {additions} 行</span>
          <span aria-hidden="true">+{additions}</span>
        </span>
      )}
      {deletions > 0 && (
        <span className={styles.del}>
          <span className={styles.srOnly}>删除 {deletions} 行</span>
          <span aria-hidden="true">−{deletions}</span>
        </span>
      )}
    </span>
  );
}

/**
 * UIArc Pro Agent Run 紧凑型 unified diff 视图：
 * 顶部文件标签带增删行数统计，正文按行以红绿底色和 ± 标记展示变更。
 */
export function DiffView({ change, showLineNumbers }: { change: ProposedChange; showLineNumbers?: boolean }) {
  const id = useId().replace(/[^a-zA-Z0-9_-]/g, "");
  const [active, setActive] = useState(0);
  const tabs = useRef<(HTMLButtonElement | null)[]>([]);
  const files = change.files;

  const onKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    const last = files.length - 1;
    const next = event.key === "ArrowRight" ? (active === last ? 0 : active + 1)
      : event.key === "ArrowLeft" ? (active === 0 ? last : active - 1)
      : event.key === "Home" ? 0
      : event.key === "End" ? last
      : -1;
    if (next < 0) return;
    event.preventDefault();
    setActive(next);
    tabs.current[next]?.focus();
  };

  return (
    <div className={styles.diff}>
      <div className={styles.fileTabs} role="tablist" aria-label="变更文件">
        {files.map((file, i) => (
          <button
            key={`${file.path}-${i}`}
            ref={(node) => { tabs.current[i] = node; }}
            type="button"
            role="tab"
            id={`${id}-tab-${i}`}
            className={styles.fileTab}
            aria-selected={i === active}
            aria-controls={`${id}-panel-${i}`}
            tabIndex={i === active ? 0 : -1}
            title={file.path}
            onClick={() => setActive(i)}
            onKeyDown={onKeyDown}
          >
            <span className={styles.fileName}>{basename(file.path)}</span>
            <DiffCount {...countLines(file)} />
          </button>
        ))}
      </div>
      <div className={styles.panels}>
        {files.map((file, i) => {
          const hasNums = showLineNumbers ?? file.lines.some((l) => l.old !== undefined || l.new !== undefined);
          return (
            <div
              key={`${file.path}-${i}`}
              role="tabpanel"
              id={`${id}-panel-${i}`}
              aria-labelledby={`${id}-tab-${i}`}
              aria-label={file.path}
              className={styles.panel}
              data-active={i === active || undefined}
              inert={i !== active}
              tabIndex={i === active ? 0 : -1}
            >
              <div className={styles.code}>
                {file.lines.map((line, n) =>
                  line.type === "hunk" ? (
                    <div key={n} className={styles.hunkLine}>{line.text}</div>
                  ) : (
                    <div key={n} className={styles.line} data-type={line.type} data-no-num={!hasNums || undefined}>
                      {hasNums && <span className={styles.num} aria-hidden="true">{line.type === "del" ? line.old : line.new}</span>}
                      <span className={styles.marker} aria-hidden="true">{line.type === "add" ? "+" : line.type === "del" ? "−" : ""}</span>
                      <code className={styles.src}>
                        {line.type !== "ctx" && <span className={styles.srOnly}>{line.type === "add" ? "新增：" : "删除："}</span>}
                        {line.text || " "}
                      </code>
                    </div>
                  ),
                )}
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}
