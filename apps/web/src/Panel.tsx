import type { FileDiff, FileRef } from '@hermione/protocol';
import { Download, FileText, X } from 'lucide-react';
import { useEffect, useState, type ReactNode } from 'react';
import { api } from './api.ts';
import { Diff } from './Diff.tsx';
import { usePreference } from './preferences.ts';
import { Prose } from './Prose.tsx';

export interface PanelView {
  tab: 'document' | 'changes';
  file?: FileRef;
  turnId?: string;
}

interface PanelProps {
  view: PanelView;
  sessionId: string;
  onView: (v: PanelView) => void;
  onClose: () => void;
}

const MIN = 300;

export function Panel({ view, sessionId, onView, onClose }: PanelProps) {
  const [saved, save] = usePreference('panelWidth');
  const [dragging, setDragging] = useState<number>();
  const width = dragging ?? Number(saved);
  const clamp = (w: number) => Math.round(Math.max(MIN, Math.min(w, innerWidth * 0.65)));

  return (
    <aside className="right-panel" style={{ flexBasis: width }} aria-label="Side panel">
      <div
        className="panel-resizer"
        role="separator"
        aria-orientation="vertical"
        aria-label="Resize the panel"
        aria-valuenow={width}
        tabIndex={0}
        onPointerDown={(e) => {
          e.currentTarget.setPointerCapture(e.pointerId);
          setDragging(width);
        }}
        onPointerMove={(e) => dragging !== undefined && setDragging(clamp(innerWidth - e.clientX))}
        onPointerUp={() => {
          if (dragging !== undefined) save(String(dragging));
          setDragging(undefined);
        }}
        onKeyDown={(e) => {
          if (e.key === 'ArrowLeft') save(String(clamp(width + 24)));
          if (e.key === 'ArrowRight') save(String(clamp(width - 24)));
        }}
      />
      <div className="panel-header">
        <div className="panel-tabs" role="tablist">
          {(['document', 'changes'] as const).map((tab) => (
            <button key={tab} role="tab" aria-selected={view.tab === tab} className={view.tab === tab ? 'panel-tab-active' : ''} onClick={() => onView({ ...view, tab })}>
              {tab === 'document' ? 'Document' : 'Changes'}
            </button>
          ))}
        </div>
        <button className="icon-button" aria-label="Close the panel" onClick={onClose}>
          <X size={16} />
        </button>
      </div>
      <div className={`panel-body ${dragging !== undefined ? 'is-resizing' : ''}`}>
        {view.tab === 'document' ? (
          view.file ? (
            <DocumentView key={view.file.path} file={view.file} sessionId={sessionId} />
          ) : (
            <Empty title="No document open">Open a document from the chat and it shows up here.</Empty>
          )
        ) : view.turnId ? (
          <ChangesView key={view.turnId} turnId={view.turnId} sessionId={sessionId} />
        ) : (
          <Empty title="No changes open">Choose Review on changed files in the chat to see what changed.</Empty>
        )}
      </div>
    </aside>
  );
}

function Empty({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className="panel-empty">
      <h3>{title}</h3>
      <p>{children}</p>
    </div>
  );
}

function DocumentView({ file, sessionId }: { file: FileRef; sessionId: string }) {
  const url = api.fileUrl(sessionId, file.path);
  const [text, setText] = useState<string>();
  const [error, setError] = useState('');
  const asText = file.kind === 'document' || file.kind === 'text';
  useEffect(() => {
    if (!asText) return;
    let current = true;
    api.fileText(sessionId, file.path).then(
      (r) => current && setText(r.text),
      (err: Error) => current && setError(err.message),
    );
    return () => {
      current = false;
    };
  }, [asText, file.path, sessionId]);

  return (
    <>
      <div className="document-toolbar">
        <span>
          <FileText size={14} /> {file.name}
        </span>
        <a className="tiny-icon" href={api.fileUrl(sessionId, file.path, true)} download={file.name} aria-label={`Download ${file.name}`}>
          <Download size={15} />
        </a>
      </div>
      {file.kind === 'pdf' && <iframe className="document-frame" src={url} title={file.name} />}
      {file.kind === 'image' && (
        <div className="document-picture">
          <img src={url} alt={file.name} />
        </div>
      )}
      {asText && (
        <div className="document-text">
          {error && <p className="message-error">{error}</p>}
          {!error && text === undefined && <p className="message-note">Opening…</p>}
          {text !== undefined && file.kind === 'document' && (
            <>
              {!file.name.endsWith('.md') && <p className="message-note">This shows the text only. Download the file to see its full layout.</p>}
              <Prose text={text} streaming={false} />
            </>
          )}
          {text !== undefined && file.kind === 'text' && <pre>{text}</pre>}
        </div>
      )}
    </>
  );
}

function ChangesView({ turnId, sessionId }: { turnId: string; sessionId: string }) {
  const [diffs, setDiffs] = useState<FileDiff[]>();
  const [error, setError] = useState('');
  useEffect(() => {
    api.turnDiff(sessionId, turnId).then(setDiffs, (err: Error) => setError(err.message));
  }, [sessionId, turnId]);
  return (
    <div className="document-text">
      {error && <p className="message-error">{error}</p>}
      {diffs?.map((d) => (
        <section key={d.path} className="change">
          <h3>{d.path}</h3>
          {d.diff ? <Diff text={d.diff} /> : <p className="message-note">This kind of file has no line-by-line view.</p>}
        </section>
      ))}
    </div>
  );
}
