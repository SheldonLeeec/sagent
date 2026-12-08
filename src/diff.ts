/**
 * 行级 diff：给「这条回复改了什么」用。
 *
 * 不引 diff 库的理由和别处一致：需求只有「看得懂改了什么」，
 * 不需要语法树、不需要字符级高亮。一个 LCS 够用，也方便断言。
 *
 * 两个性能兜底（改一个 5000 行的文件不能卡住界面）：
 * 1. 先剥掉公共前后缀 —— 实际编辑绝大多数是「中间改几行」；
 * 2. 剩下中间块任一侧超过 MAX_CELLS 行时，不再求 LCS，直接标成整块替换。
 */

export type DiffLine = {
  type: 'same' | 'add' | 'del'
  text: string
  /** 旧文件行号（1 起），新增行没有 */
  oldNo?: number
  /** 新文件行号（1 起），删除行没有 */
  newNo?: number
}

const MAX_CELLS = 400

export function diffLines(before: string, after: string): DiffLine[] {
  const a = before === '' ? [] : before.split('\n')
  const b = after === '' ? [] : after.split('\n')

  /* 公共前缀 */
  let head = 0
  while (head < a.length && head < b.length && a[head] === b[head]) head += 1

  /* 公共后缀（不能和前缀重叠） */
  let tailA = a.length
  let tailB = b.length
  while (tailA > head && tailB > head && a[tailA - 1] === b[tailB - 1]) {
    tailA -= 1
    tailB -= 1
  }

  const out: DiffLine[] = []
  for (let i = 0; i < head; i += 1) {
    out.push({ type: 'same', text: a[i], oldNo: i + 1, newNo: i + 1 })
  }

  const midA = a.slice(head, tailA)
  const midB = b.slice(head, tailB)

  if (midA.length > MAX_CELLS || midB.length > MAX_CELLS) {
    /* 太大就不求 LCS：整块当成「删掉旧的、加上新的」，
       看的人至少知道范围，也不会把界面卡死 */
    midA.forEach((text, i) => out.push({ type: 'del', text, oldNo: head + i + 1 }))
    midB.forEach((text, i) => out.push({ type: 'add', text, newNo: head + i + 1 }))
  } else {
    out.push(...lcsDiff(midA, midB, head, head))
  }

  for (let i = 0; i < a.length - tailA; i += 1) {
    out.push({
      type: 'same',
      text: a[tailA + i],
      oldNo: tailA + i + 1,
      newNo: tailB + i + 1,
    })
  }

  return out
}

/** 经典 LCS 回溯。段不长（≤400 行），O(n·m) 够用 */
function lcsDiff(a: string[], b: string[], offsetA: number, offsetB: number): DiffLine[] {
  const n = a.length
  const m = b.length
  const table: number[][] = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0))

  for (let i = n - 1; i >= 0; i -= 1) {
    for (let j = m - 1; j >= 0; j -= 1) {
      table[i][j] = a[i] === b[j]
        ? table[i + 1][j + 1] + 1
        : Math.max(table[i + 1][j], table[i][j + 1])
    }
  }

  const out: DiffLine[] = []
  let i = 0
  let j = 0
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      out.push({ type: 'same', text: a[i], oldNo: offsetA + i + 1, newNo: offsetB + j + 1 })
      i += 1
      j += 1
    } else if (table[i + 1][j] >= table[i][j + 1]) {
      out.push({ type: 'del', text: a[i], oldNo: offsetA + i + 1 })
      i += 1
    } else {
      out.push({ type: 'add', text: b[j], newNo: offsetB + j + 1 })
      j += 1
    }
  }
  while (i < n) {
    out.push({ type: 'del', text: a[i], oldNo: offsetA + i + 1 })
    i += 1
  }
  while (j < m) {
    out.push({ type: 'add', text: b[j], newNo: offsetB + j + 1 })
    j += 1
  }
  return out
}

/** 只给改动的行（带 3 行上下文），给界面折叠用 */
export function withContext(lines: DiffLine[], padding = 3): DiffLine[] {
  const keep = new Set<number>()
  lines.forEach((line, index) => {
    if (line.type === 'same') return
    for (let i = Math.max(0, index - padding); i <= Math.min(lines.length - 1, index + padding); i += 1) {
      keep.add(i)
    }
  })
  return lines.filter((_, index) => keep.has(index))
}

/** 一句话概括：+3 −1 */
export function diffStat(lines: DiffLine[]): { added: number; removed: number } {
  let added = 0
  let removed = 0
  for (const line of lines) {
    if (line.type === 'add') added += 1
    else if (line.type === 'del') removed += 1
  }
  return { added, removed }
}
