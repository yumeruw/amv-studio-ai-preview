import { Fragment, memo } from 'react';

function inline(text: string) {
  return text.split(/(\x60[^\x60]+\x60|\*\*[^*]+\*\*|__[^_]+__|\*[^*]+\*)/).map((part, index) => {
    if (/^\x60.+\x60$/.test(part)) return <code key={index}>{part.slice(1, -1)}</code>;
    if (/^(?:\*\*.+\*\*|__.+__)$/.test(part)) return <strong key={index}>{part.slice(2, -2)}</strong>;
    if (/^\*.+\*$/.test(part)) return <em key={index}>{part.slice(1, -1)}</em>;
    return part;
  });
}

const listItem = /^(?:([-+*])|(\d{1,3})[.)])\s+(.+)$/;

export default memo(function AgentReply({ text }: { text: string }) {
  const lines = text.split(/\r?\n/).map((line) => line.trim());
  const blocks = [];
  for (let index = 0; index < lines.length;) {
    const line = lines[index++]!;
    if (!line) continue;
    const heading = /^#{1,6}\s+(.+)$/.exec(line);
    if (heading) {
      blocks.push(<h3 key={index}>{inline(heading[1]!)}</h3>);
      continue;
    }
    const item = listItem.exec(line);
    if (item) {
      const key = index;
      const ordered = Boolean(item[2]);
      const items = [item[3]!];
      for (let next = listItem.exec(lines[index] ?? ''); next && Boolean(next[2]) === ordered; next = listItem.exec(lines[++index] ?? '')) {
        items.push(next[3]!);
      }
      const children = items.map((entry, itemIndex) => <li key={itemIndex}>{inline(entry)}</li>);
      blocks.push(ordered ? <ol key={key} start={Number(item[2])}>{children}</ol> : <ul key={key}>{children}</ul>);
      continue;
    }
    const key = index;
    const paragraph = [line];
    while (lines[index] && !/^#{1,6}\s/.test(lines[index]!) && !listItem.test(lines[index]!)) paragraph.push(lines[index++]!);
    blocks.push(<p key={key}>{paragraph.map((entry, lineIndex) =>
      <Fragment key={lineIndex}>{lineIndex > 0 && <br />}{inline(entry)}</Fragment>)}</p>);
  }
  return <div className="amv-agent-answer">{blocks}</div>;
});
