import {Component, type ErrorInfo, type ReactNode} from 'react';

interface Props {
  /** What this wraps, for the log. */
  name: string;
  /** A new value tries again: the item from the latest snapshot, or a panel's latest result. */
  resetKey: unknown;
  /** Shown in its place; nothing by default, for small things like a badge. */
  fallback?: ReactNode;
  children: ReactNode;
}

interface State {
  error: Error | null;
}

/** Keeps one mod's item that can't be drawn from taking the rest of the window with it. */
export class ModBoundary extends Component<Props, State> {
  override state: State = {error: null};

  static getDerivedStateFromError(error: Error): State {
    return {error};
  }

  override componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error(
      `[mod:${this.props.name}] render error:`,
      error,
      info.componentStack,
    );
  }

  override componentDidUpdate(prev: Props): void {
    if (this.state.error && prev.resetKey !== this.props.resetKey) {
      // The documented way for a boundary to try again: guarded, so it runs once per new item.
      // oxlint-disable-next-line react/no-did-update-set-state
      this.setState({error: null});
    }
  }

  override render(): ReactNode {
    return this.state.error
      ? (this.props.fallback ?? null)
      : this.props.children;
  }
}
