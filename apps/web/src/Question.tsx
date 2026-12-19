import type { Step } from '@hermione/protocol';
import { CircleHelp } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { api } from './api.ts';

/** A choice she leaves to the user. Typing something else always works. */
export function Question({ step: s, sessionId, onError }: { step: Step; sessionId: string; onError: (m: string) => void }) {
  const q = s.question!;
  const [picked, setPicked] = useState<string[]>([]);
  const [own, setOwn] = useState('');
  const [useOwn, setUseOwn] = useState(false);
  const [sent, setSent] = useState(false);
  const card = useRef<HTMLFormElement>(null);
  const ownInput = useRef<HTMLInputElement>(null);
  useEffect(() => {
    card.current?.scrollIntoView({ block: 'nearest' });
  }, []);

  const type = q.several ? 'checkbox' : 'radio';
  const answer = [...q.options.filter((o) => picked.includes(o)), ...(useOwn && own.trim() ? [own.trim()] : [])].join('; ');
  const send = (text: string) => {
    setSent(true);
    api.answer(sessionId, s.id, text).catch((err: Error) => {
      setSent(false);
      onError(err.message);
    });
  };
  const chooseOwn = (on: boolean) => {
    setUseOwn(on);
    if (on && !q.several) setPicked([]);
  };

  return (
    <form
      className="approval-card"
      ref={card}
      onSubmit={(e) => {
        e.preventDefault();
        if (answer && !sent) send(answer);
      }}
    >
      <fieldset className="question" disabled={sent}>
        <legend>{q.text}</legend>
        {q.options.map((o) => (
          <label key={o}>
            <input
              type={type}
              name={s.id}
              checked={picked.includes(o)}
              onChange={(e) => {
                if (q.several) return setPicked(e.target.checked ? [...picked, o] : picked.filter((p) => p !== o));
                setPicked([o]);
                setUseOwn(false);
              }}
            />
            <span>{o}</span>
          </label>
        ))}
        <div className="question-own">
          <input
            type={type}
            name={s.id}
            checked={useOwn}
            aria-label="Something else"
            onChange={(e) => {
              chooseOwn(e.target.checked);
              if (e.target.checked) ownInput.current?.focus();
            }}
          />
          <input
            type="text"
            ref={ownInput}
            value={own}
            maxLength={1000}
            placeholder="Something else…"
            aria-label="Your own answer"
            onChange={(e) => {
              setOwn(e.target.value);
              chooseOwn(Boolean(e.target.value));
            }}
          />
        </div>
      </fieldset>
      <div className="approval-actions">
        <button type="submit" disabled={sent || !answer}>
          Answer
        </button>
        <button type="button" disabled={sent} onClick={() => send('')}>
          Skip
        </button>
      </div>
    </form>
  );
}

/** What was asked and answered, kept in the chat. */
export function Answered({ step: s }: { step: Step }) {
  return (
    <p className="answered">
      <CircleHelp size={14} />
      <span>
        {s.question!.text} <strong>{s.output}</strong>
      </span>
    </p>
  );
}
