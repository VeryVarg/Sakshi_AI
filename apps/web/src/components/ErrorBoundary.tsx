import { Component, type ReactNode } from 'react';

interface State {
  error: Error | null;
}

/** Keeps one broken panel from blanking the whole console. */
/** Remount it (via `key`) to reset after a crash. */
export class ErrorBoundary extends Component<{ children: ReactNode }, State> {
  state: State = { error: null };

  static getDerivedStateFromError(error: Error): State {
    return { error };
  }

  render() {
    if (this.state.error) {
      return (
        <div className="card">
          <p className="error">This panel crashed: {this.state.error.message}</p>
          <button onClick={() => this.setState({ error: null })}>Try again</button>
        </div>
      );
    }
    return this.props.children;
  }
}
