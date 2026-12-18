import { Check, Copy } from 'lucide-react';
import { memo, useRef, useState, type ReactNode } from 'react';
import Markdown, { type Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';

function CodeBlock({ children, language }: { children: ReactNode; language: string }) {
  const code = useRef<HTMLPreElement>(null);
  const [copied, setCopied] = useState(false);
  return (
    <div className="code-box">
      <div>
        <span>{language || 'text'}</span>
        <button
          onClick={() =>
            void navigator.clipboard.writeText(code.current?.innerText ?? '').then(() => {
              setCopied(true);
              setTimeout(() => setCopied(false), 1500);
            })
          }
        >
          {copied ? <Check size={13} /> : <Copy size={13} />} {copied ? 'Copied' : 'Copy'}
        </button>
      </div>
      <pre ref={code} tabIndex={0}>
        {children}
      </pre>
    </div>
  );
}

const components: Components = {
  a: ({ href, children }) => (
    <a href={href} target="_blank" rel="noreferrer noopener">
      {children}
    </a>
  ),
  // Loading an image would tell its server that this message was read.
  img: ({ src, alt }) => (
    <a href={typeof src === 'string' ? src : undefined} target="_blank" rel="noreferrer noopener">
      {alt || 'Image'}
    </a>
  ),
  pre: ({ children }) => {
    const className = (children as { props?: { className?: string } } | undefined)?.props?.className ?? '';
    return <CodeBlock language={/language-(\S+)/.exec(className)?.[1] ?? ''}>{children}</CodeBlock>;
  },
  table: ({ children }) => (
    <div className="table-scroll" tabIndex={0}>
      <table>{children}</table>
    </div>
  ),
};

const Block = memo(function Block({ text }: { text: string }) {
  return (
    <Markdown remarkPlugins={[remarkGfm]} components={components}>
      {text}
    </Markdown>
  );
});

/** Cuts Markdown at blank lines outside code, so that while a reply streams only its last part
 * is parsed again. Long replies stay smooth. */
export function blocks(text: string): string[] {
  const out: string[] = [];
  let part = '';
  let fence = '';
  for (const line of text.split('\n')) {
    const mark = /^\s*(`{3,}|~{3,})/.exec(line)?.[1];
    if (mark && !fence) fence = mark;
    else if (mark && mark[0] === fence[0] && mark.length >= fence.length) fence = '';
    // An indented line or a list item still belongs to the list above the blank line.
    if (!fence && part.endsWith('\n\n') && line && !/^(\s|[-*+]\s|\d+[.)]\s)/.test(line)) {
      out.push(part);
      part = '';
    }
    part += `${line}\n`;
  }
  return part.trim() ? [...out, part] : out;
}

export function Prose({ text, streaming }: { text: string; streaming: boolean }) {
  return <div className="assistant-text prose">{streaming ? blocks(text).map((b, i) => <Block key={i} text={b} />) : <Block text={text} />}</div>;
}
