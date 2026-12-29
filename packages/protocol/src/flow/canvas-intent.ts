/** 仅匹配明确命令中的短名称，疑问、引述、否定或夹杂后续动作时留给讨论。 */
export function canvasChildren(input: string) {
  const match = input
    .trim()
    .match(
      /^(?:请帮我|请|帮我)?(?:把(?:这个|当前)(?:任务|节点))?(拆成|拆分为|拆解为|新增子任务|添加子任务|新增节点|新增)[：: ]?(.+?)[。！!]?$/,
    );
  if (
    !match ||
    /[\r\n？?。；;“”「」"'<>]|不要|暂缓|不做|先不|不需要|暂不|能否|如何|怎么|是否|可以|建议|考虑|例如|如果|然后|并且|执行|启动|签收|验收通过|删除|取消|吗|呢|吧/.test(
      match[2],
    )
  )
    return;
  const names = match[2].split(/[,，、]|和|以及/).map((name) => name.trim());
  if (
    names.length > 12 ||
    new Set(names).size !== names.length ||
    names.some((name) => !/^[\p{L}\p{N}][\p{L}\p{N} ._+/-]{0,39}$/u.test(name))
  )
    return;
  if (match[1].startsWith("拆") && names.length < 2) return;
  return names;
}
