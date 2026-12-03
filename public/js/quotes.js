/** 原创短句库：本项目自写文案，不使用任何第三方作品台词。 */
export const QUOTES = [
  { id: 'q01', text: '今天只剩一件事，先做那一件。' },
  { id: 'q02', text: '记下开始的时间，比记下决心有用。' },
  { id: 'q03', text: '没有完成的一天，也需要被记录。' },
  { id: 'q04', text: '你把时间放在哪里，册子上就会写在哪里。' },
  { id: 'q05', text: '不必等到状态好，先坐下来。' },
  { id: 'q06', text: '拖延不是懒惰，是还没有把第一步写小。' },
  { id: 'q07', text: '休息也是记录的一部分。' },
  { id: 'q08', text: '一天可以重来，册子不会。' },
  { id: 'q09', text: '慢一点，但不要停。' },
  { id: 'q10', text: '未完成的事，明天还在原地。' },
  { id: 'q11', text: '你不是在追赶别人，你是在对齐自己。' },
  { id: 'q12', text: '专注不是坚持很久，是回到桌前很多次。' },
  { id: 'q13', text: '把今天写完，再去想明天。' },
  { id: 'q14', text: '数字只说明发生过什么，不说明你是什么人。' },
  { id: 'q15', text: '关掉一个页面，也是一次选择。' },
  { id: 'q16', text: '今天的十分钟，胜过计划里的两小时。' }
];

export function quoteOfDay(day) {
  const digits = String(day || '').replace(/\D/g, '');
  const n = Number(digits.slice(-4)) || 0;
  return QUOTES[n % QUOTES.length];
}
