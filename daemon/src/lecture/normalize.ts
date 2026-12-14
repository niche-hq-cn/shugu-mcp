/**
 * P4 口语归一化层：把 ASR 的原样口述转成"能去课本里找"的书面语
 *
 * 三类处理（顺序敏感，不可随意调换）：
 *   1) 剥元话语前缀：`好我们来看`、`翻到第 210 页`、`大家看 PPT` —— 这类前缀会把整句带偏，
 *      先剥掉，剩下还有内容才继续；剥完为空则整句作废。
 *   2) 去填充词 / 口吃 / 句尾语气词：嗯、呃、那个、就是说、然后、对吧……以及 "我们我们"、"光光合"。
 *   3) 非教学句判定：点名、纪律、下课 —— 不进对齐链路，直接跳过并在报告里留痕。
 *
 * 保守原则：宁可少删，不可误删课本术语（如"也就是"含"就是"，必须先保护再删）。
 */

/** 需被保护的固定搭配：含填充词但不是填充词 */
const PROTECTED: Array<[RegExp, string]> = [
  [/也就是/g, '\u0001'],
  [/就是说起来/g, '\u0002'],
  [/这个那个/g, '\u0003'],
];

/** 填充词（长词优先，避免"就是说"被"就是"先吃掉） */
const FILLERS = [
  '在这个',
  '那个就是说',
  '就是说',
  '也就是说',
  '那么所以说',
  '所以说',
  '所以说呢',
  '然后呢',
  '然后我们',
  '然后',
  '那个那个',
  '那个',
  '这个呢',
  '这个',
  '对不对',
  '好不好',
  '是不是',
  '对吧',
  '是吧',
  '你知道吧',
  '大家知道',
  '我们知道',
  '我们可以看到',
  '我们可以',
  '我们说',
  '我们讲',
  '嗯',
  '呃',
  '唔',
  '诶',
  '欸',
  '唉',
  '那',
  '那么',
  '其实',
  '反正',
  '大概',
  '基本上',
];

/** 只在这些字之后才允许删"那 / 那么"，避免删掉"那个"以外语义（保守起见仅句首处理） */
const HEAD_ONLY_FILLERS = new Set(['那', '那么', '其实', '反正', '大概', '基本上', '然后']);

/** 句尾语气词（不影响语义，删掉后更像书面语） */
const TAIL_PARTICLES = /([啊呀哈哦噢嘛啦诶欸])(?=[。！？，、；]?$)/g;

/** 元话语前缀：剥掉后不影响其余内容 */
const META_PREFIXES = [
  /^(好的?|来吧|好)[，、,]?\s*/,
  /^(大家|同学们|各位同学|我们)?(请)?(翻到|打开|看到|看|翻|打开书到)\s*(第?\s*\d+\s*页|下一页|上一页|这一页|下面|上面|黑板上?|屏幕上?|PPT|幻灯片)[，、,]?\s*/i,
  /^(我们)?(先)?(来看|看一下|看下|讲一下|说一下|复习一下|回顾一下|过一下)[，、,]?\s*/,
  /^(现在|接下来|下面|然后|那么)[，、,]?\s*/,
];

/** 非教学句（纪律/行政），命中即跳过 */
const NON_TEACHING = [
  { re: /(点名|签到|签退|点到|请假|旷课|考勤)/, reason: '课堂行政（点名/考勤）' },
  { re: /(安静|别说话|不要说话|小声|手机|收起|坐好|往前坐|听讲)/, reason: '课堂纪律' },
  { re: /(下课|休息一下|休息十分钟|下节课|课间|吃饭|放学)/, reason: '课间安排' },
  { re: /(作业|平时分|考试安排|考试时间|期末考试|复习课|答疑)/, reason: '教务安排' },
  { re: /(大家好|同学们好|早上好|下午好|晚上好)/, reason: '问候寒暄' },
  // 课堂串联/时间地点闲聊：短句且与课本无关，命中后若放过去会被 bigram 虚高误命中（P4 实测噪声泄漏）
  { re: /(上次课|上节课|上一节课|下次课|下节课我们|刚才讲|接着上回)/, reason: '课堂串联（回顾/预告）' },
  { re: /(今天.{0,2}(几号|几时|星期几|周几)|现在.{0,2}几点|还有.{0,3}分钟|第几周)/, reason: '时间闲聊' },
  // 环境杂音：与课文无关，且短句常被 bigram 偶然命中
  { re: /(空调|窗外|窗户|麦克风|投影仪|灯管|有点冷|有点热|太吵|声音大|听得到|听不清)/, reason: '环境杂音' },
  { re: /(这个内容|这部分|这块|这里).{0,6}(考试|期末|重点|不考)/, reason: '考试口径' },
];

export interface NormalizeResult {
  /** 归一化后的文本（可能为空串，表示整句是纯元话语） */
  text: string;
  /** 被删掉的片段（去重后），供报告与人工核对 */
  removed: string[];
  /** 非教学内容时的跳过原因 */
  meta_reason?: string;
  /** 剥掉的元话语前缀 */
  stripped_prefix?: string;
}

/** 去掉元话语前缀，返回剩余文本与剥掉的片段 */
export function stripMetaPrefix(input: string): { text: string; stripped: string } {
  let text = input.trim();
  let stripped = '';
  let guard = 0;
  for (;;) {
    if (guard++ > 4) break;
    let hit = false;
    for (const re of META_PREFIXES) {
      const m = re.exec(text);
      if (m && m[0].length && m[0].length < text.length) {
        stripped += m[0];
        text = text.slice(m[0].length).trimStart();
        hit = true;
        break;
      }
    }
    if (!hit) break;
  }
  return { text, stripped };
}

/** 判定是否为非教学句；是则返回原因 */
export function classifyNonTeaching(input: string): string | undefined {
  const text = input.trim();
  if (!text) return '空句';
  // 只在短句上判定，长句里出现"手机"可能正在讲课本内容（如"细胞手机制"属误伤，故要求句长受限）
  if (text.length > 32) return undefined;
  for (const rule of NON_TEACHING) {
    if (rule.re.test(text)) return rule.reason;
  }
  return undefined;
}

/** 主入口：单句归一化 */
export function normalizeUtterance(input: string, options: { skipNonTeaching?: boolean } = {}): NormalizeResult {
  const removed: string[] = [];
  const raw = (input ?? '').trim();
  if (!raw) return { text: '', removed };

  if (options.skipNonTeaching !== false) {
    const meta = classifyNonTeaching(raw);
    if (meta) return { text: '', removed, meta_reason: meta };
  }

  const { text: strippedText, stripped } = stripMetaPrefix(raw);
  if (stripped) removed.push(`[前缀]${stripped}`);
  let text = strippedText;
  if (!text) return { text: '', removed, stripped_prefix: stripped };

  // 保护固定搭配
  for (const [re, token] of PROTECTED) text = text.replace(re, token);

  // 口吃 / 叠词重复：「我们我们」→「我们」，「光光合」→「光合」
  text = text.replace(/([\u4e00-\u9fa5]{1,2})\1{1,}/g, (_m, g1: string) => {
    removed.push(`[重复]${g1}${g1}`);
    return g1;
  });

  // 填充词
  for (const word of FILLERS) {
    const isHeadOnly = HEAD_ONLY_FILLERS.has(word);
    const re = isHeadOnly ? new RegExp(`^${word}[，、,]?`, 'g') : new RegExp(word, 'g');
    if (re.test(text)) {
      if (!isHeadOnly) removed.push(`[填充]${word}`);
      text = text.replace(re, '');
    }
  }

  // 句尾语气词
  text = text.replace(TAIL_PARTICLES, (_m, p: string) => {
    removed.push(`[语气]${p}`);
    return '';
  });

  // 还原保护串
  text = text.replace(/\u0001/g, '也就是').replace(/\u0002/g, '就是说起来').replace(/\u0003/g, '这个那个');

  // 清理残留标点与空白
  text = text
    .replace(/^[，、,。；;：:\s]+/, '')
    .replace(/[，、,]{2,}/g, '，')
    .replace(/\s{2,}/g, ' ')
    .trim();

  return { text, removed, stripped_prefix: stripped || undefined };
}
