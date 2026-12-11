/**
 * 六爻起卦的领域逻辑。纯函数：三次投掷 → 爻 → 本卦 / 之卦。
 *
 * 为什么这一块不能交给模型现场写：
 * 6 爻 × 3 抽 = 18 个输入，每个爻的取值要靠「三枚之和」查表，本卦要按
 * 「下三爻成下卦、上三爻成上卦」拼，变爻再翻转一次得之卦，最后查 8×8 卦名表。
 * 中间任何一步错一个字，先出来的卦名就是错的，而**用户看不出来** ——
 * 这不是排版问题，是事实问题。所以这块必须由代码算。
 *
 * 取值规则（传统铜钱法，也是用户截图里的「阴 / 阳」两列）：
 *   字（阴面）计 2，背（阳面）计 3。三枚之和：
 *     6 = 老阴 ✕ 变爻    7 = 少阳   8 = 少阴    9 = 老阳 ○ 变爻
 */

export type Draw = 2 | 3

export type Line = {
  /** 6/7/8/9，铜钱法的标准记法 */
  value: 6 | 7 | 8 | 9
  /** 本卦这一爻是不是阳 */
  yang: boolean
  /** 是不是变爻 */
  changing: boolean
  /** 这一爻的传统符号，用来在界面上标出来 */
  mark: '' | '○' | '✕'
}

export type Trigram = { index: number; name: string; symbol: string }

export type Hexagram = {
  /** 简称，如「睽」 */
  name: string
  /** 全名，如「火泽睽」 */
  full: string
  upper: Trigram
  lower: Trigram
}

export const LINE_NAMES = ['初爻', '二爻', '三爻', '四爻', '五爻', '上爻'] as const

/** 八卦。key 是三爻从下往上（初→上）的阴阳编码，1 为阳 */
const TRIGRAMS: { key: string; name: string; symbol: string; image: string }[] = [
  { key: '111', name: '乾', symbol: '☰', image: '天' },
  { key: '110', name: '兑', symbol: '☱', image: '泽' },
  { key: '101', name: '离', symbol: '☲', image: '火' },
  { key: '100', name: '震', symbol: '☳', image: '雷' },
  { key: '011', name: '巽', symbol: '☴', image: '风' },
  { key: '010', name: '坎', symbol: '☵', image: '水' },
  { key: '001', name: '艮', symbol: '☶', image: '山' },
  { key: '000', name: '坤', symbol: '☷', image: '地' },
]

/**
 * 六十四卦简称表，按 [上卦][下卦] 索引，行列都按上面 TRIGRAMS 的顺序
 * （乾 兑 离 震 巽 坎 艮 坤）。全名由「上象 + 下象 + 简称」拼出，
 * 八纯卦单独写成「乾为天」这种格式。
 */
const NAMES: string[][] = [
  /* 上乾 */ ['乾', '履', '同人', '无妄', '姤', '讼', '遁', '否'],
  /* 上兑 */ ['夬', '兑', '革', '随', '大过', '困', '咸', '萃'],
  /* 上离 */ ['大有', '睽', '离', '噬嗑', '鼎', '未济', '旅', '晋'],
  /* 上震 */ ['大壮', '归妹', '丰', '震', '恒', '解', '小过', '豫'],
  /* 上巽 */ ['小畜', '中孚', '家人', '益', '巽', '涣', '渐', '观'],
  /* 上坎 */ ['需', '节', '既济', '屯', '井', '坎', '蹇', '比'],
  /* 上艮 */ ['大畜', '损', '贲', '颐', '蛊', '蒙', '艮', '剥'],
  /* 上坤 */ ['泰', '临', '明夷', '复', '升', '师', '谦', '坤'],
]

const trigramOf = (yang: [boolean, boolean, boolean]): Trigram => {
  const key = yang.map((item) => (item ? '1' : '0')).join('')
  const found = TRIGRAMS.find((item) => item.key === key) ?? TRIGRAMS[7]
  const index = TRIGRAMS.indexOf(found)
  return { index, name: found.name, symbol: found.symbol }
}

const imageOf = (trigram: Trigram): string =>
  TRIGRAMS[trigram.index]?.image ?? ''

/** 由六爻（初→上）查卦。yangs[0] 是初爻 */
export function hexagramOf(yangs: boolean[]): Hexagram {
  const lower = trigramOf([yangs[0] ?? false, yangs[1] ?? false, yangs[2] ?? false])
  const upper = trigramOf([yangs[3] ?? false, yangs[4] ?? false, yangs[5] ?? false])
  const name = NAMES[upper.index]?.[lower.index] ?? '?'
  /* 八纯卦读作「乾为天」「坤为地」，不是「天为天」—— 是卦名在前，象在后 */
  const full = upper.index === lower.index
    ? `${name}为${imageOf(upper)}`
    : `${imageOf(upper)}${imageOf(lower)}${name}`
  return { name, full, upper, lower }
}

const sumToLine = (sum: number): Line => {
  if (sum === 6) return { value: 6, yang: false, changing: true, mark: '✕' }
  if (sum === 7) return { value: 7, yang: true, changing: false, mark: '' }
  if (sum === 8) return { value: 8, yang: false, changing: false, mark: '' }
  return { value: 9, yang: true, changing: true, mark: '○' }
}

/** 一爻三抽。缺抽返回 null，界面据此判断「还没填完」 */
export function lineOf(draws: Draw[]): Line | null {
  if (draws.length !== 3) return null
  return sumToLine(draws.reduce<number>((acc, item) => acc + item, 0))
}

export type LiuyaoReading = {
  /** 已填的爻，没填的位置是 null */
  lines: (Line | null)[]
  complete: boolean
  primary: Hexagram | null
  /** 有变爻才有之卦 */
  changed: Hexagram | null
  changing: string[]
  /** 可直接作为用户消息的一句话 */
  text: string
}

/** 每爻 3 抽，6 爻共 18 抽。draws[0] 是初爻 */
export function readLiuyao(draws: Draw[][]): LiuyaoReading {
  const lines = Array.from({ length: 6 }, (_, index) => {
    const row = draws[index] ?? []
    return row.length === 3 ? lineOf(row) : null
  })

  const complete = lines.every((line): line is Line => line !== null)
  if (!complete) {
    return { lines, complete: false, primary: null, changed: null, changing: [], text: '' }
  }

  const filled = lines as Line[]
  const primary = hexagramOf(filled.map((line) => line.yang))
  const changingNames = filled
    .map((line, index) => (line.changing ? LINE_NAMES[index] : ''))
    .filter(Boolean)

  /* 之卦：只翻变爻。没有变爻就没有之卦（叫「静卦」，看本卦即可） */
  const changed = changingNames.length
    ? hexagramOf(filled.map((line) => (line.changing ? !line.yang : line.yang)))
    : null

  const lineText = filled
    .map((line, index) => `${LINE_NAMES[index]}${line.yang ? '阳' : '阴'}${line.changing ? '(变)' : ''}`)
    .join(' · ')

  const text = [
    `已起卦：${lineText}`,
    `本卦 上${primary.upper.name}下${primary.lower.name}「${primary.name}」`,
    changed
      ? `变爻 ${changingNames.join('、')} → 之卦「${changed.name}」`
      : '六爻皆静（无变爻），看本卦',
  ].join('；')

  return { lines, complete: true, primary, changed, changing: changingNames, text }
}

/** 卦象预览用的六条线，从上爻排到初爻（屏幕上就是从上往下画） */
export function displayLines(lines: (Line | null)[]): (Line | null)[] {
  return [...lines].reverse()
}
