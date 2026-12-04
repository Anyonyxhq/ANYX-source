import { Component, type ReactNode } from "react";

/** Catches render errors and failed lazy page loads (for example a stale chunk after a new deploy). */
export class ErrorBoundary extends Component<{ children: ReactNode; resetKey?: string }, { error?: Error }> {
  state: { error?: Error } = {};

  static getDerivedStateFromError(error: Error) {
    return { error };
  }

  componentDidUpdate(prev: { resetKey?: string }) {
    if (prev.resetKey !== this.props.resetKey && this.state.error) this.setState({ error: undefined });
  }

  render() {
    const e = this.state.error;
    if (!e) return this.props.children;
    const stale = /dynamically imported module|Importing a module script failed|Failed to fetch/i.test(e.message);
    return (
      <div className="notice notice-error" role="alert" style={{ marginTop: 40 }}>
        <p className="notice-title">{stale ? "A newer version of this site is available" : "This page hit an error"}</p>
        <div className="notice-body">
          <p>{stale ? "Reload to get it. Your saved account is not affected." : e.message}</p>
          <button type="button" className="btn" onClick={() => location.reload()}>
            Reload the page
          </button>
        </div>
      </div>
    );
  }
}
