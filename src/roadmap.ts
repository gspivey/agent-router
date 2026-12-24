export interface RoadmapTask {
  text: string;
  checked: boolean;
  line: number;
  item?: string;
}

const UNCHECKED_RE = /^[-*]\s+\[\s\]/;
const CHECKED_RE = /^[-*]\s+\[x\]/i;
const CHECKBOX_MARKER_RE = /^[-*]\s+\[[ xX]\]\s*/;
// `### <id>.` opens an item; any other `###` heading closes the current item.
// `####` and deeper headings match neither pattern and leave the item in force.
const ITEM_HEADING_RE = /^###\s+(\d+[a-z]?)\.(\s|$)/;
const OTHER_H3_RE = /^###\s/;

export function parseRoadmap(content: string): RoadmapTask[] {
  if (content === '') return [];

  const lines = content.split('\n');
  const tasks: RoadmapTask[] = [];
  let currentItem: string | undefined;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const heading = ITEM_HEADING_RE.exec(line);
    if (heading) {
      currentItem = heading[1];
      continue;
    }
    if (OTHER_H3_RE.test(line)) {
      currentItem = undefined;
      continue;
    }
    if (UNCHECKED_RE.test(line)) {
      tasks.push({
        text: line.replace(CHECKBOX_MARKER_RE, '').trim(),
        checked: false,
        line: i,
        ...(currentItem !== undefined ? { item: currentItem } : {}),
      });
    } else if (CHECKED_RE.test(line)) {
      tasks.push({
        text: line.replace(CHECKBOX_MARKER_RE, '').trim(),
        checked: true,
        line: i,
        ...(currentItem !== undefined ? { item: currentItem } : {}),
      });
    }
  }

  return tasks;
}

export function findNextTask(tasks: RoadmapTask[]): RoadmapTask | null {
  return tasks.find((t) => !t.checked) ?? null;
}

/**
 * First unchecked task that belongs to an item and whose item is not held.
 * Tasks without an `item` are skipped; see `unnamedOpenTasks` to report them.
 */
export function pickFirstOpenItem(
  tasks: readonly RoadmapTask[],
  held: ReadonlySet<string> = new Set<string>(),
): (RoadmapTask & { item: string }) | null {
  for (const t of tasks) {
    if (!t.checked && t.item !== undefined && !held.has(t.item)) {
      return { ...t, item: t.item };
    }
  }
  return null;
}

/** Unchecked tasks that no `### <id>.` heading covers. */
export function unnamedOpenTasks(tasks: readonly RoadmapTask[]): RoadmapTask[] {
  return tasks.filter((t) => !t.checked && t.item === undefined);
}

export function markTaskChecked(content: string, taskLine: number): string {
  const lines = content.split('\n');
  const target = lines[taskLine];
  if (target !== undefined) {
    lines[taskLine] = target.replace('[ ]', '[x]');
  }
  return lines.join('\n');
}
