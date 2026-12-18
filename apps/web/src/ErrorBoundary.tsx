import { Component, type ReactNode } from 'react';

/** One broken part must not blank the page. Put a `key` on it to start fresh. */
export class ErrorBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  override state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  override render() {
    if (!this.state.failed) return this.props.children;
    return (
      <div className="panel-empty" role="alert">
        <h3>This part of the page stopped working</h3>
        <p>Nothing is lost: your chats are saved, and Hermione keeps working.</p>
        <button className="gold-button" onClick={() => this.setState({ failed: false })}>
          Show it again
        </button>
      </div>
    );
  }
}
