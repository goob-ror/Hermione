/** A unified diff with coloured lines; other text is shown as it is. */
export function Diff({ text }: { text: string }) {
  if (!/^@@ /m.test(text)) return <pre className="approval-preview">{text}</pre>;
  const lines = text.slice(text.search(/^@@ /m)).trimEnd().split('\n').filter((l) => !l.startsWith('\\ No newline'));
  return (
    <pre className="diff" tabIndex={0}>
      {lines.map((line, i) => (
        <span key={i} className={line.startsWith('+') ? 'is-added' : line.startsWith('-') ? 'is-removed' : line.startsWith('@@') ? 'is-hunk' : undefined}>
          {line || ' '}
        </span>
      ))}
    </pre>
  );
}
