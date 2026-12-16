/** Validate first, then change whitespace only: preserve number precision and key order. */
export function formatJson(content: string): string {
  const bom = content.startsWith('\uFEFF') ? '\uFEFF' : '';
  const source = content.slice(bom.length);
  JSON.parse(source);
  const tokens = source.match(/"(?:\\.|[^"\\])*"|[{}\[\],:]|[^\s{}\[\],:]+/g) ?? [];
  const newline = source.includes('\r\n') ? '\r\n' : '\n';
  let depth = 0;
  const result: string[] = [];
  const line = () => result.push(newline, '  '.repeat(depth));
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (token === '{' || token === '[') {
      result.push(token);
      if (tokens[index + 1] === (token === '{' ? '}' : ']')) result.push(tokens[++index]);
      else { depth += 1; line(); }
    } else if (token === '}' || token === ']') {
      depth -= 1;
      line();
      result.push(token);
    } else if (token === ',') {
      result.push(token);
      line();
    } else result.push(token === ':' ? ': ' : token);
  }
  return bom + result.join('') + newline;
}
