/** 仅检查描述，允许中文与产品名、任务编号和技术术语混排。 */
function subjectChinese({ subject }) {
  return [/\p{Script=Han}/u.test(subject ?? ''), '提交描述须包含中文，例如 feat(chat): 支持对话搜索']
}

export default {
  extends: ['@commitlint/config-conventional'],
  plugins: [{ rules: { 'subject-chinese': subjectChinese } }],
  rules: {
    'scope-empty': [2, 'never'],
    'scope-case': [2, 'always', 'lower-case'],
    'subject-chinese': [2, 'always'],
    // 中文没有大小写，允许以 GitLab 等专有名词开头。
    'subject-case': [0],
  },
}
