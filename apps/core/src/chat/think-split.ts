const OPEN = ['<thinking>', '<think>'];

export interface Split {
  text: string;
  thinking: string;
}

/** Separates thinking that a model writes inside its answer, as `<thinking>…</thinking>` or
 * `<think>…</think>`, from the answer itself. Only blocks at the start count, so an answer that
 * talks about these tags is left alone. Works on a stream cut at any point. */
export class ThinkSplitter {
  private state: 'start' | 'thinking' | 'answer' = 'start';
  private buffer = '';
  private close = '';

  push(chunk: string): Split {
    const out: Split = { text: '', thinking: '' };
    if (this.state === 'answer') return { text: chunk, thinking: '' };
    this.buffer += chunk;
    for (;;) {
      if (this.state === 'start') {
        const body = this.buffer.trimStart();
        const open = OPEN.find((tag) => body.startsWith(tag));
        if (open) {
          this.state = 'thinking';
          this.close = open.replace('<', '</');
          this.buffer = body.slice(open.length);
          continue;
        }
        // Could still turn into a tag: wait for more.
        if (OPEN.some((tag) => tag.startsWith(body))) return out;
        this.state = 'answer';
        out.text += body;
        this.buffer = '';
        return out;
      }
      const end = this.buffer.indexOf(this.close);
      if (end >= 0) {
        out.thinking += this.buffer.slice(0, end);
        this.buffer = this.buffer.slice(end + this.close.length);
        this.state = 'start';
        continue;
      }
      // Hold back a tail that may be the beginning of the closing tag.
      let keep = Math.min(this.close.length - 1, this.buffer.length);
      while (keep > 0 && !this.close.startsWith(this.buffer.slice(-keep))) keep--;
      out.thinking += this.buffer.slice(0, this.buffer.length - keep);
      this.buffer = keep ? this.buffer.slice(-keep) : '';
      return out;
    }
  }

  /** Whatever was held back when the stream ended. */
  end(): Split {
    const rest = this.buffer;
    this.buffer = '';
    return this.state === 'thinking' ? { text: '', thinking: rest } : { text: rest.trimStart(), thinking: '' };
  }
}
