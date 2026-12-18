import type { HermioneEvent, SessionDetail } from '@hermione/protocol';

/** Applies one live event to a loaded session. Events the snapshot already contains are ignored. */
export function applyEvent(detail: SessionDetail, e: HermioneEvent): SessionDetail {
  if (e.seq <= detail.seq || e.sessionId !== detail.session.id) return detail;
  if (e.type === 'step.changed') {
    const { turnId, step } = e.data;
    return {
      ...detail,
      seq: e.seq,
      messages: detail.messages.map((m) => {
        if (m.turnId !== turnId || m.role !== 'assistant') return m;
        const at = m.steps.findIndex((s) => s.id === step.id);
        return { ...m, steps: at < 0 ? [...m.steps, step] : m.steps.map((s, i) => (i === at ? step : s)) };
      }),
    };
  }
  if (e.type !== 'token.delta' && e.type !== 'thinking.delta') return detail;
  const field = e.type === 'token.delta' ? 'text' : 'thinking';
  return {
    ...detail,
    seq: e.seq,
    messages: detail.messages.map((m) =>
      m.turnId === e.data.turnId && m.role === 'assistant' ? { ...m, [field]: m[field] + e.data.delta } : m,
    ),
  };
}
